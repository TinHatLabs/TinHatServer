// search/session.ts — message search (docs/SEARCH.md): gathers the messages for the open room's search; the desktop's
// search_ctl.rs SearchController, step for step. The rules and every sentence are core.ts (shared vectors).
//   server   an unencrypted room: the homeserver's /search for this room, newest first; "More results" = next_batch.
//            The query goes to your own server, which already has these messages.
//   device   an encrypted room (or one whose encryption isn't known: fail closed): the room's history fetched backwards
//            100 events a page (/messages: ciphertext), decrypted HERE with this device's keys, PASS events per pass
//            ("Search further back" = one more pass); matching runs locally as you type over everything scanned.
//            Neither the query nor any message text leaves the device. The scanned messages are kept in memory only
//            (slimmed to what search reads, at most CORPUS_MAX messages, one room: dropped when another room's search
//            starts, at sign-out or reload). Nothing is written to storage.
// The mode is decided again at the REQUEST boundary: before every server page (a fresh search and "More results") the
// room's encryption is read again (serverPageChecked); anything but known-unencrypted (encrypted since the search opened,
// not known, an error) turns this search into a device search for good, drops the server's pending work and never sends
// the words. Opening the same room's search again re-reads it too. The desktop's search_ctl.rs does the same.
import { Method, type MatrixClient, type MatrixEvent } from "matrix-js-sdk";
import { peekClient } from "@/core/matrix";
import * as S from "./core";

export interface Row {
  id: string;
  sender: string;
  name: string;
  avatar: string | null;
  ts: number;
  thread: string;
  segs: S.Seg[];
}
export interface View {
  roomId: string;
  mode: S.Mode | null; // null = not known yet (nothing is sent until it is)
  rows: Row[];
  busy: boolean;
  pending: boolean;
  canMore: boolean;
  moreLabel: string;
  emptyText: string;
  noteText: string;
  capText: string;
  errorText: string;
  searched: boolean;
  scanned: number;
  atStart: boolean;
  oldestTs: number;
}

/** What search reads of an event, nothing more (formatted bodies, media keys and the rest are dropped). A message this
 *  device couldn't decrypt stays m.room.encrypted (counted as unreadable). */
export function slim(ev: MatrixEvent): S.Ev {
  const failed = ev.isDecryptionFailure() || (ev.getType() === "m.room.encrypted" && !ev.getClearContent());
  const c = (failed ? {} : (ev.getOriginalContent() as Record<string, unknown>)) ?? {};
  const content: Record<string, unknown> = {};
  for (const k of ["msgtype", "body", "m.relates_to"]) if (c[k] !== undefined) content[k] = c[k];
  const nc = c["m.new_content"] as Record<string, unknown> | undefined;
  if (nc && typeof nc === "object") content["m.new_content"] = { msgtype: nc.msgtype, body: nc.body };
  return { type: failed ? "m.room.encrypted" : ev.getType(), event_id: ev.getId(), sender: ev.getSender(), origin_server_ts: ev.getTs(), content };
}

/** "server" only on positive evidence that the room is unencrypted: the room's state has no m.room.encryption AND the
 *  crypto store says false (an explicit false, not undefined) AND the room's state still has none after that lookup
 *  (an encryption event that arrived meanwhile counts). No room, no crypto (not initialised), anything else or a
 *  throw → "device". The desktop's search_ctl.rs sends only on an explicit NotEncrypted the same way. */
export async function modeOf(c: MatrixClient, roomId: string): Promise<S.Mode> {
  try {
    if (c.getRoom(roomId)?.hasEncryptionStateEvent() !== false) return "device";
    const crypto = c.getCrypto();
    if (!crypto) return "device";
    if ((await crypto.isEncryptionEnabledInRoom(roomId)) !== false) return "device";
    if (c.getRoom(roomId)?.hasEncryptionStateEvent() !== false) return "device";
    return "server";
  } catch {
    return "device";
  }
}

const errcodeOf = (e: unknown): string => (e && typeof e === "object" && typeof (e as { errcode?: unknown }).errcode === "string" ? (e as { errcode: string }).errcode : "");

/** One /messages pass back from `from` (null = the newest): at most PASS events, decrypted here, slimmed. An error after
 *  some pages keeps what was fetched (the next pass resumes from there). */
export async function devicePass(c: MatrixClient, roomId: string, from: string | null): Promise<{ evs: S.Ev[]; token: string | null; atStart: boolean; err: string | null }> {
  const out: S.Ev[] = [];
  let token = from;
  let requests = 0;
  const mapper = c.getEventMapper();
  while (out.length < S.PASS && requests < (S.PASS / S.PAGE) * 3) {
    requests++;
    let res: { chunk?: unknown[]; end?: string };
    try {
      res = (await c.http.authedRequest(Method.Get, `/rooms/${encodeURIComponent(roomId)}/messages`, {
        dir: "b",
        limit: String(S.PAGE),
        filter: JSON.stringify({ types: ["m.room.message", "m.room.encrypted"] }),
        ...(token ? { from: token } : {}),
      })) as { chunk?: unknown[]; end?: string };
    } catch (e) {
      console.warn("[search] /messages failed", errcodeOf(e));
      return { evs: out, token, atStart: false, err: errcodeOf(e) };
    }
    const evs = (res.chunk ?? []).map((e) => mapper(e as never));
    await Promise.all(evs.map((e) => c.decryptEventIfNeeded(e).catch(() => undefined)));
    for (const e of evs) out.push(slim(e));
    if (!res.end || res.end === token) return { evs: out, token: null, atStart: true, err: null };
    token = res.end;
  }
  return { evs: out, token, atStart: false, err: null };
}

/** One page of the server's /search for `term` in this room. Only serverPageChecked calls it. */
async function serverPage(c: MatrixClient, roomId: string, term: string, next: string | null): Promise<{ evs: S.Ev[]; next: string | null }> {
  const res = (await c.http.authedRequest(Method.Post, "/search", next ? { next_batch: next } : undefined, {
    search_categories: { room_events: { search_term: term, filter: { rooms: [roomId] }, order_by: "recent" } },
  })) as { search_categories?: { room_events?: { results?: { result?: unknown }[]; next_batch?: string } } };
  const re = res.search_categories?.room_events ?? {};
  const mapper = c.getEventMapper();
  const evs = (re.results ?? []).filter((r) => r && r.result).map((r) => slim(mapper(r.result as never)));
  return { evs, next: re.next_batch ?? null };
}

/** The request boundary: the room's encryption read again right before the words would go to the server; only a room
 *  known to be unencrypted gets them. → the page, or "device" (encrypted / not known / an error: nothing was sent).
 *  The desktop's search_ctl.rs server_page_checked. */
export async function serverPageChecked(c: MatrixClient, roomId: string, term: string, next: string | null): Promise<{ evs: S.Ev[]; next: string | null } | "device"> {
  let mode: S.Mode = "device";
  try {
    mode = await modeOf(c, roomId);
  } catch {
    mode = "device";
  }
  if (mode !== "server") return "device";
  return serverPage(c, roomId, term, next);
}

// ---- the session: one room at a time (another room drops the previous one's scanned messages) ----
interface State {
  client: MatrixClient | null; // another account (sign-out → sign-in in the same page) starts over
  roomId: string;
  mode: S.Mode | null;
  query: string;
  seq: number;
  events: S.Ev[];
  scanned: number;
  unreadable: number;
  from: string | null;
  atStart: boolean;
  serverQuery: string;
  nextBatch: string | null;
  failed: boolean;
  busy: boolean;
  searched: boolean;
  error: string;
  oldestTs: number;
  entries: S.Entry[];
}
const fresh = (roomId: string, seq: number): State => ({ client: peekClient() ?? null, roomId, mode: null, query: "", seq, events: [], scanned: 0, unreadable: 0, from: null, atStart: false, serverQuery: "", nextBatch: null, failed: false, busy: false, searched: false, error: "", oldestTs: 0, entries: [] });
let st: State = fresh("", 0);
let view: View | null = null;
const subs = new Set<() => void>();
const emit = () => {
  view = null;
  for (const f of subs) f();
};
export const subscribe = (f: () => void): (() => void) => {
  subs.add(f);
  return () => subs.delete(f);
};

const same = (a: string[], b: string[]) => a.length === b.length && a.every((x, i) => x === b[i]);

export function getView(): View {
  if (view) return view;
  const mode = st.mode;
  const q = st.query;
  const words = S.terms(q);
  let results: S.Result[] = [];
  let total = 0;
  if (mode === "server") {
    if (words.length > 0 && same(S.terms(st.serverQuery), words)) {
      results = st.entries.slice(0, S.RESULTS_MAX).map((e) => ({ id: e.id, sender: e.sender, ts: e.ts, thread: e.thread, segs: S.snippet(e.text, S.hitRanges(e.text, words) ?? []) }));
      total = st.entries.length;
    }
  } else if (mode === "device") ({ results, total } = S.matchEntries(st.entries, q));
  const room = peekClient()?.getRoom(st.roomId) ?? null;
  const rows: Row[] = results.map((r) => {
    const m = room?.getMember(r.sender);
    const n = m?.rawDisplayName || m?.name;
    return { ...r, name: n && n !== r.sender ? n : r.sender.replace(/^@/, "").split(":")[0] ?? "", avatar: m?.getMxcAvatarUrl() ?? null };
  });
  const m: S.Mode = mode ?? "device";
  view = {
    roomId: st.roomId,
    mode,
    rows,
    busy: st.busy,
    pending: mode !== "device" && words.length > 0 && !same(S.terms(st.serverQuery), words),
    canMore: mode === "server" ? !!st.nextBatch && words.length > 0 : mode === "device" && !st.atStart && st.searched && st.scanned < S.CORPUS_MAX,
    moreLabel: S.moreLabel(m),
    emptyText: mode ? S.emptyText(mode, q) : "", // still reading whether the room is encrypted: no sentence yet (search_ctl.rs)
    noteText: mode === "device" ? S.unreadableText(st.unreadable) : "",
    capText: S.capText(rows.length, total),
    errorText: st.error,
    searched: st.searched,
    scanned: st.scanned,
    atStart: st.atStart,
    oldestTs: st.oldestTs,
  };
  return view;
}

export function openRoom(roomId: string): void {
  if (st.roomId === roomId && roomId && st.client === (peekClient() ?? null)) {
    // the same room again: it may have been encrypted while its search stayed open (only server → device; the words
    // and what was scanned stay)
    const c = peekClient();
    if (c && st.mode === "server") {
      const seq = st.seq;
      void modeOf(c, roomId).then(
        (mode) => {
          if (st.seq === seq && st.mode === "server" && mode !== "server") toDevice();
        },
        () => {
          if (st.seq === seq && st.mode === "server") toDevice();
        },
      );
    }
    return;
  }
  st = fresh(roomId, st.seq + 1);
  emit();
  const c = peekClient();
  if (!c || !roomId) return;
  const seq = st.seq;
  void modeOf(c, roomId).then((mode) => {
    if (st.seq !== seq) return;
    st.mode = mode;
    emit();
    if (st.query) {
      // words typed while the mode was being read
      setQuery(st.query);
      if (mode === "server") search();
    }
  });
}

export function setQuery(text: string): void {
  st.query = text;
  const start = st.mode === "device" && !st.searched && !st.busy && S.terms(text).length > 0;
  emit();
  if (start) deviceMore();
}

export function search(): void {
  if (!st.roomId || !st.mode) return;
  if (st.mode === "server") serverSearch(false);
  else if (!st.searched || st.failed) deviceMore();
  else emit();
}

export function more(): void {
  if (st.mode === "server") serverSearch(true);
  else if (st.mode === "device") deviceMore();
}

function serverSearch(isMore: boolean): void {
  const c = peekClient();
  if (!c || S.terms(st.query).length === 0) return;
  const term = S.flatten(st.query);
  const next = isMore ? st.nextBatch : null;
  if (isMore && !next) return;
  const seq = ++st.seq;
  const roomId = st.roomId;
  st.busy = true;
  st.error = "";
  emit();
  serverPageChecked(c, roomId, term, next).then(
    (page) => {
      if (st.seq !== seq) return;
      if (page === "device") return toDevice();
      const { evs, next: nb } = page;
      st.events = isMore ? [...st.events, ...evs] : evs;
      st.nextBatch = nb;
      st.serverQuery = term;
      st.failed = false;
      st.busy = false;
      st.searched = true;
      st.entries = S.entriesOf(st.events).entries;
      emit();
    },
    (e) => {
      if (st.seq !== seq) return;
      console.warn("[search] /search failed", errcodeOf(e));
      st.failed = true;
      st.busy = false;
      st.error = S.errorText(errcodeOf(e));
      emit();
    },
  );
}

/** Not known-unencrypted at a request boundary: a device search from here on (it never goes back to the server for
 *  this room's search), the server's results dropped, a server page still on the wire ignored when it answers; the
 *  words typed are searched on this device. The desktop's search_ctl.rs to_device. */
function toDevice(): void {
  const keep = { client: st.client, query: st.query };
  st = { ...fresh(st.roomId, st.seq + 1), ...keep, mode: "device" };
  emit();
  if (S.terms(st.query).length > 0) deviceMore();
}

function deviceMore(): void {
  const c = peekClient();
  if (!c || st.busy || st.atStart || !st.roomId || st.scanned >= S.CORPUS_MAX) return;
  const seq = st.seq;
  const roomId = st.roomId;
  st.busy = true;
  st.error = "";
  emit();
  void devicePass(c, roomId, st.from).then(({ evs, token, atStart, err }) => {
    if (st.seq !== seq) return; // another room since
    st.events = [...st.events, ...evs];
    if (err === null || token !== null) st.from = token;
    st.atStart = atStart;
    st.failed = err !== null;
    const all = S.entriesOf(st.events);
    st.scanned = all.messages;
    st.unreadable = all.unreadable;
    st.entries = all.entries;
    let oldest = Infinity;
    for (const e of st.events) if (typeof e.origin_server_ts === "number" && e.origin_server_ts < oldest) oldest = e.origin_server_ts;
    st.oldestTs = Number.isFinite(oldest) ? oldest : 0;
    st.busy = false;
    st.searched = true;
    st.error = err === null ? "" : S.errorText(err);
    emit();
  });
}

/** Sign-out (and tests): drop everything. */
export function resetSearch(): void {
  st = fresh("", st.seq + 1);
  emit();
}
