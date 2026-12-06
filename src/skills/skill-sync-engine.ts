import type { SkillPackStore } from "./skill-pack-store.ts";
import type { SkillPackFetcher } from "./pack-fetcher.ts";
import { createNoopLeaderLease, type LeaderLease } from "../persistence/leader-lease.ts";
import { createSweeper } from "../util/sweeper.ts";
import { errMessage, reportFailureAs } from "../util/errors.ts";
import { sleep } from "../util/async.ts";

const TICK_LEASE_KEY = "skills:sync:tick";
const DEFAULT_INTERVAL_MS = 300_000;
const PACK_LEASE_RETRY_MS = 2_000;

export interface SkillSyncEngine {
  tick(now?: number): Promise<void>;
  syncPack(packId: string, opts?: { waitMs?: number }): Promise<void>;
  start(intervalMs: number): void;
  stop(): Promise<void>;
}

export interface SkillSyncDeps {
  packs: SkillPackStore;
  fetcher: SkillPackFetcher;
  reconcile: (packId: string) => Promise<unknown>;
  leaderLease?: LeaderLease;
}

export function createSkillSyncEngine(deps: SkillSyncDeps): SkillSyncEngine {
  const leaderLease = deps.leaderLease ?? createNoopLeaderLease();

  async function syncOne(packId: string): Promise<void> {
    const pack = await deps.packs.get(packId);
    if (!pack) return;
    if (pack.syncMode === "tracked") {
      const head = await deps.fetcher.resolveRef(pack);
      if (pack.lastImport?.status === "ok" && head === pack.lastImport.commit) return;
      await deps.reconcile(packId);
    } else {
      const head = await deps.fetcher.resolveRef(pack);
      const available = pack.lastImport ? head !== pack.lastImport.commit : false;
      if (available !== Boolean(pack.updateAvailable)) {
        await deps.packs.update(packId, { updateAvailable: available });
      }
    }
  }

  const waiting = new Map<string, Promise<void>>();

  const attempt = (packId: string): Promise<boolean | null> =>
    leaderLease.hold(`skills:sync:pack:${packId}`, async () => (await syncOne(packId), true));

  const waitForPack = async (packId: string, deadline: number): Promise<void> => {
    for (;;) {
      if (await attempt(packId)) return;
      if (Date.now() >= deadline) {
        console.log("%s", `[skill-sync] pack ${packId} sync skipped: another sync of it is running`);
        return;
      }
      await sleep(PACK_LEASE_RETRY_MS);
    }
  };

  const syncPack = async (packId: string, opts: { waitMs?: number } = {}): Promise<void> => {
    if (!opts.waitMs) {
      await attempt(packId);
      return;
    }
    const queued = waiting.get(packId);
    if (queued) return queued;
    const run = waitForPack(packId, Date.now() + opts.waitMs).finally(() => waiting.delete(packId));
    waiting.set(packId, run);
    return run;
  };

  async function syncAll(): Promise<void> {
    for (const pack of await deps.packs.list()) {
      try {
        await syncPack(pack.id);
      } catch (e) {
        console.error("%s", `[skill-sync] pack ${pack.id} failed:`, errMessage(e));
      }
    }
  }

  const tick = async (): Promise<void> => {
    await leaderLease.hold(TICK_LEASE_KEY, syncAll);
  };

  const sweeper = createSweeper(
    () => tick().catch(reportFailureAs("skill-sync: tick", undefined)),
    DEFAULT_INTERVAL_MS,
    { label: "skill-sync" },
  );
  return { tick, syncPack, start: sweeper.start, stop: sweeper.stop };
}
