// MediaBlocks.tsx — the media inside a ChatBubble (CB:614-976): inline/animated image, placeholder,
// video card, file card, inline audio player, big-audio chip. E2EE attachments decrypt through core media.
import { useEffect, useRef, useState } from "react";
import { acquireEncryptedMedia, acquireMxcUrl, useEncryptedMedia, useMessageMedia, useMxcUrl, type EncryptedFile } from "@/core/matrix";
import { AnimatedImage, BusyIndicator, Icon, ToolButton, Slider, useTip, cx } from "@/ui";
import { fileGlyph, fmtDuration, fmtSize } from "./lib/format";
import type { MediaRef } from "./lib/model";
import { choose, covers, displaySize, imageBox as fetchBox, learnedServerMax, noteServerThumb, type Box, type Pick } from "./lib/inlineImage";
import { mediaBlob, openMedia, saveMedia } from "./actions";
import { useNowPlaying } from "./lib/useNowPlaying";
import s from "./Bubble.module.css";

type C = Record<string, unknown>;

function useMediaUrl(m: MediaRef, enabled: boolean, retry: number): string | undefined {
  const content: C | null = enabled && !m.localUrl ? (m.file ? { file: m.file, info: { mimetype: m.mimetype } } : { url: m.url, info: { mimetype: m.mimetype } }) : null;
  const url = useMessageMedia(content as never, retry ? { animated: true } : {});
  return m.localUrl ?? url;
}

/** ui-audit ws09 (lib/inlineImage): what the bubble shows — the full file, the server's thumbnail at the box, or the
 *  event's own encrypted thumbnail (an encrypted file never goes to the server's thumbnailer). Every hook runs each time. */
function usePictureUrl(m: MediaRef, pick: Pick, box: Box, retry: number): string | undefined {
  const full = useMediaUrl(m, pick === "full", retry);
  const server = useMxcUrl(pick === "server" ? m.url : undefined, { width: box.w, height: box.h, method: "scale" });
  const tfile = m.thumb?.file as EncryptedFile | undefined; // the event's JSON (MediaRef keeps only what it reads)
  const thumb = useEncryptedMedia(pick === "thumb" ? tfile : undefined, m.thumb?.mimetype);
  return pick === "full" ? full : pick === "server" ? server : thumb;
}

/** The full picture for the lightbox, acquired when it opens (it releases it on close). */
export type FullPicture = () => { promise: Promise<string>; release: () => void };
function acquireFull(m: MediaRef): FullPicture | undefined {
  const { file, url, mimetype } = m;
  if (file) return () => acquireEncryptedMedia(file as EncryptedFile, mimetype);
  if (url) return () => acquireMxcUrl(url);
  return undefined;
}

export function imageBox(m: MediaRef, maxW: number): { w: number; h: number; known: boolean } {
  if (m.w > 0 && m.h > 0) {
    const fit = Math.min(1, maxW / m.w, 360 / m.h);
    return { w: Math.max(1, Math.round(m.w * fit)), h: Math.max(1, Math.round(m.h * fit)), known: true };
  }
  return { w: maxW, h: Math.round((maxW * 9) / 16), known: false };
}

export function ImageBlock({ m, maxW, mine, onOpen }: { m: MediaRef; maxW: number; mine: boolean; onOpen: (src: string, w: number, h: number, full?: FullPicture) => void }) {
  const [retry, setRetry] = useState(0);
  const [err, setErr] = useState(false);
  const [loaded, setLoaded] = useState(false);
  const [nat, setNat] = useState<{ w: number; h: number } | null>(null);
  // ui-audit ws09: the box in device pixels (the bubble's cap × the screen's ratio); a thumbnail that turned out too
  // small for it → the full file
  const [fullOnly, setFullOnly] = useState(false);
  const shown = displaySize([m.w, m.h], { w: maxW, h: 360 });
  const ibox = fetchBox(shown.w, shown.h, window.devicePixelRatio);
  const pick: Pick = m.localUrl || fullOnly ? "full" : choose({ mimetype: m.mimetype, w: m.w, h: m.h, encrypted: !!m.file, thumb: m.thumb ? { w: m.thumb.w, h: m.thumb.h } : null }, ibox, learnedServerMax());
  const src = usePictureUrl(m, pick, ibox, retry);
  const known = m.w > 0 && m.h > 0;
  const box = imageBox(nat && !known ? { ...m, w: nat.w, h: nat.h } : m, maxW);
  if (!src && !err && !m.url && !m.file && !m.localUrl) {
    return (
      <div className={s.imgPlaceholder}>
        <Icon name="image-x-generic" size={16} color={mine ? "var(--th-bubble-own-meta-fg)" : "var(--th-bubble-other-meta-fg)"} />
        <span>{m.name || "image"}</span>
      </div>
    );
  }
  return (
    <div
      className={s.imgBox}
      style={{ width: box.w, height: box.h }}
      // QOL A08.7: opens from the keyboard too (Tab, Enter / Space; the desktop's "Open image" button)
      role="button"
      tabIndex={0}
      aria-label="Open image"
      onKeyDown={(e) => {
        if (e.key !== "Enter" && e.key !== " ") return;
        e.preventDefault();
        e.currentTarget.click();
      }}
      onClick={(e) => {
        e.stopPropagation();
        if (err) {
          setErr(false);
          setLoaded(false);
          setRetry((n) => n + 1);
        } else if (src) onOpen(src, known ? m.w : pick === "full" ? (nat?.w ?? 0) : 0, known ? m.h : pick === "full" ? (nat?.h ?? 0) : 0, pick !== "full" ? acquireFull(m) : undefined);
      }}
    >
      {!loaded && !err && (
        <div className={s.imgLoading}>
          <BusyIndicator size={28} />
        </div>
      )}
      {err && (
        <div className={s.imgError}>
          <Icon name="image-missing" size={16} color={mine ? "var(--th-bubble-own-meta-fg)" : "var(--th-bubble-other-meta-fg)"} />
          <span style={{ color: mine ? "var(--th-bubble-own-meta-fg)" : "var(--th-bubble-other-meta-fg)" }}>Couldn't load this image — click to try again</span>
        </div>
      )}
      {src && !err && (
        // GPU.md §2.6: an animated GIF / WebP plays ≤ 3 loops or 15 s while focused + in view, then rests on its first
        // frame (a click opens the lightbox, a hover replays)
        <AnimatedImage
          key={retry}
          src={src}
          mime={m.mimetype}
          alt={m.name}
          draggable={false}
          clickPlays={false}
          style={{ opacity: loaded ? 1 : 0 }}
          onReady={(w, h) => {
            if (pick !== "full" && !covers([m.w, m.h], ibox, [w, h])) {
              if (pick === "server") noteServerThumb([m.w, m.h], [w, h]); // later pictures skip a thumbnail sure to be too small
              setFullOnly(true); // still loading: the full file is on its way
              return;
            }
            setLoaded(true);
            if (!known) setNat({ w, h }); // a thumbnail has the picture's aspect: the same box
          }}
          onError={() => setErr(true)}
        />
      )}
    </div>
  );
}

/** A video this browser can't decode (an iPhone's HEVC .MOV where there is no HEVC decoder): the card says so and
 *  keeps Save (the desktop's ChatBubble.qml says the same words). */
export const VIDEO_CANT_PLAY = "Can't play this video here — save it to watch it.";

export function VideoCard({ m, maxW }: { m: MediaRef; maxW: number }) {
  const [state, setState] = useState<"poster" | "loading" | "playing" | "failed">("poster");
  const [url, setUrl] = useState<string | null>(null);
  const [dims, setDims] = useState<{ w: number; h: number } | null>(m.w && m.h ? { w: m.w, h: m.h } : null);
  const vref = useRef<HTMLVideoElement>(null);
  const npVideo = useNowPlaying("video", vref); // QOL A00.1: one player at a time
  const alive = useRef(true);
  // set on every mount: a remount (StrictMode's effect replay) used to leave it false, so Play hung on "Downloading…"
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);
  // the browser can't decode it: back to the card, with the reason and Save (never a dead black box)
  const cantPlay = () => {
    setState("failed");
    setUrl(null);
  };
  useEffect(() => () => {
    if (url && !m.localUrl) URL.revokeObjectURL(url);
  }, [url, m.localUrl]);
  const w = Math.max(220, maxW);
  const h = state === "playing" ? (dims ? Math.max(120, Math.min(360, Math.round((w * dims.h) / dims.w))) : 220) : 96;
  const play = async () => {
    setState("loading");
    try {
      const b = m.localUrl ? null : await mediaBlob(m);
      if (!alive.current) return; // left the room meanwhile — no URL to leak
      setUrl(m.localUrl ?? URL.createObjectURL(b!));
      setState("playing");
    } catch {
      setState("poster");
    }
  };
  const meta = state === "loading" ? busyWithSize("Downloading", m.size) : state === "failed" ? VIDEO_CANT_PLAY : [fmtSize(m.size), m.duration ? fmtDuration(m.duration) : ""].filter(Boolean).join("  ·  ");
  return (
    // aria-live: "Downloading…" and the can't-play line are announced (the card stays mounted through every state)
    <div className={s.videoCard} style={{ width: w, height: state === "failed" ? undefined : h }} data-failed={state === "failed" ? "" : undefined} aria-live="polite">
      {state === "playing" && url ? (
        <video
          ref={vref}
          {...npVideo}
          className={s.videoEl}
          src={url}
          autoPlay
          playsInline
          onLoadedMetadata={(e) => {
            const v = e.currentTarget;
            // no picture: the video track's codec isn't decodable here (Chromium drops it and plays the sound only)
            if (!v.videoWidth || !v.videoHeight) return cantPlay();
            setDims({ w: v.videoWidth, h: v.videoHeight });
          }}
          onError={cantPlay}
          onClick={(e) => {
            e.stopPropagation();
            const v = e.currentTarget;
            if (v.paused) void v.play();
            else v.pause();
          }}
        />
      ) : (
        <div className={s.posterRow}>
          <Icon name="video-x-generic" size={32} color="var(--th-bubble-video-icon)" />
          <div className={s.fileCol}>
            <span className={s.fileName}>{elideMiddle(m.name, 60)}</span>
            {meta && (
              <span className={s.fileMeta} data-cant-play={state === "failed" ? "" : undefined}>
                {meta}
              </span>
            )}
          </div>
          {state !== "failed" && <ToolButton iconName="media-playback-start" tip="Play here" disabled={state === "loading"} onClick={(e) => (e.stopPropagation(), void play())} />}
          <ToolButton iconName="document-save-symbolic" tip="Save as…" onClick={(e) => (e.stopPropagation(), void saveMedia(m))} />
        </div>
      )}
    </div>
  );
}

export function elideMiddle(t: string, max: number): string {
  if (t.length <= max) return t;
  const half = Math.floor((max - 1) / 2);
  return t.slice(0, half) + "…" + t.slice(t.length - half);
}

export function FileCard({ m, maxW, mine }: { m: MediaRef; maxW: number; mine: boolean }) {
  const [busy, setBusy] = useState(false);
  return (
    <div className={cx(s.fileCard, mine && s.fileCardMine)} style={{ width: Math.max(220, maxW) }}>
      <Icon name={fileGlyph(m.mimetype, m.name)} size={32} color={mine ? "var(--th-bubble-own-file-icon)" : "var(--th-bubble-other-file-icon)"} />
      <div className={s.fileCol}>
        <span className={s.fileName} title={m.name}>
          {elideMiddle(m.name, 60)}
        </span>
        {m.size > 0 && <span className={s.fileMeta}>{fmtSize(m.size)}</span>}
      </div>
      {busy && <BusyIndicator size={18} />}
      <ToolButton
        iconName="document-open-symbolic"
        tip={busy ? "Opening…" : "Open"}
        disabled={busy}
        onClick={async (e) => {
          e.stopPropagation();
          setBusy(true);
          await openMedia(m);
          setBusy(false);
        }}
      />
      <ToolButton iconName="document-save-symbolic" tip="Save as…" onClick={(e) => (e.stopPropagation(), void saveMedia(m))} />
    </div>
  );
}

export const BIG_AUDIO = 8 * 1024 * 1024;

/** QOL A29.5: "Downloading 4.5 MB…" / "Opening 4.5 MB…" ("Downloading…" when the size is unknown) — the desktop's
 *  ChatBubble.busyWithSize, the same words. */
export function busyWithSize(verb: string, bytes: number | undefined): string {
  const sz = fmtSize(bytes);
  return `${verb}${sz ? ` ${sz}` : ""}…`;
}

export function AudioPlayer({ m, maxW, mine }: { m: MediaRef; maxW: number; mine: boolean }) {
  const src = useMediaUrl(m, true, 0);
  const a = useRef<HTMLAudioElement>(null);
  const npAudio = useNowPlaying("audio", a); // QOL A00.1: one player at a time
  const [playing, setPlaying] = useState(false);
  const [pos, setPos] = useState(0);
  const [dur, setDur] = useState(m.duration ? m.duration / 1000 : 0);
  return (
    <div className={s.audio} style={{ width: Math.max(220, maxW) }} onClick={(e) => e.stopPropagation()}>
      <div className={s.audioRow}>
        <ToolButton
          iconName={playing ? "media-playback-pause" : "media-playback-start"}
          tip={playing ? "Pause" : "Play"}
          disabled={!src}
          onClick={() => {
            const el = a.current;
            if (!el) return;
            if (el.paused) void el.play();
            else el.pause();
          }}
        />
        <Slider
          className={s.audioSlider}
          value={pos}
          from={0}
          to={dur || 1}
          onMoved={(v) => {
            if (a.current) a.current.currentTime = v;
            setPos(v);
          }}
          aria-label="Seek"
        />
        <span className={s.audioTime} style={mine ? { color: "var(--th-bubble-own-meta-fg)" } : undefined}>
          {fmtDuration(pos, true)} / {fmtDuration(dur, true)}
        </span>
      </div>
      <span className={s.audioName} style={mine ? { color: "var(--th-bubble-own-meta-fg)" } : undefined}>
        {m.name}
      </span>
      {src && (
        <audio
          ref={a}
          {...npAudio}
          src={src}
          preload="metadata"
          onPlay={() => setPlaying(true)}
          onPause={() => setPlaying(false)}
          onEnded={() => setPlaying(false)}
          onTimeUpdate={(e) => setPos(e.currentTarget.currentTime)}
          // the file's own length wins once known; a 0 / unknown one (an Ogg voice note in Chromium) keeps the event's (desktop: duration > 0)
          onLoadedMetadata={(e) => Number.isFinite(e.currentTarget.duration) && e.currentTarget.duration > 0 && setDur(e.currentTarget.duration)}
          onDurationChange={(e) => Number.isFinite(e.currentTarget.duration) && e.currentTarget.duration > 0 && setDur(e.currentTarget.duration)}
        />
      )}
    </div>
  );
}

export function AudioChip({ m, mine }: { m: MediaRef; mine: boolean }) {
  const [busy, setBusy] = useState(false);
  const ref = useRef<HTMLSpanElement>(null);
  useTip(ref, busy ? busyWithSize("Opening", m.size) : "Download & open");
  const col = mine ? "var(--th-bubble-own-link-fg)" : "var(--th-bubble-other-link-fg)";
  return (
    <span
      ref={ref}
      className={s.audioChip}
      style={{ color: col }}
      onClick={async (e) => {
        e.stopPropagation();
        if (busy) return;
        setBusy(true);
        await openMedia(m);
        setBusy(false);
      }}
    >
      <Icon name="audio-x-generic" size={16} color={col} />
      <u>{m.name}</u>
      {busy && <span>  — opening…</span>}
    </span>
  );
}
