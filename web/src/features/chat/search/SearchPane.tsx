// search/SearchPane.tsx — message search (docs/SEARCH.md): the right panel's "Search" tab; the desktop's SearchPane.qml.
// Searches the open room only (session.ts gathers; core.ts holds the rules and every sentence, shared with the desktop):
//   unencrypted room   your server's search across the whole room (typing waits 400 ms; Enter = now); More results
//   encrypted room     on this device: the history is fetched (encrypted) and decrypted here, 1,000 messages a pass,
//                      matching as you type; the line under the field says how far back it searched and how many
//                      messages this device couldn't read; "Search further back" = one more pass
// Results newest first: avatar, name, time, the snippet with the hits marked; click / Enter = the message (a thread reply
// opens its thread). Keyboard: ↓ from the field into the results, ↑/↓/Home/End walk them, Enter opens, Escape clears the
// field, then closes the panel.
import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { bus, jumpToEvent } from "@/core/bus";
import { Avatar, Button, BusyIndicator, TextField, cx } from "@/ui";
import { fullDay } from "../lib/datefmt";
import { openThreadPanel } from "../threads/open";
import { getView, more, openRoom, search, setQuery, subscribe, type Row } from "./session";
import { reachText } from "./core";
import { useSearchFocus } from "./state";
import s from "./Search.module.css";

function when(ts: number): string {
  const d = new Date(ts);
  const now = new Date();
  if (d.toDateString() === now.toDateString()) return d.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });
  return d.toLocaleDateString(undefined, d.getFullYear() === now.getFullYear() ? { month: "short", day: "numeric" } : { month: "short", day: "numeric", year: "numeric" });
}
const plain = (r: Row) => r.segs.map((x) => x.t).join("");

export function SearchPane({ roomId }: { roomId: string }) {
  const v = useSyncExternalStore(subscribe, getView, getView);
  const [text, setText] = useState("");
  const field = useRef<HTMLInputElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const debounce = useRef(0);
  const focusSeq = useSearchFocus((st) => st.seq);

  // a new room: a new search (the field empties); the same room again: openRoom re-reads whether it is encrypted
  useEffect(() => {
    if (getView().roomId !== roomId) setText("");
    openRoom(roomId);
  }, [roomId]);
  useEffect(() => {
    // the panel may still be opening (not yet shown = can't take focus): try each frame for up to ~half a second
    let raf = 0;
    let tries = 0;
    const take = () => {
      const f = field.current;
      if (f) {
        f.focus();
        f.select();
        if (document.activeElement === f) return;
      }
      if (++tries < 30) raf = requestAnimationFrame(take);
    };
    take();
    return () => cancelAnimationFrame(raf);
  }, [focusSeq, roomId]);
  useEffect(() => () => window.clearTimeout(debounce.current), []);

  const onText = (t: string) => {
    setText(t);
    setQuery(t);
    window.clearTimeout(debounce.current);
    if (getView().mode !== "device") debounce.current = window.setTimeout(search, 400);
  };
  const open = (r: Row) => {
    if (r.thread) openThreadPanel(roomId, r.thread, null, r.id);
    else jumpToEvent(roomId, r.id);
  };
  const rows = () => [...(list.current?.querySelectorAll<HTMLElement>("[data-hit]") ?? [])];
  const onListKey = (e: React.KeyboardEvent) => {
    const rs = rows();
    const i = rs.indexOf(document.activeElement as HTMLElement);
    if (e.key === "ArrowDown" || e.key === "ArrowUp" || e.key === "Home" || e.key === "End") {
      e.preventDefault();
      if (e.key === "ArrowUp" && i <= 0) return field.current?.focus();
      const last = rs.length - 1;
      rs[e.key === "Home" ? 0 : e.key === "End" ? last : e.key === "ArrowDown" ? Math.min(last, i + 1) : Math.max(0, i - 1)]?.focus();
    } else if (e.key === "Escape") {
      e.preventDefault();
      field.current?.focus();
    }
  };
  const words = text.trim().length > 0;
  const waiting = words && (v.busy || v.pending);
  // no "Searched …" line over a failure (the error row says what happened); the desktop's SearchPane.qml reach does the same
  const reach = v.searched && words && !v.errorText ? reachText(v.mode ?? "device", v.scanned, v.oldestTs > 0 ? fullDay(new Date(v.oldestTs)) : "", v.atStart) : "";

  return (
    <div className={s.pane}>
      <div className={s.head}>
        <TextField
          ref={field}
          value={text}
          placeholder="Search messages"
          aria-label="Search messages in this room"
          className={s.field}
          onChange={(e) => onText(e.target.value)}
          onAccepted={() => {
            window.clearTimeout(debounce.current);
            search();
          }}
          onKeyDown={(e) => {
            if (e.key === "ArrowDown" && v.rows.length) {
              e.preventDefault();
              rows()[0]?.focus();
            } else if (e.key === "Escape") {
              e.preventDefault();
              e.stopPropagation();
              if (text) onText("");
              else bus.emit("closeRightPanel", {});
            }
          }}
        />
        {reach && <div className={s.line}>{reach}</div>}
        {words && v.noteText && <div className={s.line}>{v.noteText}</div>}
        {v.errorText && (
          <div className={s.error} role="alert">
            <span>{v.errorText}</span>
            <Button text="Try again" onClick={() => search()} />
          </div>
        )}
      </div>
      <div ref={list} className={s.list} role="list" aria-label="Search results" onKeyDown={onListKey}>
        {v.rows.map((r) => (
          <div role="listitem" key={r.id}>
            <button type="button" className={s.item} data-hit={r.id} aria-label={`${r.name}, ${when(r.ts)}: ${plain(r)}${r.thread ? ". In a thread" : ""}`} onClick={() => open(r)}>
              <Avatar size={28} name={r.name || "?"} seed={r.sender} imageSource={r.avatar} className={s.av} />
              <span className={s.main} aria-hidden>
                <span className={s.top}>
                  <span className={s.name}>{r.name}</span>
                  <span className={s.when}>
                    {r.thread ? "in a thread · " : ""}
                    {when(r.ts)}
                  </span>
                </span>
                <span className={s.text}>
                  {r.segs.map((g, i) =>
                    g.hit ? (
                      <mark key={i} className={s.hit}>
                        {g.t}
                      </mark>
                    ) : (
                      <span key={i}>{g.t}</span>
                    ),
                  )}
                </span>
              </span>
            </button>
          </div>
        ))}
        {v.rows.length > 0 && (
          <div className={s.foot}>
            {v.capText && <div className={s.line}>{v.capText}</div>}
            {v.canMore && words && !v.busy && !v.errorText && <Button text={v.moreLabel} onClick={more} />}
            {v.busy && <BusyIndicator size={24} color="var(--th-loader-spinner-fg)" />}
          </div>
        )}
        {!v.rows.length && !v.errorText && (
          <div className={cx(s.empty)}>
            {waiting && <BusyIndicator size={28} color="var(--th-loader-spinner-fg)" />}
            <div>{waiting ? "Searching…" : v.emptyText}</div>
            {words && v.canMore && !v.busy && v.mode === "device" && <Button text={v.moreLabel} onClick={more} />}
          </div>
        )}
      </div>
    </div>
  );
}
