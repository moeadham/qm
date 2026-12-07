import { utcMinute } from "../util/time.ts";

const DISCORD_EPOCH_MS = 1_420_070_400_000n;
const DISCORD_SNOWFLAKE = /^\d{15,20}$/;

export function isDiscordSnowflake(id: string): boolean {
  return DISCORD_SNOWFLAKE.test(id);
}

export function snowflakeTime(id: string): string {
  return isDiscordSnowflake(id) ? utcMinute(Number((BigInt(id) >> 22n) + DISCORD_EPOCH_MS)) : "";
}
