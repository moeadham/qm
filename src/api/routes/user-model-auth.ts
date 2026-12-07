import type { ModelProvider } from "../../model/provider-endpoints.ts";
import {
  completeClaudeLogin,
  pollChatGPTLogin,
  startChatGPTLogin,
  startClaudeLogin,
} from "../../model/subscription-oauth.ts";
import { errMessage } from "../../util/errors.ts";
import { sendJson } from "../http.ts";
import { validateProviderApiKey } from "./admin/model-providers.ts";
import { withActor, withAdmin, type ApiCtx, type Route } from "./route.ts";
import { audit, authorizeAdmin, orgScope } from "./shared.ts";

interface Account {
  owner: string;
  actor: string;
}

type AccountOf = (ctx: ApiCtx) => Promise<Account | null>;
type Handler = (ctx: ApiCtx) => Promise<void>;

function caller(ctx: ApiCtx): string | null {
  return ctx.actor?.p ?? null;
}

const personal: AccountOf = async (ctx) => {
  const principal = caller(ctx);
  if (principal) return { owner: principal, actor: principal };
  sendJson(ctx.res, 401, { error: "unauthorized" });
  return null;
};

const organization: AccountOf = async (ctx) => {
  const admin = await authorizeAdmin(ctx, orgScope());
  return admin ? { owner: orgScope(), actor: admin.id } : null;
};

function bodyObj(ctx: ApiCtx): Record<string, unknown> {
  return typeof ctx.body === "object" && ctx.body !== null ? (ctx.body as Record<string, unknown>) : {};
}

function connectProvider(raw: unknown): ModelProvider | null {
  if (raw === "anthropic" || raw === "claude") return "anthropic";
  if (raw === "openai" || raw === "chatgpt" || raw === "codex") return "openai";
  return null;
}

export async function modelAuthStatus(deps: ApiCtx["deps"], principal: string) {
  const [mode, connections, individualModelAuth, account] = await Promise.all([
    deps.config.getIndividualModelAuthModeDurable(),
    deps.userModelCredentials.connections(principal),
    deps.config.getIndividualModelAuthDurable(principal),
    deps.config.getModelAccountDurable(principal),
  ]);
  return {
    mode: mode ?? "optional",
    individualModelAuth: individualModelAuth ?? false,
    account: account ?? "company",
    connections: connections ?? [],
  };
}

async function getStatus(ctx: ApiCtx): Promise<void> {
  const principal = caller(ctx);
  if (!principal) return sendJson(ctx.res, 401, { error: "unauthorized" });
  return sendJson(ctx.res, 200, await modelAuthStatus(ctx.deps, principal));
}

async function setAccount(ctx: ApiCtx): Promise<void> {
  const principal = caller(ctx);
  if (!principal) return sendJson(ctx.res, 401, { error: "unauthorized" });
  const account = bodyObj(ctx).account;
  if (account !== "personal" && account !== "company") return sendJson(ctx.res, 400, { error: "bad_request" });
  if (account === "company" && (await ctx.deps.config.getIndividualModelAuthModeDurable()) === "required") {
    return sendJson(ctx.res, 403, { error: "Your organization requires a personal AI account." });
  }
  if (account === "personal" && !(await ctx.deps.userModelCredentials.connections(principal)).length) {
    return sendJson(ctx.res, 409, { error: "Connect an AI account first." });
  }
  await ctx.deps.config.setPersonalModelAuth(principal, account === "personal");
  audit(ctx, {
    principalId: principal,
    action: "user-model-auth.account",
    resource: account,
    scopeLabel: principal,
  });
  return getStatus(ctx);
}

function disconnect(accountOf: AccountOf, settle: (ctx: ApiCtx, owner: string) => Promise<void>): Handler {
  return async (ctx) => {
    const account = await accountOf(ctx);
    if (!account) return;
    const provider = connectProvider(bodyObj(ctx).provider);
    if (!provider)
      return sendJson(ctx.res, 400, { error: "bad_request", message: "provider must be claude or chatgpt" });
    await ctx.deps.userModelCredentials.delete(account.owner, provider);
    audit(ctx, {
      principalId: account.actor,
      action: "user-model-auth.disconnect",
      resource: provider,
      scopeLabel: account.owner,
    });
    return settle(ctx, account.owner);
  };
}

async function settlePersonal(ctx: ApiCtx, principal: string): Promise<void> {
  const status = await modelAuthStatus(ctx.deps, principal);
  const usable = status.connections.some((c) => status.account === "personal" || status.account === c.provider);
  const personalAccounts = status.connections.length > 0 || status.mode === "required";
  if (status.account === "company" || usable || (personalAccounts && status.account === "personal"))
    return sendJson(ctx.res, 200, status);
  await ctx.deps.config.setPersonalModelAuth(principal, personalAccounts);
  audit(ctx, {
    principalId: principal,
    action: "user-model-auth.account",
    resource: personalAccounts ? "personal" : "company",
    scopeLabel: principal,
  });
  return getStatus(ctx);
}

async function settleOrganization(ctx: ApiCtx, owner: string): Promise<void> {
  return sendJson(ctx.res, 200, { connections: await ctx.deps.userModelCredentials.connections(owner) });
}

async function putApiKey(ctx: ApiCtx): Promise<void> {
  const principal = caller(ctx);
  if (!principal) return sendJson(ctx.res, 401, { error: "unauthorized" });
  const body = bodyObj(ctx);
  const provider = connectProvider(body.provider);
  const apiKey = typeof body.apiKey === "string" ? body.apiKey.trim() : "";
  if (!provider) return sendJson(ctx.res, 400, { error: "bad_request", message: "provider must be claude or chatgpt" });
  if (!apiKey) return sendJson(ctx.res, 400, { error: "bad_request", message: "API key is required" });
  if (!(await validateProviderApiKey(ctx, provider, apiKey))) {
    return sendJson(ctx.res, 400, { error: "invalid_api_key", message: `${provider} rejected this API key` });
  }
  await ctx.deps.userModelCredentials.setApiKey(principal, provider, apiKey);
  audit(ctx, {
    principalId: principal,
    action: "user-model-auth.api-key",
    resource: provider,
    scopeLabel: principal,
  });
  return sendJson(ctx.res, 200, { ok: true });
}

function chatgptStart(accountOf: AccountOf): Handler {
  return async (ctx) => {
    if (!(await accountOf(ctx))) return;
    try {
      return sendJson(ctx.res, 200, await startChatGPTLogin());
    } catch (e) {
      console.warn(`[user-model-auth] chatgpt start failed: ${errMessage(e)}`);
      return sendJson(ctx.res, 502, { error: "oauth_start_failed", message: errMessage(e) });
    }
  };
}

function chatgptPoll(accountOf: AccountOf): Handler {
  return async (ctx) => {
    const account = await accountOf(ctx);
    if (!account) return;
    const body = bodyObj(ctx);
    const deviceAuthId = typeof body.deviceAuthId === "string" ? body.deviceAuthId.trim() : "";
    const userCode = typeof body.userCode === "string" ? body.userCode.trim() : "";
    if (!deviceAuthId || !userCode) return sendJson(ctx.res, 400, { error: "bad_request" });
    try {
      const result = await pollChatGPTLogin(deviceAuthId, userCode);
      if (result === "pending") return sendJson(ctx.res, 200, { status: "pending" });
      await ctx.deps.userModelCredentials.setOAuth(account.owner, "openai", result);
      audit(ctx, {
        principalId: account.actor,
        action: "user-model-auth.oauth",
        resource: "openai",
        scopeLabel: account.owner,
      });
      return sendJson(ctx.res, 200, { status: "connected" });
    } catch (e) {
      console.warn(`[user-model-auth] chatgpt poll failed: ${errMessage(e)}`);
      return sendJson(ctx.res, 502, { error: "oauth_poll_failed", message: errMessage(e) });
    }
  };
}

function claudeStart(accountOf: AccountOf): Handler {
  return async (ctx) => {
    if (!(await accountOf(ctx))) return;
    return sendJson(ctx.res, 200, startClaudeLogin());
  };
}

function claudeComplete(accountOf: AccountOf): Handler {
  return async (ctx) => {
    const account = await accountOf(ctx);
    if (!account) return;
    const body = bodyObj(ctx);
    const code = typeof body.code === "string" ? body.code : "";
    const verifier = typeof body.verifier === "string" ? body.verifier : "";
    if (!code || !verifier) return sendJson(ctx.res, 400, { error: "bad_request" });
    try {
      const tokens = await completeClaudeLogin(code, verifier);
      await ctx.deps.userModelCredentials.setOAuth(account.owner, "anthropic", tokens);
      audit(ctx, {
        principalId: account.actor,
        action: "user-model-auth.oauth",
        resource: "anthropic",
        scopeLabel: account.owner,
      });
      return sendJson(ctx.res, 200, { ok: true });
    } catch (e) {
      console.warn(`[user-model-auth] claude complete failed: ${errMessage(e)}`);
      return sendJson(ctx.res, 502, { error: "oauth_complete_failed", message: errMessage(e) });
    }
  };
}

async function getOrgStatus(ctx: ApiCtx): Promise<void> {
  const account = await organization(ctx);
  if (!account) return;
  return settleOrganization(ctx, account.owner);
}

function personalAccountsAllowed(handle: Handler): Handler {
  return async (ctx) => {
    if ((await ctx.deps.config.getIndividualModelAuthModeDurable()) === "org-only")
      return sendJson(ctx.res, 403, {
        error: "personal_accounts_disabled",
        message: "Your organization runs QM on its own AI accounts.",
      });
    return handle(ctx);
  };
}

function personalRoute(method: string, path: string, handle: Handler): Route<ApiCtx> {
  return { method, path, browser: "self", auth: "source", handle };
}

function organizationRoute(method: string, path: string, handle: Handler): Route<ApiCtx> {
  return { method, path, browser: "self", auth: "either", admin: { owner: true }, handle };
}

export const userModelAuthRoutes: ReadonlyArray<Route<ApiCtx>> = [
  {
    method: "GET",
    path: "/v1/user-model-auth/status",
    browser: true,
    actor: "query.principalId",
    auth: "source",
    handle: getStatus,
  },
  ...withActor("body.principalId", [
    personalRoute("POST", "/v1/user-model-auth/account", personalAccountsAllowed(setAccount)),
    personalRoute("POST", "/v1/user-model-auth/api-key", personalAccountsAllowed(putApiKey)),
    personalRoute("POST", "/v1/user-model-auth/disconnect", disconnect(personal, settlePersonal)),
    personalRoute("POST", "/v1/user-model-auth/chatgpt/start", personalAccountsAllowed(chatgptStart(personal))),
    personalRoute("POST", "/v1/user-model-auth/chatgpt/poll", personalAccountsAllowed(chatgptPoll(personal))),
    personalRoute("POST", "/v1/user-model-auth/claude/start", personalAccountsAllowed(claudeStart(personal))),
    personalRoute("POST", "/v1/user-model-auth/claude/complete", personalAccountsAllowed(claudeComplete(personal))),
  ]),
  ...withAdmin([
    organizationRoute("GET", "/v1/admin/model-accounts", getOrgStatus),
    organizationRoute("POST", "/v1/admin/model-accounts/disconnect", disconnect(organization, settleOrganization)),
    organizationRoute("POST", "/v1/admin/model-accounts/chatgpt/start", chatgptStart(organization)),
    organizationRoute("POST", "/v1/admin/model-accounts/chatgpt/poll", chatgptPoll(organization)),
    organizationRoute("POST", "/v1/admin/model-accounts/claude/start", claudeStart(organization)),
    organizationRoute("POST", "/v1/admin/model-accounts/claude/complete", claudeComplete(organization)),
  ]),
];
