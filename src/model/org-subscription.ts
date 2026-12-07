import type { ScopeId } from "../types.ts";
import { errMessage } from "../util/errors.ts";
import type { LoginState, ProviderLogins } from "./model-route.ts";
import { CODEX_SUBSCRIPTION_PROVIDER } from "./pi-models.ts";
import type { ModelProvider } from "./provider-endpoints.ts";
import type { UserModelCredentialStore } from "./user-model-credential-store.ts";

const LOGIN_KEYS = { anthropic: "anthropic", openai: CODEX_SUBSCRIPTION_PROVIDER } as const;
type LoginProvider = keyof typeof LOGIN_KEYS;

export function createOrgSubscription(deps: {
  credentials: Pick<UserModelCredentialStore, "login">;
  orgScope: ScopeId;
  configured?: ModelProvider;
}) {
  const login = (provider: LoginProvider) =>
    deps.credentials.login(deps.orgScope, provider).catch((e: unknown): "reconnect" => {
      console.error(`[model] company ${provider} login unreadable: ${errMessage(e)}`);
      return "reconnect";
    });
  const connected = async (provider: LoginProvider): Promise<boolean> => (await login(provider)) !== undefined;
  return {
    connected,
    async provider(): Promise<ModelProvider | undefined> {
      if (deps.configured) return deps.configured;
      if (await connected("anthropic")) return "anthropic";
      return (await connected("openai")) ? "openai" : undefined;
    },
    async logins(): Promise<ProviderLogins> {
      const found = await Promise.all(
        (Object.keys(LOGIN_KEYS) as LoginProvider[]).map(
          async (provider) => [LOGIN_KEYS[provider], await login(provider)] as const,
        ),
      );
      const keys: Record<string, string> = {};
      const logins: Record<string, LoginState> = {};
      for (const [key, state] of found) {
        if (state === undefined) continue;
        if (state === "reconnect") {
          logins[key] = "reconnect";
          continue;
        }
        keys[key] = state.accessToken;
        logins[key] = state.refreshable ? "refreshable" : "static";
      }
      return { keys, logins };
    },
  };
}
