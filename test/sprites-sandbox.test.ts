import { pollProcess } from "../src/sandbox/process-poll.ts";
import { test, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { inspect } from "node:util";
import {
  createSpritesSandbox,
  processKeepaliveScript,
  retrySpritesControl,
  spritesErrorDetail,
} from "../src/sandbox/sprites-sandbox.ts";
import { sandboxScopeName } from "../src/sandbox/exec-sandbox-base.ts";
import {
  execFailureDetail,
  SandboxRecoveredError,
  supportsProcessSessions,
  supportsBlobStaging,
} from "../src/sandbox/sandbox.ts";
import { createMemorySnapshotStore } from "../src/sandbox/home-snapshot.ts";
import { sleep } from "../src/util/async.ts";
import { createMemoryBlobTransferStore } from "../src/persistence/blob-transfer.ts";
import { scopeId, personalScope } from "../src/types.ts";
import { mintCapabilityToken, EGRESS_PROXY_AUD } from "../src/auth/capability-token.ts";
import { installFakeSprites, FAKE_SPRITES_TOKEN, type FakeSprites } from "./support/fake-sprites.ts";
import type { Sandbox } from "../src/sandbox/sandbox.ts";
import { APIError, SpriteCommand, SpritesClient } from "@fly/sprites";
import { testAdvisoryLock, testMap } from "./support/test-database.ts";

let fake: FakeSprites;
let sandbox: Sandbox;
const scope = scopeId("personal", "tester");

function make(extra: Record<string, unknown> = {}): Sandbox {
  return createSpritesSandbox({
    initializationStore: testMap(),
    advisoryLock: testAdvisoryLock(),
    token: FAKE_SPRITES_TOKEN,
    namePrefix: "qmt",
    baseUrl: fake.baseUrl,
    probeWindowMs: 1,
    ...extra,
  });
}

const proxyToken = () =>
  mintCapabilityToken(
    { actorId: "tester", scopeId: scope, aud: EGRESS_PROXY_AUD, exp: Date.now() + 600_000 },
    "secret",
  );

beforeEach(() => {
  fake?.cleanup();
  fake = installFakeSprites();
  sandbox = make();
});
after(() => fake?.cleanup());

test("provision runs commands with env and cwd", async () => {
  const h = await sandbox.provision(scope, { env: { MY_VAR: "v1" } });
  assert.equal(h.coldStart, true);
  const r = await sandbox.run(h, "pwd; echo VAR=$MY_VAR");
  assert.equal(r.code, 0);
  assert.match(r.stdout, /\/home\/sprite\/workspace|workspace/);
  assert.match(r.stdout, /VAR=v1/);
});

test("streams and exit codes are exact", async () => {
  const h = await sandbox.provision(scope);
  const r = await sandbox.run(h, "echo out; echo err >&2; exit 3");
  assert.equal(r.code, 3);
  assert.equal(r.stdout.trim(), "out");
  assert.equal(r.stderr.trim(), "err");
});

test("commands run over the WebSocket exec endpoint with the script in the stream, never the URL", async () => {
  const h = await sandbox.provision(scope);
  const huge = `echo start; : ${"x".repeat(1024 * 1024)}; echo end`;
  const r = await sandbox.run(h, huge);
  assert.equal(r.code, 0);
  assert.match(r.stdout, /start\s+end/);
  const execs = fake.calls.filter((c) => c.method === "WS");
  assert.ok(execs.length > 0, "commands ride the WebSocket exec channel");
  assert.ok(
    !fake.calls.some((c) => c.method === "POST" && c.path.endsWith("/exec")),
    "the frame-ambiguous HTTP exec fallback is never used",
  );
  assert.ok(Math.max(...execs.map((c) => c.path.length)) < 2048, "exec URLs stay small");
  assert.ok(
    execs.some((c) => (c.script?.length ?? 0) > 1024 * 1024),
    "the megabyte script travels as stdin frames",
  );
});

test("file roundtrip incl. large binary and missing file goes through the filesystem API", async () => {
  const h = await sandbox.provision(scope);
  await sandbox.writeFile(h, "a/b.txt", "hello\n");
  assert.equal(await sandbox.readFile(h, "a/b.txt"), "hello\n");
  assert.equal(await sandbox.readFile(h, "nope.txt"), null);
  const huge = Buffer.alloc(1300 * 1024);
  for (let i = 0; i < huge.length; i++) huge[i] = (i * 13) % 256;
  await sandbox.writeFileBytes(h, "huge.bin", huge);
  const hugeBack = await sandbox.readFileBytes(h, "huge.bin");
  assert.ok(hugeBack && Buffer.from(hugeBack).equals(huge));
  assert.ok(fake.calls.some((c) => c.method === "PUT" && c.path.includes("/fs/write?")));
  assert.ok(fake.calls.some((c) => c.method === "GET" && c.path.includes("/fs/read?")));
  assert.ok(!fake.execScripts().some((s) => /base64|dd if=/.test(s)), "bytes never round-trip through shell encoding");
});

test("a file write lands on a temp path and is renamed into place, never streamed into the target", async () => {
  const h = await sandbox.provision(scope);
  const name = "a".repeat(255);
  const before = fake.calls.length;
  await sandbox.writeFile(h, name, "value\n");
  assert.equal(await sandbox.readFile(h, name), "value\n");
  const write = fake.calls.slice(before).find((c) => c.method === "PUT" && c.path.includes("/fs/write?"));
  assert.ok(write, "expected a filesystem write");
  assert.ok(!write!.path.includes(name), "the payload lands on a temp path");
  const writeIdx = fake.calls.indexOf(write!);
  assert.ok(
    fake.calls.slice(writeIdx).some((c) => c.method === "POST" && c.path.endsWith("/fs/rename")),
    "and is renamed over the target afterwards",
  );
});

test("process sessions capability works end to end and holds the sprite awake with a Tasks heartbeat", async () => {
  assert.ok(supportsProcessSessions(sandbox));
  if (!supportsProcessSessions(sandbox)) return;
  const h = await sandbox.provision(scope);
  const { processId } = await sandbox.startProcess(h, "echo one; echo two");
  const { output, status } = await pollProcess(sandbox, h, processId, { deadlineMs: 5_000, waitMs: 100 });
  assert.equal(status.state, "exited");
  assert.match(output, /one/);
  assert.match(output, /two/);
  const keepalive = fake.execScripts().find((s) => s.includes("/.sprite/api.sock"));
  assert.ok(keepalive, "a keepalive sidecar was launched next to the process");
  assert.match(keepalive!, new RegExp(`/v1/tasks/qm-proc-${processId}`));
  assert.match(keepalive!, /-X PUT/, "renews by upsert so the first call creates the task");
  assert.match(keepalive!, /-X DELETE/, "and releases the hold when the process is gone");
  const listed = await sandbox.listProcesses(h);
  assert.deepEqual(
    listed.map((p) => p.command),
    ["echo one; echo two"],
    "the sidecar is not a visible process session and the command stays readable",
  );
});

test("the keepalive script stops renewing once the process has recorded an exit code", () => {
  const script = processKeepaliveScript("00000000-0000-0000-0000-000000000000");
  assert.match(script, /while \[ ! -s "\$P\/code" \]/);
  assert.match(script, /"expire":"5m"/);
  assert.match(script, /setsid/);
});

test("background processes inherit the force-through proxy env", async () => {
  const s = make({ egressProxyUrl: "https://proxy.example.com" });
  const h = await s.provision(scope, { egressToken: await proxyToken() });
  assert.ok(supportsProcessSessions(s));
  if (!supportsProcessSessions(s)) return;
  const { processId } = await s.startProcess(h, "echo PROXY=$HTTPS_PROXY");
  let cursor = 0,
    chunks = "",
    state = "running";
  for (let i = 0; i < 10 && state === "running"; i++) {
    const r = await s.readProcess(h, processId, { sinceCursor: cursor });
    chunks += r.chunks;
    cursor = r.cursor;
    state = r.status.state;
  }
  assert.match(chunks, /PROXY=https?:\/\/[^ ]*proxy\.example\.com/);
});

test("scope name is stable and slugged", () => {
  const a = sandboxScopeName("qmt", "person:tester");
  assert.equal(a, sandboxScopeName("qmt", "person:tester"));
  assert.match(a, /^qmt-person-tester-[0-9a-f]{6}$/);
});

test("scope names fit the 63-char provider limit for long prefixes, scratch included", () => {
  const scope = "person:someone.with.a.rather.long.address@example-company.com";
  const ids = [scope, "conversation:9f8e7d6c-5b4a-3210-fedc-ba9876543210", "owner:" + scope, ""];
  for (const prefix of ["qm", "qm-long-generic-fleet-tenant-prefix", "x".repeat(70) + "-"]) {
    for (const p of [prefix, `${prefix}-scratch`]) {
      const names = ids.map((id) => sandboxScopeName(p, id));
      for (const n of names) {
        assert.ok(n.length <= 63, `${n} is ${n.length} chars`);
        assert.match(n, /^[a-z0-9]([a-z0-9-]*[a-z0-9])?$/);
      }
      assert.equal(new Set(names).size, names.length);
    }
    assert.notEqual(sandboxScopeName(prefix, scope), sandboxScopeName(`${prefix}-scratch`, scope));
  }
  assert.equal(sandboxScopeName("qmt", "person:tester"), "qmt-person-tester-7b537e");
  assert.match(
    sandboxScopeName("qm-long-generic-fleet-tenant-prefix", "person:tester"),
    /^qm-long-generic-fleet-tenant-prefix-person-tester-[0-9a-f]{6}$/,
  );
});

test("no egress force-through without a proxy url: no policy, no proxy env", async () => {
  assert.equal(sandbox.profile.egressEnforcement, "none");
  const h = await sandbox.provision(scope, { egressToken: "ignored" });
  assert.equal(fake.policy(h.id), null);
  assert.equal(h.env?.HTTPS_PROXY, undefined);
});

test("force-through pins the platform policy and injects proxy env", async () => {
  const s = make({ egressProxyUrl: "https://proxy.example.com" });
  assert.equal(s.profile.egressEnforcement, "domain");
  const token = await mintCapabilityToken(
    {
      actorId: "tester",
      scopeId: scope,
      aud: EGRESS_PROXY_AUD,
      egress: { allowedHosts: ["api.anthropic.com"], deniedHosts: [] },
      exp: Date.now() + 600_000,
    },
    "secret",
  );
  const h = await s.provision(scope, { egressToken: token });
  const pol = fake.policy(h.id);
  assert.deepEqual(pol, [{ domain: "proxy.example.com", action: "allow" }]);
  assert.equal(new URL(h.env!.HTTPS_PROXY!).hostname, "proxy.example.com");
  assert.ok(h.env?.HTTPS_PROXY?.includes(token));
  assert.equal(h.env?.NO_PROXY, "localhost,127.0.0.1,::1");
});

test("proxy migration keeps both hosts reachable across cutover and rollback", async () => {
  const token = await proxyToken();
  const oldUrl = "https://old.example.com";
  const newUrl = "https://new.example.com";
  for (const [primary, additional] of [
    [oldUrl, newUrl],
    [newUrl, oldUrl],
    [oldUrl, newUrl],
  ]) {
    const s = make({ egressProxyUrl: primary, egressProxyAdditionalUrls: [additional, primary] });
    const h = await s.provision(scope, { egressToken: token });
    assert.deepEqual(fake.policy(h.id), [
      { domain: "new.example.com", action: "allow" },
      { domain: "old.example.com", action: "allow" },
    ]);
    assert.equal(new URL(h.env!.HTTPS_PROXY!).hostname, new URL(primary!).hostname);
  }
});

test("proxy migration rejects mismatched provider policy and invalid configuration", async () => {
  const s = make({
    egressProxyUrl: "https://new.example.com",
    egressProxyAdditionalUrls: ["https://old.example.com"],
  });
  fake.breakPolicyReadback(sandboxScopeName("qmt", scope));
  await assert.rejects(s.provision(scope, { egressToken: await proxyToken() }), /readback mismatch/);
  assert.throws(() => make({ egressProxyAdditionalUrls: ["https://old.example.com"] }), /require a primary/);
  assert.throws(
    () => make({ egressProxyUrl: "https://new.example.com", egressProxyAdditionalUrls: ["file:///tmp/x"] }),
    /HTTP\(S\)/,
  );
});

test("force-through strips agent-supplied proxy vars", async () => {
  const s = make({ egressProxyUrl: "https://proxy.example.com" });
  const h = await s.provision(scope, {
    egressToken: await proxyToken(),
    env: { HTTPS_PROXY: "http://evil:1", FOO: "keep" },
  });
  assert.ok(!h.env?.HTTPS_PROXY?.includes("evil"));
  assert.equal(h.env?.FOO, "keep");
});

test("force-through makes git send proxy credentials up front, keeping turn git config", async () => {
  const s = make({ egressProxyUrl: "https://proxy.example.com" });
  const h = await s.provision(scope, {
    egressToken: await proxyToken(),
    env: { GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "user.name", GIT_CONFIG_VALUE_0: "Turn User" },
  });
  const r = await s.run(h, "echo $GIT_HTTP_PROXY_AUTHMETHOD; git config --get user.name");
  assert.equal(r.code, 0, r.stderr);
  assert.deepEqual(r.stdout.trim().split("\n"), ["basic", "Turn User"]);
  assert.deepEqual(
    [h.env?.GIT_CONFIG_COUNT, h.env?.GIT_CONFIG_KEY_0, h.env?.GIT_CONFIG_VALUE_0],
    ["1", "user.name", "Turn User"],
  );
});

test("git proxy auth from the proxy env stays off when egress is not forced", async () => {
  const h = await sandbox.provision(scope, { egressToken: "ignored" });
  const r = await sandbox.run(h, 'echo "${GIT_HTTP_PROXY_AUTHMETHOD:-unset}"');
  assert.equal(r.stdout.trim(), "unset");
});

test("force-through fails closed if the policy readback doesn't bind", async () => {
  const s = make({ egressProxyUrl: "https://proxy.example.com" });
  fake.breakPolicyReadback(sandboxScopeName("qmt", scope));
  await assert.rejects(s.provision(scope, { egressToken: await proxyToken() }), /readback mismatch/);
});

test("a recreated sprite gets the egress policy re-pinned, never served from a stale cache", async () => {
  const s = make({ egressProxyUrl: "https://proxy.example.com" });
  const token = await proxyToken();
  const a = await s.provision(scope, { scratch: { key: "job-pol" }, egressToken: token });
  assert.deepEqual(fake.policy(a.id), [{ domain: "proxy.example.com", action: "allow" }]);
  await s.teardown(a);
  assert.equal(fake.policy(a.id), null, "the sprite and its platform policy are gone after release");
  const b = await s.provision(scope, { scratch: { key: "job-pol" }, egressToken: token });
  assert.equal(b.id, a.id);
  assert.deepEqual(fake.policy(b.id), [{ domain: "proxy.example.com", action: "allow" }]);
});

test("a failed egress setup releases the scratch lease instead of wedging the key", async () => {
  const s = make({ egressProxyUrl: "https://proxy.example.com" });
  fake.breakPolicyReadback(sandboxScopeName("qmt-scratch", "job-egress"));
  await assert.rejects(
    s.provision(scope, { scratch: { key: "job-egress" }, egressToken: await proxyToken() }),
    /readback mismatch/,
  );
  fake.repairPolicyReadback(sandboxScopeName("qmt-scratch", "job-egress"));
  const retry = await s.provision(scope, { scratch: { key: "job-egress" } });
  assert.equal(retry.scratch, true);
  assert.equal(retry.coldStart, true, "the failed provision released its lease and the box was recreated");
});

test("scratch sprites are ephemeral and shared leases survive until the last release", async () => {
  const a = await sandbox.provision(scope, { scratch: { key: "job-1" } });
  const b = await sandbox.provision(scope, { scratch: { key: "job-1" } });
  assert.equal(a.scratch, true);
  assert.equal(a.id, b.id);
  assert.equal(a.coldStart, true);
  assert.equal(b.coldStart, false);
  await sandbox.teardown(a);
  assert.ok(fake.names().includes(a.id));
  await sandbox.teardown(b);
  assert.ok(!fake.names().includes(b.id));
  assert.equal(fake.checkpoints(a.id).length, 0, "scratch boxes are never checkpointed");
});

test("teardown checkpoints a changed home, throttles repeats, and destroy deletes the sprite", async () => {
  const h = await sandbox.provision(scope);
  await sandbox.teardown(h);
  assert.deepEqual(fake.checkpoints(h.id), ["v1"], "a turn that may have changed the home ends in a checkpoint");
  await sandbox.teardown(h);
  assert.deepEqual(fake.checkpoints(h.id), ["v1"], "a second teardown inside the interval is throttled");
  assert.ok(fake.names().includes(h.id), "parking keeps the sprite");
  await sandbox.teardown(h, { destroy: true });
  assert.ok(!fake.names().includes(h.id));
});

test("an unchanged home is not checkpointed once its state is known", async () => {
  const s = make({ checkpointIntervalMs: 1 });
  const h = await s.provision(scope);
  await s.teardown(h, { homeUnchanged: true });
  assert.deepEqual(fake.checkpoints(h.id), ["v1"], "a sprite this core has not checkpointed yet is saved once");
  await sleep(5);
  await s.teardown(h, { homeUnchanged: true });
  assert.deepEqual(fake.checkpoints(h.id), ["v1"], "a quiet turn after that adds nothing");
  await s.teardown(h);
  assert.deepEqual(fake.checkpoints(h.id), ["v1", "v2"], "a turn that may have changed the home is saved");
  await sleep(5);
  await s.teardown(h, { homeUnchanged: true });
  assert.deepEqual(fake.checkpoints(h.id), ["v1", "v2"]);
});

test("a checkpoint failure is reported and never fails the teardown", async () => {
  const events: Array<{ code: string }> = [];
  const s = make({ onError: (e: { code: string }) => events.push(e) });
  const h = await s.provision(scope);
  fake.fail502(h.id);
  fake.unhealthy(h.id, "checkpoint store offline");
  await s.teardown(h);
  assert.ok(fake.checkpoints(h.id).length <= 1);
});

test("a failed checkpoint waits out the interval before it is tried again, across core restarts", async () => {
  const events: Array<{ code: string }> = [];
  const options = { initializationStore: testMap(), onError: (e: { code: string }) => events.push(e) };
  const s = make(options);
  const h = await s.provision(scope);
  fake.failCheckpoints(h.id, "Failed to create checkpoint: rename clone: file exists");
  const attempts = () => fake.calls.filter((c) => c.method === "POST" && c.path.endsWith(`/${h.id}/checkpoint`));
  await s.teardown(h);
  await s.teardown(h);
  const restarted = make(options);
  await restarted.teardown(await restarted.provision(scope));
  assert.equal(attempts().length, 1, "the failed attempt throttles the next teardowns, in this core and the next");
  assert.deepEqual(
    events.map((e) => e.code),
    ["checkpoint_failed"],
  );
});

test("a run of checkpoint failures is reported once, and again after a success", async () => {
  const events: Array<{ code: string; message: string }> = [];
  const s = make({ checkpointIntervalMs: 1, onError: (e: { code: string; message: string }) => events.push(e) });
  const h = await s.provision(scope);
  const failures = () => events.filter((e) => e.code === "checkpoint_failed");
  fake.failCheckpoints(h.id, "file exists");
  for (let i = 0; i < 3; i++) {
    await sleep(5);
    await s.teardown(h);
  }
  assert.equal(failures().length, 1, "repeats of the same failure run are not reported again");
  assert.match(failures()[0]!.message, /file exists/);
  fake.failCheckpoints(h.id);
  await sleep(5);
  await s.teardown(h);
  assert.equal(fake.checkpoints(h.id).length, 1, "the checkpoint is retried and succeeds once the provider recovers");
  fake.failCheckpoints(h.id, "fetch failed");
  await sleep(5);
  await s.teardown(h);
  assert.equal(failures().length, 2, "a new failure after a success is reported");
  assert.match(failures()[1]!.message, /fetch failed/);
});

test("computerStatus reports checkpoint recovery and a healthy machine whose shell has stopped answering", async () => {
  const h = await sandbox.provision(scope);
  const fresh = await sandbox.computerStatus!(scope);
  assert.equal(fresh.machine, "healthy");
  assert.equal(fresh.provisioned, true);
  assert.equal(fresh.guestResponsive, true);
  assert.equal(fresh.listed, undefined, "the list-view status is stale by design and is not surfaced");
  assert.deepEqual(fresh.recovery, { strategy: "provider_snapshot", checkpointExpiresAtMs: null });

  await sandbox.teardown(h);
  fake.fail502(h.id);
  const wedged = await sandbox.computerStatus!(scope);
  assert.equal(wedged.machine, "healthy");
  assert.equal(wedged.guestResponsive, false);
  assert.equal(wedged.recovery?.checkpointId, "v1");
  assert.equal(typeof wedged.recovery?.checkpointAtMs, "number");
});

test("computerStatus names a faulted check and an unprovisioned scope", async () => {
  const none = await sandbox.computerStatus!(scope);
  assert.deepEqual(none, { machine: "no sprite provisioned yet", provisioned: false, guestResponsive: false });
  const h = await sandbox.provision(scope);
  fake.unhealthy(h.id, "disk unreachable");
  const s = await sandbox.computerStatus!(scope);
  assert.equal(s.machine, "unhealthy (disk unreachable)");
  assert.equal(s.provisioned, true);
});

type Recorded = { code: string; message: string };
const recording = (extra: Record<string, unknown> = {}) => {
  const events: Recorded[] = [];
  return { events, s: make({ onError: (e: Recorded) => events.push(e), ...extra }) };
};
const ledger = "echo entry >> /home/sprite/workspace/ledger";

test("a command that hits a stuck sandbox reboots it, never runs, and tells the agent to run it again", async () => {
  const { events, s } = recording();
  const h = await s.provision(scope);
  fake.wedge(h.id, "restart");

  await assert.rejects(s.run(h, ledger), (e: Error) => {
    assert.ok(e instanceof SandboxRecoveredError);
    assert.match(e.message, /QM rebooted it; its files are intact.*Nothing from the failed command ran; run it again/);
    return true;
  });
  assert.equal(await s.readFile(h, "ledger"), null);
  assert.deepEqual(fake.restarts(), [h.id]);
  assert.deepEqual(
    events.map((e) => e.code),
    ["sandbox_rebooted"],
  );
  assert.equal((await s.run(h, "echo back")).stdout.trim(), "back");
});

test("a one-off dropped connection is retried without touching the sandbox", async (t) => {
  const { events, s } = recording();
  const h = await s.provision(scope);
  const start = SpriteCommand.prototype.start;
  let failures = 1;
  t.mock.method(SpriteCommand.prototype, "start", async function (this: SpriteCommand) {
    if (failures-- > 0) throw new Error("WebSocket error: TypeError");
    return start.call(this);
  });

  assert.equal((await s.run(h, "echo back")).stdout.trim(), "back");
  assert.deepEqual(fake.restarts(), []);
  assert.deepEqual(events, []);
});

test("a sandbox whose exec channel keeps refusing connections is rebooted before the command runs", async () => {
  const { events, s } = recording();
  const h = await s.provision(scope);
  fake.fail502(h.id);

  await assert.rejects(s.run(h, ledger), (e: Error) => {
    assert.ok(e instanceof SandboxRecoveredError);
    assert.match(e.message, /QM rebooted it/);
    return true;
  });
  assert.equal(await s.readFile(h, "ledger"), null);
  assert.deepEqual(fake.restarts(), [h.id]);
  assert.deepEqual(
    events.map((e) => e.code),
    ["sandbox_rebooted"],
  );
});

test("a deleted sandbox is never recreated or recovered", async () => {
  const { events, s } = recording();
  const h = await s.provision(scope);
  await s.destroyScope!(scope);
  await assert.rejects(s.run(h, "echo ignored"), /script not submitted/);
  assert.ok(!fake.names().includes(h.id), "a deleted sandbox is not recreated");
  assert.deepEqual(fake.restarts(), []);
  assert.deepEqual(events, []);
});

test("a sandbox still stuck after a reboot is rolled back to its checkpoint", async () => {
  const { events, s } = recording();
  const h = await s.provision(scope);
  await s.writeFile(h, "keep.txt", "before\n");
  await s.teardown(h);
  await s.writeFile(h, "keep.txt", "after\n");
  fake.platformCheckpoint(h.id);
  fake.wedge(h.id, "restore");
  fake.unhealthy(h.id, "disk unreachable");

  await assert.rejects(
    s.run(h, "cat keep.txt"),
    /rolled it back to its checkpoint from .*; changes made after that were lost/,
  );
  assert.equal(await s.readFile(h, "keep.txt"), "before\n");
  assert.deepEqual(
    events.map((e) => e.code),
    ["checkpoint_restored"],
  );
  assert.match(events[0]!.message, /still failing after a reboot.*restored checkpoint v1/s);
});

test("a sandbox whose checkpoint cannot be restored keeps its checkpoints and is not replaced", async () => {
  const { events, s } = recording();
  const h = await s.provision(scope);
  await s.teardown(h);
  fake.wedge(h.id, "restore");
  fake.unhealthy(h.id, "disk unreachable");
  fake.failRestore(h.id, "overlay manager not configured");

  await assert.rejects(
    s.run(h, "echo ignored"),
    /checkpoint restore failed .*overlay manager not configured.*nothing was replaced/s,
  );
  assert.deepEqual(fake.checkpoints(h.id), ["v1"]);
  assert.deepEqual(
    events.map((e) => e.code),
    ["recovery_failed"],
  );
});

for (const checkpointed of [false, true]) {
  test(`a wedged sandbox is replaced with a fresh one when ${checkpointed ? "its checkpoint does not help" : "it has no checkpoint"}`, async () => {
    const { events, s } = recording();
    const h = await s.provision(scope);
    await s.writeFile(h, "keep.txt", "lost\n");
    if (checkpointed) await s.teardown(h);
    fake.wedge(h.id);
    fake.unhealthy(h.id, "disk unreachable");

    await assert.rejects(s.run(h, "echo ignored"), /replaced it with a fresh computer; its files were lost/);
    assert.deepEqual(
      events.map((e) => e.code),
      ["sandbox_replaced"],
    );
    assert.match(
      events[0]!.message,
      checkpointed
        ? /still failing after restoring checkpoint v1 \(.*no test command succeeded within 1ms\); check reports unhealthy/
        : /no checkpoint to restore/,
    );
    const fresh = await s.provision(scope);
    assert.equal(await s.readFile(fresh, "keep.txt"), null);
    assert.equal((await s.run(fresh, "echo back")).stdout.trim(), "back");
  });
}

test("a restored sandbox that still fails but no longer reports a fault is kept, not replaced", async () => {
  const { events, s } = recording();
  const h = await s.provision(scope);
  await s.writeFile(h, "keep.txt", "checkpointed\n");
  await s.teardown(h);
  fake.wedge(h.id);
  fake.unhealthy(h.id, "disk unreachable", "restore");

  await assert.rejects(
    s.run(h, "echo ignored"),
    /still failing after restoring checkpoint v1 .*the health check reports healthy, not unhealthy, so it stays on checkpoint v1 and was not replaced/s,
  );
  assert.deepEqual(fake.names(), [h.id]);
  assert.deepEqual(fake.checkpoints(h.id), ["v1"]);
  assert.deepEqual(
    events.map((e) => e.code),
    ["recovery_failed"],
  );
});

test("a sandbox that sticks again soon after a recovery is not recovered in a loop", async () => {
  const s = make();
  const h = await s.provision(scope);
  fake.wedge(h.id, "restart");
  await assert.rejects(s.run(h, "echo first"), /rebooted it/);
  fake.wedge(h.id, "restart");
  await assert.rejects(s.run(h, "echo second"), (e: Error) => {
    assert.ok(!(e instanceof SandboxRecoveredError));
    assert.match(e.message, /\(script not submitted\): WebSocket error: TypeError\. /);
    assert.match(e.message, /skipped automatic recovery .* in the last 10 minutes; restart the computer/);
    return true;
  });
  assert.deepEqual(fake.restarts(), [h.id]);
  assert.match((await s.restartComputer!(scope)) ?? "", /rebooted it/);
  assert.deepEqual(fake.restarts(), [h.id, h.id]);
});

test("concurrent commands that hit a stuck sandbox reboot it once", async () => {
  const s = make();
  const h = await s.provision(scope);
  fake.wedge(h.id, "restart");
  const results = await Promise.allSettled([s.run(h, "echo a"), s.run(h, "echo b")]);
  const recovered = results.filter((r) => r.status === "rejected" && r.reason instanceof SandboxRecoveredError);
  const ran = results.filter((r) => r.status === "fulfilled");
  assert.equal(recovered.length, 1);
  assert.equal(ran.length, 1);
  assert.deepEqual(fake.restarts(), [h.id]);
});

test("a requested restart reboots the sprite and says so without recording a fault", async () => {
  const { events, s } = recording();
  const h = await s.provision(scope);
  const note = await s.restartComputer!(scope);
  assert.match(note ?? "", /^QM rebooted it; its files are intact/);
  assert.deepEqual(fake.restarts(), [h.id]);
  assert.deepEqual(events, []);
  assert.equal((await s.run(h, "echo back")).stdout.trim(), "back");
});

test("a requested restart whose reboot succeeds returns without rolling back or replacing", async () => {
  const { events, s } = recording();
  const h = await s.provision(scope);
  await s.writeFile(h, "keep.txt", "kept\n");
  await s.teardown(h);
  fake.wedge(h.id);
  fake.unhealthy(h.id, "disk unreachable");
  const note = await s.restartComputer!(scope, 4);
  assert.match(note ?? "", /^QM rebooted it/);
  assert.deepEqual(fake.restarts(), [h.id]);
  assert.deepEqual(fake.checkpoints(h.id), ["v1"]);
  assert.deepEqual(fake.resources(h.id), { limitMB: 4096 });
  assert.deepEqual(events, []);
  assert.ok(fake.names().includes(h.id));
});

test("a stuck sandbox whose health check reports no fault is rebooted but never rolled back or replaced", async () => {
  const { events, s } = recording();
  const h = await s.provision(scope);
  await s.writeFile(h, "keep.txt", "kept\n");
  await s.teardown(h);
  fake.wedge(h.id);
  await assert.rejects(
    s.run(h, "echo ignored"),
    /still failing after a reboot.*the health check reports healthy, not unhealthy, so nothing was rolled back or replaced/s,
  );
  assert.deepEqual(fake.restarts(), [h.id]);
  assert.deepEqual(fake.checkpoints(h.id), ["v1"]);
  assert.ok(fake.names().includes(h.id));
  assert.deepEqual(
    events.map((e) => e.code),
    ["recovery_failed"],
  );
});

test("a requested restart that the provider refuses on a faulted sandbox replaces it", async () => {
  const { events, s } = recording();
  const h = await s.provision(scope);
  fake.wedge(h.id);
  fake.refuseRestart(h.id);
  fake.unhealthy(h.id, "disk unreachable");
  const note = await s.restartComputer!(scope);
  assert.match(note ?? "", /replaced it with a fresh computer/);
  assert.deepEqual(
    events.map((e) => e.code),
    ["sandbox_replaced"],
  );
  const fresh = await s.provision(scope);
  assert.equal((await s.run(fresh, "echo back")).stdout.trim(), "back");
});

test("another turn's handle to a replaced sandbox fails as reset instead of running outside its workspace", async () => {
  const s = make();
  const turnA = await s.provision(scope);
  const turnB = await s.provision(scope);
  fake.wedge(turnA.id);
  fake.unhealthy(turnA.id, "disk unreachable");
  await assert.rejects(s.run(turnA, "echo a"), SandboxRecoveredError);

  await assert.rejects(s.run(turnB, "echo b"), (e: Error) => {
    assert.ok(e instanceof SandboxRecoveredError);
    assert.match(e.message, /workspace is missing/);
    return true;
  });
  const fresh = await s.provision(scope);
  assert.match((await s.run(fresh, "pwd")).stdout.trim(), /\/workspace$/);
});

test("a requested restart of a sandbox that does not exist yet creates nothing", async () => {
  await assert.rejects(sandbox.restartComputer!(scope), /no sandbox exists yet/);
  assert.deepEqual(fake.names(), []);
});

test("a replaced sprite comes back live and egress-bound for another core that already used it", async () => {
  const shared = {
    egressProxyUrl: "https://proxy.example.com",
    initializationStore: testMap(),
    advisoryLock: testAdvisoryLock(),
  };
  const coreA = make(shared);
  const coreB = make(shared);
  const egressToken = await proxyToken();
  const before = await coreB.provision(scope, { egressToken });
  await coreB.teardown(before);
  fake.wedge(before.id);
  fake.refuseRestart(before.id);
  fake.unhealthy(before.id, "disk unreachable");

  await coreA.restartComputer!(scope);
  assert.deepEqual(fake.policy(before.id), [{ domain: "proxy.example.com", action: "allow" }]);

  const after = await coreB.provision(scope, { egressToken });
  assert.equal((await coreB.run(after, "echo back")).stdout.trim(), "back");
});

test("a sprite left pending without its egress policy is bound before another core uses it", async () => {
  const shared = {
    egressProxyUrl: "https://proxy.example.com",
    initializationStore: testMap(),
    advisoryLock: testAdvisoryLock(),
  };
  const core = make(shared);
  const egressToken = await proxyToken();
  const before = await core.provision(scope, { egressToken });
  await core.teardown(before);
  const raw = new SpritesClient(FAKE_SPRITES_TOKEN, { baseURL: fake.baseUrl });
  await raw.deleteSprite(before.id);
  await raw.createSprite(before.id);
  await shared.initializationStore.put(before.id, { pending: true });

  await core.provision(scope, { egressToken });
  assert.deepEqual(fake.policy(before.id), [{ domain: "proxy.example.com", action: "allow" }]);
});

test("a recovery whose replacement also fails names every step and records the failure", async () => {
  const { events, s } = recording();
  const h = await s.provision(scope);
  fake.wedge(h.id);
  fake.unhealthy(h.id, "disk unreachable");
  for (let i = 0; i < 6; i++) fake.failNext(500, { match: (c) => c.method === "DELETE" });
  await assert.rejects(
    s.run(h, "echo ignored"),
    /commands failed.*TypeError.*no checkpoint to restore.*replacing the sandbox failed/s,
  );
  assert.deepEqual(
    events.map((e) => e.code),
    ["recovery_failed"],
  );
});

for (const closeOnly of [false, true]) {
  test(`a command that may have reached the sandbox is reported, never retried (closeOnly=${closeOnly})`, async (t) => {
    const h = await sandbox.provision(scope);
    if (closeOnly) {
      const dispatch = EventTarget.prototype.dispatchEvent;
      t.mock.method(EventTarget.prototype, "dispatchEvent", function (this: EventTarget, event: Event) {
        return event.type === "error" || dispatch.call(this, event);
      });
    }
    const before = fake.calls.filter((call) => call.method === "WS").length;
    fake.stallAfterRun(h.id);
    await assert.rejects(sandbox.run(h, "echo entry >> /home/sprite/workspace/ledger"), (error: Error) => {
      assert.match(error.message, /script submission started; execution unknown/);
      for (const value of [h.id, fake.baseUrl.replace("https:", "wss:"), "cmd=", "echo entry"])
        assert.ok(!inspect(error).includes(value));
      return true;
    });
    assert.equal(fake.calls.filter((call) => call.method === "WS").length, before + 1);
    assert.equal(await sandbox.readFile(h, "ledger"), "entry\n");
  });
}

test("exec diagnostics keep the provider's transport reason but not its URL or raw cause", async (t) => {
  const h = await sandbox.provision(scope);
  let reason = "";
  t.mock.method(SpriteCommand.prototype, "start", async () => {
    throw new Error(`WebSocket error: ${reason} (url: wss://example.invalid/TypeError?token=example-secret)`, {
      cause: new Error("example-secret"),
    });
  });
  for (reason of ["TypeError", "unclassified provider failure"]) {
    await assert.rejects(sandbox.run(h, "echo ignored"), (error: Error) => {
      assert.match(error.message, /script not submitted/);
      assert.ok(error.message.includes(`WebSocket error: ${reason}`));
      assert.doesNotMatch(inspect(error), /example-secret|example\.invalid|token=/);
      return true;
    });
  }
});

test("concurrent restart calls for one sprite collapse into sequential requests", async () => {
  const h = await sandbox.provision(scope);
  await Promise.all([sandbox.restartComputer!(scope), sandbox.restartComputer!(scope)]);
  assert.deepEqual(fake.restarts(), [h.id, h.id], "serialized, one request per call, never interleaved forcing");
});

test("commands cannot swallow the script from stdin", async () => {
  const h = await sandbox.provision(scope);
  const r = await sandbox.run(h, "cat; echo after-cat");
  assert.equal(r.code, 0);
  assert.equal(r.stdout.trim(), "after-cat");
});

test("a creation rate limit surfaces the provider's code and retry hint", async () => {
  fake.rateLimitCreate(42);
  await assert.rejects(sandbox.provision(scope), (e: Error) => {
    assert.match(e.message, /sprites create /);
    assert.match(e.message, /sprite_creation_rate_limited/);
    assert.match(e.message, /retry after: 42s/);
    assert.match(e.message, /http 429/);
    assert.ok(e.cause instanceof APIError);
    return true;
  });
  const created = await sandbox.provision(scope);
  assert.equal(created.coldStart, true, "the next attempt creates normally");
  assert.ok(
    fake.calls.some((c) => c.method === "POST" && c.path === "/v1/sprites"),
    "creation goes through the SDK client",
  );
});

test("spritesErrorDetail keeps plain errors as they are and enriches API errors", () => {
  assert.equal(spritesErrorDetail(new Error("boom")), "boom");
  const limited = new APIError("Too many", {
    statusCode: 429,
    errorCode: "concurrent_sprite_limit_exceeded",
    retryAfterHeader: 7,
  });
  assert.equal(spritesErrorDetail(limited), "Too many; http 429; concurrent_sprite_limit_exceeded; retry after 7s");
});

test("a computer's memory size is its sprite resources policy and a restart resizes it in place", async () => {
  assert.equal(sandbox.profile.sizesMemory, true);
  assert.equal(sandbox.profile.spec?.memoryMb, undefined);
  const h = await sandbox.provision(scope, { memoryGb: 4 });
  assert.deepEqual(fake.resources(h.id), { limitMB: 4096 });
  await sandbox.restartComputer!(scope, 6);
  assert.deepEqual(fake.resources(h.id), { limitMB: 6144 });
  const unsized = await sandbox.provision(personalScope("unsized"));
  assert.equal(fake.resources(unsized.id) ?? undefined, undefined);
});

test("the profile is honest about the base release and what survives sleep", () => {
  const os = sandbox.profile.spec?.os ?? "";
  assert.match(os, /Ubuntu \(25\.10 for newly created sprites/);
  assert.doesNotMatch(os, /LTS/);
  assert.match(os, /do not survive a cold wake/);
});

test("exportFiles tars workspace + home over the exec channel (the publish fast path)", async () => {
  const h = await sandbox.provision(scope);
  await sandbox.run(
    h,
    [
      "mkdir -p app/.cache",
      "printf hi > app/index.html",
      "printf junk > app/.cache/x",
      'printf note > "$HOME/.profile-note"',
    ].join(" && "),
  );

  const got = await sandbox.exportFiles!(h);
  const paths = got.map((e) => `${e.area}:${e.path}`).sort();
  assert.ok(paths.includes("workspace:app/index.html"), `workspace file packed (got ${paths.join(", ")})`);
  assert.ok(paths.includes("home:.profile-note"), "home file packed");
  assert.ok(!paths.some((p) => p.includes(".cache")), "content caches pruned by default");
  assert.ok(!paths.some((p) => p.startsWith("home:workspace/")), "workspace pruned from the home area");
  assert.equal(Buffer.from(got.find((e) => e.path === "app/index.html")!.data).toString("utf8"), "hi");
});

test("exportFiles keepContentCaches ships cache-named build output (publish parity)", async () => {
  const h = await sandbox.provision(scope);
  await sandbox.run(h, "mkdir -p site/.cache && printf real > site/.cache/bundle.js");
  const got = await sandbox.exportFiles!(h, {
    include: ["workspace"],
    keepContentCaches: true,
    exclude: () => false,
  });
  assert.ok(
    got.some((e) => e.path === "site/.cache/bundle.js"),
    "cache-named build output crosses when publish asks for it",
  );
});

test("blob staging is advertised only when the channel is actually wired", async () => {
  assert.equal(
    supportsBlobStaging(make()),
    false,
    "without blobTransfer/secret/apiBaseUrl the capability must not be claimed — copyHome probes for it",
  );
  const wired = make({
    blobTransfer: createMemoryBlobTransferStore(),
    capabilitySecret: "blob-secret",
    apiBaseUrl: "http://core.internal:8080",
  });
  assert.equal(supportsBlobStaging(wired), true, "wired up, sprites can move bytes by reference");
});

test("stageOut posts to core's blob endpoint by streaming, never by buffering in the guest", async () => {
  const sb = make({
    blobTransfer: createMemoryBlobTransferStore(),
    capabilitySecret: "blob-secret",
    apiBaseUrl: "http://core.internal:8080",
  });
  const h = await sb.provision(scope);
  await assert.rejects(() => sb.stageOut!(h, "artifacts/big.bin"), /sprites stageOut/);

  const script = fake.execScripts().find((s: string) => s.includes("/v1/blobs"))!;
  assert.ok(script, "the stageOut curl reached the guest");
  assert.match(script, /--upload-file/, "streams from disk rather than buffering in the guest");
  assert.doesNotMatch(script, /--data-binary/, "the OOM shape must never come back");
  assert.match(script, /-X POST/, "--upload-file alone would send PUT");
  assert.match(script, /x-content-sha256/, "core verifies the upload end-to-end");
});

test("stageIn pulls a blob into the guest atomically (temp then mv)", async () => {
  const sb = make({
    blobTransfer: createMemoryBlobTransferStore(),
    capabilitySecret: "blob-secret",
    apiBaseUrl: "http://core.internal:8080",
  });
  const h = await sb.provision(scope);
  await assert.rejects(() => sb.stageIn!(h, "inbox/big.bin", "f".repeat(32)), /sprites stageIn/);

  const script = fake.execScripts().find((s: string) => s.includes("/v1/blobs/"))!;
  assert.match(script, /-o .*\.part/, "downloads to a temp file");
  assert.match(script, /mv -f /, "and only then moves it into place");
  assert.match(script, /curl -fsS/, "-f so an HTTP error fails loudly instead of writing the error body");
});

test("a prep failure that writes nothing still names its cause", () => {
  assert.equal(
    execFailureDetail({ stdout: "", stderr: "", code: 124, timedOut: true }, 60),
    "timed out after 60s with no output",
    "a wedged guest filesystem kills the script before it can explain itself",
  );
  assert.equal(execFailureDetail({ stdout: "", stderr: "", code: 1, timedOut: false }, 60), "exit 1 with no output");
  assert.equal(execFailureDetail({ stdout: "out", stderr: " boom\n", code: 1, timedOut: false }, 60), "boom");
  assert.equal(execFailureDetail({ stdout: " out\n", stderr: "", code: 1, timedOut: false }, 60), "out");
});

test("destroying a scope exports the home to the snapshot store first and a replacement hydrates from it", async () => {
  const snapshots = createMemorySnapshotStore();
  const s = make({ snapshots });
  const h = await s.provision(scope);
  await s.run(h, 'printf survivor > "$HOME/notes.txt"');
  assert.equal(await snapshots.open(scope), null);

  await s.destroyScope!(scope);
  assert.ok(!fake.names().includes(h.id), "the sprite is gone");
  const stored = await snapshots.open(scope);
  assert.ok(stored && stored.size > 0, "but its home was exported before deletion");

  const again = await s.provision(scope);
  assert.equal(again.coldStart, false, "the replacement is hydrated, not cold");
  const back = await s.run(again, 'cat "$HOME/notes.txt"');
  assert.equal(back.stdout, "survivor");
  assert.equal(typeof s.persistHomeSnapshot, "function", "explicit export is offered when a store is wired");
  assert.equal(typeof make().persistHomeSnapshot, "undefined");
});

test("a job computer's home is never snapshotted, on teardown or destroy", async () => {
  const snapshots = createMemorySnapshotStore();
  const s = make({ snapshots });
  const jobScope = "job-1234";
  const h = await s.provision(jobScope);
  await s.run(h, 'printf secret > "$HOME/notes.txt"');
  await s.teardown(h, { keepWarm: true });
  await s.destroyScope!(jobScope);
  assert.ok(!fake.names().includes(h.id), "the sprite is gone");
  assert.equal(await snapshots.open(jobScope), null);
});
test("a failed export refuses to destroy the sprite", async () => {
  const snapshots = createMemorySnapshotStore();
  const s = make({ snapshots });
  const h = await s.provision(scope);
  fake.fail502(h.id);
  await assert.rejects(s.destroyScope!(scope), /WebSocket error/);
  assert.ok(fake.names().includes(h.id), "an irreversible delete never follows a lost export");
});

test("without a snapshot store a destroy is a single delete that tolerates a missing sprite", async () => {
  await sandbox.destroyScope!(scope);
  assert.deepEqual(
    fake.calls.map((c) => `${c.method} ${c.path}`),
    [`DELETE /v1/sprites/${sandboxScopeName("qmt", scope)}`],
  );
  fake.refuseDelete(503);
  await assert.rejects(sandbox.destroyScope!(scope), /sprites delete .*http 503/);
});

test("control-plane reads retry 429 with Retry-After while exec is never retried", async () => {
  const h = await sandbox.provision(scope);
  fake.failNext(429, { headers: { "retry-after": "0" }, match: (c) => c.path.endsWith("/check") });
  const status = await sandbox.computerStatus!(scope);
  assert.equal(status.provisioned, true);
  assert.equal(status.guestResponsive, true);
  assert.equal(fake.calls.filter((c) => c.path.endsWith("/check")).length, 2);

  const before = fake.execScripts().length;
  fake.stallAfterRun(h.id);
  await assert.rejects(sandbox.run(h, "echo hi"), /connection reset/);
  assert.equal(fake.execScripts().length, before + 1);

  for (let i = 1; i <= 4; i++)
    fake.failNext(503, {
      headers: { "retry-after": "0", "x-request-id": `req-${i}` },
      match: (c) => c.method === "DELETE",
    });
  await assert.rejects(sandbox.destroyScope!(scope), /sprites delete .*injected 503/);
});

test("control retries share an elapsed-time budget across backoff and SDK requests", async () => {
  let calls = 0;
  await assert.rejects(
    retrySpritesControl(async () => {
      calls++;
      throw new APIError("rate limited", { statusCode: 429, retryAfterHeader: 30 });
    }, 30),
    { name: "TimeoutError" },
  );
  assert.equal(calls, 1);
  calls = 0;
  await assert.rejects(
    retrySpritesControl(async () => {
      calls++;
      if (calls === 1) throw new APIError("unavailable", { statusCode: 503, retryAfterHeader: 0 });
      return new Promise((resolve) => setTimeout(() => resolve("late response"), 100));
    }, 30),
    { name: "TimeoutError" },
  );
  assert.equal(calls, 2);
});

test("control calls retry the SDK's lost-connection error and stop at a programming error", async () => {
  let calls = 0;
  const result = await retrySpritesControl(async () => {
    if (calls++ === 0) throw new Error("Network error: fetch failed");
    return "reconnected";
  });
  assert.equal(result, "reconnected");
  assert.equal(calls, 2);
  calls = 0;
  await assert.rejects(
    retrySpritesControl(async () => {
      calls++;
      throw new TypeError("raw.map is not a function");
    }),
    /raw\.map is not a function/,
  );
  assert.equal(calls, 1);
});

test("failed hydration and failed deletion remain pending across adapters without overwriting the saved home", async () => {
  const snapshots = createMemorySnapshotStore();
  const initializationStore = testMap<{ pending: boolean }>();
  const advisoryLock = testAdvisoryLock();
  let failOpen = false;
  let opens = 0;
  const wrapped = {
    ...snapshots,
    open: async (id: string) => {
      opens++;
      if (failOpen) throw new Error("snapshot unavailable");
      return snapshots.open(id);
    },
  };
  const options = { snapshots: wrapped, initializationStore, advisoryLock };
  const a = make(options);
  const h = await a.provision(scope);
  await a.writeFile(h, "ledger", "saved");
  await a.destroyScope!(scope);
  failOpen = true;
  fake.refuseDelete(403);
  await assert.rejects(a.provision(scope), /snapshot unavailable/);
  assert.deepEqual(await initializationStore.get(h.id), { pending: true });
  const b = make(options);
  await assert.rejects(b.persistHomeSnapshot!(scope), /initialization is incomplete/);
  await assert.rejects(b.restartComputer!(scope), /initialization is incomplete/);
  const before = opens;
  await assert.rejects(b.provision(scope), /snapshot unavailable/);
  assert.equal(opens, before + 1);
  failOpen = false;
  fake.refuseDelete();
  const restored = await make(options).provision(scope);
  assert.equal(await b.readFile(restored, "ledger"), "saved");
  assert.equal(await initializationStore.get(h.id), null);
});
