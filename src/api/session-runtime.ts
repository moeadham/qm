import { recordAuditInBinding, type AuditLog } from "../audit/audit-log.ts";
import type { RuntimeChoice } from "../agent/agent.ts";
import type { SessionStore } from "../sessions/session-store.ts";
import type { Session } from "../types.ts";
import { availableRuntime, userRuntimeConfigBody, validateRuntimeChoice, type RuntimeDeps } from "./runtime-config.ts";

export async function setSessionRuntime(
  deps: {
    sessions: Pick<SessionStore, "setRuntime">;
    runtime: RuntimeDeps;
    auditLog?: Pick<AuditLog, "record" | "recordMany">;
  },
  session: Session,
  principalId: string,
  choice: RuntimeChoice | null,
): Promise<{ ok: true; session: Session } | { ok: false; error: string }> {
  let modelId: string;
  if (choice) {
    const invalid = validateRuntimeChoice(choice);
    if (invalid) return { ok: false, error: invalid };
    const available = await availableRuntime({ deps: deps.runtime }, session.scopeId, choice, undefined, principalId);
    if ("error" in available) return { ok: false, error: available.error };
    modelId = available.choice.modelId;
  } else {
    modelId = (await userRuntimeConfigBody({ deps: deps.runtime }, session.scopeId, principalId)).effective.modelId;
  }
  const runtime = { modelId };
  await deps.sessions.setRuntime(session.id, runtime);
  recordAuditInBinding(deps.auditLog, {
    at: Date.now(),
    principalId,
    action: "session-runtime.update",
    resource: session.id,
    scopeLabel: session.scopeId,
  });
  return { ok: true, session: { ...session, runtime } };
}
