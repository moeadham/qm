import { test } from "node:test";
import assert from "node:assert/strict";
import { createSkillPackStore, type NewSkillPack } from "../src/skills/skill-pack-store.ts";
import { createSkillSyncEngine } from "../src/skills/skill-sync-engine.ts";
import type { SkillPackFetcher } from "../src/skills/pack-fetcher.ts";

const base: NewSkillPack = {
  kind: "git",
  url: "u",
  ref: "main",
  syncMode: "tracked",
  trustTier: "internal",
  targetScopeId: "org:acme",
  subset: "all",
  createdBy: "u",
};

function fakeFetcher(headBySource: Record<string, string>): SkillPackFetcher {
  return {
    fetch: () => {
      throw new Error("the engine must not full-clone directly");
    },
    resolveRef: async (s) => {
      const h = headBySource[s.id];
      if (h === undefined) throw new Error(`no head for ${s.id}`);
      return h;
    },
  };
}

test("tracked pack: fast-path skips reconcile when HEAD == last good commit", async () => {
  const packs = createSkillPackStore();
  const s = await packs.create(base);
  await packs.recordImport(s.id, { at: 0, commit: "c1", status: "ok" });
  const calls: string[] = [];
  const engine = createSkillSyncEngine({
    packs,
    fetcher: fakeFetcher({ [s.id]: "c1" }),
    reconcile: async (id) => void calls.push(id),
  });
  await engine.tick();
  assert.deepEqual(calls, [], "an unchanged tracked pack is not reconciled (no full clone)");
});

test("tracked pack: reconciles when HEAD has advanced", async () => {
  const packs = createSkillPackStore();
  const s = await packs.create(base);
  await packs.recordImport(s.id, { at: 0, commit: "c1", status: "ok" });
  const calls: string[] = [];
  const engine = createSkillSyncEngine({
    packs,
    fetcher: fakeFetcher({ [s.id]: "c2" }),
    reconcile: async (id) => void calls.push(id),
  });
  await engine.tick();
  assert.deepEqual(calls, [s.id], "an advanced tracked pack is reconciled");
});

test("pinned pack: sets updateAvailable when the line advanced past the pinned commit", async () => {
  const packs = createSkillPackStore();
  const s = await packs.create({ ...base, syncMode: "pinned", ref: "c1" });
  await packs.recordImport(s.id, { at: 0, commit: "c1", status: "ok" });
  const calls: string[] = [];
  const engine = createSkillSyncEngine({
    packs,
    fetcher: fakeFetcher({ [s.id]: "c2" }),
    reconcile: async (id) => void calls.push(id),
  });
  await engine.tick();
  assert.equal((await packs.get(s.id))?.updateAvailable, true, "pinned + advanced ⇒ update available");
  assert.deepEqual(calls, [], "a pinned pack is never auto-reconciled");
});

test("pinned pack: clears a stale updateAvailable when HEAD == pinned commit", async () => {
  const packs = createSkillPackStore();
  const s = await packs.create({ ...base, syncMode: "pinned", ref: "c1" });
  await packs.recordImport(s.id, { at: 0, commit: "c1", status: "ok" });
  await packs.update(s.id, { updateAvailable: true });
  const engine = createSkillSyncEngine({ packs, fetcher: fakeFetcher({ [s.id]: "c1" }), reconcile: async () => {} });
  await engine.tick();
  assert.equal((await packs.get(s.id))?.updateAvailable, false, "no advance ⇒ flag cleared");
});

test("one failing pack never aborts the tick", async () => {
  const packs = createSkillPackStore();
  const bad = await packs.create(base);
  await packs.recordImport(bad.id, { at: 0, commit: "c1", status: "ok" });
  const good = await packs.create(base);
  await packs.recordImport(good.id, { at: 0, commit: "c1", status: "ok" });
  const calls: string[] = [];
  const engine = createSkillSyncEngine({
    packs,
    fetcher: fakeFetcher({ [good.id]: "c2" }),
    reconcile: async (id) => void calls.push(id),
  });
  await engine.tick();
  assert.deepEqual(calls, [good.id], "the healthy pack is still reconciled despite the failing one");
});

test("a pack sync requested while that pack is already syncing waits and then picks up the new commit", async () => {
  const packs = createSkillPackStore();
  const s = await packs.create(base);
  await packs.recordImport(s.id, { at: 0, commit: "c1", status: "ok" });
  const heads: Record<string, string> = { [s.id]: "c1" };
  const reconciled: string[] = [];
  const busy = new Set<string>();
  const engine = createSkillSyncEngine({
    packs,
    fetcher: fakeFetcher(heads),
    reconcile: async (id) => {
      reconciled.push(heads[id]!);
      await packs.recordImport(id, { at: 0, commit: heads[id]!, status: "ok" });
    },
    leaderLease: {
      async hold(key, fn) {
        if (busy.has(key)) return null;
        busy.add(key);
        try {
          return await fn(new Promise<void>(() => {}));
        } finally {
          busy.delete(key);
        }
      },
    },
  });
  busy.add(`skills:sync:pack:${s.id}`);
  heads[s.id] = "c2";
  const waiting = [1, 2, 3].map(() => engine.syncPack(s.id, { waitMs: 10_000 }));
  setTimeout(() => busy.delete(`skills:sync:pack:${s.id}`), 100);
  await Promise.all(waiting);
  assert.deepEqual(reconciled, ["c2"], "queued requests for one pack share a single sync once the pack is free");
  busy.add(`skills:sync:pack:${s.id}`);
  heads[s.id] = "c3";
  await engine.syncPack(s.id);
  assert.deepEqual(reconciled, ["c2"], "without a wait budget a busy pack is skipped");
});

test("a push that arrives while a webhook sync of that pack is running queues one more sync for the newer commit", async () => {
  const packs = createSkillPackStore();
  const s = await packs.create(base);
  await packs.recordImport(s.id, { at: 0, commit: "c1", status: "ok" });
  const heads: Record<string, string> = { [s.id]: "c2" };
  const reconciled: string[] = [];
  let unblockFirst!: () => void;
  const firstBlocked = new Promise<void>((r) => (unblockFirst = r));
  let firstStarted!: () => void;
  const firstRunning = new Promise<void>((r) => (firstStarted = r));
  const busy = new Set<string>();
  const engine = createSkillSyncEngine({
    packs,
    fetcher: fakeFetcher(heads),
    reconcile: async (id) => {
      const commit = heads[id]!;
      reconciled.push(commit);
      if (reconciled.length === 1) {
        firstStarted();
        await firstBlocked;
      }
      await packs.recordImport(id, { at: 0, commit, status: "ok" });
    },
    leaderLease: {
      async hold(key, fn) {
        if (busy.has(key)) return null;
        busy.add(key);
        try {
          return await fn(new Promise<void>(() => {}));
        } finally {
          busy.delete(key);
        }
      },
    },
  });
  const first = engine.syncPack(s.id, { waitMs: 10_000 });
  await firstRunning;
  heads[s.id] = "c3";
  const second = engine.syncPack(s.id, { waitMs: 10_000 });
  unblockFirst();
  await Promise.all([first, second]);
  assert.deepEqual(
    reconciled,
    ["c2", "c3"],
    "the later push is synced after the running one instead of being merged into it",
  );
});
