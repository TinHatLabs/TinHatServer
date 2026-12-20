// shareSound.ts — the sound that goes with a screen share (12.3.1; the desktop's crates/streamer share_sound.rs, checked on
// both sides against testvectors/share-sound/vectors.json, byte-identical in both repos).
// Sound picked with a screen share (the browser's tab/system audio from the share picker, or a device picked for the
// share) is OWNED by that share: whatever ends the share ends that sound, first, before the video is taken down. Sound
// started any other way (the call bar's Share audio, music) is the person's own: it survives a screen share's stop and
// the app says so in words. Whenever sound goes out without a screen share the call bar shows a labelled pill with a
// one-press Stop. A stopped sound is silenced here at once; if the call doesn't confirm its removal in time, the words say so.
export type Owner = "screen" | "own";

export const SHARE_SOUND_WORDS = {
  pill: "Sharing sound: %1",
  pillStop: "Stop",
  pillStopName: "Stop sharing sound (%1)",
  stillShared: "Screen share stopped. Your sound is still shared: %1",
  stillSharedAction: "Stop sound",
  screenTipKeepsGoing: "Stop sharing screen (your sound keeps going)",
  notConfirmed: "Your sound is off on this computer, but the call didn't confirm it. Leave the call if others still hear it.",
  shareCallChanged: "Screen share not started: the call changed while you were choosing what to share.",
} as const;
export const SHARE_SOUND_NOTICE_MS = 12000;
export const SHARE_SOUND_UNPUBLISH_WAIT_MS = 3000;

/** `%1` = the sound's name as the picker shows it. */
export const fillSound = (words: string, label: string): string => words.replace("%1", label);

/** What a share's start does with the sound picked in its picker (after its video is published). */
export function onShareStart(live: { src: string; owner: Owner } | null, pick: string): "leave" | "startOwned" {
  if (!pick) return "leave";
  if (live && live.src === pick) return "leave";
  return "startOwned";
}
/** The owner of a sound picked in the share picker: the share's while one is live, else the person's own. */
export const ownerForPick = (screenLive: boolean): Owner => (screenLive ? "screen" : "own");
/** 12.3.1 (desktop release review i): the owner a pick's start takes when it runs, or null = nothing starts: no share is
 * live and a share ended since the click (its sound must not start as the person's own after the person stopped
 * sharing). Only the desktop's popover starts a sound late; the vectors pin it on both sides. */
export const pickStarts = (screenLive: boolean, screenStoppedSinceClick: boolean): Owner | null =>
  !screenLive && screenStoppedSinceClick ? null : ownerForPick(screenLive);
/** 12.3.1 (desktop release review #6a): what a pick in the share popover does, decided from the real state at the
 * click, never from the window's copy of it. The web popover has no live switch (its pick is a choice, or the pending
 * share's: engine.pickPendingShareAudio, read synchronously), so only the desktop calls this; the vectors pin it on both
 * sides. */
export type OnPick = "pending" | "replaceStart" | "stop" | "replace" | "choiceOnly";
export function onPick(pendingHere: boolean, ownedStarting: boolean, goingOut: boolean, pick: string): OnPick {
  if (pendingHere) return "pending";
  if (ownedStarting) return "replaceStart";
  if (!goingOut) return "choiceOnly";
  return pick ? "replace" : "stop";
}
/** What the end of a screen share (any path) does with the sound going out. */
export function onScreenEnd(live: Owner | null): "nothing" | "stop" | "keepAndSay" {
  if (live === null) return "nothing";
  return live === "screen" ? "stop" : "keepAndSay";
}
/** The call bar's labelled pill: whenever sound goes out without a screen share. */
export const pillShown = (soundLive: boolean, screenLive: boolean): boolean => soundLive && !screenLive;
/** The screen button's tip says the sound keeps going: a screen share is live with the person's own sound. */
export const screenTipSaysSoundKeepsGoing = (screenLive: boolean, live: Owner | null): boolean => screenLive && live === "own";

/** Is this call status the "your sound is still shared" notice (it gets the Stop sound button)? */
const STILL_PREFIX = SHARE_SOUND_WORDS.stillShared.slice(0, SHARE_SOUND_WORDS.stillShared.indexOf("%1"));
export const isSoundStillShared = (status: string): boolean => status.indexOf(STILL_PREFIX) === 0;
/** The notice for such a status: how long it stays, and its one button (`stop` stops the sound). */
export const soundStillSharedNotice = (stop: () => void) => ({ timeoutMs: SHARE_SOUND_NOTICE_MS, action: { label: SHARE_SOUND_WORDS.stillSharedAction, run: stop } });

/** Wait for a call-side removal at most `ms`: true = confirmed, false = no answer in time (or it failed). */
export async function boundedConfirm(p: Promise<unknown>, ms = SHARE_SOUND_UNPUBLISH_WAIT_MS): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<boolean>((r) => { timer = setTimeout(() => r(false), ms); });
  try {
    return await Promise.race([p.then(() => true, () => false), late]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}
