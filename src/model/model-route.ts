import type { Api, Model } from "@earendil-works/pi-ai";
import { modelGatewayRequest, type ModelGatewayTransportConfig } from "./provider-endpoints.ts";
import { isGatewayModelId } from "./gateway-models.ts";
import type { ProviderKeys } from "./model-runtime.ts";
import {
  auxiliaryModelFor,
  DEFAULT_AGENT_MODEL_ID,
  defaultModel,
  getRequiredModel,
  modelDisplayName,
  personalModelId,
  resolveModel,
} from "./pi-models.ts";
import type { RuntimeChoice } from "../agent/agent.ts";
import { baseModelProviders, configuredModel, type Config } from "../config.ts";
import { swallow } from "../util/errors.ts";
import { ProviderTurnError } from "../core/turn-error.ts";

export type ModelBilling = "model_gateway" | "org_key" | "personal_account";
export type LoginState = "refreshable" | "static" | "reconnect";

export interface ProviderLogins {
  keys: ProviderKeys;
  logins: Record<string, LoginState>;
}

export interface ModelRoute {
  modelId: string;
  model: Model<Api>;
  keys: ProviderKeys;
  gateway?: ModelGatewayTransportConfig;
  billing: ModelBilling;
  login?: LoginState;
}

const BILLING_LABELS: Record<ModelBilling, string> = {
  model_gateway: "the shared model gateway",
  org_key: "the organization's own provider key or subscription",
  personal_account: "the person's own account",
};

export function modelBilling(viaGateway: boolean, personal: boolean): ModelBilling {
  if (personal) return "personal_account";
  return viaGateway ? "model_gateway" : "org_key";
}

export function routeLabel(route: Pick<ModelRoute, "modelId" | "billing">): string {
  return `${modelDisplayName(route.modelId)} (billed to ${BILLING_LABELS[route.billing]})`;
}

export function resolveConfiguredModelId(configured: string | undefined, defaultModelId?: string): string {
  for (const candidate of [configured, defaultModelId]) {
    if (!candidate) continue;
    if (resolveModel(candidate)) return candidate;
    swallow("pi: configured model id not in registry, falling back to default", new Error(candidate));
  }
  return DEFAULT_AGENT_MODEL_ID;
}

export interface ModelRouteOptions {
  modelId?: string;
  defaultModelId?: string;
  resolveBaseModelId?: () => string | undefined;
  resolveFallbackRuntime?: () => RuntimeChoice | undefined;
  companyModelId?: (id: string, company: ProviderLogins) => string;
  apiKey?: string;
  openaiApiKey?: string;
  openrouterApiKey?: string;
  modelGateway?: ModelGatewayTransportConfig;
  resolveProviderKeys?: () => Promise<ProviderKeys>;
  resolveLogins?: () => Promise<ProviderLogins>;
  ownProviders?: () => Promise<ReadonlySet<string>>;
}

export function configRouteOptions(config: Config): ModelRouteOptions {
  const defaultModelId =
    configuredModel(config) ?? (config.modelProvider ? defaultModel(undefined, baseModelProviders(config)) : undefined);
  return {
    ...(defaultModelId ? { defaultModelId } : {}),
    ...(config.anthropicApiKey ? { apiKey: config.anthropicApiKey } : {}),
    ...(config.openaiApiKey ? { openaiApiKey: config.openaiApiKey } : {}),
    ...(config.openrouterApiKey ? { openrouterApiKey: config.openrouterApiKey } : {}),
    ...(config.modelGateway ? { modelGateway: config.modelGateway } : {}),
  };
}

export interface ModelRoutes {
  readonly gateway?: ModelGatewayTransportConfig;
  baseModelId(): string;
  utilityModelId(override?: string): string;
  servedId(id: string, personalKeys?: ProviderKeys): Promise<string>;
  route(modelId: string, personalKeys?: ProviderKeys, personalLogin?: LoginState): Promise<ModelRoute>;
  companyGateway(model: { id: string; provider: unknown }): Promise<ModelGatewayTransportConfig | undefined>;
  servable(route: ModelRoute): ModelRoute | undefined;
  session(session: {
    runtime?: { modelId?: string };
    providerKeys?: ProviderKeys;
    providerLogin?: LoginState;
  }): Promise<ModelRoute>;
  utility(modelId?: string): Promise<ModelRoute | undefined>;
  fallback(
    fromModelIds: ReadonlySet<string>,
    providerKeys?: ProviderKeys,
  ): Promise<(ModelRoute & { runtime: RuntimeChoice }) | undefined>;
}

export function createModelRoutes(opts: ModelRouteOptions = {}): ModelRoutes {
  const baseModelId = () => resolveConfiguredModelId(opts.resolveBaseModelId?.() ?? opts.modelId, opts.defaultModelId);
  const staticKeys: ProviderKeys = opts.resolveProviderKeys
    ? {}
    : {
        ...(opts.apiKey ? { anthropic: opts.apiKey } : {}),
        ...(opts.openaiApiKey ? { openai: opts.openaiApiKey } : {}),
        ...(opts.openrouterApiKey ? { openrouter: opts.openrouterApiKey } : {}),
      };
  const companyKeys = async (): Promise<ProviderLogins> => {
    const [provided, resolved] = await Promise.all([opts.resolveProviderKeys?.(), opts.resolveLogins?.()]);
    const logins = resolved?.logins ?? {};
    const keys: ProviderKeys = { ...staticKeys, ...provided, ...resolved?.keys };
    for (const provider of Object.keys(logins)) if (logins[provider] === "reconnect") delete keys[provider];
    return { keys, logins };
  };
  const companyServedId = (id: string, company: ProviderLogins) =>
    opts.companyModelId ? opts.companyModelId(id, company) : id;
  const servedId = async (id: string, personalKeys?: ProviderKeys) =>
    personalKeys ? personalModelId(id, personalKeys) : companyServedId(id, await companyKeys());
  const companyGateway = async (model: { id: string; provider: unknown }) => {
    if (!opts.modelGateway?.models[model.id] || isGatewayModelId(model.id)) return opts.modelGateway;
    return (await opts.ownProviders?.())?.has(String(model.provider)) ? undefined : opts.modelGateway;
  };
  const resolve = async (
    requestedId: string,
    personalKeys?: ProviderKeys,
    personalLogin?: LoginState,
  ): Promise<ModelRoute> => {
    const modelId = personalKeys ? personalModelId(requestedId, personalKeys) : requestedId;
    const company = personalKeys ? undefined : await companyKeys();
    const keys = personalKeys ?? company!.keys;
    const model = getRequiredModel(personalKeys ? modelId : companyServedId(modelId, company!), !personalKeys);
    const gateway = personalKeys ? undefined : await companyGateway(model);
    const viaGateway = !!modelGatewayRequest(gateway, model);
    let login = personalLogin;
    if (!personalKeys) login = viaGateway ? undefined : company!.logins[String(model.provider)];
    return {
      modelId,
      model,
      keys,
      ...(gateway ? { gateway } : {}),
      billing: modelBilling(viaGateway, !!personalKeys),
      ...(login ? { login } : {}),
    };
  };
  const route = async (
    requestedId: string,
    personalKeys?: ProviderKeys,
    personalLogin?: LoginState,
  ): Promise<ModelRoute> => {
    const resolved = await resolve(requestedId, personalKeys, personalLogin);
    if (resolved.login !== "reconnect") return resolved;
    const name = resolved.model.provider === "anthropic" ? "Claude" : "ChatGPT";
    throw new ProviderTurnError(
      `The organization's ${name} login needs reconnecting. An admin can reconnect it in Settings → Models.`,
      { code: "auth", retryable: false, raw: `company ${String(resolved.model.provider)} login has no usable token` },
    );
  };
  const servable = (r: ModelRoute): ModelRoute | undefined =>
    r.login !== "reconnect" && (r.billing === "model_gateway" || r.keys[String(r.model.provider)]) ? r : undefined;
  const utilityModelId = (override?: string) => override ?? auxiliaryModelFor(baseModelId());
  return {
    ...(opts.modelGateway ? { gateway: opts.modelGateway } : {}),
    baseModelId,
    utilityModelId,
    servedId,
    route,
    companyGateway,
    servable,
    session: (session) => route(session.runtime?.modelId ?? baseModelId(), session.providerKeys, session.providerLogin),
    utility: async (modelId) => servable(await resolve(utilityModelId(modelId))),
    async fallback(fromModelIds, providerKeys) {
      const runtime = opts.resolveFallbackRuntime?.();
      if (!runtime) return undefined;
      const served = await servedId(runtime.modelId, providerKeys);
      if (fromModelIds.has(runtime.modelId) || fromModelIds.has(served) || !resolveModel(served, !providerKeys))
        return undefined;
      const r = servable(await resolve(runtime.modelId, providerKeys));
      return r && { ...r, runtime };
    },
  };
}
