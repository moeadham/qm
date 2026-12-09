import "./support/auto-fake-sprites.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import { createServer } from "../src/api/server.ts";
import { mintPortalIdentity } from "../src/auth/portal-identity.ts";
import { signRequest } from "../src/auth/source-auth.ts";
import { buildApp as buildProductionApp } from "../src/wiring.ts";
import { stopAtEnd, testCore } from "./support/build-app.ts";
import { testConfig } from "./support/test-config.ts";
import { testConfigStore, testMap, testDatabaseUrl } from "./support/test-database.ts";
import { createPostgresReplayDedupe } from "../src/auth/replay-dedupe.ts";
import { createPgPool, migrateDatabase } from "../src/persistence/pg-pool.ts";
import { createPostgresMapFactory } from "../src/persistence/durable-map.ts";
import { scopeId } from "../src/types.ts";

const buildApp = (...args: Parameters<typeof buildProductionApp>) => stopAtEnd(buildProductionApp(...args));

const SECRET = "personal-account-test-signing-secret";

type ModelAccountRows = NonNullable<NonNullable<Parameters<typeof testConfigStore>[1]>["individualModelAuth"]>;

test("personal account choice persists across instances without changing anyone else's choice", async () => {
  const individualModelAuth: ModelAccountRows = testMap();
  const first = testConfigStore("default-org", { individualModelAuth });
  const second = testConfigStore("default-org", { individualModelAuth });
  assert.equal(await first.getIndividualModelAuthDurable("alice"), false);
  await first.setPersonalModelAuth("alice", true);
  assert.equal(await second.getIndividualModelAuthDurable("alice"), true);
  assert.equal(await second.getIndividualModelAuthDurable("bob"), false);
  assert.equal(await second.getIndividualModelAuthModeDurable(), "optional");
  await second.setPersonalModelAuth("alice", false);
  assert.equal(await first.getIndividualModelAuthDurable("alice"), false);
  await first.setIndividualModelAuthMode("required");
  assert.equal(await second.getIndividualModelAuthDurable("alice"), true);
});

test("0028 turns provider accounts into personal and an org's on/off switch into its mode", async () => {
  const url = testDatabaseUrl();
  await migrateDatabase(url);
  const pg = createPgPool(url);
  const alice = scopeId("personal", "alice@migrated.test");
  const bob = scopeId("personal", "bob@migrated.test");
  const saved: Record<string, object> = {
    "org:migrated-required": { scopeId: "org:migrated-required", on: true },
    "org:migrated-optional": { scopeId: "org:migrated-optional", on: false },
    [alice]: { scopeId: alice, on: true, provider: "openai" },
    [bob]: { scopeId: bob, on: false, provider: "anthropic" },
  };
  for (const [id, json] of Object.entries(saved))
    await pg.q(
      "INSERT INTO individual_model_auth_flag(id, json) VALUES ($1, $2::jsonb) ON CONFLICT (tenant_id, id) DO UPDATE SET json = EXCLUDED.json",
      [id, JSON.stringify(json)],
    );
  await pg.q("DELETE FROM qm_schema_migrations WHERE id = 'migrations/0028-model-account-company-or-personal'");
  await migrateDatabase(url);
  const rows = Object.fromEntries(
    (await pg.q("SELECT id, json FROM individual_model_auth_flag WHERE id = ANY($1)", [Object.keys(saved)])).map(
      (row) => [row.id, row.json],
    ),
  );
  await pg.close();
  assert.deepEqual(rows, {
    "org:migrated-required": { scopeId: "org:migrated-required", mode: "required" },
    "org:migrated-optional": { scopeId: "org:migrated-optional", mode: "optional" },
    [alice]: { scopeId: alice, on: true },
    [bob]: { scopeId: bob, on: false },
  });
  const maps = createPostgresMapFactory(url);
  const optional = testConfigStore("migrated-optional", {
    individualModelAuth: maps.map("individual_model_auth_flag"),
  });
  const required = testConfigStore("migrated-required", {
    individualModelAuth: maps.map("individual_model_auth_flag"),
  });
  assert.equal(await optional.getModelAccountDurable("alice@migrated.test"), "personal");
  assert.equal(await optional.getModelAccountDurable("bob@migrated.test"), "company");
  assert.equal(await required.getModelAccountDurable("bob@migrated.test"), "personal");
  await maps.pool.close();
});

test("account API binds choice to the signed-in person, preserves connections, fails closed after disconnect, and keeps every remaining account in use", async () => {
  const built = buildApp(testConfig({ dataDir: mkdtempSync(join(tmpdir(), "personal-account-")) }));
  const server = createServer(built.app, {
    ...testCore(built),
    replayDedupe: createPostgresReplayDedupe(testDatabaseUrl()),
    signingSecret: SECRET,
    requireSignedPortalIdentity: true,
    capabilitySecret: SECRET + "capability",
    portalIdentitySecret: SECRET + "portal",
  });
  server.listen(0);
  const base = `http://localhost:${(server.address() as AddressInfo).port}`;
  async function request(
    account: unknown,
    principalId = "alice@default-org",
    signedIn = "alice@default-org",
    fields: Record<string, unknown> = {},
    path = "/v1/user-model-auth/account",
  ) {
    const body = JSON.stringify({ account, ...fields, principalId, nonce: crypto.randomUUID() });
    const ts = Math.floor(Date.now() / 1000);
    return fetch(base + path, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-timestamp": String(ts),
        "x-signature": signRequest(SECRET, ts, `POST\n${path}\n${body}`),
        "x-portal-identity": await mintPortalIdentity({ p: signedIn, exp: Date.now() + 60_000 }, SECRET + "portal"),
      },
      body,
    });
  }
  try {
    assert.equal((await request("personal")).status, 409);
    assert.equal((await request("invalid")).status, 400);
    await built.userModelCredentials.setApiKey("alice@default-org", "anthropic", "test-personal-key");
    assert.equal((await request("personal", "bob@default-org", "alice@default-org")).status, 403);
    const enabled = await request("personal");
    assert.equal(enabled.status, 200);
    assert.deepEqual(await enabled.json(), {
      mode: "optional",
      individualModelAuth: true,
      account: "personal",
      connections: [{ provider: "anthropic", kind: "apikey" }],
    });
    await built.userModelCredentials.setApiKey("alice@default-org", "openai", "test-openai-key");
    for (const provider of ["openai", "anthropic"] as const) {
      const response = await request("personal", "alice@default-org", "alice@default-org", { provider });
      assert.equal(response.status, 200);
      const status = (await response.json()) as { account: string; connections: unknown[] };
      assert.equal(status.account, "personal");
      assert.equal(status.connections.length, 2);
    }
    await built.userModelCredentials.delete("alice@default-org", "openai");
    assert.equal(await built.config.getIndividualModelAuthDurable("bob@default-org"), false);
    assert.equal((await request("company")).status, 200);
    assert.equal((await built.userModelCredentials.connections("alice@default-org")).length, 1);
    assert.equal((await request("personal")).status, 200);
    await built.userModelCredentials.delete("alice@default-org", "anthropic");
    assert.equal(await built.config.getIndividualModelAuthDurable("alice@default-org"), true);
    assert.equal((await request("company")).status, 200);
    const alice = "alice@default-org";
    const disconnect = async (provider: string) =>
      (await request(undefined, alice, alice, { provider }, "/v1/user-model-auth/disconnect")).json() as Promise<{
        account: string;
      }>;
    await built.userModelCredentials.setApiKey(alice, "anthropic", "test-anthropic-key");
    await built.userModelCredentials.setApiKey(alice, "openai", "test-openai-key");
    assert.equal((await request("personal", alice, alice, { provider: "anthropic" })).status, 200);
    assert.equal((await disconnect("openai")).account, "personal");
    assert.equal((await disconnect("anthropic")).account, "company");
    await built.userModelCredentials.setApiKey(alice, "anthropic", "test-anthropic-key");
    await built.userModelCredentials.setApiKey(alice, "openai", "test-openai-key");
    await built.config.setPersonalModelAuth(alice, true);
    assert.equal((await disconnect("anthropic")).account, "personal");
    await built.userModelCredentials.setApiKey(alice, "anthropic", "test-anthropic-key");
    await built.config.setIndividualModelAuthMode("required");
    assert.equal((await request("company")).status, 403);
    assert.equal((await request("personal")).status, 200);
    assert.equal((await disconnect("anthropic")).account, "personal");
    await built.config.setIndividualModelAuthMode("org-only");
    const refused = await request("personal");
    assert.equal(refused.status, 403);
    assert.equal(((await refused.json()) as { error: string }).error, "personal_accounts_disabled");
    const claudeStart = await request(undefined, alice, alice, {}, "/v1/user-model-auth/claude/start");
    assert.equal(claudeStart.status, 403);
    assert.equal(await built.config.getModelAccountDurable(alice), "company");
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("the personal account choice is durable and controls the submitted run independently of the company model", async () => {
  const built = buildApp(testConfig({ dataDir: mkdtempSync(join(tmpdir(), "personal-routing-")) }));
  await built.userModelCredentials.setApiKey("U1", "anthropic", "test-anthropic-key");
  await built.userModelCredentials.setApiKey("U1", "openai", "test-openai-key");
  await built.config.setPersonalModelAuth("U1", true);
  const submitted = await built.app.turn({
    surface: "slack",
    actor: { externalId: "U1" },
    conversation: { kind: "dm", threadRef: "personal-provider-choice" },
    text: "hello",
    origin: { kind: "human" },
    async: true,
    model: "company-only-custom-model",
  });
  const run = await built.runs.get(submitted.runId!);
  assert.equal(run?.request.modelAccount, "personal");
  assert.equal(run?.request.model, undefined);
  await built.config.setPersonalModelAuth("U1", false);
  assert.equal((await built.runs.get(submitted.runId!))?.request.modelAccount, "personal");
  const steered = await built.app.signalRun(submitted.runId!, { kind: "steer", text: "more work" }, "U1");
  assert.equal(steered.accepted, true, "a steer on a different account runs as its own turn on that account");
  assert.equal((await built.runs.get(steered.queuedRunId!))?.request.modelAccount, "company");
  assert.equal((await built.app.signalRun(submitted.runId!, { kind: "abort" }, "U1")).accepted, true);
});

test("shared chat messages queue instead of borrowing another person's account", async () => {
  const built = buildApp(testConfig({ dataDir: mkdtempSync(join(tmpdir(), "personal-steering-")) }));
  const message = (user: string) => ({
    surface: "slack",
    actor: { externalId: user },
    conversation: { kind: "channel" as const, threadRef: "account-steering", channelRef: "C1" },
    text: "hello",
    origin: { kind: "human" as const },
    async: true,
  });
  await built.config.setPersonalModelAuth("U1", true);
  const first = await built.app.turn(message("U1"));
  const other = await built.app.turn(message("U2"));
  assert.notEqual(first.runId, other.runId);
  assert.notEqual(other.steered, true);
  assert.equal((await built.runs.get(other.runId!))?.request.modelAccount, "company");
  assert.equal((await built.signals.pending(first.runId!)).length, 0);
});

test("org-only ignores every saved personal account choice, and switching back restores them", async () => {
  const config = testConfigStore("default-org");
  await config.setPersonalModelAuth("alice", true);
  assert.equal(await config.getModelAccountDurable("alice"), "personal");

  await config.setIndividualModelAuthMode("org-only");
  assert.equal(await config.getIndividualModelAuthModeDurable(), "org-only");
  assert.equal(await config.getModelAccountDurable("alice"), "company");
  assert.equal(
    await config.getModelAccountDurable("alice", "personal"),
    "company",
    "a queued personal run is overridden",
  );
  assert.equal(await config.getIndividualModelAuthDurable("alice"), false);

  await config.setIndividualModelAuthMode("optional");
  assert.equal(await config.getModelAccountDurable("alice"), "personal");
});
