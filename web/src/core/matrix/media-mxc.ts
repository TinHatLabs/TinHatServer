// media-mxc.ts — parse an mxc:// URI (no imports: shared by media.ts and the pure persona rule, persona.ts).
export function parseMxc(mxc: string | null | undefined): { server: string; mediaId: string } | null {
  if (!mxc || !mxc.startsWith("mxc://")) return null;
  const rest = mxc.slice(6);
  const slash = rest.indexOf("/");
  if (slash <= 0 || slash === rest.length - 1) return null;
  const server = rest.slice(0, slash);
  const mediaId = rest.slice(slash + 1).split(/[?#]/)[0]!;
  if (!/^[A-Za-z0-9._:\-[\]]+$/.test(server) || !/^[A-Za-z0-9_-]+$/.test(mediaId)) return null;
  return { server, mediaId };
}
