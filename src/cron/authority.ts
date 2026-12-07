import type { TriggerSpec } from "../triggers/run-trigger.ts";
import { actsAsScope } from "../types.ts";

type TriggerAuthority = Pick<TriggerSpec, "owner" | "ownerScopeId" | "botActor">;

export function cronTriggerAuthority(cron: TriggerAuthority): TriggerAuthority {
  return {
    owner: cron.owner,
    ownerScopeId: cron.ownerScopeId,
    ...(cron.botActor ? { botActor: true } : {}),
  };
}

export function cronRuntimeActor(cron: TriggerAuthority): string | undefined {
  return cron.botActor || actsAsScope(cron.owner, cron.ownerScopeId) ? undefined : cron.owner;
}
