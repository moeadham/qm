import type { DeliveryStore } from "../delivery/delivery-store.ts";
import { principalDestination, reachEnqueue } from "../reach/reach.ts";
import { isSystemActor, type Destination, type TurnRequest } from "../types.ts";
import { NON_WEB_PATHS, type Surface, type SurfacePromptHints } from "../surfaces/contract.ts";

export const DISCORD = "discord";

const DISCORD_PROMPT_HINTS: SurfacePromptHints = {
  mentionSyntax:
    "To @-mention on Discord, use `<@123…>` with the person's numeric Discord id. A typed `@name` is plain text and pings no one; @here/@everyone and role mentions never ping.",
  linkSyntax: `Use Markdown links: \`[label](https://example.com)\`. Discord shows ordinary Markdown, not web cards, so ${NON_WEB_PATHS}.`,
  autonomousStyle:
    "You're on Discord: keep each posted message to at most two sentences unless asked for more. You see only a recent window here; use `POST $AGENT_API_URL/v1/surface-context` to reach further back in this conversation.",
  conversationStyle:
    "- This is Discord: keep each reply to a couple of sentences unless they ask for more.\n- Each Discord thread or DM is its own session, so `history` only searches this one. If someone refers to something you can't find here (an earlier request, a file, a brief), read the Discord history with `POST $AGENT_API_URL/v1/surface-context` (no body reads this conversation; use `before`/`match` to page) before asking them to repeat it.",
};

const containerOf = (target: string): string => target.split(":")[0]!;

export function createDiscordSurface(deps: { deliveries: DeliveryStore }): Surface<null> {
  return {
    kind: DISCORD,
    label: "Discord",
    capabilities: {
      mirrored: false,
      servesContext: true,
      liveReplies: false,
      nativeActor: false,
      externalParticipants: false,
      textOnly: false,
    },
    toolLimits: { groupDms: false, searchAsPerson: false, reachChannels: false },
    promptHints: DISCORD_PROMPT_HINTS,
    async post(ref, message, idempotencyKey) {
      if (idempotencyKey.startsWith("run:"))
        throw new Error(`discord surface post: reserved idempotency key ${idempotencyKey}`);
      await reachEnqueue({
        deliveries: deps.deliveries,
        destination: { type: DISCORD, target: ref.thread ?? ref.container },
        text: message.text,
        ...(message.attachments ? { attachments: message.attachments } : {}),
        idempotencyKey,
        provenance: message.provenance,
      });
    },
    containerOf,
    principalFor: (user) => user.principal,
    mention: (user) => `<@${user.id}>`,
    native: () => null,
  };
}

export function discordApprovalCardRoute(request: Pick<TurnRequest, "actor">): Destination | undefined {
  const actorId = request.actor.externalId;
  return actorId && !isSystemActor(actorId) ? principalDestination(actorId, actorId) : undefined;
}
