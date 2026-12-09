// search/core.ts — message search (docs/SEARCH.md): the shared rules, line for line the desktop's search.rs (both
// replay testvectors/message-search/vectors.json). Pure: no app imports (Node unit tests: core.test.ts).
//   text      what a message offers to search: its body (the newest edit applied, a reply's quoted fallback dropped),
//             one line (whitespace runs → one space)
//   fold      case- and accent-insensitive form: per code point NFKD, marks (\p{M}) dropped, lowercased; `map` says which
//             code point of the text each folded one came from (hits are marked in the original text)
//   match     every word of the query is in the text (any order, inside words too)
//   snippet   ~160 code points around the first hit, as segments [{t, hit}] ("…" where it was cut)
//   words     the sentences the panel shows (the same bytes in both apps)

export const PAGE = 100; // events per /messages page (a device search)
export const PASS = 1000; // events per pass ("Search further back" adds one more)
export const CORPUS_MAX = 20000; // messages one room's device search keeps in memory
export const RESULTS_MAX = 200; // result rows shown
export const MAX_TERMS = 8;
export const SNIPPET_MAX = 160;
export const SNIPPET_LEAD = 40;
export const QUOTE_MAX = 60;

const SEARCHED_TYPES = new Set(["m.text", "m.notice", "m.emote", "m.file", "m.image", "m.video", "m.audio"]);
const SPACE = new Set([0x20, 0x09, 0x0a, 0x0b, 0x0c, 0x0d, 0x85, 0xa0, 0x2028, 0x2029, 0x3000]);

export interface Seg {
  t: string;
  hit: boolean;
}
export interface Entry {
  id: string;
  sender: string;
  ts: number;
  thread: string;
  text: string;
}
export interface Result {
  id: string;
  sender: string;
  ts: number;
  thread: string;
  segs: Seg[];
}
/** The event shape the rules read (a /messages or /search event, decrypted: matrix-js-sdk's effective event). */
export interface Ev {
  type?: unknown;
  event_id?: unknown;
  sender?: unknown;
  origin_server_ts?: unknown;
  content?: unknown;
}

/** One line: trimmed, every whitespace run one space. */
export function flatten(s: string): string {
  let out = "";
  let sp = false;
  for (const ch of s) {
    if (SPACE.has(ch.codePointAt(0)!)) {
      sp = out.length > 0;
      continue;
    }
    if (sp) out += " ";
    sp = false;
    out += ch;
  }
  return out;
}

function foldChar(ch: string): string {
  return ch.normalize("NFKD").replace(/\p{M}/gu, "").toLowerCase();
}

/** The folded text as code points + for each, the index of the text's code point it came from. */
export function fold(text: string): { norm: number[]; map: number[] } {
  const norm: number[] = [];
  const map: number[] = [];
  let i = 0;
  for (const ch of text) {
    for (const f of foldChar(ch)) {
      norm.push(f.codePointAt(0)!);
      map.push(i);
    }
    i++;
  }
  return { norm, map };
}

export function foldString(text: string): string {
  return String.fromCodePoint(...fold(text).norm);
}

/** The query's words (folded, each once, at most MAX_TERMS). */
export function terms(query: string): string[] {
  const out: string[] = [];
  for (const w of foldString(flatten(query)).split(" ")) {
    if (w.length > 0 && !out.includes(w) && out.length < MAX_TERMS) out.push(w);
  }
  return out;
}

function eqAt(hay: number[], at: number, needle: number[]): boolean {
  for (let k = 0; k < needle.length; k++) if (hay[at + k] !== needle[k]) return false;
  return true;
}

/** Where the words are in `text` (code point ranges [start, end) of the text, sorted, merged), or null when a word is
 *  missing. No words = no match. */
export function hitRanges(text: string, words: string[]): [number, number][] | null {
  if (words.length === 0) return null;
  const { norm, map } = fold(text);
  const raw: [number, number][] = [];
  for (const w of words) {
    const n = Array.from(w, (c) => c.codePointAt(0)!);
    let found = false;
    for (let i = 0; i + n.length <= norm.length; ) {
      if (eqAt(norm, i, n)) {
        raw.push([map[i]!, map[i + n.length - 1]! + 1]);
        found = true;
        i += n.length;
      } else i++;
    }
    if (!found) return null;
  }
  raw.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const out: [number, number][] = [];
  for (const r of raw) {
    const last = out[out.length - 1];
    if (last && r[0] <= last[1]) last[1] = Math.max(last[1], r[1]);
    else out.push([r[0], r[1]]);
  }
  return out;
}

function push(segs: Seg[], t: string, hit: boolean): void {
  if (t.length === 0) return;
  const last = segs[segs.length - 1];
  if (last && last.hit === hit) last.t += t;
  else segs.push({ t, hit });
}

/** The snippet of `text` around its first hit, the hits marked. */
export function snippet(text: string, ranges: [number, number][]): Seg[] {
  const cps = Array.from(text);
  const len = cps.length;
  let start = 0;
  let end = len;
  if (len > SNIPPET_MAX) {
    const first = ranges.length > 0 ? ranges[0]![0] : 0;
    start = Math.max(0, first - SNIPPET_LEAD);
    end = Math.min(len, start + SNIPPET_MAX);
    if (end - start < SNIPPET_MAX) start = Math.max(0, end - SNIPPET_MAX);
  }
  const segs: Seg[] = [];
  if (start > 0) push(segs, "…", false);
  let at = start;
  for (const [a0, b0] of ranges) {
    const a = Math.max(a0, start);
    const b = Math.min(b0, end);
    if (a >= b) continue;
    push(segs, cps.slice(at, a).join(""), false);
    push(segs, cps.slice(a, b).join(""), true);
    at = b;
  }
  push(segs, cps.slice(at, end).join(""), false);
  if (end < len) push(segs, "…", false);
  return segs;
}

const str = (v: unknown): string => (typeof v === "string" ? v : "");
const obj = (v: unknown): Record<string, unknown> => (v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {});

/** A reply's body starts with the quoted original ("> <@a:b> …" lines, then an empty line): dropped. */
function dropReplyFallback(body: string): string {
  if (!body.startsWith("> ")) return body;
  const lines = body.split("\n");
  let i = 0;
  while (i < lines.length && lines[i]!.startsWith(">")) i++;
  if (i < lines.length && lines[i] === "") i++;
  return lines.slice(i).join("\n");
}

export type Item =
  | { kind: "msg"; id: string; sender: string; ts: number; thread: string; text: string }
  | { kind: "edit"; target: string; sender: string; ts: number; text: string }
  | { kind: "unreadable"; id: string }
  | { kind: "unsearchable"; id: string }
  | { kind: "skip" };

/** What one event is for a search. The "N messages" line counts msg, unreadable and unsearchable (a message with no
 *  text to search: a location, a deleted message, a type we don't search); an edit and every other event count never. */
export function itemOf(ev: Ev): Item {
  const type = str(ev.type);
  const id = str(ev.event_id);
  if (type === "m.room.encrypted") return { kind: "unreadable", id };
  if (type !== "m.room.message") return { kind: "skip" };
  const c = obj(ev.content);
  const rel = obj(c["m.relates_to"]);
  const ts = typeof ev.origin_server_ts === "number" ? ev.origin_server_ts : 0;
  const sender = str(ev.sender);
  if (str(rel.rel_type) === "m.replace" && str(rel.event_id)) {
    const nc = obj(c["m.new_content"]);
    const text = flatten(str(nc.body));
    if (!text || !SEARCHED_TYPES.has(str(nc.msgtype))) return { kind: "skip" };
    return { kind: "edit", target: str(rel.event_id), sender, ts, text };
  }
  if (!SEARCHED_TYPES.has(str(c.msgtype))) return { kind: "unsearchable", id };
  let body = str(c.body);
  if (Object.keys(obj(rel["m.in_reply_to"])).length > 0) body = dropReplyFallback(body);
  const text = flatten(body);
  if (!text || !id) return { kind: "unsearchable", id };
  return { kind: "msg", id, sender, ts, thread: str(rel.rel_type) === "m.thread" ? str(rel.event_id) : "", text };
}

/** The searchable messages among `events` (any order), the newest edit of each applied (an edit whose message isn't
 *  among them stands for it), newest first (ts, then id). `messages` = how many events count as messages (each event id
 *  once), `unreadable` = how many of those this device couldn't decrypt. */
export function entriesOf(events: Ev[]): { entries: Entry[]; messages: number; unreadable: number } {
  const msgs = new Map<string, Entry>();
  const edits = new Map<string, { sender: string; ts: number; text: string }>();
  let messages = 0;
  let unreadable = 0;
  const seen = new Set<string>();
  for (const ev of events) {
    const it = itemOf(ev);
    if (it.kind === "msg" || it.kind === "unreadable" || it.kind === "unsearchable") {
      if (it.id && seen.has(it.id)) continue;
      if (it.id) seen.add(it.id);
      messages++;
    }
    if (it.kind === "unreadable") unreadable++;
    else if (it.kind === "msg") {
      if (!msgs.has(it.id)) msgs.set(it.id, { id: it.id, sender: it.sender, ts: it.ts, thread: it.thread, text: it.text });
    } else if (it.kind === "edit") {
      const had = edits.get(it.target);
      if (!had || it.ts > had.ts) edits.set(it.target, { sender: it.sender, ts: it.ts, text: it.text });
    }
  }
  for (const [target, e] of edits) {
    const m = msgs.get(target);
    if (m) {
      if (m.sender === e.sender) m.text = e.text;
    } else msgs.set(target, { id: target, sender: e.sender, ts: e.ts, thread: "", text: e.text });
  }
  const entries = [...msgs.values()].sort((a, b) => b.ts - a.ts || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  return { entries, messages, unreadable };
}

/** The entries that match `query`, in their order, at most RESULTS_MAX; `total` = how many matched. */
export function matchEntries(entries: Entry[], query: string): { results: Result[]; total: number } {
  const words = terms(query);
  const results: Result[] = [];
  let total = 0;
  if (words.length === 0) return { results, total };
  for (const e of entries) {
    const r = hitRanges(e.text, words);
    if (!r) continue;
    total++;
    if (results.length < RESULTS_MAX) results.push({ id: e.id, sender: e.sender, ts: e.ts, thread: e.thread, segs: snippet(e.text, r) });
  }
  return { results, total };
}

/** 1050 → "1,050". */
export function digits(n: number): string {
  const s = String(Math.max(0, Math.floor(n)));
  let out = "";
  for (let i = 0; i < s.length; i++) {
    if (i > 0 && (s.length - i) % 3 === 0) out += ",";
    out += s[i];
  }
  return out;
}

function count(n: number, one: string, many: string): string {
  return n === 1 ? `1 ${one}` : `${digits(n)} ${many}`;
}

export type Mode = "server" | "device";

/** How far the search reached (under the field). `dateLabel` = the oldest searched message's day, as the app writes
 *  days. */
export function reachText(mode: Mode, scanned: number, dateLabel: string, atStart: boolean): string {
  if (mode === "server") return "Searched by your server, across the whole room.";
  if (atStart && scanned === 0) return "This room has no messages this device can search.";
  if (atStart) return `Searched ${count(scanned, "message", "messages")} on this device, back to the start of the room.`;
  return `Searched ${count(scanned, "message", "messages")} on this device, back to ${dateLabel}.`;
}

export function unreadableText(n: number): string {
  if (n <= 0) return "";
  return n === 1
    ? "1 message in that range can't be read on this device (no key), so it wasn't searched."
    : `${digits(n)} messages in that range can't be read on this device (no key), so they weren't searched.`;
}

function quote(query: string): string {
  const q = Array.from(flatten(query));
  return q.length > QUOTE_MAX ? q.slice(0, QUOTE_MAX).join("") + "…" : q.join("");
}

/** The list's empty state: no words yet, or nothing matched. */
export function emptyText(mode: Mode, query: string): string {
  if (terms(query).length === 0)
    return mode === "device"
      ? "Search this room's messages. The room is encrypted, so the search runs on this device and what you type is never sent."
      : "Search this room's messages.";
  return `No messages match “${quote(query)}”.`;
}

export function capText(shown: number, total: number): string {
  return total > shown ? `Showing the newest ${digits(shown)} of ${digits(total)} matches.` : "";
}

export function moreLabel(mode: Mode): string {
  return mode === "server" ? "More results" : "Search further back";
}

/** A failed search's words: `code` = the Matrix errcode ("" = no answer). */
export function errorText(code: string): string {
  if (code === "M_LIMIT_EXCEEDED") return "The server is busy. Try again in a moment.";
  if (code === "M_UNRECOGNIZED") return "This server doesn't offer message search.";
  return "Search failed: the server didn't answer. Try again.";
}
