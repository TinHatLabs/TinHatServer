// model.ts — the timeline model (port of room.rs:2841-3459 row derivation) over the js-sdk timeline.
//
// Rows = non-edit m.room.message + undecryptable m.room.encrypted. Edits (newest m.replace from the SAME
// sender wins, D7), redactions, reactions (counted per user id, D6/D7), replies, mentions, pins, media,
// embeds, link-preview candidates and calendar refs are folded in. Local echoes = the js-sdk pending
// events (+ the chat's own upload echoes) and always render after the server rows in send order.
import { EventStatus, type MatrixEvent, type Room } from "matrix-js-sdk";
import { bodyIsOnlyEmbed, extractEmbeds, previewCandidate, stripReplyFallback, type Embed } from "./embeds";
import { htmlToText } from "./html";
import { utdRow } from "./utd";
import { msgOf } from "./inlineImage";
import { readDice } from "@/widgets/dice";
import { START_TYPES, readStart } from "@/widgets/polls";
import { currentRelation } from "@/core/matrix/moved";
import type { MyReceipt } from "../threads/core";
import { evLike, fallbackQuote, rootThread, threadPlan, type ThreadInfo } from "../threads/rows";
import { CHAT_WORDS } from "@/features/media/memories/photos";
export type { ThreadInfo } from "../threads/rows";
import { isInlineImage, isScriptableType, mimeEssence } from "@/core/mediatype";
import { PHOTO_LOCATION_FAIL } from "@/core/photoUpload";
import { NETWORK_WAIT_TEXT } from "./resend";
import { addReaction, type ReactGroup } from "./reactions";

export interface Reaction {
  key: string;
  count: number;
  mine: boolean;
  /** my reaction event id (or a pending local id) — "" when not mine */
  myEventId: string;
  myEvent: MatrixEvent | null;
  /** QOL A07.2 (review): every reaction of mine this chip holds (❤ and ❤️ both sent): taking it back removes them all */
  myEvents: MatrixEvent[];
  who: string[];
}

export interface MediaRef {
  kind: "image" | "video" | "audio" | "file";
  url?: string;
  file?: { url: string; key: { k: string }; iv: string; hashes: Record<string, string>; v: string };
  mimetype: string;
  size: number;
  w: number;
  h: number;
  duration: number;
  name: string;
  /** local object URL (upload echo) */
  localUrl?: string;
  /** ui-audit ws09: an encrypted picture's own encrypted thumbnail (info.thumbnail_file; w/h 0 = not given) */
  thumb?: { file: NonNullable<MediaRef["file"]>; mimetype: string; w: number; h: number };
}

export interface ReplyRef {
  id: string;
  loaded: boolean;
  sender: string;
  name: string;
  body: string;
}

export interface Row {
  id: string;
  eventId: string | null;
  sender: string;
  ts: number;
  mine: boolean;
  msgtype: string;
  body: string;
  formatted: string;
  edited: boolean;
  redacted: boolean;
  undecryptable: boolean;
  /** why it can't be read: the SDK's decryption failure code (null = not known yet / readable) — lib/utd.ts */
  utdCode: string | null;
  pending: boolean;
  failed: boolean;
  failReason: string;
  echo: boolean;
  /** js-sdk local echo (text/reaction) */
  local: MatrixEvent | null;
  /** chat-owned upload echo id */
  uploadId?: string;
  replyTo: ReplyRef | null;
  reactions: Reaction[];
  mentionsMe: boolean;
  pinned: boolean;
  media: MediaRef | null;
  embeds: Embed[];
  onlyEmbed: boolean;
  previewUrl: string | null;
  calendar: { container: string; event: string } | null;
  event: MatrixEvent | null;
  /** the displayed content (edit applied) */
  content: Record<string, unknown>;
  /** threads: the thread this message is in ("" = the main timeline) */
  threadId: string;
  /** threads: set on a thread root in the main timeline */
  thread: ThreadInfo | null;
  /** 12.1.17 Memories: a quiet message (a photo posted by "Add photos"): no receive sound, not counted as new */
  quiet?: boolean;
}

export interface UploadEcho {
  id: string;
  roomId: string;
  ts: number;
  file: File;
  localUrl: string;
  w: number;
  h: number;
  state: "uploading" | "failed";
  error: string;
  /** why it failed (composerDraft failClass): a "network" failure uploads again when the connection is back (D08.2) */
  cls?: string;
  /** automatic re-uploads so far (lib/resend.ts MAX_AUTO_TRIES); a Retry starts over */
  autoTries?: number;
  msgtype: "m.image" | "m.video" | "m.audio" | "m.file";
  /** threads: the thread it is sent into ("" / absent = the main timeline) and that thread's newest event then */
  thread?: string;
  threadLatest?: string;
  /** 12.1.17: sent by Memories' "Add photos" (carries the Memories marker; no chat echo while it uploads) */
  memories?: boolean;
}

type C = Record<string, unknown>;

function relatesTo(c: C): C | null {
  const r = c["m.relates_to"];
  return r && typeof r === "object" ? (r as C) : null;
}

export function isEdit(ev: MatrixEvent): boolean {
  const r = relatesTo(ev.getOriginalContent() as C) ?? relatesTo(ev.getContent() as C);
  return r?.rel_type === "m.replace";
}

export function isLocallyRedacted(ev: MatrixEvent): boolean {
  return ev.isRedacted() || !!ev.localRedactionEvent?.();
}

export function isUndecryptable(ev: MatrixEvent): boolean {
  if (ev.isDecryptionFailure()) return true;
  return ev.getWireType() === "m.room.encrypted" && ev.getType() === "m.room.encrypted" && !ev.isBeingDecrypted();
}

/** The cleartext relation of an event (an encrypted one keeps `m.relates_to` outside the ciphertext). */
function wireRelType(ev: MatrixEvent): string | null {
  const r = relatesTo(ev.getWireContent() as C)?.rel_type;
  return typeof r === "string" ? r : null;
}

export function isRowEvent(ev: MatrixEvent): boolean {
  // 2026-10-23 (lib/utd.ts utdRow, shared with the desktop): an edit / poll vote / reaction we can't read is no row
  if (isUndecryptable(ev)) return utdRow({ redacted: ev.isRedacted(), relType: wireRelType(ev) }) !== "hidden";
  const t = ev.getType();
  if (t === "m.room.message") return ev.isRedacted() ? true : !isEdit(ev);
  if (t === "m.room.encrypted") return isUndecryptable(ev);
  // widgets W3: a poll start is a row (the poll card, WIDGETS-UI.md §17.4) — one this app can't read shows nothing, as
  // on the desktop and in Element; its responses and ends are not rows
  if ((START_TYPES as readonly string[]).includes(t)) return ev.isRedacted() || readStart(t, ev.getOriginalContent()) !== null;
  return false;
}

/** Friendly failure reason (room.rs:2190-2204). */
export function failReason(err: unknown): string {
  const e = err as { errcode?: string; httpStatus?: number; name?: string; message?: string } | null;
  const code = e?.errcode ?? "";
  if (code === "M_FORBIDDEN" || e?.httpStatus === 403) return "You don't have permission to send here";
  if (code === "M_TOO_LARGE" || e?.httpStatus === 413) return "That file is too large for the server";
  if (code === "M_LIMIT_EXCEEDED" || e?.httpStatus === 429) return "Slow down — the server is rate-limiting sends";
  if (e?.name === "ExifStripError") return PHOTO_LOCATION_FAIL;
  // L1 D08.2: it does now (actions.ts resendAfterReconnect)
  if (e?.name === "ConnectionError" || /network|fetch|connection/i.test(e?.message ?? "")) return NETWORK_WAIT_TEXT;
  return "Couldn't send";
}

export function displayName(room: Room | null, userId: string): string {
  const m = room?.getMember(userId);
  const n = m?.rawDisplayName || m?.name;
  if (n && n !== userId) return n;
  return userId.replace(/^@/, "").split(":")[0];
}

/** How the bubble shows a media message: by msgtype, except that an "image" is drawn inline only when its type is one
 *  of the shared inline pictures (PNG, JPEG, GIF, WebP — core/mediatype isInlineImage, the desktop's rule) or unknown;
 *  any other (SVG and anything a browser could run as a page — security review 2026-10-26, H1 — BMP, TIFF, HEIC,
 *  AVIF, …) is a file card: Open shows it in a tab when it is a viewer type whose bytes match, else downloads. */
export function mediaKind(msgtype: string, mimetype: string): MediaRef["kind"] | null {
  const kind = msgtype === "m.image" ? "image" : msgtype === "m.video" ? "video" : msgtype === "m.audio" ? "audio" : msgtype === "m.file" ? "file" : null;
  if (kind !== "image") return kind;
  if (isScriptableType(mimetype)) return "file";
  return !mimeEssence(mimetype) || isInlineImage(mimetype) ? "image" : "file";
}

function mediaOf(c: C, msgtype: string, localUrl?: string): MediaRef | null {
  const info = (c.info && typeof c.info === "object" ? c.info : {}) as C;
  const kind = mediaKind(msgtype, typeof info.mimetype === "string" ? info.mimetype : "");
  if (!kind) return null;
  const file = c.file && typeof c.file === "object" ? (c.file as MediaRef["file"]) : undefined;
  const url = typeof c.url === "string" ? c.url : undefined;
  // ui-audit ws09 (lib/inlineImage): only an encrypted message's thumbnail_file counts (never a plain thumbnail_url)
  const ti = info.thumbnail_info && typeof info.thumbnail_info === "object" ? (info.thumbnail_info as C) : {};
  const tsize = kind === "image" ? msgOf(c).thumb : null;
  const thumb = tsize ? { file: info.thumbnail_file as NonNullable<MediaRef["file"]>, mimetype: typeof ti.mimetype === "string" ? ti.mimetype : "image/jpeg", w: tsize.w, h: tsize.h } : undefined;
  return {
    kind,
    url,
    file,
    thumb,
    mimetype: typeof info.mimetype === "string" ? info.mimetype : "",
    size: typeof info.size === "number" ? info.size : 0,
    w: typeof info.w === "number" ? info.w : 0,
    h: typeof info.h === "number" ? info.h : 0,
    duration: typeof info.duration === "number" ? info.duration : 0,
    name: typeof c.body === "string" && c.body ? c.body : kind,
    localUrl,
  };
}

export interface BuildOpts {
  room: Room | null;
  me: string;
  myName: string;
  events: MatrixEvent[];
  uploads: UploadEcho[];
  pinned: string[];
  /** threads (docs/THREADS.md): view null = the main timeline (thread replies hidden, summaries on roots), a root =
   *  that thread's panel (its events only, the spec's fallback quotes hidden); absent = no thread handling */
  threads?: { view: string | null; receipts: MyReceipt[]; now?: number };
  /** 12.1.17 Memories (media/memories/chatHide.ts): an event the chat hides (its sender's own Memories list names it;
   *  the photo still heads its own comments' thread panel) and a quiet one (no sound, not new). Absent = none. */
  memories?: { hidden: (ev: MatrixEvent) => boolean; quiet: (ev: MatrixEvent) => boolean };
}


/** 12.1.17: what a reply to a photo that is in Memories (hidden from the chat) quotes. Same words on the desktop. */
export const IN_MEMORIES_QUOTE = CHAT_WORDS.quote;

export function buildRows({ room, me, myName, events, uploads, pinned, threads, memories }: BuildOpts): Row[] {
  const pinnedSet = new Set(pinned);
  // 12.1.17: Memories photos the chat hides (id → sender, for the quotes of replies to them)
  const inMemories = new Map<string, string>();
  // threads (threads/rows.ts): which thread each event is in, which are rows in this view, the replies per root
  const live = threads ? events.filter((ev) => ev.status !== EventStatus.CANCELLED) : [];
  const likes = live.map((ev) => evLike(ev, isLocallyRedacted(ev)));
  const plan = threads ? threadPlan(likes, threads.view) : null;
  const planOf = new Map<MatrixEvent, number>();
  live.forEach((ev, i) => planOf.set(ev, i));
  // ---- pass 1: relations
  const edits = new Map<string, MatrixEvent[]>(); // target → its edits (sender checked in pass 2)
  const reacts = new Map<string, Map<string, ReactGroup<MatrixEvent>>>();
  let order = 0;
  for (const ev of events) {
    const t = ev.getType();
    if (ev.status === EventStatus.CANCELLED) continue;
    if (t === "m.room.message" && !ev.isRedacted()) {
      const oc = ev.getOriginalContent() as C;
      // a moved server's events: the relation by today's ids (core/matrix/moved.ts)
      const rel = currentRelation(relatesTo(oc), ev.getUnsigned());
      if (rel?.rel_type === "m.replace" && typeof rel.event_id === "string") {
        if (isLocallyRedacted(ev)) continue;
        const list = edits.get(rel.event_id);
        if (list) list.push(ev);
        else edits.set(rel.event_id, [ev]);
      }
    } else if (t === "m.reaction") {
      if (isLocallyRedacted(ev) || ev.status === EventStatus.NOT_SENT) continue;
      const rel = currentRelation(relatesTo(ev.getContent() as C), ev.getUnsigned());
      if (rel?.rel_type !== "m.annotation" || typeof rel.event_id !== "string" || typeof rel.key !== "string") continue;
      let per = reacts.get(rel.event_id);
      if (!per) reacts.set(rel.event_id, (per = new Map()));
      // QOL A07.2: grouped by the key's grouping form (❤ = ❤️); the chip shows the first one sent (reactions.ts)
      addReaction(per, rel.key, ev.getSender() ?? "", ev, order++);
    }
  }

  // ---- pass 2: rows
  const rows: Row[] = [];
  const byId = new Map<string, Row>();
  const lowerMe = myName.toLowerCase();
  const pendingRows: Row[] = [];
  for (const ev of events) {
    if (!isRowEvent(ev)) continue;
    if (ev.status === EventStatus.CANCELLED) continue;
    const pi = planOf.get(ev);
    const threadId = plan && pi !== undefined ? plan.tids[pi] : "";
    // threads: the main timeline leaves thread replies out (the spec's behaviour); a thread's panel shows its own
    if (plan && pi !== undefined && !plan.inView[pi]) continue;
    // 12.1.17: a photo in its sender's Memories leaves the chat (it still heads its own comments' thread panel)
    if (memories && !(threads?.view && ev.getId() === threads.view) && memories.hidden(ev)) {
      inMemories.set(ev.getId() ?? "", ev.getSender() ?? "");
      continue;
    }
    const id = ev.getId() ?? ev.getTxnId() ?? "";
    const sender = ev.getSender() ?? "";
    const mine = sender === me;
    // js-sdk turns a failed decryption into m.room.message / m.bad.encrypted — still a locked row
    const undec = !ev.isRedacted() && (ev.getType() === "m.room.encrypted" || ev.isDecryptionFailure());
    const redacted = isLocallyRedacted(ev);
    let content = (redacted ? {} : ev.getOriginalContent()) as C;
    let edited = false;
    // D7: only the original sender's edits count; the newest wins (a pending local edit beats all)
    let edit: MatrixEvent | undefined;
    if (!redacted)
      for (const e of edits.get(ev.getId() ?? "") ?? []) {
        if (e.getSender() !== sender) continue;
        if (!edit || e.status != null || (edit.status == null && e.getTs() >= edit.getTs())) edit = e;
      }
    if (edit) {
      const nc = (edit.getOriginalContent() as C)["m.new_content"];
      if (nc && typeof nc === "object") {
        const n = nc as C;
        content = {
          ...content,
          body: n.body,
          msgtype: content.msgtype === "m.emote" && n.msgtype === "m.text" ? "m.text" : (n.msgtype ?? content.msgtype),
          format: n.format,
          formatted_body: n.format === "org.matrix.custom.html" ? n.formatted_body : undefined,
        };
        if (n.format !== "org.matrix.custom.html") delete content.formatted_body;
        edited = true;
      }
    }
    // widgets W3: a poll start reads "Poll: <question>" wherever a row's text shows (replies, snippets); its own msgtype
    // keeps it out of the text features (edit, embeds, link previews)
    const pollStart = (START_TYPES as readonly string[]).includes(ev.getType());
    const msgtype = pollStart ? POLL_MSGTYPE : typeof content.msgtype === "string" ? content.msgtype : "m.text";
    const rawBody = pollStart ? `Poll: ${readStart(ev.getType(), content)?.question ?? ""}` : typeof content.body === "string" ? content.body : "";
    const rel = currentRelation(relatesTo(ev.getOriginalContent() as C), ev.getUnsigned());
    const inReplyRaw = rel && typeof rel["m.in_reply_to"] === "object" ? ((rel["m.in_reply_to"] as C).event_id as string | undefined) : undefined;
    // threads: a thread message's m.in_reply_to with is_falling_back is only for clients without threads — no quote
    const inReply = fallbackQuote(threadId, rel) ? undefined : inReplyRaw;
    // the rich-reply fallback text only on a real reply (a thread message's fallback m.in_reply_to has none, review #10)
    const body = inReply ? stripReplyFallback(rawBody) : rawBody;
    const formatted = !redacted && content.format === "org.matrix.custom.html" && typeof content.formatted_body === "string" ? content.formatted_body : "";
    const status = ev.status;
    const pending = status === EventStatus.SENDING || status === EventStatus.QUEUED || status === EventStatus.ENCRYPTING;
    const failed = status === EventStatus.NOT_SENT;
    const isText = msgtype === "m.text" || msgtype === "m.notice" || msgtype === "m.emote";
    const mentions = content["m.mentions"] as C | undefined;
    const lb = body.toLowerCase();
    const mentionsMe =
      !mine &&
      !redacted &&
      !undec &&
      ((Array.isArray(mentions?.user_ids) && (mentions!.user_ids as string[]).includes(me)) ||
        mentions?.room === true ||
        lb.includes("@room") ||
        (lowerMe.length >= 3 && lb.includes(lowerMe)));
    const cal = !redacted ? (ev.getOriginalContent() as C)["dev.tinhat.calendar"] : undefined;
    const row: Row = {
      id,
      eventId: ev.getId() && !ev.getId()!.startsWith("~") ? ev.getId()! : null,
      sender,
      ts: ev.getTs(),
      mine,
      msgtype,
      body,
      formatted,
      edited,
      redacted,
      undecryptable: undec,
      utdCode: undec ? (ev.decryptionFailureReason ?? null) : null,
      pending,
      failed,
      failReason: failed ? failReason(ev.error) : "",
      echo: status != null,
      local: status != null ? ev : null,
      replyTo: inReply ? { id: inReply, loaded: false, sender: "", name: "", body: "" } : null,
      reactions: [],
      mentionsMe,
      pinned: !redacted && !!ev.getId() && pinnedSet.has(ev.getId()!), // QA W1: a deleted message carries no 📌
      media: redacted || undec ? null : mediaOf(content, msgtype),
      embeds: !redacted && !undec && isText ? extractEmbeds(body) : [],
      onlyEmbed: false,
      previewUrl: !redacted && !undec && msgtype === "m.text" ? previewCandidate(body) : null,
      calendar:
        cal && typeof cal === "object" && typeof (cal as C).container === "string" && typeof (cal as C).event === "string"
          ? { container: (cal as C).container as string, event: (cal as C).event as string }
          : null,
      event: ev,
      content,
      threadId,
      thread: null,
    };
    // threads: the summary under a root (the server's bundled aggregation + the replies seen since)
    if (memories?.quiet(ev)) row.quiet = true;
    if (plan && threads && threads.view === null && row.eventId && !redacted && pi !== undefined)
      row.thread = rootThread(likes[pi], plan.seen, me, threads.receipts, (u) => displayName(room, u), plan.tsOf);
    row.onlyEmbed = row.embeds.length > 0 && bodyIsOnlyEmbed(body);
    // reactions
    const per = ev.getId() ? reacts.get(ev.getId()!) : undefined;
    if (per && !redacted) {
      row.reactions = [...per.entries()]
        .sort((a, b) => a[1].order - b[1].order)
        .map(([, v]) => {
          const myEv = v.users.get(me) ?? null;
          return {
            key: v.key,
            count: v.users.size,
            mine: !!myEv,
            myEventId: myEv ? (myEv.getId() ?? "") : "",
            myEvent: myEv,
            myEvents: v.all.get(me) ?? [],
            // CB:1095-1106: the reacting members' display names (mine included, by name), NEWEST first —
            // room.rs:3053-3080 aggregates while walking the window newest → oldest
            who: [...v.users.keys()].reverse().map((u) => displayName(room, u)),
          };
        });
    }
    if (row.echo) pendingRows.push(row);
    else {
      rows.push(row);
      byId.set(id, row);
    }
  }
  // pending echoes after the server rows (send order)
  for (const r of pendingRows) {
    rows.push(r);
    byId.set(r.id, r);
  }
  // upload echoes
  for (const u of uploads) {
    // threads: an upload echo shows where it is going (the main timeline, or its thread's panel)
    if (threads && (u.thread ?? "") !== (threads.view ?? "")) continue;
    // 12.1.17: a photo on its way to Memories doesn't show in the chat while it uploads (a failed one does: Retry)
    if (u.memories && u.state === "uploading") continue;
    const kind = u.msgtype;
    const r: Row = {
      id: u.id,
      eventId: null,
      sender: me,
      ts: u.ts,
      mine: true,
      msgtype: kind,
      body: u.file.name,
      formatted: "",
      edited: false,
      redacted: false,
      undecryptable: false,
      utdCode: null,
      pending: u.state === "uploading",
      failed: u.state === "failed",
      failReason: u.error,
      echo: true,
      local: null,
      uploadId: u.id,
      replyTo: null,
      reactions: [],
      mentionsMe: false,
      pinned: false,
      media: {
        kind: mediaKind(kind, u.file.type) ?? "file",
        mimetype: u.file.type,
        size: u.file.size,
        w: u.w,
        h: u.h,
        duration: 0,
        name: u.file.name,
        localUrl: u.localUrl,
      },
      embeds: [],
      onlyEmbed: false,
      previewUrl: null,
      calendar: null,
      event: null,
      content: { msgtype: kind, body: u.file.name },
      threadId: u.thread ?? "",
      thread: null,
    };
    rows.push(r);
    byId.set(r.id, r);
  }
  // replies from loaded rows
  for (const r of rows) {
    if (!r.replyTo) continue;
    const p = byId.get(r.replyTo.id);
    const memSender = inMemories.get(r.replyTo.id);
    if (!p && memSender !== undefined) {
      r.replyTo = { id: r.replyTo.id, loaded: true, sender: memSender, name: displayName(room, memSender), body: IN_MEMORIES_QUOTE };
      continue;
    }
    if (p) {
      r.replyTo = {
        id: p.id,
        loaded: true,
        sender: p.sender,
        name: displayName(room, p.sender),
        body: snippetOf(p),
      };
    }
  }
  return rows;
}

export function snippetOf(r: Row): string {
  if (r.redacted) return "Message deleted";
  if (r.undecryptable) return "Encrypted message";
  if (r.media && !r.body) return r.media.kind;
  const t = r.formatted ? htmlToText(r.formatted) : r.body;
  return t.replace(/\s+/g, " ").trim();
}

/** widgets W3: the msgtype of a poll start row (not a real msgtype: poll starts are events of their own). */
export const POLL_MSGTYPE = "org.matrix.msc3381.poll";

/** widgets W3: the row is a dice roll (its ORIGINAL content re-adds up) — shown as the dice card, never edited. */
export function isDiceRow(r: Row): boolean {
  return !r.redacted && !!r.event && readDice(r.event.getOriginalContent()) !== null;
}

/** Can this row be reacted to / replied to (not deleted, locked or an echo). */
export function isInteractive(r: Row): boolean {
  return !r.redacted && !r.undecryptable && !r.echo && !!r.eventId;
}
