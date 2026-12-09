const CHAT_SURFACES: ReadonlySet<string> = new Set(["slack", "discord"]);

export function isChatSurface(surface: string | undefined): boolean {
  return surface !== undefined && CHAT_SURFACES.has(surface);
}
