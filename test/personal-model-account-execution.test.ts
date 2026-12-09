import "./support/auto-fake-sprites.ts";
import assert from "node:assert/strict";
import { mock, test } from "node:test";
import * as agentRun from "../src/agent/agent-run.ts";
import * as mockAgent from "./support/mock-agent.ts";
import type { AgentTurnInput } from "../src/agent/agent.ts";
import { resolveModel } from "../src/model/pi-models.ts";
import { testConfig } from "./support/test-config.ts";
import { runNowSettled } from "./support/settle.ts";
import { testCapability } from "./support/session-syscalls.ts";
import { personalScope, scopeActor, scopeId } from "../src/types.ts";

const turns: AgentTurnInput[] = [];
let piOptions: Parameters<typeof agentRun.createAgent>[0];
function observedCreateAgent(opts: Parameters<typeof agentRun.createAgent>[0]) {
  piOptions = opts;
  return observedAgent();
}
function observedAgent() {
  const agent = mockAgent.createMockAgent();
  const runTurn = agent.runTurn;
  agent.runTurn = async (turn) => {
    turns.push(turn);
    return runTurn(turn);
  };
  return agent;
}

mock.module("../src/agent/agent-run.ts", {
  namedExports: { ...agentRun, createAgent: observedCreateAgent },
});
const { buildApp } = await import("../src/wiring.ts");

for (const provider of ["anthropic", "openai"] as const) {
  test(`queued personal ${provider} turns use only that provider's credentials after switching to company`, async () => {
    turns.length = 0;
    const built = buildApp(testConfig({ anthropicApiKey: "company-anthropic", openaiApiKey: "company-openai" }));
    await built.userModelCredentials.setApiKey("U1", provider, `personal-${provider}`);
    await built.config.setPersonalModelAuth("U1", true);
    const submitted = await built.app.turn({
      surface: "slack",
      actor: { externalId: "U1" },
      conversation: { kind: "dm", threadRef: `execute-personal-${provider}` },
      text: "hello",
      origin: { kind: "human" },
      async: true,
    });
    await built.config.setPersonalModelAuth("U1", false);
    built.runtime.start();
    try {
      const finished = await built.runs.waitFor(submitted.runId!, 5_000);
      assert.equal(finished.status, "done", JSON.stringify(finished.result));
      assert.equal(turns.length, 1);
      assert.deepEqual(turns[0]!.providerKeys, { [provider]: `personal-${provider}` });
      assert.equal(resolveModel(turns[0]!.runtime!.modelId!)?.provider, provider);
    } finally {
      await built.runtime.stop();
    }
  });
}

test("disconnecting a queued personal account fails without invoking any main agent or company access", async () => {
  turns.length = 0;
  const built = buildApp(testConfig({ anthropicApiKey: "company-anthropic", openaiApiKey: "company-openai" }));
  await built.userModelCredentials.setApiKey("U1", "openai", "personal-openai");
  await built.config.setPersonalModelAuth("U1", true);
  const submitted = await built.app.turn({
    surface: "slack",
    actor: { externalId: "U1" },
    conversation: { kind: "dm", threadRef: "execute-disconnected-personal" },
    text: "hello",
    origin: { kind: "human" },
    async: true,
  });
  await built.userModelCredentials.delete("U1", "openai");
  await built.config.setPersonalModelAuth("U1", false);
  built.runtime.start();
  try {
    const finished = await built.runs.waitFor(submitted.runId!, 5_000);
    assert.equal(finished.status, "failed");
    assert.match(JSON.stringify(finished), /personal AI account is unavailable/);
    assert.equal(turns.length, 0);
  } finally {
    await built.runtime.stop();
  }
});

for (const connected of [true, false]) {
  test(`a person's cron fire ${connected ? "runs on the owner's personal account" : "fails closed without the owner's connection"}`, async () => {
    turns.length = 0;
    const built = buildApp(testConfig({ anthropicApiKey: "company-anthropic", openaiApiKey: "company-openai" }));
    if (connected) await built.userModelCredentials.setApiKey("U1", "openai", "personal-openai");
    await built.config.setPersonalModelAuth("U1", true);
    const submitted = await built.app.turn({
      surface: "cron",
      actor: { externalId: "U1" },
      conversation: { kind: "dm", threadRef: `cron:owner-auth-${connected}:fire` },
      text: "daily report",
      origin: { kind: "automation", fire: true },
      async: true,
    });
    built.runtime.start();
    try {
      const finished = await built.runs.waitFor(submitted.runId!, 5_000);
      if (connected) {
        assert.equal(finished.status, "done", JSON.stringify(finished.result));
        assert.deepEqual(turns[0]?.providerKeys, { openai: "personal-openai" });
      } else {
        assert.equal(finished.status, "failed");
        assert.match(JSON.stringify(finished), /automated task needs its owner/);
        assert.equal(turns.length, 0);
      }
    } finally {
      await built.runtime.stop();
    }
  });
}

test("a person's cron and monitor fires run on their personal account while their webhook and keychain resumes stay on company access", async () => {
  turns.length = 0;
  const built = buildApp(testConfig({ openaiApiKey: "company-openai" }));
  await built.userModelCredentials.setApiKey("U1", "openai", "personal-openai");
  await built.config.setPersonalModelAuth("U1", true);
  const surfaces = ["cron", "monitor", "webhook", "keychain-ask", "connection"] as const;
  const fired = [];
  for (const surface of surfaces)
    fired.push(
      await built.app.turn({
        surface,
        actor: { externalId: "U1" },
        conversation: { kind: "dm", threadRef: `${surface}:owner-account:fire` },
        text: "report",
        origin: { kind: "automation", fire: true },
        async: true,
      }),
    );
  built.runtime.start();
  try {
    const accounts: Record<string, unknown> = {};
    for (const [i, submitted] of fired.entries()) {
      const finished = await built.runs.waitFor(submitted.runId!, 5_000);
      assert.equal(finished.status, "done", JSON.stringify(finished.result));
      accounts[surfaces[i]!] = [
        finished.request.modelAccount,
        turns.find((turn) => turn.runId === finished.id)?.providerKeys,
      ];
    }
    assert.deepEqual(accounts, {
      cron: ["personal", { openai: "personal-openai" }],
      monitor: ["personal", { openai: "personal-openai" }],
      webhook: ["company", undefined],
      "keychain-ask": ["company", undefined],
      connection: ["company", undefined],
    });
  } finally {
    await built.runtime.stop();
  }
});

for (const [surface, account] of [
  ["webhook", "company"],
  ["cron", "personal"],
] as const) {
  test(`a subagent of a person's ${surface} fire runs on ${account} access`, async () => {
    turns.length = 0;
    const built = buildApp(testConfig({ openaiApiKey: "company-openai" }));
    await built.userModelCredentials.setApiKey("U1", "openai", "personal-openai");
    await built.config.setPersonalModelAuth("U1", true);
    const threadRef = `${surface}:subagent-account:fire`;
    const submitted = await built.app.turn({
      surface,
      actor: { externalId: "U1" },
      conversation: { kind: "dm", threadRef },
      text: "report",
      origin: { kind: "automation", fire: true },
      async: true,
    });
    built.runtime.start();
    try {
      const parent = await built.runs.waitFor(submitted.runId!, 5_000);
      const session = (await built.sessions.getByThread(threadRef))!;
      const binding = { session, scopeId: session.scopeId, request: { ...parent.request, runId: parent.id } };
      const opened = await built.sessionSyscalls
        .forTurn({ ...binding, capability: testCapability(binding) })
        .open({ task: "dig into the report" });
      assert.ok(opened.ok, JSON.stringify(opened));
      const child = (await built.sessions.get(opened.sessionId))!;
      const [queued] = await built.runs.list({ threadRef: child.threadRef, limit: 1 });
      const finished = await built.runs.waitFor(queued!.id, 5_000);
      assert.equal(finished.status, "done", JSON.stringify(finished.result));
      assert.deepEqual(
        turns.find((turn) => turn.runId === finished.id)?.providerKeys,
        account === "personal" ? { openai: "personal-openai" } : undefined,
      );
    } finally {
      await built.runtime.stop();
    }
  });
}

for (const actsAsChannel of [false, true]) {
  test(`a cron pinned to a model only its owner's ChatGPT login serves ${actsAsChannel ? "drops it when the cron acts as its channel" : "keeps that model when it fires"}`, async () => {
    turns.length = 0;
    const built = buildApp(testConfig({ openaiApiKey: "company-openai" }));
    await built.userModelCredentials.setOAuth("U1", "openai", {
      accessToken: "personal-oauth",
      expiresAt: Date.now() + 3_600_000,
    });
    await built.config.setPersonalModelAuth("U1", true);
    const ownerScopeId = actsAsChannel ? scopeId("channel", "C1") : personalScope("U1");
    const owner = actsAsChannel ? scopeActor(ownerScopeId) : "U1";
    const cron = await built.crons.create({
      owner,
      createdBy: owner,
      ownerScopeId,
      schedule: { everyMs: 3_600_000 },
      action: "daily report",
      runtime: { modelId: "codex/gpt-5.6-terra" },
    });
    built.runtime.start();
    try {
      await runNowSettled(built.scheduler, cron.id);
      const [run] = await built.runs.list({ threadRef: (await built.crons.listFires(cron.id)).runs.at(-1)!.threadRef });
      const finished = await built.runs.waitFor(run!.id, 5_000);
      assert.equal(finished.status, "done", JSON.stringify(finished.result));
      if (actsAsChannel) {
        assert.equal(finished.request.model, undefined);
        assert.match(finished.request.text, /runs on the default model because the cron's own model can't run/);
        assert.equal(turns[0]?.providerKeys, undefined);
      } else {
        assert.doesNotMatch(finished.request.text, /default model/);
        assert.equal(finished.request.model, "codex/gpt-5.6-terra");
        assert.deepEqual(turns[0]?.providerKeys, { "openai-codex": "personal-oauth" });
        assert.equal(turns[0]?.runtime?.modelId, "codex/gpt-5.6-terra");
      }
    } finally {
      await built.runtime.stop();
    }
  });
}

for (const provider of ["openai", "anthropic"] as const) {
  test(`web personal ${provider} account honors the chosen model, effort and fast mode`, async () => {
    turns.length = 0;
    const model = provider === "anthropic" ? "claude-sonnet-5" : "gpt-5.6-terra";
    const built = buildApp(testConfig({ openaiApiKey: "company-openai" }));
    await built.userModelCredentials.setApiKey("U1", provider, `personal-${provider}`);
    await built.config.setPersonalModelAuth("U1", true);
    const submitted = await built.app.turn({
      surface: "web",
      actor: { externalId: "U1" },
      conversation: { kind: "dm", threadRef: `web:U1:picker-${provider}` },
      text: "hello",
      origin: { kind: "human" },
      async: true,
      model,
      thinkingLevel: "high",
      fastMode: true,
    });
    assert.ok(submitted.runId, JSON.stringify(submitted));
    const queued = await built.runs.get(submitted.runId!);
    assert.equal(queued?.request.model, model);
    built.runtime.start();
    try {
      const finished = await built.runs.waitFor(submitted.runId!, 5_000);
      assert.equal(finished.status, "done", JSON.stringify(finished.result));
      assert.equal(turns.length, 1);
      assert.deepEqual(turns[0]!.providerKeys, { [provider]: `personal-${provider}` });
      assert.deepEqual(turns[0]!.runtime, {
        modelId: model,
        effortLevel: "high",
        fastMode: true,
      });
    } finally {
      await built.runtime.stop();
    }
  });
}

test("personal web selections reject wrong providers, policy exclusions and disconnected keys", async (t) => {
  const built = buildApp(testConfig({ openaiApiKey: "company-openai", anthropicApiKey: "company-anthropic" }));
  t.after(() => built.runtime.stop());
  await built.userModelCredentials.setApiKey("U1", "openai", "personal-openai");
  await built.config.setPersonalModelAuth("U1", true);
  const submit = (model: string) =>
    built.app.turn({
      surface: "web",
      actor: { externalId: "U1" },
      conversation: { kind: "dm", threadRef: `web:U1:invalid-${crypto.randomUUID()}` },
      text: "hello",
      origin: { kind: "human" },
      async: true,
      model,
    });
  for (const model of ["claude-sonnet-5", "unknown"])
    assert.deepEqual(await submit(model), {
      status: "refused",
      reason: "Your connected AI account cannot serve this model.",
    });
  await built.config.setWebuiModels("org:default-org", ["gpt-5.6-sol"]);
  assert.equal((await submit("gpt-5.6-terra")).status, "refused");
  await built.userModelCredentials.delete("U1", "openai");
  assert.equal((await submit("gpt-5.6-sol")).status, "refused");
});

test("a queued web selection cannot fall back to another personal provider after disconnect", async () => {
  turns.length = 0;
  const built = buildApp(testConfig());
  await built.userModelCredentials.setApiKey("U1", "anthropic", "personal-anthropic");
  await built.userModelCredentials.setApiKey("U1", "openai", "personal-openai");
  await built.config.setPersonalModelAuth("U1", true);
  const submitted = await built.app.turn({
    surface: "web",
    actor: { externalId: "U1" },
    conversation: { kind: "dm", threadRef: "web:U1:disconnect-after-pick" },
    text: "hello",
    origin: { kind: "human" },
    async: true,
    model: "gpt-5.6-terra",
  });
  assert.ok(submitted.runId, JSON.stringify(submitted));
  await built.userModelCredentials.delete("U1", "openai");
  built.runtime.start();
  try {
    const finished = await built.runs.waitFor(submitted.runId!, 5_000);
    assert.equal(finished.status, "failed");
    assert.match(JSON.stringify(finished), /cannot serve this model|personal AI account is unavailable/);
    assert.equal(turns.length, 0);
  } finally {
    await built.runtime.stop();
  }
});

test("web subscription selections use the namespaced model and personal OAuth on Pi", async () => {
  turns.length = 0;
  const built = buildApp(testConfig());
  await built.userModelCredentials.setOAuth("U1", "openai", {
    accessToken: "personal-oauth",
    expiresAt: Date.now() + 3_600_000,
  });
  await built.config.setPersonalModelAuth("U1", true);
  const submitted = await built.app.turn({
    surface: "web",
    actor: { externalId: "U1" },
    conversation: { kind: "dm", threadRef: "web:U1:oauth-picker" },
    text: "hello",
    origin: { kind: "human" },
    async: true,
    model: "codex/gpt-5.6-terra",
    thinkingLevel: "high",
    fastMode: false,
  });
  assert.ok(submitted.runId, JSON.stringify(submitted));
  built.runtime.start();
  try {
    const finished = await built.runs.waitFor(submitted.runId!, 5_000);
    assert.equal(finished.status, "done", JSON.stringify(finished.result));
    assert.equal(turns.length, 1);
    assert.deepEqual(turns[0]!.providerKeys, { "openai-codex": "personal-oauth" });
    assert.deepEqual(turns[0]!.runtime, {
      modelId: "codex/gpt-5.6-terra",
      effortLevel: "high",
      fastMode: false,
    });
  } finally {
    await built.runtime.stop();
  }
});

test("a company ChatGPT login feeds pi's subscription provider while personal ChatGPT OAuth turns use their own token", async () => {
  const claims = Buffer.from(JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "acct" } }));
  const companyToken = `e30.${claims.toString("base64url")}.sig`;
  turns.length = 0;
  const config = testConfig();
  const built = buildApp(config);
  await built.userModelCredentials.setOAuth(`org:${config.orgId}`, "openai", {
    accessToken: companyToken,
    refreshToken: "r",
    expiresAt: Date.now() + 3_600_000,
  });
  const companyRoute = await piOptions!.routes!.route("gpt-5.6-sol");
  assert.equal(companyRoute.keys["openai-codex"], companyToken);
  assert.equal(companyRoute.model.id, "codex/gpt-5.6-sol");
  assert.equal((await piOptions!.routes!.route("gpt-6-astra-ultrafast")).model.id, "gpt-6-astra-ultrafast");
  assert.equal((await piOptions!.routes!.route("claude-opus-5")).model.id, "claude-opus-5");
  await built.userModelCredentials.setOAuth("U1", "openai", {
    accessToken: "personal-oauth",
    expiresAt: Date.now() + 3_600_000,
  });
  await built.config.setPersonalModelAuth("U1", true);
  const submitted = await built.app.turn({
    surface: "slack",
    actor: { externalId: "U1" },
    conversation: { kind: "dm", threadRef: "legacy-bare-pin" },
    text: "hello",
    origin: { kind: "human" },
    async: true,
  });
  assert.ok(submitted.runId, JSON.stringify(submitted));
  built.runtime.start();
  try {
    const finished = await built.runs.waitFor(submitted.runId!, 5_000);
    assert.equal(finished.status, "done", JSON.stringify(finished.result));
    assert.deepEqual(turns[0]!.providerKeys, { "openai-codex": "personal-oauth" });
    assert.equal(turns[0]!.runtime!.modelId, "codex/gpt-6.1-sol");
  } finally {
    await built.runtime.stop();
  }
});

test("a company ChatGPT login maps company OpenAI ids to its served id, and fails closed once it needs reconnecting", async (t) => {
  const config = testConfig({ openaiApiKey: "company-openai" });
  const built = buildApp(config);
  t.after(() => built.runtime.stop());
  const routes = piOptions!.routes!;
  const orgLogin = (accessToken: string, expiresAt: number, refreshToken?: string) =>
    built.userModelCredentials.setOAuth(`org:${config.orgId}`, "openai", {
      accessToken,
      expiresAt,
      ...(refreshToken ? { refreshToken } : {}),
    });
  await orgLogin("org-chatgpt", Date.now() + 3_600_000, "r");
  assert.equal(await routes.servedId("gpt-5.6-sol"), "codex/gpt-5.6-sol");
  assert.equal((await routes.route("gpt-5.6-sol")).login, "refreshable");
  await orgLogin("org-chatgpt-expired", Date.now() - 60_000);
  await assert.rejects(routes.route("gpt-5.6-sol"), /organization's ChatGPT login needs reconnecting/);
  assert.equal(await routes.utility("gpt-5.6-sol"), undefined);
});

test("a bot cron cannot be saved on a model only its owner's personal login serves", async (t) => {
  const built = buildApp(testConfig({ anthropicApiKey: "company-anthropic" }));
  t.after(() => built.runtime.stop());
  await built.userModelCredentials.setOAuth("U1", "openai", {
    accessToken: "personal-oauth",
    expiresAt: Date.now() + 3_600_000,
  });
  await built.config.setPersonalModelAuth("U1", true);
  const create = (botActor: boolean) =>
    built.app.createCron({
      owner: "U1",
      createdBy: "U1",
      ownerScopeId: personalScope("U1"),
      schedule: { everyMs: 3_600_000 },
      action: "daily report",
      runtime: { modelId: "codex/gpt-5.6-terra" },
      ...(botActor ? { botActor: true } : {}),
    });
  assert.equal((await create(false)).runtime?.modelId, "codex/gpt-5.6-terra");
  await assert.rejects(create(true));
});
