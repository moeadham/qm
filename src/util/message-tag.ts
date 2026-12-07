export function xmlEscape(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

export function xmlAttrEscape(s: string): string {
  return xmlEscape(s).replace(/"/g, "&quot;");
}

const DISCORD_EPOCH_MS = 1_420_070_400_000n;
const DISCORD_SNOWFLAKE = /^\d{15,20}$/;

export function isDiscordSnowflake(id: string): boolean {
  return DISCORD_SNOWFLAKE.test(id);
}

export function messageTimeMs(ts: string | undefined): number | undefined {
  if (!ts) return undefined;
  if (isDiscordSnowflake(ts)) {
    const ms = Number((BigInt(ts) >> 22n) + DISCORD_EPOCH_MS);
    return ms > 0 ? ms : undefined;
  }
  const seconds = Number.parseFloat(ts);
  return Number.isFinite(seconds) && seconds > 0 ? Math.floor(seconds * 1000) : undefined;
}

export function isoFromTs(ts: string | undefined): string {
  const ms = messageTimeMs(ts);
  return ms === undefined ? "" : new Date(ms).toISOString();
}

export interface MessageTagAttrs {
  id?: string;
  from?: "human" | "agent" | "bot";
  author?: string;
  authorId?: string;
  via?: string;
  sentAt?: string;
  thread?: string;
  overheard?: boolean;
  trigger?: boolean;
  mentions?: Record<string, string>;
}

export function speakerAttrs(
  name: string | undefined,
  from?: MessageTagAttrs["from"],
): Pick<MessageTagAttrs, "author" | "via"> {
  const trimmed = name?.trim();
  if (!trimmed) return {};
  return from === "agent" ? { via: trimmed } : { author: trimmed };
}

export function messageTag(attrs: MessageTagAttrs, body: string, files?: readonly string[]): string {
  const parts = [
    attrs.overheard ? `overheard="true"` : "",
    attrs.id ? `id="${xmlAttrEscape(attrs.id)}"` : "",
    attrs.from ? `from="${attrs.from}"` : "",
    attrs.author ? `author="${xmlAttrEscape(attrs.author)}"` : "",
    attrs.authorId ? `author-id="${xmlAttrEscape(attrs.authorId)}"` : "",
    attrs.via ? `via="${xmlAttrEscape(attrs.via)}"` : "",
    attrs.sentAt ? `sent-at="${attrs.sentAt}"` : "",
    attrs.thread ? `thread="${xmlAttrEscape(attrs.thread)}"` : "",
    files?.length ? `files="${xmlAttrEscape(files.join(", "))}"` : "",
    attrs.mentions && Object.keys(attrs.mentions).length
      ? `mentions="${xmlAttrEscape(
          Object.entries(attrs.mentions)
            .map(([id, name]) => `${id}=${name}`)
            .join(","),
        )}"`
      : "",
    attrs.trigger ? `trigger="true"` : "",
  ]
    .filter(Boolean)
    .join(" ");
  return `<message ${parts}>${xmlEscape(body)}</message>`;
}
