import type { DirectoryStore } from "../directory/directory-store.ts";
import type { DurableMap } from "../persistence/durable-map.ts";

export interface DiscordChannelRecord {
  channelId: string;
  guildId: string;
}

export interface DiscordChannels {
  has(channelId: string): Promise<boolean>;
  known(channelIds: readonly string[]): Promise<Set<string>>;
  remember(channelId: string, guildId: string): Promise<void>;
}

export function createDiscordChannels(
  store: DurableMap<DiscordChannelRecord>,
  allowedGuilds: ReadonlySet<string>,
): DiscordChannels {
  const cached = new Set<string>();
  async function known(channelIds: readonly string[]): Promise<Set<string>> {
    if (!allowedGuilds.size) return new Set();
    const found = new Set(channelIds.filter((id) => cached.has(id)));
    const missing = [...new Set(channelIds.filter((id) => !found.has(id)))];
    for (const record of missing.length ? await store.getMany(missing) : [])
      if (allowedGuilds.has(record.guildId)) {
        cached.add(record.channelId);
        found.add(record.channelId);
      }
    return found;
  }
  return {
    known,
    has: async (channelId) => (await known([channelId])).has(channelId),
    async remember(channelId, guildId) {
      if (cached.has(channelId) || !allowedGuilds.has(guildId)) return;
      await store.putIfAbsent(channelId, { channelId, guildId });
      cached.add(channelId);
    },
  };
}

export function withDiscordChannels(
  directory: DirectoryStore,
  channels: Pick<DiscordChannels, "known">,
  isInternal: (principalId: string) => boolean,
): DirectoryStore {
  async function channelMemberships(channelIds: readonly string[], principalId: string) {
    const facts = await directory.channelMemberships(channelIds, principalId);
    const undecided = channelIds.filter((id) => !facts.get(id)?.member && facts.get(id)?.isPrivate === undefined);
    const discord = undecided.length ? await channels.known(undecided) : new Set<string>();
    const member = isInternal(principalId);
    for (const id of discord) facts.set(id, { member, membership: facts.get(id)?.membership, isPrivate: false });
    return facts;
  }
  return {
    ...directory,
    channelMemberships,
    async channelPrivacy(channelId) {
      const known = await directory.channelPrivacy(channelId);
      if (known !== undefined) return known;
      return (await channels.known([channelId])).has(channelId) ? false : undefined;
    },
    async channelMember(channelId, principalId) {
      return (await channelMemberships([channelId], principalId)).get(channelId)?.member === true;
    },
  };
}
