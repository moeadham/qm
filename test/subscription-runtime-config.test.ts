import assert from "node:assert/strict";
import { test } from "node:test";
import { userRuntimeConfigBody } from "../src/api/runtime-config.ts";
import { createKeychain } from "../src/credentials/keychain.ts";
import { deriveConnectorKey } from "../src/connectors/connector-client-store.ts";
import { createUserModelCredentialStore } from "../src/model/user-model-credential-store.ts";
import { testAdvisoryLock, testConfigStore, testMap } from "./support/test-database.ts";

async function setup() {
  const config = testConfigStore("default-org");
  await config.setIndividualModelAuthMode("required");
  const userModelCredentials = createUserModelCredentialStore({
    keychain: createKeychain({
      lock: testAdvisoryLock(),
      creds: testMap(),
      grants: testMap(),
      asks: testMap(),
      key: deriveConnectorKey("subscription-runtime-config-test-key"),
    }),
  });
  await userModelCredentials.setOAuth("alice", "openai", { accessToken: "test-access", idToken: "test-id" });
  const ctx = {
    deps: {
      config,
      userModelCredentials,
      providerKeys: { anthropic: false, openai: false, openrouter: false },
    },
  };
  return { config, userModelCredentials, ctx };
}

test("Codex subscription advertises Astra without deployment API keys and preserves a saved selection", async () => {
  const { config, ctx } = await setup();
  const initial = await userRuntimeConfigBody(ctx, "personal:alice", "alice");
  assert.ok(initial.models.includes("codex/gpt-6-astra"));
  assert.ok(initial.models.includes("codex/gpt-5.6-sol"));
  await config.setRuntimeSelection("personal:alice", { modelId: "codex/gpt-6-astra" });
  assert.equal((await userRuntimeConfigBody(ctx, "personal:alice", "alice")).effective.modelId, "codex/gpt-6-astra");
  assert.deepEqual((await userRuntimeConfigBody(ctx, "personal:bob", "bob")).models, []);
});

test("subscription models obey the current org allowlist even when a disallowed model was saved", async () => {
  const { config, ctx } = await setup();
  await config.setRuntimeSelection("personal:alice", { modelId: "codex/gpt-6-astra" });
  await config.setWebuiModels("org:default-org", ["gpt-5.6-sol"]);
  const result = await userRuntimeConfigBody(ctx, "personal:alice", "alice");
  assert.deepEqual(result.models, ["codex/gpt-5.6-sol"]);
  assert.ok(result.unavailableReason);
});

test("disconnecting ChatGPT removes its models even when deployment keys are available", async () => {
  const { ctx, userModelCredentials } = await setup();
  await userModelCredentials.delete("alice", "openai");
  ctx.deps.providerKeys = { anthropic: true, openai: true, openrouter: true };
  assert.deepEqual((await userRuntimeConfigBody(ctx, "personal:alice", "alice")).models, []);
});

test("provider-specific personal access filters the picker even with company access as the default", async () => {
  const { config, ctx, userModelCredentials } = await setup();
  await config.setIndividualModelAuthMode("optional");
  await config.setPersonalModelAuth("alice", true, "openai");
  await userModelCredentials.setOAuth("alice", "anthropic", { accessToken: "test-claude" });
  const result = await userRuntimeConfigBody(ctx, "personal:alice", "alice");
  assert.ok(result.models.includes("codex/gpt-6-astra"));
  assert.ok(!result.models.some((id) => id.startsWith("claude-")));
});

test("personal accounts offer every connected provider's models at once", async () => {
  const { ctx, userModelCredentials } = await setup();
  await userModelCredentials.setOAuth("alice", "anthropic", { accessToken: "test-claude" });
  const result = await userRuntimeConfigBody(ctx, "personal:alice", "alice");
  assert.ok(result.models.includes("codex/gpt-6-astra"));
  assert.ok(result.models.includes("claude-opus-5-5"));
});

test("current Claude and Codex models remain selectable through subscription credentials", async () => {
  const { config, ctx, userModelCredentials } = await setup();
  await userModelCredentials.setOAuth("alice", "anthropic", { accessToken: "test-claude" });
  for (const modelId of ["claude-opus-5-5", "codex/gpt-6-sol", "codex/gpt-6-luna"]) {
    await config.setRuntimeSelection("personal:alice", { modelId });
    const result = await userRuntimeConfigBody(ctx, "personal:alice", "alice");
    assert.ok(result.models.includes(modelId), modelId);
    assert.equal(result.effective.modelId, modelId);
    assert.ok(result.modelCatalog[modelId]);
  }
});
