import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { createTurnStream } from "../src/runs/turn-stream.ts";
import { createSurfaceCoreClient, type SurfaceCoreClientDeps } from "../src/surfaces/surface-core-client.ts";
import { createRunWaiter } from "../src/surfaces/run-wait.ts";
import { withTenant } from "../src/tenants/context.ts";

const watchSession = () => ({
  changed: (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)),
  close() {},
});

test("waitRun reports each new reply snapshot once while the run streams, then returns the result", async () => {
  const stream = createTurnStream();
  stream.begin("r1");
  let polls = 0;
  const core = createSurfaceCoreClient("discord", {
    runs: {
      watchSession,
      get: async () => {
        polls++;
        if (polls === 1) stream.publish("r1", "Hel");
        if (polls === 3) stream.publish("r1", "lo");
        return { id: "r1", status: polls < 5 ? "running" : "done", attempts: 1 };
      },
    },
    turnStream: stream,
    app: { getRun: async () => ({ result: { status: "ok", reply: "Hello" } }) },
  } as unknown as SurfaceCoreClientDeps);
  const seen: string[] = [];
  const result = await core.waitRun("r1", { onSnapshot: (text) => seen.push(text) });
  assert.deepEqual(seen, ["Hel", "Hello"]);
  assert.deepEqual(result, { status: "ok", reply: "Hello" });
  stream.end("r1");
});

test("failing a delivery whose target is gone leaves an operator-visible error naming it", async () => {
  const recorded: Array<{ code: string; scopeLabel?: string; message: string }> = [];
  const failed: Array<[string, string]> = [];
  const core = createSurfaceCoreClient("discord", {
    app: {
      failDelivery: async (id: string, reason: string) => {
        failed.push([id, reason]);
        return { id, destination: { type: "discord", target: "deleted-channel" } };
      },
    },
    errors: { record: (_tenant: unknown, event: (typeof recorded)[number]) => void recorded.push(event) },
  } as unknown as SurfaceCoreClientDeps);
  await withTenant("00000000-0000-4000-8000-000000000001", () => core.failDelivery("d1", "discord error 10003"));
  assert.deepEqual(failed, [["d1", "discord error 10003"]]);
  assert.equal(recorded[0]?.code, "delivery_failed");
  assert.equal(recorded[0]?.scopeLabel, "discord:deliveries");
  assert.ok(recorded[0]?.message.includes("d1") && recorded[0].message.includes("discord error 10003"));
});

test("waitRun reports each new tool call once with its raw arguments", async () => {
  let polls = 0;
  const items = [
    {
      seq: 3,
      kind: "ToolCall",
      tool: "bash",
      callId: "c1",
      body: { command: "ls -la", retrySafe: true, rerun: { tool: "bash", input: { command: "ls -la" } } },
    },
    { seq: 4, kind: "ToolResult", tool: "bash", callId: "c1", body: { result: "ok" } },
    { seq: 5, kind: "ToolCall", tool: "read", callId: "c2", body: { path: "README.md" } },
  ];
  const core = createSurfaceCoreClient("discord", {
    runs: {
      watchSession,
      get: async () => {
        polls++;
        return { id: "r1", status: polls < 4 ? "running" : "done", attempts: 1 };
      },
    },
    turnStream: createTurnStream(),
    app: {
      getRun: async () => ({ result: { status: "ok", reply: "Done" } }),
      getRunToolItems: async (_runId: string, _viewer: string | undefined, afterSeq?: number) =>
        items.slice(0, polls === 1 ? 1 : 3).filter((e) => e.seq > (afterSeq ?? -1)),
    },
  } as unknown as SurfaceCoreClientDeps);
  const seen: unknown[] = [];
  await core.waitRun("r1", { onToolCalls: (calls) => seen.push(calls) });
  assert.deepEqual(seen, [
    [{ tool: "bash", args: { command: "ls -la" } }],
    [{ tool: "read", args: { path: "README.md" } }],
  ]);
});

test("waitRun signals once when a pending run starts running", async () => {
  const statuses = ["pending", "pending", "running", "running", "done"];
  let polls = 0;
  const core = createSurfaceCoreClient("discord", {
    runs: {
      watchSession,
      get: async () => ({ id: "r1", status: statuses[Math.min(polls++, statuses.length - 1)], attempts: 1 }),
      activeForThread: async () => null,
    },
    turnStream: createTurnStream(),
    app: {
      getRun: async () => ({ result: { status: "ok", reply: "Done" } }),
      getRunToolItems: async () => [],
    },
  } as unknown as SurfaceCoreClientDeps);
  const seen: string[] = [];
  await core.waitRun("r1", { onRunning: () => seen.push(`running after ${polls} polls`) });
  assert.deepEqual(seen, ["running after 3 polls"]);
});

function queuedBehind(ahead: () => { status: string; leaseExpiresAt: number } | null) {
  let status = "pending";
  const core = createSurfaceCoreClient("discord", {
    runs: {
      watchSession,
      get: async () => ({ id: "r1", sessionId: "t1", status, attempts: 0 }),
      activeForThread: async () => {
        const run = ahead();
        return run
          ? { id: "r0", sessionId: "t1", attempts: 1, ...run }
          : { id: "r1", sessionId: "t1", status, attempts: 0 };
      },
    },
    turnStream: createTurnStream(),
    app: {
      getRun: async () => ({ result: { status: "ok", reply: "Done" } }),
      getRunToolItems: async () => [],
    },
  } as unknown as SurfaceCoreClientDeps);
  return { core, finish: () => (status = "done") };
}

async function followFor(t: TestContext, seconds: number, waiting: Promise<unknown>): Promise<unknown> {
  const flush = () => new Promise((resolve) => setImmediate(resolve));
  let failure: unknown;
  waiting.catch((error: unknown) => (failure = error));
  for (let second = 0; second < seconds && failure === undefined; second++) {
    await flush();
    t.mock.timers.tick(1_000);
  }
  await flush();
  return failure;
}

test("waitRun keeps following a queued run while the run ahead of it keeps working", async (t) => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"] });
  const { core, finish } = queuedBehind(() => ({ status: "running", leaseExpiresAt: Date.now() + 30_000 }));
  const waiting = core.waitRun("r1");
  assert.equal(await followFor(t, 400, waiting), undefined);
  finish();
  t.mock.timers.tick(1_000);
  assert.deepEqual(await waiting, { status: "ok", reply: "Done" });
});

test("waitRun still gives up on a queued run that nothing ahead of it is moving", async (t) => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"] });
  const { core } = queuedBehind(() => null);
  const failure = await followFor(t, 400, core.waitRun("r1"));
  assert.equal((failure as { code?: string } | undefined)?.code, "run_stalled");
});

test("waitRun rides out a failed lookup of the run ahead of a queued run", async (t) => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"] });
  let lookups = 0;
  const { core, finish } = queuedBehind(() => {
    if (++lookups === 2) throw new Error("connection reset");
    return { status: "running", leaseExpiresAt: Date.now() + 30_000 };
  });
  const waiting = core.waitRun("r1");
  assert.equal(await followFor(t, 10, waiting), undefined);
  finish();
  t.mock.timers.tick(1_000);
  assert.deepEqual(await waiting, { status: "ok", reply: "Done" });
});

test("a waiter not given the run ahead still hands off a queued run after the stall budget, whatever else the thread runs", async (t) => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"] });
  let lookupsAhead = 0;
  const waitRun = createRunWaiter({
    runs: {
      watchSession,
      get: async () => ({ id: "r1", sessionId: "t1", status: "pending", attempts: 0 }),
      activeForThread: async () => (
        lookupsAhead++,
        { id: "r0", sessionId: "t1", status: "running", attempts: 1, leaseExpiresAt: Date.now() + 30_000 }
      ),
    } as never,
    turnStream: createTurnStream(),
    getRun: async () => null,
  });
  const failure = await followFor(t, 400, waitRun("r1"));
  assert.equal((failure as { code?: string } | undefined)?.code, "run_stalled");
  assert.equal(lookupsAhead, 0);
});

test("failing an approval card's delivery says the approval never reached its requester", async () => {
  const recorded: Array<{ message: string }> = [];
  const core = createSurfaceCoreClient("discord", {
    app: {
      failDelivery: async (id: string) => ({
        id,
        destination: { type: "principal", target: "alice@example.com", commandApprovalId: "req1" },
      }),
    },
    errors: { record: (_tenant: unknown, event: (typeof recorded)[number]) => void recorded.push(event) },
  } as unknown as SurfaceCoreClientDeps);
  await withTenant("00000000-0000-4000-8000-000000000001", () => core.failDelivery("d1", "discord error 50007"));
  assert.match(recorded[0]!.message, /approval req1 never reached its requester/);
});
