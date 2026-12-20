// persona.ts — who a person is on screen: the ONE rule for "which picture and which name for this person here", the
// retry rule for a picture fetch, and how big a picture is on a call tile (tile-avatars, 2026-12-17). Every surface that
// draws a person (call tiles, the call strip under a room, the member list, the timeline, the room list's DM faces)
// goes through pictureFor / nameFor, so a change of picture or name reaches all of them the same way.
// Byte-identical vectors: testvectors/persona/vectors.json (desktop: crates/app/src/persona.rs + qml/TilePicture.qml).
import { parseMxc } from "./media-mxc";

export interface MemberState {
  avatar_url?: unknown;
  displayname?: unknown;
}
export interface ProfileState {
  avatar_url?: unknown;
  displayname?: unknown;
}

/** An mxc:// URI with a valid server and media id, else "". */
/** A server name: a host (DNS name, IPv4 or [IPv6]) and an optional :port of digits (review r2: "a.test:abc" passed). */
// server name = a DNS name / IPv4, or a real [IPv6] literal, and an optional port 0-65535 (review r2/r3; desktop the same)
const SERVER_NAME = /^(?:\[([0-9A-Fa-f:.]+)\]|[A-Za-z0-9.-]+)(?::([0-9]{1,5}))?$/;
function isIpv6(h: string): boolean {
  try {
    return new URL(`http://[${h}]/`).hostname.startsWith("[");
  } catch {
    return false;
  }
}
function validServer(server: string): boolean {
  const m = SERVER_NAME.exec(server);
  if (!m) return false;
  if (m[1] !== undefined && !isIpv6(m[1])) return false;
  return m[2] === undefined || Number(m[2]) <= 65535;
}
export function validPicture(v: unknown): string {
  // the whole URI is the picture's key (review r1): a query or fragment would be fetched as part of it and fail forever
  if (typeof v !== "string" || /[?#]/.test(v)) return "";
  const m = parseMxc(v);
  return m && validServer(m.server) ? v : "";
}

/** The room's member event decides when it is known (no picture there = no picture, never an older one); only an
 *  unknown member event falls back to the global profile. `member` null = not known yet. */
export function pictureFor(member: MemberState | null | undefined, profile: ProfileState | null | undefined): string {
  if (member) return validPicture(member.avatar_url);
  if (profile) return validPicture(profile.avatar_url);
  return "";
}

export function localpartOf(userId: string): string {
  const s = userId.startsWith("@") ? userId.slice(1) : userId;
  const i = s.indexOf(":");
  return i >= 0 ? s.slice(0, i) : s;
}

// White space trimmed from both ends of a name: ECMAScript's own (trim / \s), written out so the desktop's list is the
// same one character for character. Hidden = shows nothing: a name made only of these is no name (matrix-js-sdk's
// removeHiddenChars set).
const NAME_SPACE = "\\u0009-\\u000D\\u0020\\u00A0\\u1680\\u2000-\\u200A\\u2028\\u2029\\u202F\\u205F\\u3000\\uFEFF";
const NAME_TRIM = new RegExp(`^[${NAME_SPACE}]+|[${NAME_SPACE}]+$`, "g");
const NAME_HIDDEN = new RegExp(`^[${NAME_SPACE}\\u2000-\\u200F\\u202A-\\u202F\\u0300-\\u036F\\u061C\\u2800\\u2062-\\u2063]*$`);

/** A display name as it is shown (the SDK's cleanup, vectors `rules.name`): the direction overrides U+202D / U+202E are
 *  removed (they would turn the rest of the line around), white space is trimmed from both ends, and a name with nothing
 *  visible left is no name ("": the caller falls back). A non-string is no name. */
export function cleanName(v: unknown): string {
  if (typeof v !== "string") return "";
  const s = v.replace(/[\u202D\u202E]/g, "").replace(NAME_TRIM, "");
  return NAME_HIDDEN.test(s) ? "" : s;
}

/** The member event's display name; else (member event unknown) the profile's; else the localpart. Names are cleaned
 *  (cleanName); a member event whose name cleans to nothing gives the localpart, not the profile's name. */
export function nameFor(userId: string, member: MemberState | null | undefined, profile: ProfileState | null | undefined): string {
  if (member) return cleanName(member.displayname) || localpartOf(userId);
  return cleanName(profile?.displayname) || localpartOf(userId);
}

// ---- retry ------------------------------------------------------------------------------------------------------------

export type FailKind = "transient" | "permanent";
/** HTTP status of a failed picture fetch → how it is retried. 0 = no answer; -1 = the bytes aren't a picture we draw. */
export function classifyFailure(status: number): FailKind {
  if (status === 0 || status === 401 || status === 408 || status === 425 || status === 429 || status >= 500) return "transient";
  return "permanent";
}
/** Seconds before failed fetch number `attempt` (1 = the first failure) is tried again. */
export function retryDelaySeconds(kind: FailKind, attempt: number): number {
  if (kind === "permanent") return 600;
  return Math.min(60, 2 ** Math.max(1, Math.floor(attempt)));
}

// ---- the tile's picture -----------------------------------------------------------------------------------------------

/** The tile's label row (name + marks) at text size 100 %, the margin around the picture, the smallest margin a small tile
 *  keeps, and the smallest picture worth drawing above the label, in px (both apps; persona vectors "tile"). */
export const TILE_LABEL_ROW = 22;
export const TILE_PICTURE_MARGIN = 8;
export const TILE_PICTURE_EDGE = 2;
export const TILE_PICTURE_SMALLEST = 16;
/** asm-1232: a touch screen has no hover: a tap on a picture tile shows its buttons this long (vectors "tileButtons"). */
export const TILE_TAP_REVEAL_MS = 4000;
/** The size the tiles ask the server for (one fetch per person, sharp at every tile size; lists use their own size). */
export const TILE_PICTURE_FETCH = { width: 800, height: 800, method: "scale" as const };

const halfUp = (x: number) => Math.floor(x + 0.5);
/** The label row at the person's text size (1 = 100 %): it grows with the name's text, never shrinks (vectors "labelRow"). */
export function tileLabelRow(textScale: number): number {
  return halfUp(TILE_LABEL_ROW * Math.max(1, Number.isFinite(textScale) ? textScale : 1));
}
/** Camera off: the picture's diameter `d` and its centre's distance from the tile's top `cy` (persona vectors "tile"):
 *  about 80 % of the shorter side, above the label row, never covering it. */
export function tilePicture(w: number, h: number, strip = TILE_LABEL_ROW, margin = TILE_PICTURE_MARGIN, edge = TILE_PICTURE_EDGE): { d: number; cy: number } {
  const short = Math.min(w, h);
  const target = halfUp(short * 0.8);
  const fit = Math.min(w - 2 * margin, h - strip - 2 * margin);
  const room = Math.min(w - 2 * edge, h - strip - 2 * edge);
  // too small for a picture above the label: what fits above it, none below half the smallest (never on the label)
  if (room < TILE_PICTURE_SMALLEST) return { d: room * 2 >= TILE_PICTURE_SMALLEST ? room : 0, cy: halfUp((h - strip) / 2) };
  const floor = Math.min(halfUp(short * 0.5), room);
  return { d: Math.max(0, Math.max(floor, Math.min(target, fit))), cy: halfUp((h - strip) / 2) };
}

// ---- adapters (duck-typed: the js-sdk Room / MatrixClient, or a test double) -------------------------------------------

interface MemberEventLike {
  getContent(): Record<string, unknown>;
}
interface RoomLike {
  getMember(userId: string): { events?: { member?: MemberEventLike | null } } | null;
}
interface ClientLike {
  getUserId?(): string | null;
}

/** Global profiles as the server answered them (GET /profile), per signed-in account and user. Review r1: the SDK's User
 *  object is NOT the global profile (its memory store copies a member's per-room picture into it), so a room whose member
 *  event isn't loaded yet could show the person's picture from ANOTHER room. Filled by the call engine for participants
 *  whose member event isn't known (fetchMissingProfiles); until an answer is here such a person shows initials. Review
 *  r2: keyed by the viewing account too, so a sign-out and a sign-in as someone else never reuses the first account's
 *  answers. */
const globalProfiles = new Map<string, ProfileState>();
const profileKey = (viewer: string, userId: string) => `${viewer}\n${userId}`;
export function noteGlobalProfile(viewer: string, userId: string, p: ProfileState | null): void {
  if (p) globalProfiles.set(profileKey(viewer, userId), p);
  else globalProfiles.delete(profileKey(viewer, userId));
}
export function knownGlobalProfile(viewer: string, userId: string): boolean {
  return globalProfiles.has(profileKey(viewer, userId));
}
/** Forget every answer (the call view closed, or sign-out): the next call asks again, so a change made meanwhile shows
 *  (review r3). */
export function forgetGlobalProfiles(): void {
  globalProfiles.clear();
}

/** The person's current m.room.member content in this room, or null when the client doesn't have it (lazy members). */
export function memberStateOf(room: RoomLike | null | undefined, userId: string): MemberState | null {
  const ev = room?.getMember?.(userId)?.events?.member;
  if (!ev) return null;
  const c = ev.getContent?.() ?? {};
  return { avatar_url: c.avatar_url, displayname: c.displayname };
}
/** What the client knows of the person's global profile (only used while their member event isn't known). */
export function profileStateOf(client: ClientLike | null | undefined, userId: string): ProfileState | null {
  const viewer = client?.getUserId?.();
  if (!viewer) return null;
  return globalProfiles.get(profileKey(viewer, userId)) ?? null;
}
/** pictureFor / nameFor for a person in a room. */
export function personIn(client: ClientLike | null | undefined, room: RoomLike | null | undefined, userId: string): { picture: string; name: string; known: boolean } {
  const m = memberStateOf(room, userId);
  const p = m ? null : profileStateOf(client, userId);
  return { picture: pictureFor(m, p), name: nameFor(userId, m, p), known: !!m };
}
