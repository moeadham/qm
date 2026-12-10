import { defineTool } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { errMessage } from "../../util/errors.ts";
import { text, type ToolKit } from "./kit.ts";

const ROUTES = {
  secret: "/v1/keychain/drops",
  app: "/v1/composio/authorize",
  access: "/v1/keychain/asks",
} as const;

type AskKind = keyof typeof ROUTES;

export function askPersonTool(kit: ToolKit) {
  const { ref, recordCall, recordResult } = kit;
  return defineTool({
    name: "ask_person",
    label: "Ask person",
    description:
      "Ask a person for something only they can give, without running a command. " +
      "secret: a one-time link that saves a new credential (body as in the secret-drop skill). " +
      "app: a sign-in link that connects one of their apps (body {toolkit}, as in the composio skill). " +
      "access: an approval card asking a credential's owner for access (body as in the request-access skill). " +
      "Returns the API response; relay any url exactly as returned.",
    parameters: Type.Object({
      kind: Type.Union([Type.Literal("secret"), Type.Literal("app"), Type.Literal("access")]),
      body: Type.Record(Type.String(), Type.Unknown()),
    }),
    async execute(callId, params: { kind: AskKind; body: Record<string, unknown> }) {
      const selfApi = ref.current?.selfApi;
      await recordCall(callId, { tool: "ask_person", ...params });
      if (!selfApi)
        return recordResult(
          callId,
          { tool: "ask_person", kind: params.kind, error: "unavailable" },
          text("[error] ask_person isn't available on this turn."),
          true,
        );
      let response;
      try {
        response = await selfApi("POST", ROUTES[params.kind], params.body, ref.abortSignal);
      } catch (error) {
        return recordResult(
          callId,
          { tool: "ask_person", kind: params.kind, error: errMessage(error) },
          text(`[error] ${errMessage(error)}`),
          true,
        );
      }
      const body = typeof response.body === "string" ? response.body : JSON.stringify(response.body);
      const failed = response.status >= 400;
      return recordResult(
        callId,
        { tool: "ask_person", kind: params.kind, status: response.status },
        text(`${failed ? "[error] " : ""}HTTP ${response.status}\n${body}`),
        failed,
      );
    },
  });
}
