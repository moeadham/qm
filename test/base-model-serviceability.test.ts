import "./support/auto-fake-sprites.ts";

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import { createInsecureTestServer } from "../src/api/server.ts";
import { buildApp } from "../src/wiring.ts";
import { baseModelProviders, configuredModel, providerKeysPresent } from "../src/config.ts";
import { defaultModel } from "../src/model/pi-models.ts";
import { testConfig } from "./support/test-config.ts";
import { stopAtEnd, testCore } from "./support/build-app.ts";

const ADMIN = { "content-type": "application/json", "x-admin-actor": "admin-alice@default-org" };

function start(overrides: Parameters<typeof testConfig>[0] = { anthropicApiKey: "deployment-anthropic-key" }) {
  const config = testConfig({ dataDir: mkdtempSync(join(tmpdir(), "base-model-svc-")), ...overrides });
  const built = stopAtEnd(buildApp(config));
  const server = createInsecureTestServer(built.app, {
    ...testCore(built),
    baseModelDefault: defaultModel(configuredModel(config), baseModelProviders(config)),
    providerKeys: providerKeysPresent(config),
  });
  server.listen(0);
  const base = `http://localhost:${(server.address() as AddressInfo).port}`;
  return { base, built, close: () => new Promise<void>((r) => server.close(() => r())) };
}

async function effectiveModel(base: string): Promise<string> {
  const res = await fetch(`${base}/v1/runtime-config?principalId=alice&scopeId=personal%3Aalice`);
  assert.equal(res.status, 200);
  return ((await res.json()) as { effective: { modelId: string } }).effective.modelId;
}

test("base-model set rejects a model whose provider key is absent (would fail provider-side)", async () => {
  const srv = start();
  try {
    const bad = await fetch(`${srv.base}/v1/admin/scopes/org:default-org/base-model`, {
      method: "PUT",
      headers: ADMIN,
      body: JSON.stringify({ modelId: "gpt-5.6-sol" }),
    });
    assert.equal(bad.status, 400);
    assert.match(((await bad.json()) as { message?: string }).message ?? "", /serviceable|provider key/i);

    const ok = await fetch(`${srv.base}/v1/admin/scopes/org:default-org/base-model`, {
      method: "PUT",
      headers: ADMIN,
      body: JSON.stringify({ modelId: "claude-opus-4-8" }),
    });
    assert.equal(ok.status, 200, "an Anthropic model stays selectable when the Anthropic key is present");
  } finally {
    await srv.close();
  }
});

test("an org ChatGPT login stays separate from OpenAI API-key availability", async () => {
  const srv = start({});
  try {
    await srv.built.userModelCredentials.setOAuth("org:default-org", "openai", {
      accessToken: "org-codex-access",
      refreshToken: "org-codex-refresh",
      expiresAt: Date.now() + 3_600_000,
    });
    const available = await srv.built.modelCredentials.availability();
    assert.equal(available.openai, false);
    assert.equal(available.codexOAuth, true);
  } finally {
    await srv.close();
  }
});

test("a deployment that declares a provider runs that provider's base model", async () => {
  for (const [modelProvider, key, expected] of [
    ["anthropic", "anthropicApiKey", "claude-opus-5"],
    ["openai", "openaiApiKey", "gpt-6.1-sol"],
    ["openrouter", "openrouterApiKey", "openrouter/auto"],
  ] as const) {
    const srv = start({ modelProvider, [key]: `deployment-${modelProvider}-key` });
    try {
      assert.equal(
        await effectiveModel(srv.base),
        expected,
        `modelProvider "${modelProvider}" must land on a model that provider can bill`,
      );
    } finally {
      await srv.close();
    }
  }
});

test("an undeclared deployment keeps the shipped default, whatever keys it holds", async () => {
  for (const overrides of [{}, { openrouterApiKey: "k" }, { openaiApiKey: "k" }] as const) {
    const srv = start(overrides);
    try {
      assert.equal(
        await effectiveModel(srv.base),
        "claude-opus-5",
        "upgrading must not move an existing deployment's model or its billing",
      );
    } finally {
      await srv.close();
    }
  }
});

test("the declaration outranks a stray key from another vendor", async () => {
  const srv = start({
    modelProvider: "openrouter",
    openrouterApiKey: "deployment-openrouter-key",
    anthropicApiKey: "stray-anthropic-key",
  });
  try {
    assert.equal(await effectiveModel(srv.base), "openrouter/auto");
  } finally {
    await srv.close();
  }
});

test("an admin-connected org ChatGPT login offers the Codex models with no API key", async () => {
  const srv = start({});
  const models = async () => {
    const res = await fetch(`${srv.base}/v1/runtime-config?principalId=alice&scopeId=personal%3Aalice`);
    assert.equal(res.status, 200);
    return ((await res.json()) as { models: string[] }).models;
  };
  try {
    assert.ok(!(await models()).includes("gpt-6.1-sol"));
    await srv.built.userModelCredentials.setOAuth("org:default-org", "openai", {
      accessToken: "org-codex-access",
      refreshToken: "org-codex-refresh",
      expiresAt: Date.now() + 3_600_000,
    });
    assert.ok((await models()).includes("gpt-6.1-sol"));
  } finally {
    await srv.close();
  }
});
