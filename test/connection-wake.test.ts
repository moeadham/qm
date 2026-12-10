import { test } from "node:test";
import assert from "node:assert/strict";
import { createConnectionWake, privateWakeTarget } from "../src/connectors/connection-wake.ts";
import { createDeliveryStore } from "../src/delivery/delivery-store.ts";
import { createIdempotencyStore } from "../src/idempotency/idempotency-store.ts";
import { createIdentityService } from "../src/identity/identity-service.ts";
import { personalScope, scopeId, type Session, type TurnRequest } from "../src/types.ts";
import { testMap } from "./support/test-database.ts";

const known: Record<string, Partial<Session>> = {
  mine: { scopeId: personalScope("U1"), threadRef: "web:U1:mine", surface: "web" },
  shared: { scopeId: "channel:C1", threadRef: "C1:1", surface: "web" },
  slackDm: { scopeId: personalScope("U1"), threadRef: "D1", surface: "slack" },
};

function harness(recent: string[]) {
  const turns: TurnRequest[] = [];
  let arrived = (): void => {};
  const wake = createConnectionWake({
    deliveries: createDeliveryStore(),
    idempotency: createIdempotencyStore(testMap()),
    identity: createIdentityService(testMap(), { externalMembers: testMap() }),
    run: async (req) => {
      turns.push(req);
      arrived();
      return { status: "ok", reply: "ideas" };
    },
    sessions: {
      getForParticipant: async (id: string) => (known[id] ?? null) as Session | null,
      listParticipantPage: async () => ({
        sessions: recent.map((threadRef) => ({ threadRef }) as Session),
        next: null,
      }),
      getOrCreateByThread: async (threadRef: string) => ({ id: "created", threadRef }) as Session,
      addParticipant: async () => {},
      participantScopes: async () => [],
    },
  });
  const next = (link: Parameters<typeof wake>[0]) =>
    new Promise<TurnRequest>((resolve) => {
      arrived = () => resolve(turns.at(-1)!);
      wake(link);
    });
  return { next, turns };
}

test("a new connection wakes the person's own web conversation once, or the person's own DM that asked, never a shared one", async () => {
  const h = harness(["web:U1:recent"]);
  const turn = await h.next({ principal: "U1", connector: "gmail", linkId: "composio:ca_1", sessionId: "mine" });
  assert.equal(turn.conversation.threadRef, "web:U1:mine");
  assert.equal(turn.displayText, "Connected gmail");
  assert.equal(turn.origin?.kind, "automation");
  assert.match(turn.text, /^<wake reason="connection" surface="connection" connector="gmail"/);
  const shared = await h.next({ principal: "U1", connector: "notion", linkId: "composio:ca_2", sessionId: "shared" });
  assert.equal(shared.conversation.threadRef, "web:U1:recent");
  const slackDm = await h.next({ principal: "U1", connector: "exa", linkId: "composio:ca_3", sessionId: "slackDm" });
  assert.equal(slackDm.conversation.threadRef, "web:U1:recent");
  const dm = { type: "discord", target: "D9", audienceScopeId: personalScope("U1") };
  const asked = await h.next({
    principal: "U1",
    connector: "linear",
    linkId: "oauth:n1",
    target: { threadRef: "discord:dm:D9", destination: dm },
  });
  assert.equal(asked.conversation.threadRef, "discord:dm:D9");
  assert.equal(asked.origin?.kind === "automation" ? asked.origin.destination?.target : null, "D9");
  h.next({ principal: "U1", connector: "gmail", linkId: "composio:ca_1", sessionId: "mine" });
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(h.turns.length, 4);
});

test("only the person's own DM conversation captures a wake target when it mints a link", () => {
  const dm = { type: "discord", target: "D9", audienceScopeId: personalScope("U1") };
  const cap = {
    actorId: "U1",
    scopeId: personalScope("U1"),
    threadRef: "discord:dm:D9",
    origin: "conversation",
    destination: dm,
    exp: 0,
  } as const;
  assert.deepEqual(privateWakeTarget(cap), { threadRef: "discord:dm:D9", destination: dm });
  for (const other of [
    { destination: { ...dm, audienceScopeId: scopeId("channel", "C1") } },
    { origin: "cron" as const },
    { threadRef: "agent:main:subagent:abc" },
  ])
    assert.equal(privateWakeTarget({ ...cap, ...other }), undefined);
});

test("a person with no web conversation gets a new one for the wake", async () => {
  const turn = await harness([]).next({ principal: "U1", connector: "Google", linkId: "oauth:n1" });
  assert.match(turn.conversation.threadRef, /^web:U1:/);
});
