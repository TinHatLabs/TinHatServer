// inlineImage.ts — which bytes a timeline picture shows (ui-audit ws09, 2026-12-06). The desktop's
// crates/app/src/inline_image.rs; both run testvectors/inline-image/vectors.json (byte-identical in both repos).
//
// Before: every inline m.image was downloaded whole and handed to <img> (a 12 MP phone photo = ~5 MB down and ~46 MB of
// decoded pixels for a bubble at most 360 px tall). Now the fetch box is the picture's size in the bubble (displaySize)
// in DEVICE pixels (imageBox: × the device pixel ratio, rounded up to 128 px steps). An unencrypted picture bigger than
// the box comes from the server's thumbnailer at that box (method=scale); an encrypted one uses the event's own encrypted
// thumbnail (info.thumbnail_file) when it is big enough and is NEVER sent to the server's thumbnailer; animated types,
// pictures that already fit, and thumbnails whose real size turns out too small (covers) use the full file. When the
// server shrank a bigger picture but not enough, its limit is remembered for the session (choose's serverMax) and later
// pictures that need more skip the thumbnail. The lightbox always gets the full file.

export const STEP = 128;

export type Box = { w: number; h: number };
export type Pick = "full" | "server" | "thumb";
export interface InlineMsg {
  mimetype: string;
  w: number;
  h: number;
  encrypted: boolean;
  /** set when an encrypted message carries a thumbnail_file ({0,0} = its size not given) */
  thumb: { w: number; h: number } | null;
}

/** The device-pixel box: dpr ≤ 0 / missing = 1, held to 1..4; each side rounded UP to STEP (at least one step). */
export function imageBox(capW: number, capH: number, dpr: number): Box {
  const d = Number.isFinite(dpr) && dpr > 0 ? Math.min(4, Math.max(1, dpr)) : 1;
  const side = (v: number) => Math.max(STEP, Math.ceil(((Number.isFinite(v) ? Math.max(0, v) : 0) * d) / STEP) * STEP);
  return { w: side(capW), h: side(capH) };
}

/** A type a thumbnail would freeze (or no type at all: it may be one). */
export function animated(mime: string): boolean {
  const m = (mime || "").toLowerCase();
  return !m || m.includes("gif") || m.includes("webp") || m.includes("apng");
}

function need(nat: [number, number], box: Box): [number, number] | null {
  const [w, h] = nat;
  if (!(w > 0) || !(h > 0)) return null;
  const f = Math.min(1, box.w / w, box.h / h);
  const r = (v: number) => Math.max(1, Math.floor(v * f + 0.5));
  return [r(w), r(h)];
}

/** Is a thumbnail of real size `got` sharp enough for a picture of natural size `nat` ([0,0] = unknown) in `box`?
 *  Judged on the long side (a thumbnail may be EXIF-rotated against the event's size), 2 px of rounding allowed. */
/** The picture's size in the bubble (logical px): its natural size fitted into the cap; unknown = the cap. The fetch
 *  box is imageBox(display, dpr), so a wider bubble asks for nothing new for a height-bound picture. */
export function displaySize(nat: [number, number], cap: Box): Box {
  const n = need(nat, cap);
  return n ? { w: n[0], h: n[1] } : { w: cap.w, h: cap.h };
}

export function covers(nat: [number, number], box: Box, got: [number, number]): boolean {
  const [gw, gh] = got;
  if (!(gw > 0) || !(gh > 0)) return false;
  const n = need(nat, box);
  if (!n) return gw + 2 >= box.w || gh + 2 >= box.h;
  return Math.max(gw, gh) + 2 >= Math.max(n[0], n[1]);
}

/** The rule (vectors `choose`). `serverMax` = the long side of the largest thumbnail this server gave when asked for
 *  more (learned this session, 0 = unknown): a picture that needs more goes straight to the file. */
export function choose(m: InlineMsg, box: Box, serverMax = 0): Pick {
  if (animated(m.mimetype)) return "full";
  if (m.w > 0 && m.h > 0 && m.w <= box.w && m.h <= box.h) return "full";
  if (m.encrypted) {
    if (!m.thumb) return "full";
    if (m.thumb.w > 0 && m.thumb.h > 0 && !covers([m.w, m.h], box, [m.thumb.w, m.thumb.h])) return "full";
    return "thumb";
  }
  if (serverMax > 0) {
    const n = need([m.w, m.h], box);
    if (!n || Math.max(n[0], n[1]) > serverMax + 2) return "full";
  }
  return "server";
}

let learned = 0;
/** The server's thumbnail limit learned this session (choose's serverMax). */
export const learnedServerMax = () => learned;
/** A server thumbnail of a bigger picture came back too small: remember the server's largest. */
export function noteServerThumb(nat: [number, number], got: [number, number]): void {
  if (nat[0] > 0 && nat[1] > 0 && got[0] > 0 && got[1] > 0 && Math.max(nat[0], nat[1]) > Math.max(got[0], got[1]) + 2)
    learned = Math.max(learned, got[0], got[1]);
}

const dim = (v: unknown) => (typeof v === "number" && v > 0 ? Math.floor(v) : 0);

/** Read an m.image content. `thumb` only for an encrypted message carrying a thumbnail_file (a plain thumbnail_url is
 *  not used: the server's thumbnailer gives the right size instead). */
export function msgOf(content: Record<string, unknown>): InlineMsg {
  const info = (content.info && typeof content.info === "object" ? content.info : {}) as Record<string, unknown>;
  const encrypted = !!content.file && typeof content.file === "object";
  const ti = (info.thumbnail_info && typeof info.thumbnail_info === "object" ? info.thumbnail_info : {}) as Record<string, unknown>;
  const thumb = encrypted && info.thumbnail_file && typeof info.thumbnail_file === "object" ? { w: dim(ti.w), h: dim(ti.h) } : null;
  return { mimetype: typeof info.mimetype === "string" ? info.mimetype : "", w: dim(info.w), h: dim(info.h), encrypted, thumb };
}
