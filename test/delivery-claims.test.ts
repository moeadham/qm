import { test } from "node:test";
import assert from "node:assert/strict";
import { drainClaimedDeliveries } from "../src/surfaces/delivery-claims.ts";

test("a failed delivery claim is logged with its surface and type instead of vanishing", async (t) => {
  const warned: string[] = [];
  t.mock.method(console, "warn", (line: string) => void warned.push(line));
  const delivered = await drainClaimedDeliveries({
    claim: async () => {
      throw new Error("connection reset");
    },
    types: ["discord"],
    claimMs: 15_000,
    deliver: async () => {},
    label: "discord",
  });
  assert.equal(delivered, 0);
  assert.ok(
    warned.some((line) => line.includes("discord: claim discord deliveries") && line.includes("connection reset")),
  );
});
