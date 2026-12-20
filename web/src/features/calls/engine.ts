// engine.ts — the call engine: join / leave / switch / drop / auto-rejoin state machine
// (call_ctl.rs do_join, leave_call, the drain loop), the LiveKit room with per-participant E2EE,
// tiles, mic / camera / screen / music / sound publishing, the receive policy and the
// one-call-per-device lock. Data topics live in topics.ts, BRB in afk.ts, moderation in
// moderation.ts, the incoming-call watcher in callwatch.ts, "can they hear me" in hear.ts.
import { PAD_LEAVE_GRACE_MS, PersonChimes, chipOf, foldPersons, keyAliasBase, personOf, playMicOf } from "./persontiles";
import { Handoff, MicGate, type Act, type GateOp } from "./takeover";
import { forgetReceiver, noteReceiver } from "./leveltap";
import { makeOutputTap } from "./outputtap";
import {
  ConnectionState,
  DisconnectReason,
  LocalAudioTrack,
  LocalVideoTrack,
  ParticipantEvent,
  RemoteAudioTrack,
  RemoteParticipant,
  RemoteTrack,
  RemoteTrackPublication,
  Room,
  RoomEvent,
  Track,
  TrackEvent,
  VideoPreset,
  VideoQuality,
  createLocalAudioTrack,
  createLocalVideoTrack,
  isE2EESupported,
  type AudioCaptureOptions,
  type LocalTrackPublication,
  type Participant,
  type TrackPublishOptions,
  type VideoCodec,
} from "livekit-client";
import E2EEWorker from "livekit-client/e2ee-worker?worker";
import { videoTileShown } from "./tilerules";
import { holdSpeaks, pttTargetMuted, releaseTailMs } from "./pttChord";
import { MAX_AUTO_REJOINS, autoRejoin } from "./rejoinRule";
import { leaveHold, pttToggled } from "./micMode";
import { meterWhyOf } from "@/features/settings/meterHint";
import { startNote } from "./callannounce";
import { getSession, ensureWritable, CALL_MEMBER_STATE_EVENTS, getState, sendState, peekClient, fetchMedia, acquireMxcUrl, onClientChanged } from "@/core/matrix";
import { mxcRetryInMs } from "@/core/matrix/media";
import { TILE_PICTURE_FETCH, classifyFailure, forgetGlobalProfiles, knownGlobalProfile, memberStateOf, noteGlobalProfile, retryDelaySeconds } from "@/core/matrix/persona";
import { holdsTabLock } from "@/core/matrix/client";
import { RoomMemberEvent, RoomStateEvent, type MatrixClient, type MatrixEvent } from "matrix-js-sdk";
import { CryptoEvent } from "matrix-js-sdk/lib/crypto-api/index.js";
import { apiAuthHeaders } from "@/core/api";
import { FOREIGN_SOUND_NOTE } from "@/core/clipurl";
import { clipSrc } from "@/core/clipsrc";
import { getPref, getPrefRaw, onPrefChange, setPref } from "@/core/prefs";
import { onWinState, winFocused, winState } from "@/core/winstate";
import { previewPaused, SPEAKING_LEVEL, UNFOCUSED_CAM_FPS, UNFOCUSED_SAVER_PREF, unfocusedSaverOn as saverFromPref, videoPolicy } from "@/core/lowgpu";
import { HiddenPlayers, isRemoteVideoTile } from "./hiddenplayers";
import { createLogger } from "@/core/log";
import { WATCH_AVAILABLE, WATCH_MIC_NOTE, WATCH_OFF_NOTE } from "./watchAvailable";
import { WatchLedger, type Decision, type Phase } from "./watchsession";
import { CaptureLeases, type Lease } from "./capturelease";
import { micFlow, Revoked, screenFlow, startUnder, step } from "./captureflow";
import { pageEpoch, pageHidden, whenVisible, type ResumeInfo } from "@/core/lifecycle";
import type { CallCategory, CallState, Dev, ShareOptions, Tile } from "./contract";
import { getCall, patch, setStatus, useCallStore } from "./store";
import { sess, sessFor, setSess, type Sess } from "./session";
import { advanceKeyIndex, announceKeys, currentRecipients, mintKey, type AnnounceResult, type OwnKey, replayKeys, setKeySink, TinHatKeyProvider, clearKeysFor, onPeerKey, recheckPending, keysReceiveOnly, setKeysReceiveOnly, addKeyAlias, dropKeyAlias, clearKeyAliases } from "./keys";
import { padCameraOffered, padMicOffered, padWatchOffered } from "@/core/server";
import { padCameraVideo } from "./pad/camera";
import {
  mintSfuToken,
  mintWatchToken,
  mintPadToken,
  PAD_NOT_HERE_TEXT,
  WATCH_NOT_HERE_TEXT,
  membershipContent,
  ownLiveCreatedTs,
  putMembership,
  wantMembership,
  dropMembership,
  decideFocus,
  approveFocus,
  keyRotationOff,
  liveSessions,
  rawMemberEvents,
  sweepOwnGhosts,
  withdrawKeepalive,
  withdrawMembership,
  contentLive,
  membershipWanted,
  ownStateKey,
} from "./rtc";
import * as audio from "./audio";
import { micRefusedBeforeJoin } from "./micprobe";
import { AFK_TYPE, MEMBER_TYPE, avatarMxc, b64encode, deviceOf, displayName, errText, isRecorder, mxidOf, sleep, withTimeout } from "./util";
import { REFUSE_TEXT, joinFailWords, RESEND_AFTER_USE_MS, createPlanner, jwtPayloadText, mintAtStep, resendPlan, type FocusDecision, type PlanAction } from "./callrules";
import { askCallHost, dismissHostAsk, trustCallHost } from "./hostsheet";
import { buildMicOptions, micProcessorFor, rnnoiseAvailable } from "./mic";
import { av1Probe, av1Watch } from "./av1";
import { shareFit, SHARE_MAX_DIM } from "./shareFit";
import { SHARE_GONE_STATUS, SHARE_REJOINED_STATUS, SHARE_VIEWER_GRACE_MS, viewerShareEnded } from "./shareStopped";
import { LinkWatch, linkOf, NOT_CONNECTED_ERR, PUBLISH_TIMEOUT_MS, SHARE_NOT_CONNECTED, shareRefusal } from "./callHealth";
import { companions, foldCompanions } from "./companions";
import { setCallAudioSession } from "@/core/sounds";
import { SHARE_AUDIO_WORDS, shareStartStatus } from "./shareAudio";
import { boundedConfirm, fillSound, onScreenEnd, onShareStart, SHARE_SOUND_WORDS, type Owner } from "./shareSound";
import { releaseMicForCall } from "@/core/micyield";
import type { Stamp } from "./envclock";
// Tin Hat apps (bridge 2): the phone's native device does the call — Join goes to the app, never this engine
import { joinNatively, nativeDeviceId, nativeShareOn, nativeShareStart, nativeShareStop, pageOwnsMembership } from "@/features/native";

const log = createLogger("call");

// ---- engine-private state ---------------------------------------------------------------------------

let joinGen = 0;
let activeCallRoom: string | null = null; // our membership is (being) published here
let joinTarget: string | null = null;
let pendingSwitch: string | null = null;
let teardowns = 0;
let userHungUp = false;
let healthySince = 0;
let rejoinAttempts = 0;
let restoreMute: boolean | null = null;
// D02.2 (12.1.16): a share live when the call dropped. The auto-rejoin can't bring it back (a browser capture needs a
// new click), so the rejoined call says so with the "Share again" notice (shareStopped.ts: SHARE_REJOINED_STATUS).
// The desktop brings it back on the same source by itself (docs/WEB-EXCEPTIONS.md).
let restoreShare = false;
let shareNoticeGen = 0;
// 5-6 (fix1216): a share whose quality re-publish failed because the call isn't connected (sharing already reads false
// when the link watch then ends the call): the drop still counts it as live, so the rejoin says "Share again".
let shareLostTo: Sess | null = null;
let pressedMuteWhileConnecting: boolean | null = null;
let lockRelease: (() => void) | null = null;
let lastDropRoom = "";

/** Things other modules hook into (set by topics/afk/moderation/hear/stats at load). */
export const hooks = {
  onConnected: [] as Array<(s: Sess) => void>,
  onTeardown: [] as Array<(roomId: string) => void>,
  onParticipantJoined: [] as Array<(s: Sess, p: RemoteParticipant) => void>,
  onParticipantLeft: [] as Array<(s: Sess, p: RemoteParticipant) => void>,
  // `text` = the packet as decoded UTF-8 (12.1.17: unmuteask.ts applies the desktop's exact text rule to it)
  onData: [] as Array<(s: Sess, topic: string, payload: Record<string, unknown>, from: string, text: string) => void>,
  onPermissionChanged: [] as Array<(s: Sess) => void>,
  onRemoved: [] as Array<(s: Sess) => string>, // returns the moderator label if known
  micPublishBlocked: (_roomId: string): { muted: boolean; by: string } => ({ muted: false, by: "" }),
  shieldFor: (_identity: string): { serverMuted: boolean; serverMutedBy: string } => ({ serverMuted: false, serverMutedBy: "" }),
  recOnly: (_identity: string, _sid: string): [boolean, boolean] => [false, false],
  onShareChanged: [] as Array<(s: Sess) => void>,
  onUserMicToggle: [] as Array<() => void>, // the user changed the mic themselves (BRB drops its restore claim)
  onWatchBegins: [] as Array<() => void>, // 12.1.7: a watch episode begins (meters stop their capture)
  // PAD-PHONE Step B (the phone's Pad controller listens): Mic mode wants the computer's mic / asks again / gives it back
  onPadMicWanted: [] as Array<() => void>,
  onPadMicRetry: [] as Array<() => void>,
  onPadMicReleased: [] as Array<() => void>,
  joinSound: (_s: Sess) => undefined as void,
};

export function engineState() {
  return { joinGen, activeCallRoom, joinTarget, pendingSwitch, teardowns };
}

export function claimsRoom(roomId: string): boolean {
  return activeCallRoom === roomId || joinTarget === roomId || pendingSwitch === roomId;
}

// ---- friendly errors (call_ctl.rs:3847-3860) --------------------------------------------------------------

/** Why a join fails when the homeserver refuses our call membership (403 M_FORBIDDEN). */
export const MEMBERSHIP_FORBIDDEN = "you don't have permission to join calls in this room. Ask a room admin to allow it.";

/** The homeserver refused the write for lack of power (not a transient failure). */
function isForbidden(e: unknown): boolean {
  if (!e || typeof e !== "object") return false;
  const o = e as { httpStatus?: number; errcode?: string; data?: { errcode?: string } };
  return o.httpStatus === 403 || o.errcode === "M_FORBIDDEN" || o.data?.errcode === "M_FORBIDDEN";
}

/** M1: the call's host was refused (DESIGN §2.4) — its words are shown as they are. */
class CallRefused extends Error {}

export function friendly(e: unknown): string {
  if (e instanceof CallRefused) return e.message;
  return joinFailWords(errText(e));
}

// ---- one call per device (Web Locks) ----------------------------------------------------------------------

let lockDone: Promise<unknown> | null = null; // settles once our previous lock is really released

/** Held by a tab that stole this device's call lock (below) for as long as that call lasts; the name
 *  carries the room. The stale tab ending its call for the take-over must not tombstone that room's
 *  membership — same device = same state key, so its late withdraw would wipe the new tab's live one
 *  (Astra review of the steal). A Web Lock, not localStorage: the lock manager answers with the CURRENT
 *  state, while a renderer that was suspended can read a stale localStorage copy (seen in Chromium). */
const stolenMarker = (deviceId: string, roomId: string) => `tinhat-web-call-stolen:${deviceId}:${roomId}`;
let stolenRelease: (() => void) | null = null;

/** Is another tab of this device in `roomId`'s call on a call lock it took over from us? */
async function callLockStolenFor(deviceId: string, roomId: string): Promise<boolean> {
  try {
    const q = await navigator.locks?.query?.();
    return !!q?.held?.some((l) => l.name === stolenMarker(deviceId, roomId));
  } catch {
    return false;
  }
}

async function takeCallLock(deviceId: string, stealFromStaleTab = false, forRoom = ""): Promise<boolean> {
  if (lockRelease) return true;
  const locks = typeof navigator !== "undefined" ? navigator.locks : undefined;
  if (!locks) return true;
  // A switch / rejoin right after a teardown: our own lock's release is asynchronous — wait for it,
  // or `ifAvailable` would see our own lock and report "another tab".
  if (lockDone) {
    await Promise.race([lockDone, sleep(2000)]);
    lockDone = null;
  }
  const request = (mode: { ifAvailable: true } | { steal: true }) =>
    new Promise<boolean>((resolve) => {
      let held: (() => void) | null = null;
      const holder = new Promise<void>((res) => (held = res));
      lockDone = locks
        .request(`tinhat-web-call:${deviceId}`, mode, (lock) => {
          if (!lock) {
            resolve(false);
            return undefined;
          }
          lockRelease = () => {
            lockRelease = null;
            held?.();
          };
          resolve(true);
          return holder;
        })
        .catch(() => resolve(false));
    });
  if (await request({ ifAvailable: true })) return true;
  if (!stealFromStaleTab) return false;
  // This tab OWNS the session (core's tab lock) and still finds the call lock taken: the tab holding it
  // lost the session to a take-over while it was suspended (iOS background tab / frozen tab) and can't run
  // to let go of it — its call is over the moment it runs again (session.ts onTabLost). Without this, the
  // tab that took over could never call until the old one was brought back to the foreground.
  log.warn("the call lock is held by a tab that no longer owns the session (taken over while it was suspended?) — taking it over");
  if (!(await request({ steal: true }))) return false;
  if (forRoom) {
    // (granted at once: nobody else ever asks for this name; held until the call lock is released)
    stolenRelease?.();
    let done: (() => void) | null = null;
    const hold = new Promise<void>((res) => (done = res));
    stolenRelease = () => {
      stolenRelease = null;
      done?.();
    };
    void locks.request(stolenMarker(deviceId, forRoom), { ifAvailable: true }, (l) => (l ? hold : undefined)).catch(() => undefined);
  }
  return true;
}

function releaseCallLock() {
  lockRelease?.();
  stolenRelease?.();
}

// ---- tiles ------------------------------------------------------------------------------------------------

// Tile avatars are object URLs (contract: "mxc→object URL", authenticated media), held for the call. tile-avatars
// (2026-12-17): the picture is the persona rule's (util.avatarMxc: the call room's member event), fetched ONCE per picture
// at the tiles' size (TILE_PICTURE_FETCH: sharp at every tile size; it was a 96 px thumbnail drawn up to 320 px). A new
// picture is a new key (the old one is released at the next rebuild that no longer uses it); a failed fetch is retried
// after the persona delay and the tiles rebuilt, never left as initials for the rest of the call.
const avatarUrls = new Map<string, { url: string; release: () => void; failed?: boolean }>();
let avatarUsed: Set<string> | null = null;
let avatarRetryTimer = 0;
let avatarRetryAt = 0;
/** One timer at the EARLIEST deadline (review r1: a 600 s wait for one picture held back another's 2 s retry). Each
 *  rebuild re-arms it from the pictures still failing and in use (sweepAvatars). */
function scheduleAvatarRetry(ms: number) {
  const at = Date.now() + ms + 50;
  if (avatarRetryTimer && avatarRetryAt <= at) return;
  window.clearTimeout(avatarRetryTimer);
  avatarRetryAt = at;
  avatarRetryTimer = window.setTimeout(() => {
    avatarRetryTimer = 0;
    avatarRetryAt = 0;
    rebuildTiles();
  }, ms + 50);
}
function tileAvatar(roomId: string, mxid: string): string {
  const mxc = avatarMxc(roomId, mxid);
  if (!mxc) return "";
  avatarUsed?.add(mxc);
  const hit = avatarUrls.get(mxc);
  if (hit && !hit.failed) return hit.url;
  if (hit) {
    const wait = mxcRetryInMs(mxc, TILE_PICTURE_FETCH);
    if (wait > 0) {
      scheduleAvatarRetry(wait);
      return "";
    }
    hit.release();
    avatarUrls.delete(mxc);
  }
  const a = acquireMxcUrl(mxc, TILE_PICTURE_FETCH);
  const entry: { url: string; release: () => void; failed?: boolean } = { url: "", release: a.release };
  avatarUrls.set(mxc, entry);
  a.promise.then(
    (u) => {
      if (avatarUrls.get(mxc) !== entry) return;
      entry.url = u;
      rebuildTiles();
    },
    () => {
      if (avatarUrls.get(mxc) !== entry) return;
      entry.failed = true;
      scheduleAvatarRetry(mxcRetryInMs(mxc, TILE_PICTURE_FETCH));
    },
  );
  return "";
}
/** After a rebuild: release the pictures no tile uses any more (a changed or removed picture, someone who left). */
function sweepAvatars(used: Set<string>) {
  for (const [mxc, e] of avatarUrls) {
    if (used.has(mxc)) continue;
    e.release();
    avatarUrls.delete(mxc);
  }
  // nothing failing is in use any more: drop the timer (a removed picture's long wait must not linger)
  if (avatarRetryTimer && ![...avatarUrls.values()].some((e) => e.failed)) {
    window.clearTimeout(avatarRetryTimer);
    avatarRetryTimer = 0;
    avatarRetryAt = 0;
  }
}
function releaseAvatars() {
  window.clearTimeout(avatarRetryTimer);
  avatarRetryTimer = 0;
  avatarRetryAt = 0;
  for (const e of avatarUrls.values()) e.release();
  avatarUrls.clear();
}

function micMutedOf(p: Participant): boolean {
  const pub = p.getTrackPublication(Track.Source.Microphone);
  return !!pub && pub.isMuted;
}

let lastFolded: Tile[] = [];
const camPick = new Map<string, string>(); // person → the camera tile this viewer picked (PAD-PHONE Step A)
/** PAD-PHONE Step A: show `tileId` as its person's camera (a person tile's alts). */
export function pickCamera(tileId: string): void {
  const s = sess();
  const t = lastFolded.find((x) => x.id === tileId);
  if (!s || !t) return;
  // my self-view is one of MY cameras (review r2); everyone else's: the person the server vouches for
  const p = t.participant === "You" ? s.me : personOf(t.participant, s.room.remoteParticipants.get(t.participant)?.attributes);
  if (!p) return;
  camPick.set(p, tileId);
  rebuildTiles();
}

export function rebuildTiles(): void {
  const s = sess();
  if (!s) return;
  const used = new Set<string>();
  avatarUsed = used;
  try {
    buildTiles(s);
  } finally {
    avatarUsed = null;
  }
  sweepAvatars(used);
  fetchMissingProfiles(s);
}

/** Review r1: a participant whose member event in the call room isn't loaded yet gets their GLOBAL profile from the
 *  server instead of whatever the SDK's User object carries (another room's picture); the tiles show initials until it,
 *  or the member event, arrives. Review r2/r3: myself included; the answer rebuilds whatever call is current; a failure is
 *  retried per person after the persona delay (403/404 = permanent, 600 s), on its own timer; everything belongs to one
 *  call view (`profileGen`): a request still out when the view closes neither blocks the next call's request nor brings
 *  back a closed call's backoff, and an answer for a client that has gone is dropped. */
const profileAsked = new Set<string>();
const profileFails = new Map<string, { attempts: number; at: number }>();
let profileGen = 0;
let profileRetryTimer = 0;
let profileRetryAt = 0;
function scheduleProfileRetry(at: number): void {
  if (profileRetryTimer && profileRetryAt <= at) return;
  window.clearTimeout(profileRetryTimer);
  profileRetryAt = at;
  profileRetryTimer = window.setTimeout(() => {
    profileRetryTimer = 0;
    profileRetryAt = 0;
    rebuildTiles();
  }, Math.max(0, at - Date.now()) + 50);
}
function fetchMissingProfiles(s: Sess): void {
  const c = peekClient();
  if (!c) return;
  const viewer = c.getUserId() ?? "";
  if (!viewer) return;
  const room = c.getRoom(s.roomId);
  const ids = new Set<string>([viewer]);
  for (const p of s.room.remoteParticipants.values()) {
    if (isRecorder(p.identity)) continue;
    const uid = mxidOf(p.identity);
    if (uid) ids.add(uid);
  }
  const now = Date.now();
  const gen = profileGen;
  for (const uid of ids) {
    const key = `${viewer}\n${uid}`;
    if (profileAsked.has(key) || knownGlobalProfile(viewer, uid) || memberStateOf(room, uid)) continue;
    const fail = profileFails.get(key);
    if (fail && fail.at > now) {
      scheduleProfileRetry(fail.at);
      continue;
    }
    profileAsked.add(key);
    c.getProfileInfo(uid).then(
      (r) => {
        if (gen !== profileGen || peekClient() !== c) return;
        profileAsked.delete(key);
        profileFails.delete(key);
        noteGlobalProfile(viewer, uid, { avatar_url: r.avatar_url, displayname: r.displayname });
        rebuildTiles();
      },
      (err: unknown) => {
        if (gen !== profileGen || peekClient() !== c) return;
        profileAsked.delete(key);
        const st = (err as { httpStatus?: unknown })?.httpStatus;
        const kind = classifyFailure(typeof st === "number" ? st : 0);
        const attempts = (profileFails.get(key)?.attempts ?? 0) + 1;
        const at = Date.now() + retryDelaySeconds(kind, attempts) * 1000;
        profileFails.set(key, { attempts, at });
        scheduleProfileRetry(at);
      },
    );
  }
}
function releaseProfileRetry(): void {
  profileGen++;
  window.clearTimeout(profileRetryTimer);
  profileRetryTimer = 0;
  profileRetryAt = 0;
  profileFails.clear();
  profileAsked.clear();
  forgetGlobalProfiles();
}

function buildTiles(s: Sess): void {
  const st = getCall();
  const tiles: Tile[] = [];
  const recOnlyFlags: Record<string, [boolean, boolean]> = {};
  tiles.push({
    id: "vid_selfview",
    participant: "You",
    kind: "video",
    name: "You",
    screenshare: false,
    muted: false,
    avatar: tileAvatar(s.roomId, s.me),
    serverMuted: st.serverMuted,
    serverMutedBy: st.serverMutedBy,
  });
  const camOwners = new Set<string>();
  const people = [...s.room.remoteParticipants.values()].filter((p) => !isRecorder(p.identity));
  for (const p of people) {
    const name = displayName(s.roomId, p.identity);
    const avatar = tileAvatar(s.roomId, mxidOf(p.identity));
    const muted = micMutedOf(p);
    const shield = hooks.shieldFor(p.identity);
    for (const pub of p.videoTrackPublications.values()) {
      if (!pub.track || !pub.trackSid) continue;
      const ss = pub.source === Track.Source.ScreenShare;
      if (!ss && pub.source !== Track.Source.Camera) continue;
      if (!videoTileShown(ss, pub.isMuted)) continue; // 12.1.3: a muted camera is the avatar (tilerules.ts)
      if (!ss) camOwners.add(p.identity);
      const id = `vid_${pub.trackSid}`;
      const [recOnly, tuned] = ss ? hooks.recOnly(p.identity, pub.trackSid) : [false, false];
      if (ss) recOnlyFlags[id] = [recOnly, tuned];
      tiles.push({
        id,
        participant: p.identity,
        kind: ss ? "screenshare" : "video",
        name,
        screenshare: ss,
        muted,
        avatar,
        ...(ss ? { recordingOnly: recOnly, tunedIn: tuned } : {}),
        ...shield,
      });
    }
  }
  for (const p of people) {
    if (camOwners.has(p.identity)) continue;
    tiles.push({
      id: `avatar_${p.identity}`,
      participant: p.identity,
      kind: "avatar",
      name: displayName(s.roomId, p.identity),
      screenshare: false,
      muted: micMutedOf(p),
      avatar: tileAvatar(s.roomId, mxidOf(p.identity)),
      ...hooks.shieldFor(p.identity),
    });
  }
  // Screen-share companions (the Android app's native device sharing for a person): their share joins that person's
  // tiles instead of a second avatar + name (companions.ts, SCREEN-SHARE.md §4). Orphans stay ordinary participants.
  const folded = foldCompanions(tiles, companions(rawMemberEvents(s.roomId), liveSessions(s.roomId)), s.myIdentity);
  // Pad on the phone, Step A: one tile per person — only where the SERVER vouches (tinhat.person, persontiles.ts); a
  // person's other cameras leave the grid (the shown tile lists them in alts: pickCamera switches)
  lastFolded = folded;
  const attrs = (id: string) => s.room.remoteParticipants.get(id)?.attributes;
  // PAD-PHONE Step B: a server-vouched Pad Mic / Camera connection decrypts with its device's media keys (keys.ts)
  for (const p of s.room.remoteParticipants.values()) {
    const base = keyAliasBase(p.identity, p.attributes);
    if (base) addKeyAlias(s.roomId, base, p.identity);
  }
  const persons = foldPersons(folded, s.myIdentity, attrs, camPick).filter((t) => !t.altOf);
  patch({ tiles: persons, recOnlyFlags });
  autoTakeover(s); // (PAD-PHONE Step B) my phone transmitting in this call: muted here
  padGate(); // (the phone in Mic mode) the call changed: may its mic go out / must it stop?
  reconcileVideo();
}

// ---- video attach + receive policy (call.rs:3749-3938, 4718-4787) -----------------------------------------

const attached = new Map<string, HTMLVideoElement>();
const hiddenTiles = new Set<string>();
const tileSizes = new Map<string, { w: number; h: number; bucket: number }>();
const tileQuality = new Map<string, string>();
const watched = new Set<string>();
let remotePaused = false;
let popouts = 0;
/** tiles a separate, visible Tin Hat window shows (Document PiP pop-outs) — kept alive per track while hidden */
let popoutTiles = new Set<string>();

function trackForTile(tileId: string): Track | null {
  const s = sess();
  if (!s) return null;
  if (tileId === "vid_selfview") return s.cam;
  if (tileId === "vid_selfshare") return s.screen;
  if (!tileId.startsWith("vid_")) return null;
  const sid = tileId.slice(4);
  for (const p of s.room.remoteParticipants.values()) {
    const pub = p.getTrackPublicationBySid(sid);
    if (pub?.track) return pub.track;
  }
  return null;
}

export function attachVideo(tileId: string, el: HTMLVideoElement | null): void {
  const prev = attached.get(tileId);
  if (prev && prev !== el) {
    for (const t of [trackForTile(tileId)]) t?.detach(prev);
    attached.delete(tileId);
  }
  if (!el) {
    hiddenPlayers.forget(tileId);
    return;
  }
  attached.set(tileId, el);
  const t = trackForTile(tileId);
  // 10.8.1+: a remote tile's element that arrives while the page is hidden gets its player on show (hiddenplayers.ts);
  // one that still holds the track (a re-attach before the hide reached reconcileVideo) gives it back now
  if (t && hiddenPlayers.holdOnAttach(winState() === "hidden", tileId, inVisiblePopout)) t.detach(el);
  else if (t) {
    t.attach(el);
    el.muted = true;
  }
  applyLocalPreviews();
}

/** Remote video has no <video> player while the page is hidden and a FRESH one on show, before the SFU is asked to send
 *  again (reconcileVideo) — Chromium wedges the E2EE receive side of a player that sat in a hidden page across the SFU
 *  pause (the camera stayed on one 320x180 frame for minutes). features/calls/hiddenplayers.ts has the whole story. */
const hiddenPlayers = new HiddenPlayers({
  detach(tileId) {
    const el = attached.get(tileId);
    const t = trackForTile(tileId);
    if (!el || !t) return false;
    t.detach(el);
    return true;
  },
  attach(tileId) {
    const el = attached.get(tileId);
    const t = trackForTile(tileId);
    if (!el || !t) return false;
    t.attach(el);
    el.muted = true;
    return true;
  },
});

function syncHiddenPlayers(win: string): void {
  const r = hiddenPlayers.sync(win === "hidden", [...attached.keys()].filter(isRemoteVideoTile), inVisiblePopout);
  if (r.held.length) log.info(`[video] players released while hidden: ${r.held.join(", ")}`);
  if (r.restored.length) log.info(`[video] fresh players on show: ${r.restored.join(", ")}`);
}

function reattach(tileId: string) {
  const el = attached.get(tileId);
  if (el) attachVideo(tileId, el);
}

function detachAll() {
  for (const [tileId, el] of attached) {
    trackForTile(tileId)?.detach(el);
    el.srcObject = null;
  }
  hiddenPlayers.clear();
}

const DIMS: Record<string, { width: number; height: number }> = {
  "180": { width: 320, height: 180 },
  "360": { width: 640, height: 360 },
  "720": { width: 1280, height: 720 },
  "1080": { width: 1920, height: 1080 },
  low: { width: 320, height: 180 },
  medium: { width: 640, height: 360 },
  high: { width: 1920, height: 1080 },
};

function bucketOf(h: number): number {
  return h <= 270 ? 180 : h <= 540 ? 360 : h <= 810 ? 720 : 1080;
}

/** A PiP surface is showing call video: `<video>` Picture-in-Picture or a Document PiP window (callui's
 *  pop-outs). Checked here as well as `setPopouts(n)` so a hidden tab never pauses the video a PiP shows. */
function pipOpen(): boolean {
  if (typeof document === "undefined") return false;
  if (document.pictureInPictureElement) return true;
  const dpip = (window as unknown as { documentPictureInPicture?: { window?: Window | null } }).documentPictureInPicture;
  return !!dpip?.window && !dpip.window.closed;
}

/** A tile a visible Tin Hat window other than the (hidden) main page shows: a Document PiP pop-out, or the
 *  `<video>` element in the browser's own Picture-in-Picture. */
function inVisiblePopout(tileId: string): boolean {
  if (popoutTiles.has(tileId)) return true;
  const el = typeof document !== "undefined" ? document.pictureInPictureElement : null;
  return !!el && attached.get(tileId) === el;
}

/** Settings → Appearance → Performance → "Save GPU while Tin Hat isn't focused" (pref `call-unfocused-saver`, default
 *  OFF since 10.8.1 — core/lowgpu.ts unfocusedSaverOn). Read at the source: this module's pref listener may run before
 *  core/winstate.ts has re-read it. */
function unfocusedSaverOn(): boolean {
  return saverFromPref(getPrefRaw(UNFOCUSED_SAVER_PREF));
}

let lastEnabled = new Map<string, boolean>();
const lastLow = new Map<string, boolean>();
/** publications we put on the low layer (per publication object: a resubscription starts clean) */
const loweredPubs = new WeakSet<RemoteTrackPublication>();
/** the frame-rate request that lifts the unfocused cap: above every camera layer's rate */
const FULL_FPS = 60;

/** The receive policy per remote video track (call.rs:3749-3938, 4718-4787) + the low-GPU contract (GPU.md §2.11,
 *  core/lowgpu.ts videoPolicy):
 *   • focused: every visible tile at its tile-size layer (or the picked / Settings quality), as before;
 *   • unfocused (only while Settings → Appearance → Performance → "Save GPU while Tin Hat isn't focused" is on —
 *     default off since 10.8.1: `win` is the RENDER state, where an unfocused window renders as focused): camera
 *     tracks take the server's LOW layer at ≤ 15 fps; screen shares keep their quality (the watched share stays full);
 *   • hidden: released at the SFU (no decode) — per track: one a visible pop-out window shows keeps playing;
 *   • restored the moment the window gets the focus back. */
export function reconcileVideo(): void {
  const s = sess();
  if (!s) return;
  const st = getCall();
  const win = winState();
  // the players first: released while hidden, a fresh one before any track is re-enabled below
  syncHiddenPlayers(win);
  const saver = unfocusedSaverOn();
  const hideAll = remotePaused || st.localAfk;
  for (const p of s.room.remoteParticipants.values()) {
    for (const pub of p.videoTrackPublications.values()) {
      if (!pub.trackSid) continue;
      const tileId = `vid_${pub.trackSid}`;
      const ss = pub.source === Track.Source.ScreenShare;
      // A recording-only share I have not tuned in to is hidden → paused at the SFU (CALL-85).
      const [recOnly, tuned] = ss ? hooks.recOnly(p.identity, pub.trackSid) : [false, false];
      const pol = videoPolicy({ win, policyOn: saver, isShare: ss, inVisiblePopout: inVisiblePopout(tileId) });
      const enabled = !hideAll && pol.enabled && !hiddenTiles.has(tileId) && !(recOnly && !tuned);
      if (lastEnabled.get(tileId) !== enabled) {
        log.info(`[video] ${tileId} (${p.identity}) ${enabled ? "shown" : "hidden"} at the SFU${enabled ? "" : ` (${win})`}`);
        lastEnabled.set(tileId, enabled);
      }
      try {
        pub.setEnabled(enabled);
        if (!enabled) continue;
        // (LiveKit applies layer / fps requests only to a publication that has its track: without one there is
        // nothing to steer yet — the reconcile that follows the subscription applies it, and nothing is marked done)
        const hasTrack = !!pub.videoTrack;
        if (pol.low) {
          if (!hasTrack) continue;
          // the server's LOW layer explicitly (dimensions alone may pick a bigger one), at ≤ 15 fps
          pub.setVideoQuality(VideoQuality.LOW);
          pub.setVideoFPS(UNFOCUSED_CAM_FPS);
          loweredPubs.add(pub);
          if (lastLow.get(tileId) !== true) {
            log.info(`[video] ${tileId} (${p.identity}) low layer ≤ ${UNFOCUSED_CAM_FPS} fps (window ${win})`);
            lastLow.set(tileId, true);
          }
          continue;
        }
        const wasLow = loweredPubs.has(pub);
        const pick = tileQuality.get(tileId);
        let dims: { width: number; height: number } | null = null;
        if (pick && pick !== "auto") dims = DIMS[pick] ?? null;
        else if (st.recvQuality !== "auto") dims = DIMS[st.recvQuality] ?? null;
        else if (!ss) {
          const sz = tileSizes.get(tileId);
          if (sz) dims = DIMS[String(sz.bucket)] ?? null;
        }
        if (dims && (!ss || pick)) pub.setVideoDimensions(dims);
        else if (wasLow) pub.setVideoQuality(VideoQuality.HIGH); // no size known: unconstrained again (the SFU default)
        // back from the low layer: an explicit full frame rate (the SFU keeps a lowered temporal layer on fps 0)
        if (wasLow && hasTrack) {
          pub.setVideoFPS(FULL_FPS);
          loweredPubs.delete(pub);
          log.info(`[video] ${tileId} (${p.identity}) full policy again (window ${win})`);
          lastLow.set(tileId, false);
        }
      } catch (e) {
        log.debug(`video policy ${tileId}: ${errText(e)}`);
      }
    }
  }
  applyLocalPreviews();
}

/** GPU.md §2.11: the self-view and the share popover's preview pause (show their last frame) while the window is
 *  hidden, and while it is unfocused with the unfocused saver on; they play again on focus. Sending is unaffected. */
function applyLocalPreviews(): void {
  const pause = previewPaused(winState(), unfocusedSaverOn());
  for (const id of ["vid_selfview", "vid_selfshare"]) {
    const el = attached.get(id);
    if (!el || !el.srcObject) continue;
    if (pause && !el.paused) el.pause();
    else if (!pause && el.paused) void el.play().catch(() => undefined);
  }
}

export function setTileVideoHidden(tileId: string, hidden: boolean): void {
  if (hidden) hiddenTiles.add(tileId);
  else hiddenTiles.delete(tileId);
  reconcileVideo();
}

export function setTileVideoSize(tileId: string, w: number, h: number): void {
  const bucket = bucketOf(h);
  const prev = tileSizes.get(tileId);
  tileSizes.set(tileId, { w, h, bucket });
  if (!prev || prev.bucket !== bucket) reconcileVideo();
}

export function applyTileQuality(tileId: string, q: string): void {
  if (!q || q === "auto") tileQuality.delete(tileId);
  else tileQuality.set(tileId, q);
  reconcileVideo();
}

export function getTileQuality(tileId: string): string {
  return tileQuality.get(tileId) ?? "auto";
}

export function applyRecvQuality(q: CallState["recvQuality"]): void {
  setPref("recv-quality", q);
  patch({ recvQuality: q });
  reconcileVideo();
}

export function pauseRemoteTiles(paused: boolean): void {
  remotePaused = paused;
  reconcileVideo();
}

/** PiP / pop-out windows keep remote video flowing while the tab is hidden (kept for callers that only count). */
export function setPopouts(n: number): void {
  popouts = Math.max(0, n);
  reconcileVideo();
}

/** The tiles shown in a separate Tin Hat window (Document PiP pop-outs): while the main page is hidden exactly these
 *  keep their video (GPU.md §2.11 — "hidden" is per track: about what the user can see). */
export function setPopoutTiles(ids: readonly string[]): void {
  const next = new Set(ids);
  if (next.size === popoutTiles.size && [...next].every((x) => popoutTiles.has(x))) return;
  popoutTiles = next;
  reconcileVideo();
}

export function setTileWatched(tileId: string, on: boolean): void {
  if (on) watched.add(tileId);
  else watched.delete(tileId);
  audio.reapply();
}

export function watchedTiles(): ReadonlySet<string> {
  return watched;
}

// ---- remote audio subscription -----------------------------------------------------------------------------

function categoryOf(source: Track.Source): CallCategory {
  if (source === Track.Source.Microphone) return "mic";
  if (source === Track.Source.ScreenShareAudio) return "screenshare";
  return "music";
}

type FrameSink = (r: audio.RemoteAudio, frames: number[], stamp?: Stamp | null) => void;
let remoteFrameSink: FrameSink | undefined;
export function setRemoteFrameSink(f: FrameSink): void {
  remoteFrameSink = f;
}

function subscribeAudio(track: RemoteAudioTrack, pub: RemoteTrackPublication, p: RemoteParticipant) {
  if (isRecorder(p.identity)) return;
  // PAD-PHONE Step B: never play a microphone of MY OWN other devices (my phone in Mic mode on my computer = feedback)
  const s = sess();
  if (s && pub.source === Track.Source.Microphone && !playMicOf(p.identity, p.attributes, s.myIdentity)) {
    log.info(`[pad] not playing ${p.identity}'s mic here: it is one of my own devices`);
    return;
  }
  const sid = pub.trackSid;
  noteReceiver(track.receiver); // round 13: its level tap accepts only a current receiver's track (leveltap.ts)
  audio.addRemote(sid, p.identity, categoryOf(pub.source), track.mediaStreamTrack, remoteFrameSink);
}

// ---- levels loop -------------------------------------------------------------------------------------------

let micTapClose: (() => void) | null = null;
let micLevelRaw = 0;
let micFramesSink: ((frames: number[], stamp?: Stamp | null) => void) | null = null;
export function setMicFrameSink(f: (frames: number[], stamp?: Stamp | null) => void): void {
  micFramesSink = f;
}

let micTapTok = 0;
async function tapMic(source: MediaStreamTrack) {
  micTapClose?.();
  micTapClose = null;
  const tok = ++micTapTok;
  // Tap a CLONE: livekit mutes by disabling the track (silence), but the meter and the
  // talking-while-muted detector must keep hearing the capture.
  const track = source.clone();
  track.enabled = true;
  // Pad on the phone, Step A (the round-13 finding): the clone is a capture of its own — it stops at the next revoke (a
  // Watch press, sign-out) and through micTapClose from NOW, before the first await, not only once the tap is built
  // (code review P2: ONE idempotent cleanup — the clone stopped and its gate released whatever throws, the tap closed
  // when there is one)
  let tap: { close(): void } | null = null;
  let cleaned = false;
  const cleanup = () => {
    if (cleaned) return;
    cleaned = true;
    try {
      tap?.close();
    } catch {
      /* the clone is stopped below either way */
    } finally {
      leases.removeGate(cleanup);
      track.stop();
    }
  };
  leases.addGate(cleanup);
  micTapClose = cleanup;
  const t = await audio.tapTrack(track, (frames, stamp) => {
    let m = 0;
    for (const f of frames) m = Math.max(m, f);
    micLevelRaw = Math.max(m, micLevelRaw * 0.7);
    wakeLevels(m);
    micFramesSink?.(frames, stamp);
  }).catch(() => null);
  tap = t;
  if (!t || tok !== micTapTok || cleaned) {
    // superseded (a newer capture, or the call/monitor ended while the tap was being built), the tap failed (rejected),
    // or a revoke already ran the cleanup while it was being built
    if (cleaned) {
      // a revoke already ran the cleanup (the clone is stopped, its gate gone): only the late tap is left to close
      // (review r2: never a second track.stop / gate removal)
      try {
        t?.close();
      } catch {
        /* nothing else to release */
      }
    } else cleanup();
    if (micTapClose === cleanup && tok !== micTapTok) micTapClose = null;
    return;
  }
  micCaptureStartHook(source);
}

let micCaptureStartHook: (t: MediaStreamTrack) => void = () => undefined;
export function setMicCaptureHook(f: (t: MediaStreamTrack) => void): void {
  micCaptureStartHook = f;
}

function levelsTick() {
  const s = sess();
  const st = getCall();
  const levels: Record<string, number> = {};
  for (const r of audio.remotes.values()) {
    const k = `${r.identity}|${r.category}`;
    levels[k] = Math.max(levels[k] ?? 0, Math.round(Math.min(1, r.level * 3) * 1000) / 1000);
    r.level *= 0.6;
  }
  const micLevel = s?.mic && !st.micMuted ? Math.round(Math.min(1, micLevelRaw * 3) * 1000) / 1000 : 0;
  const pre = Math.round(Math.min(1, micLevelRaw * 3) * 1000) / 1000;
  micLevelRaw *= 0.6;
  // round 10: the speaker meter reads the playback mix only through its output-tap lease gate (outputtap.ts)
  const out = monitors.output ? (outputTap.ok() ? Math.round(Math.min(1, audio.outputLevel() * 3) * 1000) / 1000 : 0) : st.outputLevel;
  // ~15 Hz: only touch the store when a value moved (a silent call used to re-render every level reader,
  // and every whole-store subscriber, 15× a second with identical numbers), and keep the same
  // audioLevels object when no participant's level changed.
  const next: Partial<CallState> = {};
  if (!sameLevels(st.audioLevels, levels)) next.audioLevels = levels;
  const ml = monitors.mic && !s ? pre : micLevel;
  if (ml !== st.micLevel) next.micLevel = ml;
  if (pre !== st.micLevelPre) next.micLevelPre = pre;
  if (out !== st.outputLevel) next.outputLevel = out;
  if (Object.keys(next).length) useCallStore.setState(next);
}

function sameLevels(a: Record<string, number>, b: Record<string, number>): boolean {
  const ka = Object.keys(a);
  if (ka.length !== Object.keys(b).length) return false;
  for (const k of ka) if (a[k] !== b[k]) return false;
  return true;
}

// ---- mic ---------------------------------------------------------------------------------------------------

/** Watching (Pad QOL 2026-10-31, docs/PAD.md "Watch"): no microphone is captured at all until this device's own
 *  "Talk here" press clears `noCapture` — every capture path ends here or in publishMic / republishMicNow. */
export function captureBarred(): boolean {
  // 12.1.7: the ledger's bar (set by a watch join's start, cleared only by a normal join's start / Talk here — never by a
  // leave) OR the store's flag: either one bars
  return watchLedger.bar || getCall().noCapture === true;
}

/** Watching (assembly-042 review): this device captures and publishes nothing (camera, screen, music, sounds) until
 *  Talk here; the one way out of watch mode is Talk. */
export const WATCH_HINT = "You're watching — tap Talk first";
function watchRefuses(): boolean {
  if (!captureBarred()) return false;
  setStatus(WATCH_HINT);
  return true;
}

/** 12.1.7 (Astra r1): the mic METER (no call capture, nothing published) is barred while a watch episode is current —
 *  pressed, joining, live or recovering — until Talk here. Not after a leave: the meter of a device that stopped
 *  watching works again (the call capture bar above outlives the leave; the meter's doesn't). */
export function monitorBarred(): boolean {
  // r2: also while the call bar is still closed (a watch call ended but its teardown hasn't settled yet)
  return captureBarred() || watchLedger.watching();
}

/** Pad Watch Layer 2 (share claude/tinhat-pad/WATCH-LEASE/DESIGN.md §2): every capture / publish operation of the app
 *  takes a lease (capturelease.ts), runs its awaits through captureflow.ts and commits right before it stores its
 *  result. A Watch press (a queued one too) and sign-out revoke them all: what they hold stops at once. */
export const leases = new CaptureLeases({
  // (PAD-PHONE Step B) the phone's Pad Mic / Camera capture is the inverse: admitted only inside that mode's own episode
  barred: (k) => (k === "pad-mic" ? !padCaptureAllowed("mic") : k === "pad-camera" ? !padCaptureAllowed("camera") : k === "meter" || k === "settings-meter" ? monitorBarred() : captureBarred()),
  session: () => {
    const cur = sess();
    return cur && !cur.closing ? cur : null;
  },
});

/** Round 10: the speaker meter's output tap (outputtap.ts) — gated by its own lease like every capture. */
const outputTap = makeOutputTap(leases, () => audio.openOutputTap());

async function createMic(lease: Lease, forMonitor = false): Promise<LocalAudioTrack> {
  if (forMonitor ? monitorBarred() : captureBarred()) throw new Error("watching — the mic stays off until Talk here");
  const st = getCall();
  const opts: AudioCaptureOptions = buildMicOptions(st);
  // Layer 2: the capture is the lease's from the moment it exists (a Watch press stops it, also mid-setup), and every
  // await below is checked (micFlow); the caller commits it
  const track = await micFlow(lease, {
    capture: () => boundedCapture(createLocalAudioTrack(opts)),
    stop: (t) => t.stop(),
    setup:
      st.micNsMode === "strong"
        ? async (t) => {
            try {
              t.setAudioContext(audio.audioContext());
              const proc = await micProcessorFor("strong");
              if (proc) await t.setProcessor(proc);
              patch({ ncAvailable: true });
            } catch (e) {
              log.warn(`RNNoise unavailable: ${errText(e)}`);
              patch({ ncAvailable: false });
            }
          }
        : undefined,
  });
  const label = track.mediaStreamTrack.label || "System default";
  patch({ inputName: getPref("call-input", "") ? label : "System default" });
  // (livekit's Ended follows the CURRENT capture: its own mobile re-acquire swaps the MediaStreamTrack, and
  // a listener on the first one would miss every later end)
  track.on(TrackEvent.Ended, () => onMicEnded(track));
  // livekit re-acquired it (mobile: back from the background, unmuted): the meter / hear taps hang off the
  // old capture — tap the new one
  track.on(TrackEvent.Restarted, () => {
    if (sess()?.mic === track || monitors.micTrack === track) {
      log.info("mic capture restarted by livekit — re-tapping it");
      void tapMic(track.mediaStreamTrack);
    }
  });
  return track;
}

/** A capture that never starts (an unanswered permission prompt, iOS asked while the app is in the
 *  background) must not hold the serialized mic chain forever: give up after 30 s, stop a late one. */
const CAPTURE_TIMEOUT_MS = 30_000;
function boundedCapture<T extends { stop(): unknown }>(p: Promise<T>): Promise<T> {
  let late = false;
  return new Promise<T>((resolve, reject) => {
    const t = setTimeout(() => {
      late = true;
      reject(new Error("the microphone didn't start within 30 s — allow microphone access and try again"));
    }, CAPTURE_TIMEOUT_MS);
    p.then(
      (v) => {
        clearTimeout(t);
        if (late) v.stop();
        else resolve(v);
      },
      (e) => {
        clearTimeout(t);
        reject(e);
      },
    );
  });
}

/**
 * The mic's wanted state RIGHT NOW: muted by the user, push-to-talk up, or locked by a server mute
 * (AFK / BRB go through forceMicMuted → micMuted). Every mic operation publishes a new capture MUTED
 * and then applies this — so a mute pressed while a capture was pending can never be lost (Astra
 * finding 4: a device change + mute used to publish the replacement live while the UI said muted).
 */
export function micShouldMute(): boolean {
  const st = getCall();
  // BRB privacy (2026-11-13): with push to talk a held key never opens the mic while I am away (pttChord.pttTargetMuted)
  return st.micMuted || st.serverMuted || (st.pushToTalk && pttTargetMuted(true, st.pttSpeaking, st.micMuted, st.localAfk));
}

/**
 * Apply the latest mute intent to the session's mic. ONE runner per session: a call while it runs only
 * marks it dirty, and the runner re-reads the intent after every await until nothing changed — so a mute
 * that lands while an unmute is in flight is always applied after it (never "UI muted, track live").
 */
const micRecon = new WeakMap<Sess, { run: Promise<void>; dirty: boolean }>();
/** Tracks switched off by the fail-closed path below (re-enabled once an unmute is wanted again). */
const micForcedOff = new WeakMap<Sess, LocalAudioTrack>();
export function reconcileMic(s: Sess): Promise<void> {
  const cur = micRecon.get(s);
  if (cur) {
    cur.dirty = true;
    return cur.run;
  }
  const st = { run: Promise.resolve(), dirty: false };
  // Registered BEFORE the runner starts: when it finishes synchronously (nothing to do) its finally
  // must remove THIS entry, not run before the set and leave a finished runner behind for good.
  micRecon.set(s, st);
  st.run = (async () => {
    try {
      let failures = 0;
      for (;;) {
        // (every iteration awaits or exits: an intent that keeps flipping keeps being followed)
        st.dirty = false;
        const t = s.mic;
        if (!t || s.closing) return;
        const want = micShouldMute();
        if (!want && micForcedOff.get(s) === t) {
          // the fail-closed switch-off is lifted only when the user wants to be heard again
          micForcedOff.delete(s);
          const sent0 = t.getProcessor()?.processedTrack;
          if (sent0) sent0.enabled = true;
          t.mediaStreamTrack.enabled = true;
        }
        if (want !== t.isMuted) {
          try {
            await (want ? t.mute() : t.unmute());
            failures = 0;
          } catch (e) {
            log.warn(`mic ${want ? "mute" : "unmute"}: ${errText(e)}`);
            // back off; after 5 in a row stop trying — and a MUTE that can't be applied fails CLOSED:
            // the outgoing audio is switched off at the track (silence is sent) and the user is told.
            if (++failures >= 5) {
              if (want) {
                const sent = t.getProcessor()?.processedTrack;
                if (sent) sent.enabled = false;
                t.mediaStreamTrack.enabled = false;
                micForcedOff.set(s, t);
                setError("Couldn't mute the mic normally — its sound is switched off. Leave and rejoin if it stays stuck.");
              }
              return;
            }
            await sleep(250 * failures);
          }
          continue;
        }
        if (!st.dirty) return;
      }
    } finally {
      if (micRecon.get(s) === st) micRecon.delete(s);
    }
  })();
  return st.run;
}

/**
 * Serialize every mic operation (publish / replace / heal / reconnect) of ONE call session: one capture
 * change at a time, never overlapping. Per session: a hung step (an unanswered permission prompt) can
 * only hold up that call's mic changes — the next call starts with a fresh queue.
 */
const micChains = new WeakMap<Sess, Promise<unknown>>();
function micOp<T>(fn: () => Promise<T>, s: Sess | null = sess()): Promise<T> {
  if (!s) return fn();
  const prev = micChains.get(s) ?? Promise.resolve();
  const run = prev.then(fn, fn);
  micChains.set(s, run.catch(() => undefined));
  return run;
}

async function publishMic(s: Sess): Promise<void> {
  if (captureBarred()) throw new Error("watching — the mic stays off until Talk here");
  const lease = leases.take("mic", s);
  if (!lease) throw new Error("watching — the mic stays off until Talk here");
  let track: LocalAudioTrack;
  try {
    track = await createMic(lease);
    await step(lease, track.mute()); // always published muted; the latest intent is applied once it is ours
    if (s.closing) {
      track.stop();
      throw new Error("the call ended while the mic was starting");
    }
    try {
      await s.room.localParticipant.publishTrack(track, { source: Track.Source.Microphone, name: "mic", dtx: true, red: true });
    } catch (e) {
      track.stop();
      throw e;
    }
    // the commit point (Layer 2): a Watch press during the publish stopped the capture; it doesn't stay published
    if (s.closing || !lease.commit()) {
      await s.room.localParticipant.unpublishTrack(track, true).catch(() => undefined);
      track.stop();
      throw new Error("the call ended while the mic was starting");
    }
  } finally {
    lease.done();
  }
  s.mic = track;
  await reconcileMic(s);
  log.info(`mic published${track.isMuted ? " (muted)" : ""}`);
  void tapMic(track.mediaStreamTrack);
}

function sentMicTrack(t: LocalAudioTrack): MediaStreamTrack {
  return t.getProcessor()?.processedTrack ?? t.mediaStreamTrack;
}

/** Replace the mic track (device / processing change) keeping the mute state. Serialized: two quick
 * toggles (AEC then AGC) must not both publish a new track while unpublishing the same old one. */
function republishMic(reason: string): Promise<boolean> {
  const s = sess();
  if (!s) return Promise.resolve(false);
  return micOp(() => republishMicNow(reason), s);
}

let micReplacing = 0; // the healer stays out while a replacement runs
async function republishMicNow(reason: string): Promise<boolean> {
  if (captureBarred()) return false;
  micReplacing++;
  try {
    return await republishMicInner(reason);
  } finally {
    micReplacing--;
  }
}

async function republishMicInner(reason: string): Promise<boolean> {
  const s = sess();
  if (!s || !s.mic || s.closing) return false;
  const old = s.mic;
  let track: LocalAudioTrack | null = null;
  const lease = leases.take("mic", s);
  if (!lease) return false;
  try {
    track = await createMic(lease);
    if (!live(s) || s.mic !== old) {
      track.stop();
      return false;
    }
    // Published muted; the mute intent of THIS moment (not the one before the capture) is applied below.
    await track.mute();
    await s.room.localParticipant.unpublishTrack(old, true);
    s.mic = null; // the old capture is stopped: if the publish below fails, the mic healer starts a fresh one
    await s.room.localParticipant.publishTrack(track, { source: Track.Source.Microphone, name: "mic", dtx: true, red: true });
    if (!live(s) || !lease.commit()) {
      await s.room.localParticipant.unpublishTrack(track, true).catch(() => undefined);
      track.stop();
      return false;
    }
    s.mic = track;
    await reconcileMic(s);
    void tapMic(track.mediaStreamTrack);
    log.info(`mic re-published (${reason})`);
    return true;
  } catch (e) {
    if (track && s.mic !== track) track.stop();
    lastMicError = e;
    log.warn(`mic re-publish (${reason}) failed: ${errText(e)}`);
    return false;
  } finally {
    lease.done();
  }
}

/** The last capture failure (resume: a permission / gesture refusal asks for a tap). */
let lastMicError: unknown = null;

let micRecoverDelay = 5000;
let micHealthyAt = 0;
function onMicEnded(track: LocalAudioTrack) {
  const s = sess();
  if (!s || s.mic !== track) return;
  log.warn(`mic capture ended (${pageHidden() ? "the app went to the background" : "device unplugged?"}) — re-acquiring${pageHidden() ? " once it is back" : ""}`);
  const attempt = async () => {
    const cur = sess();
    if (!cur || cur !== s || cur.mic !== track) return;
    // iOS ends the capture when the app goes to the background and refuses a new one until it is back
    // (a retry from the background only failed and doubled the back-off): wait for the return.
    if (pageHidden()) {
      await whenVisible();
      await sleep(1200);
      if (sess() !== s || s.mic !== track) return;
    }
    // livekit re-acquires an unmuted mobile mic on its own when the page is visible again
    if (!captureDead(track)) {
      log.info("mic capture is live again");
      micRecoverDelay = 5000;
      return;
    }
    if (await republishMic("capture ended")) {
      micRecoverDelay = 5000;
      micHealthyAt = Date.now();
      return;
    }
    setStatus("Mic switch failed — the mic is off for now; the app keeps retrying (or pick another input)");
    micRecoverDelay = Math.min(60000, micRecoverDelay * 2);
    s.timers.push(setTimeout(attempt, micRecoverDelay));
  };
  s.timers.push(setTimeout(attempt, pageHidden() ? 0 : micRecoverDelay));
}

let micHealBusy = false;
async function micHealthTick(s: Sess) {
  if (micHealBusy || micReplacing > 0 || sess() !== s || getCall().reconnecting) return;
  if (!s.micWanted || getCall().serverMuted) return;
  if (s.room.state !== ConnectionState.Connected) return;
  const pub = s.room.localParticipant.getTrackPublication(Track.Source.Microphone);
  if (pub?.track) {
    if (micHealthyAt && Date.now() - micHealthyAt > 120000) micRecoverDelay = 5000;
    return;
  }
  micHealBusy = true;
  try {
    await withTimeout(
      micOp(async () => {
        if (!live(s)) return;
        if (s.room.localParticipant.getTrackPublication(Track.Source.Microphone)?.track) return;
        if (s.mic) {
          await s.room.localParticipant.publishTrack(s.mic, { source: Track.Source.Microphone, name: "mic", dtx: true, red: true });
          await reconcileMic(s);
        } else await publishMic(s);
      }, s),
      6000,
      "mic re-publish timed out",
    );
    log.info("[mic-heal] the mic is published again");
  } catch (e) {
    log.warn(`[mic-heal] ${errText(e)}`);
  } finally {
    micHealBusy = false;
  }
}

export function toggleMic(): void {
  const st = getCall();
  // watching: the mic button (and any shortcut calling it) never opens the mic — only "Talk here" does (review #1)
  if (st.noCapture && (st.inCall || st.connecting)) {
    setStatus("You're watching — use Talk here to talk from this device");
    return;
  }
  if (st.serverMuted && (st.inCall || st.connecting)) {
    setStatus(`${st.serverMutedBy || "A moderator"} muted your mic for everyone — ask them to unmute you`);
    return;
  }
  for (const h of hooks.onUserMicToggle) h();
  forceMicMuted(!st.micMuted);
}

export function forceMicMuted(muted: boolean): void {
  // PAD-PHONE Step B (client review r2 #1/#3): EVERY unmute request (the mic button, PTT, Talk, a Pad mic op, Take the
  // mic back) while the phone holds the mic or a restore is pending goes through the ONE handoff — the hold ends (the
  // phone sees take:false) and this mic comes on only once the phone has stopped; a mute asked for meanwhile is kept
  if (!handoffActing) {
    if (muted) handoff.userMute();
    else {
      const s0 = sess();
      const st0 = getCall();
      const r = handoff.requestUnmute(s0 ? ownPadMicsLive(s0) : [], st0.serverMuted || (st0.pushToTalk && !st0.pttSpeaking) || st0.localAfk || st0.noCapture); // (the deferred path's blockers exactly: r6)
      if (r.handled) {
        publishHold();
        if (r.act === "none") {
          // (r3 #5) an automatic hold had no Pad session: the phone can't be told — it has to be stopped there
          setStatus(r.autoGone ? "Your phone is still sending — stop it there (Pad · This phone · Stop); your mic comes on then" : "Your phone still has the mic — your mic comes on as soon as it stops");
          log.info("[pad] unmute deferred: the phone still publishes");
          return;
        }
      }
    }
  }
  const st = getCall();
  if (st.connecting && !st.inCall) pressedMuteWhileConnecting = muted;
  patch({ micMuted: muted });
  const s = sess();
  // The store holds the intent; a capture still being published applies it the moment it lands
  // (reconcileMic after every publish), and a server lock keeps the mic muted (micShouldMute).
  if (s?.mic) void reconcileMic(s);
}

/** P15: a release tail still pending (every press/release cancels it). */
let pttTail: ReturnType<typeof setTimeout> | undefined;
function cancelPttTail(): void {
  if (pttTail !== undefined) {
    clearTimeout(pttTail);
    pttTail = undefined;
  }
}

export function applyPushToTalk(on: boolean): void {
  setPref("push-to-talk", on);
  // 4-9 (2026-11-14): either way a hold ends and the mic is muted (micMode.ts). Turning it OFF mid-hold used to keep the
  // hold's open mic, and the release then returned early (push to talk off): a hot mic. The page's own button too.
  cancelPttTail();
  const t = pttToggled(on);
  patch({ pushToTalk: on, pttSpeaking: t.speaking });
  forceMicMuted(t.muted);
  // (review) the change is the person's mic choice: BRB's "unmute when back" claim goes (afk.ts), or coming back from BRB
  // would reopen the mic the change had just muted
  for (const h of hooks.onUserMicToggle) h();
}
export function pttHold(down: boolean): void {
  const st = getCall();
  if (!st.pushToTalk) return;
  // BRB privacy (2026-11-13): a press while I am away opens nothing (the default key is Ctrl)
  const speaking = holdSpeaks(down, st.localAfk);
  if (down && !speaking) log.info("ptt press ignored: away (BRB)");
  if (pttTail !== undefined) {
    clearTimeout(pttTail);
    pttTail = undefined;
  }
  if (st.pttSpeaking === speaking) return;
  const apply = () => {
    pttTail = undefined;
    if (getCall().pttSpeaking === speaking) return;
    patch({ pttSpeaking: speaking });
    const now = getCall();
    if (!now.inCall && !now.connecting) return;
    forceMicMuted(!speaking);
  };
  // P15: the mic stays open releaseTailMs more so the last word isn't cut (immediate while away); pttSpeaking stays true
  const tail = speaking ? 0 : releaseTailMs(st.localAfk);
  if (tail > 0) pttTail = setTimeout(apply, tail);
  else apply();
}

export async function reconnectMic(): Promise<boolean> {
  const s = sess();
  if (!s) return false;
  setStatus("Reconnecting your mic…");
  let ok = false;
  if (s.mic) ok = await republishMic("reconnect");
  else {
    ok = await micOp(async () => {
      if (!live(s) || s.mic) return !!s.mic;
      await publishMic(s);
      return true;
    }, s).catch(() => false);
  }
  if (sess() !== s) return false; // the call changed meanwhile: its own checks decide
  setStatus(ok ? "Mic reconnected" : "Couldn't reconnect the mic — the app keeps trying");
  if (ok && getCall().needsTap === "mic") patch({ needsTap: "" });
  return ok;
}

// ---- devices -------------------------------------------------------------------------------------------------

async function enumerate(kind: MediaDeviceKind): Promise<Dev[]> {
  try {
    const all = await navigator.mediaDevices.enumerateDevices();
    return all
      .filter((d) => d.kind === kind && d.deviceId && d.deviceId !== "default" && d.deviceId !== "communications")
      .map((d, i) => ({ id: d.deviceId, name: d.label || `${kind === "audioinput" ? "Microphone" : kind === "audiooutput" ? "Speaker" : "Camera"} ${i + 1}` }));
  } catch {
    return [];
  }
}

export async function refreshInputs(): Promise<void> {
  const list = await enumerate("audioinput");
  const id = getPref("call-input", "");
  const cur = list.find((d) => d.id === id);
  patch({ inputs: list, inputName: cur ? cur.name : "System default" });
}

export async function refreshOutputs(): Promise<void> {
  const list = audio.outputRoutingSupported() ? await enumerate("audiooutput") : [];
  const id = getPref("call-output", "");
  const cur = list.find((d) => d.id === id);
  const all = await navigator.mediaDevices?.enumerateDevices?.().catch(() => []) ?? [];
  const anyOut = all.some((d) => d.kind === "audiooutput") || !audio.outputRoutingSupported();
  patch({ outputs: list, outputName: cur ? cur.name : "System default", outputMissing: !anyOut && getCall().inCall });
}

export async function refreshCameras(): Promise<void> {
  const list = await enumerate("videoinput");
  const id = getPref("call-camera", "");
  const cur = list.find((d) => d.id === id);
  patch({ cameras: list, cameraName: cur ? cur.name : "Default (first camera)" });
}

export function setInput(id: string): void {
  const prev = getPref("call-input", "");
  setPref("call-input", id === "default" ? "" : id);
  void refreshInputs();
  const s = sess();
  if (s?.mic) {
    void republishMic("input change").then((ok) => {
      if (!ok) {
        setPref("call-input", prev);
        void refreshInputs();
        setStatus("Mic switch failed — still using the previous microphone");
      }
    });
  } else if (monitors.mic) {
    void startMicMonitor(true);
  }
}

export function setOutput(id: string): void {
  setPref("call-output", id === "default" ? "" : id);
  void refreshOutputs();
  void audio.applyOutputDevice();
}

export function setCamera(id: string): void {
  setPref("call-camera", id === "default" ? "" : id);
  void refreshCameras();
  const s = sess();
  if (s?.cam) {
    const q = parseCamQuality(getCall().camQuality);
    s.cam
      .restartTrack({ deviceId: id || undefined, resolution: { width: q.w, height: q.h, frameRate: q.fps } })
      .then(() => {
        patch({ selfviewGen: getCall().selfviewGen + 1 });
        reattach("vid_selfview");
      })
      .catch(() => setStatus("Camera switch failed — try another camera or toggle it off/on"));
  }
}

let devWatch = false;
export function watchDevices(): void {
  if (devWatch || !navigator.mediaDevices?.addEventListener) return;
  devWatch = true;
  navigator.mediaDevices.addEventListener("devicechange", () => {
    void refreshAudioSources();
    void refreshInputs();
    void refreshOutputs();
    void refreshCameras();
  });
}

// ---- mic processing toggles ------------------------------------------------------------------------------------

export function applyMicAec(on: boolean): void {
  setPref("mic-echo-cancel", on);
  patch({ micAec: on });
  if (sess()?.mic) void republishMic("echo cancellation");
  else if (monitors.mic) void startMicMonitor(true);
}

export function applyMicAgc(on: boolean): void {
  setPref("mic-agc", on);
  patch({ micAgc: on });
  if (sess()?.mic) void republishMic("auto gain");
  else if (monitors.mic) void startMicMonitor(true);
}

export function applyMicNsMode(mode: "off" | "standard" | "strong"): void {
  const prev = getCall().micNsMode;
  if (mode === "strong" && !getCall().ncAvailable) {
    setStatus(`Noise suppression could not be changed — back to ${nsLabel(prev)}`);
    return;
  }
  setPref("mic-ns-mode", mode);
  patch({ micNsMode: mode });
  if (sess()?.mic) {
    void republishMic("noise suppression").then(async (ok) => {
      if (!ok || (mode === "strong" && !getCall().ncAvailable)) {
        setPref("mic-ns-mode", prev);
        patch({ micNsMode: prev });
        if (ok) await republishMic("noise suppression revert");
        setStatus(`Noise suppression could not be changed — back to ${nsLabel(prev)}`);
      }
    });
  } else if (monitors.mic) void startMicMonitor(true);
}

function nsLabel(m: string) {
  return m === "strong" ? "Strong" : m === "standard" ? "Standard" : "Off";
}

// ---- monitors (meters outside a call) ------------------------------------------------------------------------------

const monitors = { mic: false, output: false, micTrack: null as LocalAudioTrack | null, pendingTrack: null as LocalAudioTrack | null };
/** bumped when a watch episode begins: a meter capture still being set up then is dropped when it arrives */
let monitorGen = 0;

/** 12.1.7 (Astra r1): a watch episode begins — the mic meter's capture stops (and one still starting is voided). The
 *  meter stays wanted; it shows nothing until the watch ends or Talk here. */
function retireMicMonitorForWatch(): void {
  monitorGen++;
  if (monitors.micTrack) log.info("watching — the mic meter's capture is stopped");
  monitors.micTrack?.stop();
  monitors.micTrack = null;
  // (a meter capture still starting is its lease's: the Watch press revoked it — Layer 2)
  for (const h of hooks.onWatchBegins) h();
}

export async function startMicMonitor(restart = false): Promise<void> {
  monitors.mic = true;
  ensureLevelLoop();
  if (sess()?.mic) return; // the call's own mic feeds the meter
  if (monitors.micTrack && !restart) return;
  monitors.micTrack?.stop();
  monitors.micTrack = null;
  if (monitorBarred()) {
    log.info("mic monitor: not started — watching (Talk here first)");
    patch({ micMonitorWhy: "watching" });
    return;
  }
  const gen = monitorGen;
  // Layer 2: each start owns its capture through its own lease (two overlapping starts can't lose one: Astra r3 #2)
  const lease = leases.take("meter", null);
  if (!lease) {
    log.info("mic monitor: not started — watching (Talk here first)");
    patch({ micMonitorWhy: "watching" });
    return;
  }
  try {
    const t = await createMic(lease, true);
    if (!monitors.mic || gen !== monitorGen || monitorBarred() || !lease.commit()) {
      t.stop();
      return;
    }
    (monitors.micTrack as LocalAudioTrack | null)?.stop(); // (an overlapping start that committed first)
    monitors.micTrack = t;
    patch({ micMonitorWhy: "" });
    void tapMic(t.mediaStreamTrack);
  } catch (e) {
    // A13.2: say why (a refused permission is not "unplugged"; settings/meterHint.ts)
    if (!(e instanceof Revoked)) patch({ micMonitorWhy: meterWhyOf(e) });
    if (!(e instanceof Revoked)) log.warn(`mic monitor: ${errText(e)}`);
  } finally {
    lease.done();
  }
}

export function stopMicMonitor(): void {
  monitors.mic = false;
  monitors.micTrack?.stop();
  monitors.micTrack = null;
  if (!sess()) {
    micTapClose?.();
    micTapClose = null;
    patch({ micLevel: 0, micLevelPre: 0 });
    if (!monitors.output) audio.idleContext();
  }
  ensureLevelLoop();
}

export function startOutputMonitor(): void {
  monitors.output = true;
  ensureLevelLoop();
  audio.audioContext();
  outputTap.ok(); // round 11: the analyser is fed only through the output-tap lease (refused while watching)
}

export function stopOutputMonitor(): void {
  monitors.output = false;
  outputTap.close(); // round 11: the analyser stops taking in the playback mix
  patch({ outputLevel: 0 });
  if (!sess() && !monitors.mic) audio.idleContext();
  ensureLevelLoop();
}

// GPU.md §2.7 / §2.8: the level loop feeds only what is drawn — the speaking rings, the waveforms and the meters. It
// runs (66 ms) while the window is focused AND a call or an open meter needs it, and stops otherwise with every level
// back at 0, so rings and bars rest; the ≈ 15 store updates/s of a silent call are gone while unfocused. (hear.ts's
// own analyser — muted-talk, heard-by — and LiveKit's active speakers — the voice HUD — do not use it.)
// In a call it also stops once nobody has been audible for ~0.7 s (the bars are back at rest) and a frame loud enough
// to light a ring wakes it again (wakeLevels, from the remote and mic taps) — a silent call runs no level timer.
let levelTimer: ReturnType<typeof setInterval> | null = null;
let quietTicks = 0;
const QUIET_STOP_TICKS = 10;
/** a raw tap frame this loud shows as a speaking level (the store shows levels × 3; SPEAKING_LEVEL = 0.02) */
const LEVEL_WAKE_RAW = SPEAKING_LEVEL / 3;
const levelLoopWanted = () => winFocused() && (!!sess() || monitors.mic || monitors.output);
function ensureLevelLoop() {
  if (!levelLoopWanted()) return stopLevelLoop();
  if (levelTimer) return;
  quietTicks = 0;
  levelTimer = setInterval(() => {
    if (!levelLoopWanted()) return stopLevelLoop();
    levelsTick();
    if (monitors.mic || monitors.output) return; // an open meter keeps it (it shows the quiet floor too)
    const st = getCall();
    const loud = st.micLevel > SPEAKING_LEVEL || st.outputLevel > SPEAKING_LEVEL || Object.values(st.audioLevels).some((v) => v > SPEAKING_LEVEL);
    quietTicks = loud ? 0 : quietTicks + 1;
    if (quietTicks >= QUIET_STOP_TICKS) stopLevelLoop();
  }, 66);
}
/** A tap frame arrived (remote or mic, raw RMS): wake the level loop if it is loud enough to show. */
function wakeLevels(raw: number): void {
  if (raw > LEVEL_WAKE_RAW && !levelTimer) ensureLevelLoop();
}
audio.setLevelWake(wakeLevels);
function stopLevelLoop() {
  if (levelTimer) clearInterval(levelTimer);
  levelTimer = null;
  const st = getCall();
  const next: Partial<CallState> = {};
  if (Object.keys(st.audioLevels).length) next.audioLevels = {};
  if (st.micLevel) next.micLevel = 0;
  if (st.micLevelPre) next.micLevelPre = 0;
  if (st.outputLevel) next.outputLevel = 0;
  if (Object.keys(next).length) useCallStore.setState(next);
}

// ---- camera ------------------------------------------------------------------------------------------------------

export function parseCamQuality(q: string) {
  const [w, h, fps, kbps, sim] = q.split(/\s+/).map((x) => Number(x));
  return {
    w: w || 1280,
    h: h || 720,
    fps: fps || 30,
    kbps: kbps || 2500,
    sim: sim === undefined || Number.isNaN(sim) ? true : sim !== 0,
  };
}

function camPublishOptions(): TrackPublishOptions {
  const q = parseCamQuality(getCall().camQuality);
  const big = Math.max(q.w, q.h) >= 1920;
  return {
    source: Track.Source.Camera,
    name: "camera",
    videoCodec: "vp8",
    simulcast: q.sim,
    videoEncoding: { maxBitrate: q.kbps * 1000, maxFramerate: q.fps },
    videoSimulcastLayers: [
      new VideoPreset(Math.round(q.w / 4), Math.round(q.h / 4), 150_000, 15),
      new VideoPreset(Math.round(q.w / 2), Math.round(q.h / 2), (big ? 700 : 450) * 1000, 20),
    ],
    degradationPreference: "balanced",
  };
}

let camDiedAt = 0;
let camOp = 0; // bumped by every stop: a start that was still acquiring stands down
async function startCamera(s: Sess): Promise<boolean> {
  if (watchRefuses()) return false;
  const lease = leases.take("camera", s);
  if (!lease) return false;
  const op = ++camOp;
  const q = parseCamQuality(getCall().camQuality);
  const dev = getPref("call-camera", "");
  const facing = getPref("call-facing", "");
  let track: LocalVideoTrack;
  try {
    // Layer 2: the camera is the lease's the moment it exists; a Watch press stops it, the commit is the last check
    try {
      track = await startUnder(
        lease,
        () => createLocalVideoTrack({
          deviceId: dev ? { ideal: dev } : undefined,
          facingMode: !dev && (facing === "environment" || facing === "user") ? facing : undefined,
          resolution: { width: q.w, height: q.h, frameRate: q.fps },
        }),
        (t) => t.stop(),
      );
    } catch (e) {
      if (e instanceof Revoked) return false;
      throw e;
    }
    if (op !== camOp || sess() !== s) {
      track.stop();
      return false;
    }
    try {
      await boundedPublish(s, s.room.localParticipant.publishTrack(track, camPublishOptions()), "camera");
    } catch (e) {
      track.stop();
      throw e;
    }
    if (op !== camOp || sess() !== s || !lease.commit()) {
      await s.room.localParticipant.unpublishTrack(track, true).catch(() => undefined);
      track.stop();
      return false;
    }
  } finally {
    lease.done();
  }
  s.cam = track;
  track.on(TrackEvent.Ended, () => onCameraEnded(track));
  patch({ cameraOn: true, selfviewGen: getCall().selfviewGen + 1, cameraName: dev ? track.mediaStreamTrack.label : "Default (first camera)" });
  reattach("vid_selfview");
  return true;
}

async function stopCamera(s: Sess): Promise<void> {
  camOp++;
  const t = s.cam;
  s.cam = null;
  patch({ cameraOn: false, selfviewGen: getCall().selfviewGen + 1 });
  if (t) {
    const el = attached.get("vid_selfview");
    if (el) t.detach(el);
    await s.room.localParticipant.unpublishTrack(t, true).catch(() => undefined);
    t.stop();
  }
}

function onCameraEnded(track: LocalVideoTrack) {
  const s = sess();
  if (!s || s.cam !== track) return;
  if (pageHidden()) {
    // iOS stops the camera in the background: restart it when the app is back (resume.ts checks too)
    log.info("camera capture ended while the app is in the background — restarting it on return");
    void whenVisible().then(() => {
      if (sess() === s && s.cam === track && track.mediaStreamTrack.readyState !== "live") void restartCameraCapture(s, "back from the background");
    });
    return;
  }
  const now = Date.now();
  if (now - camDiedAt < 10000) {
    void stopCamera(s);
    setStatus(
      "Camera feed keeps dying — if this is a virtual camera (NVIDIA Broadcast), make sure its input camera isn't in use by another app (or by this one).",
    );
    return;
  }
  camDiedAt = now;
  setStatus("Camera feed died — retrying in a moment (virtual cameras can take a few seconds to start)…");
  s.timers.push(
    setTimeout(async () => {
      if (sess() !== s || s.cam !== track) return;
      try {
        await s.room.localParticipant.unpublishTrack(track, true).catch(() => undefined);
        s.cam = null;
        await startCamera(s);
        setStatus("Camera restarted — waiting for video…");
      } catch (e) {
        patch({ cameraOn: false });
        setStatus(`Camera retry failed: ${errText(e)}`);
      }
    }, 2500),
  );
}

// Camera stalled (frames flat ≥ 3 s, stats.ts): restart ≤ 1 per 20 s, ≤ 3 per 10 min (call_ctl.rs:1440-1515).
const camStalls: number[] = [];
let camStallGaveUp = false;
export function onCameraStalled(): void {
  const s = sess();
  if (!s?.cam) return;
  const now = Date.now();
  while (camStalls.length && now - camStalls[0] > 600000) camStalls.shift();
  if (camStalls.length && now - camStalls[camStalls.length - 1] < 20000) return;
  if (camStalls.length >= 3) {
    if (!camStallGaveUp) {
      camStallGaveUp = true;
      setStatus("Camera keeps stalling — try another USB port or camera, or turn it off and on");
    }
    return;
  }
  camStalls.push(now);
  setStatus("Camera stalled — restarting its capture…");
  const q = parseCamQuality(getCall().camQuality);
  const dev = getPref("call-camera", "");
  const cam = s.cam;
  void cam
    .restartTrack({ deviceId: dev || undefined, resolution: { width: q.w, height: q.h, frameRate: q.fps } })
    .then(() => {
      if (sess() !== s || s.cam !== cam) return;
      patch({ selfviewGen: getCall().selfviewGen + 1 });
      reattach("vid_selfview");
    })
    .catch((e) => setStatus(`Camera restart failed: ${errText(e)}`));
}

export function toggleCamera(): void {
  const s = sess();
  if (!s) return;
  camStallGaveUp = false;
  camStalls.length = 0;
  if (s.cam || getCall().cameraOn) {
    void stopCamera(s).then(() => setStatus("Camera off"));
    return;
  }
  if (watchRefuses()) return; // before cameraOn: a refused start leaves no phantom "on" state
  patch({ cameraOn: true });
  startCamera(s)
    .then((ok) => ok && setStatus("Camera on"))
    .catch((e) => {
      patch({ cameraOn: false });
      setStatus(`Camera failed: ${errText(e)}`);
    });
}

/** Mobile: flip between the front and back camera. */
export function flipCamera(): void {
  const cur = getPref("call-facing", "user");
  const next = cur === "environment" ? "user" : "environment";
  setPref("call-facing", next);
  const s = sess();
  if (s?.cam) {
    void s.cam.restartTrack({ facingMode: next }).then(() => {
      patch({ selfviewGen: getCall().selfviewGen + 1 });
      reattach("vid_selfview");
    });
  }
}

export function applyCamQuality(w: number, h: number, fps: number, kbps: number): void {
  const cur = parseCamQuality(getCall().camQuality);
  const q = `${w} ${h} ${fps} ${kbps} ${cur.sim ? 1 : 0}`;
  setPref("cam-quality", q);
  patch({ camQuality: q });
  void restartCameraPublish("Camera quality applied");
}

export function applyCamSimulcast(on: boolean): void {
  const cur = parseCamQuality(getCall().camQuality);
  const q = `${cur.w} ${cur.h} ${cur.fps} ${cur.kbps} ${on ? 1 : 0}`;
  setPref("cam-quality", q);
  patch({ camQuality: q });
  void restartCameraPublish("Camera quality applied");
}

async function restartCameraPublish(msg: string) {
  const s = sess();
  if (!s) return;
  // The camera is still starting (switched on a moment ago): let that start finish, then re-publish.
  for (let i = 0; i < 20 && !s.cam && getCall().cameraOn && sess() === s; i++) await sleep(250);
  if (!s.cam || sess() !== s) return;
  try {
    await stopCamera(s);
    await startCamera(s);
    setStatus(msg);
  } catch (e) {
    patch({ cameraOn: false });
    setStatus(`Camera restart failed: ${errText(e)}`);
  }
}

// ---- screen share ---------------------------------------------------------------------------------------------------

export interface ShareQ {
  w: number;
  h: number;
  fps: number;
  kbps: number;
  enc: string;
}

export function parseShareQuality(q: string): ShareQ {
  const parts = q.split(/\s+/);
  const n = (i: number, d: number) => {
    const v = Number(parts[i]);
    return Number.isFinite(v) ? v : d;
  };
  return { w: n(0, 1920), h: n(1, 1080), fps: Math.max(1, Math.min(120, n(2, 30))), kbps: Math.max(500, n(3, 12000)), enc: parts[4] || "nvenc" };
}

function shareCodec(enc: string): VideoCodec {
  return enc === "vp9" ? "vp9" : "h264";
}

/** Auto mode rung (share auto-fit governor state, see stats.ts). */
export const shareAuto = { w: 1920, h: 1080, kbps: 12000 };

export function shareBox(q: ShareQ): { w: number; h: number; kbps: number } {
  if (q.w === 0 || q.h === 0) return { w: shareAuto.w, h: shareAuto.h, kbps: shareAuto.kbps };
  return { w: Math.min(SHARE_MAX_DIM, q.w), h: Math.min(SHARE_MAX_DIM, q.h), kbps: q.kbps };
}

/** The captured source's size as first seen (under only the 4096 envelope): a re-fit (quality change) must start from
 * the source, not from the size the previous fit constrained the track to (that never grew back up). */
const shareSource = new WeakMap<MediaStreamTrack, { w: number; h: number }>();

/** The current surface size where the browser reports it (Chromium: a display track's capabilities follow the window
 * or screen, also after a resize or a surface switch), else the size first seen. */
function shareSourceSize(track: MediaStreamTrack): { w: number; h: number } {
  const caps = (track.getCapabilities?.() ?? {}) as MediaTrackCapabilities;
  const cw = caps.width?.max ?? 0;
  const ch = caps.height?.max ?? 0;
  if (cw > 0 && ch > 0) {
    const scale = Math.min(1, SHARE_MAX_DIM / Math.max(cw, ch));
    const live = { w: Math.round(cw * scale), h: Math.round(ch * scale) };
    shareSource.set(track, live);
    return live;
  }
  let src = shareSource.get(track);
  if (!src) {
    const set = track.getSettings();
    src = { w: set.width ?? 0, h: set.height ?? 0 };
    if (src.w > 0 && src.h > 0) shareSource.set(track, src);
  }
  return src;
}

function sharePublishOptions(q: ShareQ, box: { kbps: number }): TrackPublishOptions {
  const codec = shareCodec(q.enc);
  return {
    source: Track.Source.ScreenShare,
    name: "screen",
    videoCodec: codec,
    backupCodec: false,
    simulcast: false,
    ...(codec === "vp9" ? { scalabilityMode: "L1T1" as const } : {}),
    videoEncoding: { maxBitrate: box.kbps * 1000, maxFramerate: q.fps },
    screenShareEncoding: { maxBitrate: box.kbps * 1000, maxFramerate: q.fps },
    degradationPreference: "maintain-resolution",
  };
}

/** Constrain the share track to the published size (shareFit: the preset's lines, the source's aspect); returns it. */
async function fitTrack(track: MediaStreamTrack, q: ShareQ): Promise<{ w: number; h: number }> {
  const box = shareBox(q);
  const src = shareSourceSize(track);
  const fit = shareFit(src.w, src.h, box.w, box.h);
  try {
    await track.applyConstraints({ width: { max: fit.w }, height: { max: fit.h }, frameRate: { max: q.fps } });
  } catch (e) {
    log.debug(`share applyConstraints: ${errText(e)}`);
  }
  log.info(`[share] source ${src.w}x${src.h} -> ${fit.w}x${fit.h} (preset ${box.w}x${box.h})`);
  return fit;
}

/** Some capturers ignore applyConstraints (and even report the constrained size): 2 s after a (re-)fit,
 * compare the ENCODED frame size with the fitted size and scale down at the encoder if it is still too big. */
function enforceShareBox(s: Sess, box: { w: number; h: number }) {
  s.timers.push(
    setTimeout(async () => {
      const snd = s.screen?.sender;
      if (!snd || sess() !== s) return;
      let fw = 0;
      let fh = 0;
      try {
        (await snd.getStats()).forEach((v) => {
          const r = v as Record<string, unknown>;
          if (r.type === "outbound-rtp" && Number(r.frameWidth) > 0) {
            fw = Number(r.frameWidth);
            fh = Number(r.frameHeight);
          }
        });
      } catch {
        return;
      }
      const over = Math.max(fw / box.w, fh / box.h);
      if (!fw || over <= 1.05) return;
      const p = snd.getParameters();
      for (const e of p.encodings ?? []) e.scaleResolutionDownBy = (e.scaleResolutionDownBy ?? 1) * over;
      await snd.setParameters(p).catch(() => undefined);
      log.info(`[share] capturer ignored the ${box.w}x${box.h} box (sending ${fw}x${fh}) — encoder scale ×${over.toFixed(2)}`);
    }, 2000),
  );
}

/** Bumped by every share start AND stop: a start still in the picker / publish stands down (Astra 5). */
let shareOp = 0;

/** 12.3.1 (testvectors/share-sound): the share start on its way (Start pressed, its video not out yet) and the sound picked
 *  for it since: a pick in the share popover meanwhile replaces the pressed one ("No audio" = none). The share reads it
 *  once its video is out: a sound the person deselected is never sent. */
let pendingShareAudio: { op: number; audio: ShareOptions["audio"]; asked: ShareOptions["audio"] } | null = null;
/** rel-0325: the starting share's own "stop every track the picker gave" (see cancelShareStart) */
let pendingShareDrop: { op: number; drop: () => void } | null = null;
export function pickPendingShareAudio(audio: "none" | "browser"): boolean {
  if (!pendingShareAudio) return false;
  // the browser's audio comes only with the picker's tracks: a share that didn't ask for it can't get it now
  if (audio === "browser" && pendingShareAudio.asked !== "browser") return false;
  pendingShareAudio.audio = audio;
  return true;
}
/** Ends this start's pending pick (a newer start's is left alone). */
function unpendShare(op: number): void {
  if (pendingShareAudio?.op === op) pendingShareAudio = null;
  if (pendingShareDrop?.op === op) pendingShareDrop = null;
}

export async function shareScreen(opts: ShareOptions = {}): Promise<void> {
  const s = sess();
  if (!s) return;
  if (watchRefuses()) return;
  // 12.1.13 (reconnect-wedge): a share pressed during a reconnect only waited on it; say so, before the browser's picker
  const refusal = shareRefusal(getCall().reconnecting || linkOf(String(s.room.state)) === "reconnecting");
  if (refusal) {
    setStatus(refusal);
    return;
  }
  // Inside the Android app the WebView can't capture: the app shares as a companion of this page's call device
  // (features/native/screenShare.ts); its consent replaces the picker. Its share is a room participant, so "for the
  // recording only" can't be kept: refused rather than broadcast.
  if (opts.recordingOnly && nativeShareOn()) {
    setStatus("Sharing for the recording only isn't available in the Tin Hat app");
    return;
  }
  if (nativeShareStart(s.roomId, peekClient()?.getDeviceId() ?? getSession().deviceId ?? "")) return;
  if (!navigator.mediaDevices?.getDisplayMedia) {
    setStatus("Share failed: your browser can't share the screen");
    return;
  }
  const op = ++shareOp; // taken BEFORE any await: a Stop from here on cancels this start
  const superseded = () => op !== shareOp || !live(s);
  pendingShareAudio = { op, audio: opts.audio, asked: opts.audio }; // 12.3.1
  if (s.screen) {
    // "Change what you're sharing…": a new pick, then replace the track (re-prompts).
    await takeDownScreen(s, true);
    if (superseded()) return unpendShare(op);
  }
  setStatus("Preparing screen share…");
  if (opts.quality) applyShareQualityPref(opts.quality.w, opts.quality.h, opts.quality.fps, opts.quality.kbps, false);
  const q = parseShareQuality(getCall().shareQuality);
  const box = shareBox(q);
  // Layer 2: the picker's tracks are the lease's the moment they exist (a Watch press stops them, also while the track is
  // being fitted or published); every await is checked; the commit is the last check (screenFlow)
  const lease = leases.take("screen", s);
  if (!lease) {
    watchRefuses();
    return unpendShare(op);
  }
  const SUPERSEDED = "superseded";
  let stream!: MediaStream;
  let vt!: MediaStreamTrack;
  let fit!: { w: number; h: number };
  let track!: LocalVideoTrack;
  const dropStream = () => stream?.getTracks().forEach((t) => t.stop());
  pendingShareDrop = { op, drop: dropStream }; // (rel-0325: cancelShareStart)
  let picked: ShareOptions["audio"] = opts.audio;
  try {
    try {
      await screenFlow(lease, {
        display: async () => {
          stream = await navigator.mediaDevices.getDisplayMedia({
            // Only the encoder's limit here: fitTrack needs the source's own size (a box here would bind an ultrawide's
            // width first — 1080p on 21:9 came out 1920x800) and then fits it to the preset.
            video: { width: { max: SHARE_MAX_DIM }, height: { max: SHARE_MAX_DIM }, frameRate: { max: q.fps } },
            audio: opts.audio === "browser",
            // Chromium extras (ignored elsewhere)
            ...({ selfBrowserSurface: "exclude", surfaceSwitching: "include", systemAudio: "include" } as object),
          } as DisplayMediaStreamOptions);
          return stream;
        },
        // Every exit that doesn't keep the share stops EVERY track the picker gave us.
        stopAll: (st) => st.getTracks().forEach((t) => t.stop()),
        fit: async (st) => {
          if (superseded()) throw new Error(SUPERSEDED);
          const v = st.getVideoTracks()[0];
          if (!v) throw new Error("no video track");
          vt = v;
          vt.contentHint = q.enc === "vp9" ? "detail" : "motion";
          fit = await fitTrack(vt, q);
          if (superseded()) throw new Error(SUPERSEDED);
        },
        publish: async () => {
          track = new LocalVideoTrack(vt, undefined, true);
          await boundedPublish(s, s.room.localParticipant.publishTrack(track, sharePublishOptions(q, box)), "screen-share");
          return track;
        },
        unpublish: (t) => s.room.localParticipant.unpublishTrack(t, true).then(() => undefined),
      });
    } catch (e) {
      dropStream();
      // 12.3.1: the share is this call's (s, its lease): answered after a Leave (and maybe a join of another call), nothing
      // started (the lease's revoke stopped the picker's tracks); the person is told (testvectors/share-sound)
      if (callChangedUnder(s)) {
        if (op === shareOp) setStatus(SHARE_SOUND_WORDS.shareCallChanged); // (never over a newer share's words)
        return;
      }
      // 12.1.13 (reconnect-wedge): a publish that timed out has already ended the call (its status first), and still
      // says why the share didn't start: "Share failed: the call isn't connected" (the desktop's words and order)
      // (only this share's own call: never over a newer share, a newer call or a join that runs since; Astra r3)
      if (errText(e) === NOT_CONNECTED_ERR) {
        // (Astra r4) it replaces only its own "Preparing…" line or the drop's own status (the desktop's same list)
        const cur = getCall().status;
        if (op === shareOp && ["Preparing screen share…", "Connection lost — reconnecting…", "Call ended (connection lost)"].includes(cur)) setStatus(SHARE_NOT_CONNECTED);
      }
      else if (!(e instanceof Revoked) && errText(e) !== SUPERSEDED && !superseded()) setStatus(`Share failed: ${errText(e)}`);
      return;
    }
    picked = pendingShareAudio?.op === op ? pendingShareAudio.audio : opts.audio; // 12.3.1: the last pick
    if (superseded() || s.screen || !lease.commit()) {
      // A stop / newer share / hang-up / Watch press happened while this one published: it must not stay live.
      dropStream(); // 12.3.1: silenced here first, then taken out of the call
      await s.room.localParticipant.unpublishTrack(track, true).catch(() => undefined);
      if (callChangedUnder(s) && op === shareOp) setStatus(SHARE_SOUND_WORDS.shareCallChanged); // 12.3.1
      return;
    }
  } finally {
    lease.done();
    unpendShare(op);
  }
  s.screen = track;
  enforceShareBox(s, fit);
  vt.addEventListener("ended", () => {
    // (compare the MediaStreamTrack: a codec change re-wraps it in a new LocalVideoTrack)
    if (sess()?.screen?.mediaStreamTrack === vt) {
      void stopScreen().then(() => setStatus(SHARE_GONE_STATUS));
    }
  });
  patch({ sharing: true, shareRecOnly: !!opts.recordingOnly || getCall().shareRecOnly });
  // 12.3.1 (testvectors/share-sound): the last pick since Start (read above, before the lease was let go)
  let at: MediaStreamTrack | undefined = stream.getAudioTracks()[0];
  if (at && picked === "none") {
    at.stop(); // deselected while the share started: never sent
    stream.removeTrack(at);
    at = undefined;
  }
  if (at) {
    s.screenAudio = at;
    patch({ musicSourceName: SHARE_AUDIO_WORDS.tabAudio }); // A06.3: the preview names what is sent
    const mop = ++musicOp;
    ownedOp = mop;
    // 12.3.1 (testvectors/share-sound): started only now that the video is out, and owned by this share (ends with it)
    void publishMusicTrack(at, "share audio", undefined, s, mop, true, "tab").catch((e) => setStatus(`Audio share failed: ${errText(e)}`));
  }
  else if (picked === "device" && opts.audioDeviceId) {
    const live = s.music ? { src: s.musicSrc, owner: (s.musicOwned ? "screen" : "own") as Owner } : null; // the live one, not the saved choice
    if (onShareStart(live, opts.audioDeviceId) === "startOwned") void startMusicSource(opts.audioDeviceId, true);
  }
  reattach("vid_selfshare");
  for (const h of hooks.onShareChanged) h(s);
  // A06.3 (12.1.16): sound asked for and none given (the browser's "Share audio" unticked) is said, not silently skipped
  setStatus(shareStartStatus(picked === "none" ? "none" : opts.audio, !!at));
}

/** 12.3.1: the call a pending share was pressed in is no longer the one here (left; maybe another joined). */
function callChangedUnder(s: Sess): boolean {
  return sess() !== s || !live(s);
}

/** rel-0325 (astra HIGH 2, reproduced in a real browser on 12.3.0 and 12.3.2): the share popover's Stop, pressed while a
 *  screen share is still starting (none live yet), also ends that start. Before, with sound shared on its own going out,
 *  that Stop ended only the sound and the screen went out seconds later. The start's picker tracks stop here at once (so
 *  nothing of it goes out even if its publish completes) and the start stands down at its next check (superseded).
 *  True = a start was ended. */
export function cancelShareStart(): boolean {
  if (!pendingShareAudio) return false;
  shareOp++;
  pendingShareDrop?.drop();
  pendingShareDrop = null;
  return true;
}

export async function stopScreen(quiet = false): Promise<void> {
  shareOp++; // a start / codec re-publish still in flight stands down
  const s = sess();
  if (!s) return;
  if (!s.screen && nativeShareStop()) return; // the app's share (it reports "stopped"; the flag drops at once)
  await takeDownScreen(s, quiet);
}

/** Unpublish + stop the current share (and its audio) without touching the operation token. */
async function takeDownScreen(s: Sess, quiet: boolean): Promise<void> {
  const t = s.screen;
  s.screen = null;
  const op = shareOp; // a share started while this stop waits on the call owns the state and the words from then on
  // 12.3.1 (testvectors/share-sound): the share's own sound ends FIRST, silenced here before any wait on the call; the
  // person's own sound keeps going and is announced in words (with a one-press Stop sound)
  const ownedAudio = s.screenAudio;
  s.screenAudio = null;
  ownedAudio?.stop();
  for (const m of ownedInFlight) m.stop(); // a device sound for this share still publishing is silenced too
  ownedInFlight.clear();
  const end = onScreenEnd(s.music ? (s.musicOwned || s.music.mediaStreamTrack === ownedAudio ? "screen" : "own") : null);
  // an owned start still in flight (this share's sound) stands down; a start of the person's own sound does not
  if (ownedOp === musicOp) musicOp++;
  // The sound's removal goes out first (silenced in unpublishMusic before its bounded wait), then the video's, at once:
  // the video no longer waits for the call to confirm the sound (up to 3 s, during which the others still saw the screen)
  let soundGone: Promise<boolean> = Promise.resolve(true);
  if (end === "stop") {
    patch({ musicPlaying: false, musicOwned: false }); // shown off now (the sound is silenced in unpublishMusic first)
    soundGone = unpublishMusic(s);
  }
  let videoGone: Promise<void> = Promise.resolve();
  if (t) {
    const el = attached.get("vid_selfshare");
    if (el) t.detach(el);
    videoGone = s.room.localParticipant.unpublishTrack(t, true).then(() => undefined, () => undefined).finally(() => t.stop());
  }
  // the share is over from here on: said now, before any wait (a share started during the wait shows as on)
  patch({ sharing: false });
  if (end === "keepAndSay") setStatus(fillSound(SHARE_SOUND_WORDS.stillShared, getCall().musicSourceName || SHARE_AUDIO_WORDS.tabAudio));
  const [confirmed] = await Promise.all([soundGone, videoGone]);
  for (const h of hooks.onShareChanged) h(s); // (each hook reads the share as it is now)
  // no share state after the wait, and these words only while no newer share has started
  if (end !== "keepAndSay" && !quiet && confirmed && op === shareOp) setStatus("In call");
}

function applyShareQualityPref(w: number, h: number, fps: number, kbps: number, live = true) {
  const cur = parseShareQuality(getCall().shareQuality);
  const q = `${w} ${h} ${fps} ${kbps} ${cur.enc}`;
  setPref("share-quality", q);
  patch({ shareQuality: q });
  if (live) void reapplyShare(false);
}

export function applyShareQuality(w: number, h: number, fps: number, kbps: number): void {
  applyShareQualityPref(w, h, fps, kbps, true);
}

export function applyShareEncoder(code: string): void {
  const cur = parseShareQuality(getCall().shareQuality);
  const enc = code === "vp9" ? "vp9" : code === "h264" ? "h264" : "nvenc";
  const q = `${cur.w} ${cur.h} ${cur.fps} ${cur.kbps} ${enc}`;
  setPref("share-quality", q);
  patch({ shareQuality: q });
  void reapplyShare(shareCodec(cur.enc) !== shareCodec(enc));
}

/** Re-apply the quality to a live share (size/fps via constraints, bitrate via the sender; codec = re-publish). */
/** Per call session: quality/codec re-applies run one at a time, bound to the session that asked. */
const shareReapply = new WeakMap<Sess, Promise<unknown>>();
/** Re-apply the quality to a live share — one at a time (two codec re-publishes never wrap the same capture). */
export function reapplyShare(codecChanged: boolean): Promise<void> {
  const s = sess();
  if (!s) return Promise.resolve();
  const run = () => reapplyShareNow(codecChanged, s);
  const p = (shareReapply.get(s) ?? Promise.resolve()).then(run, run);
  shareReapply.set(s, p.catch(() => undefined));
  return p;
}

async function reapplyShareNow(codecChanged: boolean, s: Sess): Promise<void> {
  if (!live(s) || !s.screen) return;
  const q = parseShareQuality(getCall().shareQuality);
  const box = shareBox(q);
  const mst = s.screen.mediaStreamTrack;
  const op = shareOp;
  const superseded = () => op !== shareOp || !live(s) || s.screen?.mediaStreamTrack !== mst;
  try {
    mst.contentHint = q.enc === "vp9" ? "detail" : "motion";
    const fit = await fitTrack(mst, q);
    if (superseded()) return;
    if (codecChanged) {
      const old = s.screen!;
      await s.room.localParticipant.unpublishTrack(old, false);
      if (superseded()) return;
      const track = new LocalVideoTrack(mst, undefined, true);
      await boundedPublish(s, s.room.localParticipant.publishTrack(track, sharePublishOptions(q, box)), "screen-share restart");
      if (op !== shareOp || !live(s) || s.screen !== old) {
        // stopped / replaced / hung up while re-publishing: this publication must not stay live (unpublish
        // only — the capture underneath belongs to whoever owns the share now, or was already stopped)
        await s.room.localParticipant.unpublishTrack(track, false).catch(() => undefined);
        return;
      }
      s.screen = track;
      enforceShareBox(s, fit);
      reattach("vid_selfshare");
      for (const h of hooks.onShareChanged) h(s);
    } else {
      const sender = s.screen.sender;
      if (sender) {
        // Some capturers ignore applyConstraints: scale at the encoder instead so the box still holds.
        const set = mst.getSettings();
        const over = Math.max(1, (set.width ?? 0) / fit.w, (set.height ?? 0) / fit.h);
        log.info(`[share] re-fit to ${fit.w}x${fit.h} @ ${box.kbps} kbps (capturing ${set.width}x${set.height})`);
        const p = sender.getParameters();
        for (const e of p.encodings ?? []) {
          e.maxBitrate = box.kbps * 1000;
          e.maxFramerate = q.fps;
          e.scaleResolutionDownBy = over > 1.01 ? over : 1;
        }
        await sender.setParameters(p);
        enforceShareBox(s, fit);
      }
    }
  } catch (e) {
    if (errText(e) === NOT_CONNECTED_ERR) shareLostTo = s; // 5-6: the drop that follows still owes "Share again"
    patch({ sharing: false });
    setStatus(`Share restart failed: ${errText(e)}`);
  }
}

// ---- second audio track (music / share audio) + sound ------------------------------------------------------------------

/** Bumped by every music / audio-share start AND by stopMusic (Astra 5). */
let musicOp = 0;
/** 12.3.1 (shareSound.ts): the operation of the latest start of a screen share's OWN sound: a share's end supersedes it
 *  (and only it: a start of the person's own sound goes on). */
let ownedOp = -1;
/** 12.3.1: a screen share's own sound tracks still on their way into the call (queued or publishing): a share's end
 *  stops them at once, before their publish settles (it then fails or finds itself stale and cleans up). */
const ownedInFlight = new Set<MediaStreamTrack>();
/** 12.3.1: EVERY sound track still on its way into the call (owned or the person's own): the sound's Stop silences them at
 *  once, as a share's end silences its own (the desktop: a stop voids a start before its capture opens). */
const musicInFlight = new Set<MediaStreamTrack>();
let musicChain: Promise<unknown> = Promise.resolve();

/**
 * Publish `mst` into the one "music" slot (music / share audio). Serialized, and owned by the call
 * session + music operation that started it: a start that was superseded (stop, a newer start, a
 * hang-up) while it published unpublishes and stops its own track — no second publication survives.
 */
function publishMusicTrack(mst: MediaStreamTrack, why: string, onStop: (() => void) | undefined, owner: Sess | null, op: number, owned = false, src = ""): Promise<void> {
  if (captureBarred()) {
    mst.stop();
    onStop?.();
    return Promise.reject(new Error(WATCH_HINT));
  }
  if (owned) ownedInFlight.add(mst);
  musicInFlight.add(mst);
  const run = async () => {
    const s = sess();
    const stale = () => !s || owner !== s || !live(s) || op !== musicOp || mst.readyState === "ended";
    const drop = () => {
      mst.stop();
      onStop?.();
    };
    // The picker / file load took a while: the call it was started in may be gone (or another one live).
    if (!s || stale()) {
      drop();
      if (op === musicOp) patch({ musicPlaying: false });
      return;
    }
    await unpublishMusic(s);
    const t = new LocalAudioTrack(mst, undefined, true);
    try {
      await s.room.localParticipant.publishTrack(t, {
        source: Track.Source.ScreenShareAudio,
        name: "music",
        dtx: false,
        red: false,
        audioPreset: { maxBitrate: 128_000 },
        forceStereo: true,
      });
    } catch (e) {
      drop();
      throw e;
    }
    if (stale()) {
      drop(); // silenced first, then taken out of the call
      await s.room.localParticipant.unpublishTrack(t, false).catch(() => undefined);
      if (op === musicOp) patch({ musicPlaying: false });
      return;
    }
    s.music = t;
    s.musicStop = onStop ?? null;
    s.musicOwned = owned;
    s.musicSrc = src;
    patch({ musicPlaying: true, musicOwned: owned });
    log.info(`music slot: ${why}${owned ? " (goes with the screen share)" : ""}`);
  };
  const p = musicChain.then(run, run).finally(() => {
    ownedInFlight.delete(mst);
    musicInFlight.delete(mst);
  });
  musicChain = p.catch(() => undefined);
  return p;
}

/** Take whatever is in the music slot down (no operation bump — publishMusicTrack's own replace). 12.3.1 (fail closed,
 *  testvectors/share-sound): the sound is silenced HERE first (its local track stopped), then the call's removal is
 *  awaited for a bounded time; no answer in time = the notConfirmed words. True = the call confirmed it. */
async function unpublishMusic(s: Sess): Promise<boolean> {
  const t = s.music;
  const stop = s.musicStop;
  s.music = null;
  s.musicStop = null;
  s.musicOwned = false;
  s.musicSrc = "";
  if (t) {
    try { t.mediaStreamTrack.stop(); } catch { /* already ended */ }
  }
  stop?.();
  if (!t) return true;
  const ok = await boundedConfirm(s.room.localParticipant.unpublishTrack(t, false));
  if (!ok) {
    log.warn("music slot: the call did not confirm the sound's removal in time");
    setStatus(SHARE_SOUND_WORDS.notConfirmed);
  }
  return ok;
}

export async function stopMusic(quiet = false): Promise<void> {
  const my = ++musicOp; // a start still in flight stands down
  for (const m of musicInFlight) m.stop(); // 12.3.1: ... silenced at once, before its publish settles
  musicInFlight.clear();
  ownedInFlight.clear();
  const s = sess();
  if (!s) {
    patch({ musicPlaying: false, musicOwned: false });
    return;
  }
  // shown off now, before the bounded wait; nothing written after it (a newer start may own the state by then)
  patch({ musicPlaying: false, musicOwned: false });
  const ok = await unpublishMusic(s);
  if (ok && !quiet && my === musicOp && getCall().inCall) setStatus("In call");
}

/** Music from a file or a (CORS-enabled) URL through WebAudio → the "music" slot. */
export async function startMusic(src: File | string): Promise<void> {
  if (!sess() || !getCall().inCall) {
    setStatus("Join a call to play music");
    return;
  }
  if (watchRefuses()) return; // before anything is fetched or captured
  patch({ musicPlaying: true });
  setStatus("Playing music…");
  const owner = sess();
  const op = ++musicOp;
  try {
    const c = audio.audioContext();
    const gen = audio.contextGen();
    const el = new Audio();
    el.crossOrigin = "anonymous";
    const url = typeof src === "string" ? src : URL.createObjectURL(src);
    el.src = url;
    const node = c.createMediaElementSource(el);
    const dest = c.createMediaStreamDestination();
    dest.channelCount = 2;
    node.connect(dest);
    await el.play().catch((e: unknown) => {
      throw typeof src === "string" ? new Error("That site doesn't allow its audio to be streamed from a browser") : e;
    });
    const mst = dest.stream.getAudioTracks()[0];
    if (audio.contextGen() !== gen) {
      el.pause();
      throw new Error("the call's sound restarted while the music was starting — start it again");
    }
    ctxBoundMusic.add(mst);
    const cleanup = () => {
      el.pause();
      node.disconnect();
      if (typeof src !== "string") URL.revokeObjectURL(url);
    };
    await publishMusicTrack(mst, "music", cleanup, owner, op, false, "music");
    if (audio.contextGen() !== gen && sess()?.music?.mediaStreamTrack === mst) {
      void stopMusic(true);
      setStatus("Your music stopped when the call's sound restarted — start it again");
      return;
    }
    el.addEventListener("ended", () => {
      if (sess()?.music?.mediaStreamTrack === mst) void stopMusic();
    });
  } catch (e) {
    if (op === musicOp) {
      patch({ musicPlaying: false });
      setStatus(`Music failed: ${errText(e)}`);
    }
  }
}

/** Can this browser capture tab/system audio through getDisplayMedia? (Chromium yes; Firefox/Safari no.) */
export function displayAudioSupported(): boolean {
  if (typeof navigator === "undefined" || !navigator.mediaDevices?.getDisplayMedia) return false;
  const ua = navigator.userAgent;
  return /Chrome\/|Chromium\/|Edg\//.test(ua) && !/Mobile/.test(ua);
}

const TAB_SOURCE: Dev = { id: "tab", name: "A browser tab or the whole screen's audio (you pick)" };

/** "Share audio output ▸" sources: tab/system capture (Chromium) + every audio input (loopback / virtual cables). */
export async function refreshAudioSources(): Promise<void> {
  const inputs = await enumerate("audioinput");
  const list = [...(displayAudioSupported() ? [TAB_SOURCE] : []), ...inputs];
  const id = getPref("music-source", "");
  // (A06.3: while a screen share's own sound is live, the name stays the one the preview shows)
  if (sess()?.screenAudio) patch({ audioSources: list }); // (also while that sound's publish is still running)
  else patch({ audioSources: list, musicSourceName: list.find((d) => d.id === id)?.name ?? "" });
}

/** Share audio: tab/system capture (getDisplayMedia audio) or an audio input device (music slot). */
export async function startMusicSource(id: string, owned = false): Promise<void> {
  setPref("music-source", id);
  const known = getCall().audioSources.find((d) => d.id === id);
  patch({ musicSourceName: id === "tab" ? TAB_SOURCE.name : known?.name ?? id });
  if (!sess() || !getCall().inCall) {
    setStatus("Join a call to share audio");
    return;
  }
  if (watchRefuses()) {
    // before getDisplayMedia / getUserMedia: a watching device captures nothing
    return;
  }
  if (!id) {
    setStatus("Pick an audio source to share");
    return;
  }
  patch({ musicPlaying: true });
  setStatus("Sharing audio…");
  const owner = sess();
  const op = ++musicOp;
  if (owned) ownedOp = op;
  // Layer 2: the captured source is the lease's from the moment it exists, through its publish (a Watch press stops it)
  const lease = leases.take("share-audio", owner);
  if (!lease) {
    patch({ musicPlaying: false });
    watchRefuses();
    return;
  }
  const stopStream = (st: MediaStream) => st.getTracks().forEach((t) => t.stop());
  try {
    let at: MediaStreamTrack | undefined;
    if (id === "tab") {
      if (!displayAudioSupported()) throw new Error("Your browser can't share audio");
      const stream = await startUnder(lease, () => navigator.mediaDevices.getDisplayMedia({ video: true, audio: true, ...({ systemAudio: "include" } as object) } as DisplayMediaStreamOptions), stopStream);
      stream.getVideoTracks().forEach((t) => t.stop());
      at = stream.getAudioTracks()[0];
      if (!at) throw new Error("no audio was shared — tick “Share audio” in the browser's picker");
    } else {
      // An audio input (loopback / virtual cable / monitor device): raw, stereo, no voice processing.
      const stream = await startUnder(
        lease,
        () => navigator.mediaDevices.getUserMedia({
          audio: { deviceId: { exact: id }, echoCancellation: false, noiseSuppression: false, autoGainControl: false, channelCount: 2 },
        }),
        stopStream,
      );
      at = stream.getAudioTracks()[0];
      if (!at) throw new Error("that audio source gave no sound track");
    }
    await publishMusicTrack(at, "share audio", () => at!.stop(), owner, op, owned && !!owner?.screen, id);
    if (!lease.commit()) {
      await stopMusic(true); // a Watch press while it published: it stopped, and it doesn't stay in the slot
      throw new Revoked();
    }
    at.addEventListener("ended", () => {
      if (sess()?.music?.mediaStreamTrack === at) void stopMusic();
    });
  } catch (e) {
    if (op === musicOp) {
      patch({ musicPlaying: false });
      if (!(e instanceof Revoked)) setStatus(`Audio share failed: ${errText(e)}`);
    }
  } finally {
    lease.done();
  }
}

/** Where a sound published into the call is fetched from: our own blobs as they are; otherwise core/clipurl.ts (the
 *  desktop's clip_url_for) — myinstants / relative → the clip cache, an upload on this server → its same-origin path,
 *  anything else "" (refused with FOREIGN_SOUND_NOTE: security review 2026-10-26, M9). */
function clipUrl(src: string): string {
  if (/^(blob:|data:)/.test(src)) return src;
  return clipSrc(src);
}

/** Bumped by every sound start AND by stopSound — a start that was superseded while it published stands down. */
let soundOp = 0;
let soundChain: Promise<unknown> = Promise.resolve();

/**
 * Soundboard / join sound: a one-shot "sound" track (Unknown source); stop-then-replace. 10.8 (leak track, desktop
 * call.rs store_aux): serialized like the music slot — two plays that overlapped the publish (a double click, a join
 * sound during a soundboard play) used to leave the first track PUBLISHED for the rest of the call (the second one
 * overwrote `s.sound`, and the first one's end only stopped the slot's CURRENT track), so every receiver kept a silent
 * subscription (on desktop receivers: a playback pipeline and an E2EE thread each).
 */
export function playSound(url: string, maxMs = 0): Promise<void> {
  const op = ++soundOp;
  const run = () => playSoundNow(url, maxMs, op);
  const p = soundChain.then(run, run);
  soundChain = p.catch(() => undefined);
  return p;
}

async function playSoundNow(url: string, maxMs: number, op: number): Promise<void> {
  if (op !== soundOp) return; // a newer play or a stop came in while this one queued
  const s = sess();
  if (!s || !getCall().inCall) return;
  if (getCall().serverMuted) {
    setError("A moderator muted you for everyone — sounds are off until you're unmuted");
    return;
  }
  if (watchRefuses()) return;
  const clip = clipUrl(url);
  if (!url.startsWith("mxc://") && !clip) {
    setError(FOREIGN_SOUND_NOTE);
    return;
  }
  await takeSoundDown(s);
  try {
    const c = audio.audioContext();
    const gen = audio.contextGen();
    // the clip cache takes the bearer (a sound it hasn't cached yet is fetched only for a member: docs/API.md, 0.3.4)
    const buf = url.startsWith("mxc://") ? await (await fetchMedia(url)).arrayBuffer() : await (await fetch(clip, { headers: apiAuthHeaders(clip) })).arrayBuffer();
    const decoded = await c.decodeAudioData(buf);
    if (sess() !== s || audio.contextGen() !== gen) return; // (a replaced context would publish silence)
    const node = c.createBufferSource();
    node.buffer = decoded;
    const dest = c.createMediaStreamDestination();
    dest.channelCount = 2;
    node.connect(dest);
    const mst = dest.stream.getAudioTracks()[0];
    const t = new LocalAudioTrack(mst, undefined, true);
    await s.room.localParticipant.publishTrack(t, {
      source: Track.Source.Unknown,
      name: "sound",
      dtx: false,
      red: false,
      audioPreset: { maxBitrate: 128_000 },
      forceStereo: true,
    });
    if (audio.contextGen() !== gen || op !== soundOp || sess() !== s) {
      await s.room.localParticipant.unpublishTrack(t, true).catch(() => undefined);
      return;
    }
    s.sound = t;
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      // the sound ended by itself (or hit maxMs): take it down without bumping soundOp — a play queued meanwhile stays
      if (s.sound === t) void takeSoundDown(s).then(() => patch({ soundPlaying: false }));
    };
    s.soundStop = () => {
      done = true;
      try {
        node.stop();
      } catch {
        /* not started */
      }
      node.disconnect();
    };
    node.onended = finish;
    node.start();
    patch({ soundPlaying: true });
    if (maxMs > 0) s.timers.push(setTimeout(finish, maxMs));
  } catch (e) {
    log.warn(`sound ${url}: ${errText(e)}`);
    patch({ soundPlaying: false });
  }
}

export async function stopSound(): Promise<void> {
  soundOp++; // a play still in flight stands down
  const s = sess();
  if (!s) return;
  await takeSoundDown(s);
  patch({ soundPlaying: false });
}

/** Take whatever is in the sound slot down (no operation bump — playSoundNow's own replace). */
async function takeSoundDown(s: Sess): Promise<void> {
  const t = s.sound;
  const stop = s.soundStop;
  s.sound = null;
  s.soundStop = null;
  stop?.();
  if (t) await s.room.localParticipant.unpublishTrack(t, true).catch(() => undefined);
}

function setError(text: string) {
  const cur = getCall();
  patch({ lastError: text, errorRev: cur.errorRev + 1 });
}

// ---- data packets ---------------------------------------------------------------------------------------------------------

export function sendData(topic: string, payload: object, opts: { reliable?: boolean; to?: string[] } = {}): void {
  const s = sess();
  if (!s || s.room.state !== ConnectionState.Connected) return;
  const bytes = new TextEncoder().encode(JSON.stringify(payload));
  void s.room.localParticipant
    .publishData(bytes, { reliable: opts.reliable !== false, topic, destinationIdentities: opts.to })
    .catch((e) => log.debug(`publishData ${topic}: ${errText(e)}`));
}

// ---- join ---------------------------------------------------------------------------------------------------------------

/**
 * Called synchronously inside the click that starts / switches / rejoins a call: iOS lets audio start only
 * there (doJoin makes the context after its first await — too late on iOS, where the call then played
 * nothing until the next tap). A context that isn't running is replaced by one made inside the click.
 */
function primeAudioInGesture(): void {
  // REACH §4: Safari's audio session goes to "auto" right before a call (UI chimes run as "ambient");
  // callwatch.ts puts it back once the call is fully over, on every teardown / failure path
  setCallAudioSession(true);
  const cs = audio.contextState();
  if (cs !== "none" && cs !== "running") audio.recreateContext("a call is starting");
  else audio.audioContext();
}

/** 12.1.7 (share claude/tinhat-pad/WATCH-1217/STATE-TABLE.md): the call EPISODE this device asked for and its mode —
 *  the one place that decides whether a (re)join watches. Presses start episodes (only the Watch press a watching one),
 *  Leave / session loss end them; a recovery joins only with the ticket of the episode that dropped, in its mode; a join
 *  queued behind a teardown is the episode that queued it. Byte-compatible with the desktop's watch_session.rs. */
export const watchLedger = new WatchLedger();

/** The phase the ledger decides in (from the store): tearing = a teardown runs and nothing is up or connecting. */
function callPhase(): Phase {
  const st = getCall();
  if (st.inCall) return "live";
  if (st.connecting) return "connecting";
  if (st.hangingUp) return "tearing";
  return "idle";
}

/** Carry out a ledger decision: join now, queue behind the teardown, or leave the call up first (a switch). */
function runDecision(d: Decision, why: string): void {
  if (d.kind === "none" || d.kind === "abort") {
    log.info(`[watch-ledger] ${why}: ${d.kind} (${d.why})`);
    return;
  }
  if (d.kind === "leave") return;
  log.info(`[watch-ledger] ${why}: ${d.kind} ${d.room} (episode ${d.id}${d.watch ? ", watching" : ""})`);
  if (d.kind === "queue") {
    // Join pressed while the last call is still being cleaned up (a hang-up, a drop, a join that gave up):
    // join the moment the teardown ends instead of ignoring the click (the teardown asks the ledger).
    pendingSwitch = d.room;
    setStatus("Joining as soon as the last call has ended…");
    return;
  }
  if (d.kind === "leave-then-join") {
    pendingSwitch = d.room;
    hangUp();
    return;
  }
  beginJoin(d.id, d.room);
}

// ---- PAD-PHONE Step B: the phone's mic takeover (the COMPUTER's side, docs/PAD.md "Phone as Mic / Camera") ----------
// A receiver-owned mute REASON: the phone of Pad session `sid` holds this device's mic. Taking it mutes; giving it back
// lifts only this reason (the mic comes back on only if it was on when taken, and no moderator's mute / push-to-talk /
// BRB holds). Leased to the session (the receiver calls takeoverEnded when it is no longer live). Any unmute of this
// mic by anyone here (the mic button, Talk, PTT, a Pad `mic {muted:false}`) ends it without a restore: the user took the
// mic back, and the phone sees `take` go false. `auto`: taken without a session — this device joined a call in which its
// person's Pad Mic connection was already transmitting; it ends when that connection leaves or a session takes over.

/** the rules (takeover.ts, pure; the desktop runs the same) */
export const handoff = new Handoff();
/** set while the handoff itself mutes / unmutes (any other mute meanwhile is the user's own intent: review #3) */
let handoffActing = false;

/** The Pad Mic identities of MY person publishing an unmuted mic now (from the call's PUBLICATIONS, whatever is
 *  subscribed: client review r2 #4). */
function ownPadMicsLive(s: Sess): string[] {
  const out: string[] = [];
  for (const p of s.room.remoteParticipants.values()) {
    if (chipOf(p.identity, p.attributes) !== "mic" || personOf(p.identity, p.attributes) !== s.me) continue;
    const pub = p.getTrackPublication(Track.Source.Microphone);
    if (pub && !pub.isMuted) out.push(p.identity);
  }
  return out;
}
function act(a: Act, why: string): void {
  if (a === "none") return;
  handoffActing = true;
  try {
    forceMicMuted(a === "mute");
  } finally {
    handoffActing = false;
  }
  if (a === "unmute") setStatus("Your mic is back on");
  log.info(`[pad] handoff: ${a} (${why})`);
}
function publishHold(): void {
  patch({ micTakenBy: handoff.hold ? handoff.hold.device || "your phone" : "" });
}
/** the deferred restore: re-checked on every call change and twice a second */
function maybeRestore(): void {
  const s = sess();
  const st = getCall();
  if (!handoff.restorePending) return;
  if (!s || !st.inCall) return void handoff.ended();
  // (r3 #3) push-to-talk blocks only while the key is UP (a held key completes the request once safe)
  const blocked = st.serverMuted || (st.pushToTalk && !st.pttSpeaking) || st.localAfk || st.noCapture || !st.micMuted;
  act(handoff.check(ownPadMicsLive(s).length > 0, blocked), "the phone has stopped");
}

/** The receiver's `takeover.mic` (PadExec.takeover). */
export function padTakeover(on: boolean, sid: string, device: string): void {
  const st = getCall();
  if (!on) {
    if (handoff.hold && handoff.hold.sid === sid) {
      handoff.release();
      publishHold();
      log.info("[pad] the phone gave the mic back");
      maybeRestore();
    }
    return;
  }
  if (!(st.inCall || st.connecting) || st.watching) return;
  act(handoff.take(sid, device, st.micMuted), `${device || "the phone"} took the mic`);
  publishHold();
  setStatus("Your phone has the mic");
}

/** PadExec.takeoverHolder: the session holding the mic ("" = none or an automatic one). */
export function takeoverHolder(): string {
  return handoff.holder();
}

/** PadExec.takeoverEnded: the holder's Pad session is no longer live — the mic goes back (once the phone stopped). */
export function takeoverEnded(sid: string): void {
  if (handoff.hold && handoff.hold.sid && handoff.hold.sid === sid) {
    handoff.release();
    publishHold();
    log.info("[pad] the phone's Pad session ended — the mic comes back once the phone has stopped");
    maybeRestore();
  }
}

/** "Take the mic back" on the computer = an unmute request (the one handoff). */
export function takeMicBack(): void {
  if (!handoff.hold) return;
  forceMicMuted(false);
}

/** A Pad Mic connection of MY OWN person transmitting in this call while nothing holds my mic: join muted (auto). Also
 *  called BEFORE the local mic is first published at join (the barrier: client review r2 #2), when `joining` is set. */
function autoTakeover(s: Sess, joining = false): void {
  const st = getCall();
  maybeRestore();
  if ((!st.inCall && !joining) || st.watching) return;
  const live = ownPadMicsLive(s);
  if (handoff.hold?.auto && !s.room.remoteParticipants.has(handoff.hold.auto)) {
    handoff.release();
    publishHold();
    maybeRestore();
    return;
  }
  for (const id of live) {
    const device = id.slice(s.me.length + 1).replace(/~pad-mic-[0-9a-f]{16}$/, "");
    const a = handoff.autoTake(id, device, st.micMuted, Date.now());
    if (!handoff.hold || handoff.hold.auto !== id) continue;
    act(a, `my phone (${device}) is transmitting in this call`);
    publishHold();
    setStatus("Your phone has the mic — muted here");
    return;
  }
}

// ---- PAD-PHONE Step B: the phone's Pad modes (the PHONE's side) -----------------------------------------------------
// Watch · Mic · Camera, each the phone's own connection with its own server-minted token (Watch: subscribe-only; Mic /
// Camera: a fresh `~pad-mic-` / `~pad-cam-` identity that may publish its ONE source). All three are WATCH episodes of
// the ledger (the capture bar stays closed: the mic button, shortcuts, screen share and the camera button refuse); the
// only capture a Mic / Camera episode makes is its mode's own, below, tied to the episode's epoch. Switching = the old
// connection's media stops first (before any network wait), the takeover is released, the old connection leaves, then
// the new mode's join (a fresh Room). Mic mode is MUTE FIRST: captured, published only once every receiver asked has
// answered `take` (padTakeAck) AND no other connection of mine in the call has a live mic; either turning false later
// unpublishes it again.

export type PhoneMode = "watch" | "mic" | "camera";
let padWant: { mode: PhoneMode; room: string; epoch: number } | null = null;
let padEpoch = 0;
/** the phone's own capture in Mic / Camera mode (one at a time) */
let padMedia: { epoch: number; mode: "mic" | "camera"; track: MediaStreamTrack; published: boolean; s: Sess; gate?: MicGate; lpub?: LocalTrackPublication | null } | null = null;
/** the Pad controller's view of the takeover (features/pad runtime): none = no receiver to ask in this call */
let padAck: { v: "none" | "wait" | "ok" | "lost"; since: number } = { v: "none", since: 0 };
/** "Use phone mic" pressed: the answer isn't waited for any more (the call itself must still show no live mic of mine) */
let padOverride = false;

export const MIC_HINT = "Tip: use headphones on the computer, or keep the phone away from its speakers";

/** The phone's own Pad capture may run: this phone is in that mode's watch episode (nothing else ever admits it). */
function padCaptureAllowed(mode: "mic" | "camera"): boolean {
  return watchLedger.watching() && padWant?.mode === mode && getCall().padMode === mode;
}

function offeredMode(mode: PhoneMode): boolean {
  return mode === "watch" ? padWatchOffered() : mode === "mic" ? padMicOffered() : padCameraOffered();
}

/** The Pad screen's This phone: Watch / Mic / Camera (any call this phone's person is in — no screen share needed). */
export function padUse(roomId: string, mode: PhoneMode): void {
  if (!roomId) return;
  if (!WATCH_AVAILABLE) return void setStatus(WATCH_OFF_NOTE);
  if (!offeredMode(mode)) {
    log.info(`pad ${mode} ${roomId} refused: this server doesn't offer it`);
    return void setStatus(mode === "watch" ? WATCH_NOT_HERE_TEXT : PAD_NOT_HERE_TEXT);
  }
  const st = getCall();
  if ((st.inCall || st.connecting) && !st.watching) return void setStatus("Leave your call on this phone first");
  if (st.watching && st.callRoomId === roomId && (st.padMode || "watch") === mode && (st.inCall || st.connecting)) return;
  padEpoch += 1;
  const wasMic = st.padMode === "mic";
  stopPadMedia("switching modes"); // the old mode's capture stops NOW, before any network wait
  if (wasMic) for (const h of hooks.onPadMicReleased) h();
  padWant = { mode, room: roomId, epoch: padEpoch };
  padOverride = false;
  patch({ padMode: mode, padMicLive: false, padNote: mode === "mic" ? MIC_HINT : "", padNeedsTap: false });
  log.info(`[pad] this phone: ${mode} in ${roomId} (epoch ${padEpoch})`);
  if (st.inCall || st.connecting) leaveCall(); // the old connection leaves; the new mode's join queues behind it
  watchPress(roomId);
}

/** "Use phone mic" after the computer didn't answer / took it back: ask again, and stop waiting for the answer. */
export function padUseMicNow(): void {
  if (getCall().padMode !== "mic") return;
  padOverride = true;
  for (const h of hooks.onPadMicRetry) h();
  patch({ padNeedsTap: false });
  padGate();
}

/** The Pad controller reports the takeover's answer (features/pad runtime). */
export function setPadTakeAck(v: "none" | "wait" | "ok" | "lost"): void {
  if (padAck.v === v) return;
  if (v === "lost") padOverride = false;
  padAck = { v, since: Date.now() };
  padGate();
}

/** The mode a watch episode's join runs in (the Watch press and reload rejoins: watch). */
function padModeFor(roomId: string): PhoneMode {
  return padWant && padWant.room === roomId ? padWant.mode : "watch";
}

function stopPadMedia(why: string): void {
  const m = padMedia;
  if (!m) return;
  padMedia = null;
  try {
    m.track.stop(); // capture ends now; the publication goes with it (unpublished below)
  } catch {
    /* already stopped */
  }
  if (m.lpub?.track) void m.s.room.localParticipant.unpublishTrack(m.lpub.track, true).catch(() => undefined);
  else if (m.published && !m.gate) void m.s.room.localParticipant.unpublishTrack(m.track, true).catch(() => undefined);
  // (a mic publish still in flight is undone when it lands: runGate sees padMedia !== m)
  patch({ padMicLive: false });
  log.info(`[pad] the phone's ${m.mode} stopped (${why})`);
}

/** Another connection of MY person in this call with a live (unmuted) microphone (read from the call itself). */
function otherOwnMicLive(s: Sess): boolean {
  const own = s.room.localParticipant?.identity || s.myIdentity;
  for (const p of s.room.remoteParticipants.values()) {
    if (p.identity === own || personOf(p.identity, p.attributes) !== s.me) continue;
    const pub = p.getTrackPublication(Track.Source.Microphone);
    if (pub && !pub.isMuted) return true;
  }
  return false;
}

/** Mic mode's gate: publish / unpublish the phone's mic by the rule above. Re-run on every change it reads. Serialized
 *  (takeover.ts MicGate: one operation in flight, the newest wish applied when it settles — client review r2 #5). */
function padGate(): void {
  const m = padMedia;
  if (!m || m.mode !== "mic" || sess() !== m.s || m.epoch !== padEpoch || !m.gate) return;
  const s = m.s;
  const live = otherOwnMicLive(s);
  const answered = padAck.v === "ok" || padAck.v === "none" || padOverride;
  const want = !live && answered;
  if (!want) m.track.enabled = false; // silence at once, whatever is in flight (review r1 #1)
  if (!want) {
    if (m.gate.pub || m.gate.busy === "publish") {
      patch({ padMicLive: false, padNote: "Your computer took the mic back", padNeedsTap: true });
    } else if (live) {
      patch({ padNote: padAck.v === "none" ? "Mute your computer first — your phone's mic comes on when it's muted" : "Your computer's mic is still on — mute it there", padNeedsTap: padAck.v !== "none" });
    } else if (padAck.v === "wait" && Date.now() - padAck.since > 3000) patch({ padNote: "Your computer didn't answer — mute it there, then tap Use phone mic", padNeedsTap: true });
    else if (padAck.v === "lost") patch({ padNote: "Your computer took the mic back", padNeedsTap: true });
  }
  const op = m.gate.set(want);
  if (!op) reconcileGate(m);
  runGate(m, op);
}

/** (r3 #4) the settled state is applied on EVERY gate run (a failed unpublish followed by a reopen starts no operation:
 *  the track and the live flag must still follow it) */
function reconcileGate(m: NonNullable<typeof padMedia>): void {
  if (!m.gate || m.gate.busy) return;
  if (m.gate.live()) {
    if (!m.track.enabled) m.track.enabled = true;
    if (!getCall().padMicLive) patch({ padMicLive: true, padNote: "Your phone is the mic", padNeedsTap: false });
  } else {
    if (m.track.enabled && !m.gate.want) m.track.enabled = false;
    if (getCall().padMicLive && !m.gate.pub) patch({ padMicLive: false });
  }
}

function runGate(m: NonNullable<typeof padMedia>, op: GateOp): void {
  if (!op) return;
  const s = m.s;
  const done = (ok: boolean, e?: unknown) => {
    if (e) log.warn(`[pad] the phone's mic ${op} failed: ${errText(e)}`);
    const next = m.gate!.settle(ok);
    m.published = m.gate!.pub;
    if (padMedia !== m) {
      // the mode moved on meanwhile: nothing of it may stay published
      if (m.gate!.pub && m.lpub?.track) void s.room.localParticipant.unpublishTrack(m.lpub.track, true).catch(() => undefined);
      return;
    }
    if (m.gate!.live()) {
      m.track.enabled = true;
      patch({ padMicLive: true, padNote: "Your phone is the mic", padNeedsTap: false });
      log.info("[pad] the phone's mic is live");
    } else if (!m.gate!.pub) patch({ padMicLive: false });
    if (op === "publish" && !ok) patch({ padNote: "Couldn't use the phone's mic — try again", padNeedsTap: true });
    runGate(m, next);
  };
  if (op === "publish") {
    m.track.enabled = m.gate!.want;
    void s.room.localParticipant
      .publishTrack(m.track, { source: Track.Source.Microphone, name: "mic", dtx: true, red: true })
      .then((pub) => { m.lpub = pub; done(true); }, (e: unknown) => done(false, e));
  } else {
    m.track.enabled = false;
    const t = m.lpub?.track;
    if (!t) return done(true);
    void s.room.localParticipant
      .unpublishTrack(t, false)
      .then(() => { m.lpub = null; done(true); }, (e: unknown) => done(false, e));
  }
}

/** A Mic / Camera episode connected: capture its ONE source (Mic: held back by the gate; Camera: published at once). */
async function padMediaStart(s: Sess, mode: "mic" | "camera", epoch: number): Promise<void> {
  if (!navigator.mediaDevices?.getUserMedia) return void patch({ padNote: "This browser can't use the phone's " + (mode === "mic" ? "microphone" : "camera") });
  // the capture is the pad lease's from the moment it exists (admitted only inside this mode's episode: a switch, a
  // leave or a Watch press revokes it; a revoke during the permission prompt stops what comes back)
  const lease = leases.take(mode === "mic" ? "pad-mic" : "pad-camera", s);
  if (!lease) return void log.info(`[pad] ${mode} capture not admitted (the episode moved on)`);
  let track: MediaStreamTrack;
  try {
    track = await startUnder(
      lease,
      async () => {
        const stream = await navigator.mediaDevices.getUserMedia(mode === "mic"
          ? { audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true }, video: false }
          : { audio: false, video: padCameraVideo(getPref("call-facing", "user")) });
        const t = (mode === "mic" ? stream.getAudioTracks() : stream.getVideoTracks())[0];
        for (const x of stream.getTracks()) if (x !== t) x.stop();
        if (!t) throw new Error("no track");
        return t;
      },
      (t) => t.stop(),
    );
  } catch (e) {
    lease.done();
    if (e instanceof Revoked) return;
    log.warn(`[pad] ${mode} capture refused: ${errText(e)}`);
    return void patch({ padNote: mode === "mic" ? "Tin Hat can't use this phone's microphone (check its permission)" : "Tin Hat can't use this phone's camera (check its permission)" });
  }
  // the episode moved on while the permission prompt was up: nothing of it may start
  if (sess() !== s || epoch !== padEpoch || getCall().padMode !== mode || !lease.commit()) {
    track.stop();
    lease.done();
    return;
  }
  lease.done(); // committed: from here stopPadMedia (switch / leave / the session's end) owns the track
  stopPadMedia("a new capture");
  padMedia = { epoch, mode, track, published: false, s, gate: mode === "mic" ? new MicGate() : undefined, lpub: null };
  s.cleanups.push(() => padMedia?.s === s && stopPadMedia("the call ended"));
  if (mode === "mic") {
    padAck = { v: padAck.v, since: Date.now() };
    for (const h of hooks.onPadMicWanted) h();
    padGate();
    // the gate re-reads the call: a timer covers the 3 s "didn't answer" and remote mute changes
    s.timers.push(setInterval(() => padGate(), 500));
    return;
  }
  padMedia.published = true;
  try {
    await s.room.localParticipant.publishTrack(track, camPublishOptions());
    if (padMedia?.track !== track) return void s.room.localParticipant.unpublishTrack(track, true).catch(() => undefined);
    patch({ padNote: "Your phone is the camera" });
    log.info("[pad] the phone's camera is live");
  } catch (e) {
    // (review #7) only THIS capture's failure: a newer mode's capture is never stopped by it
    track.stop();
    if (padMedia?.track !== track) return;
    log.warn(`[pad] couldn't publish the phone's camera: ${errText(e)}`);
    stopPadMedia("publish failed");
    patch({ padNote: "Couldn't use the phone's camera — try again" });
  }
}

/** Watch the call (Pad QOL 2026-10-31): a normal, visible join (membership, token, the usual media keys) with NO
 *  microphone captured, deafened from before connect, camera off. "Talk here" / "Hear here" undo it locally. */
export { WATCH_AVAILABLE };
export function watchCall(roomId: string): void {
  if (!WATCH_AVAILABLE) {
    log.info(`watch ${roomId} refused: not available in this version`);
    setStatus(WATCH_OFF_NOTE);
    return;
  }
  // Watch needs the server's subscribe-only token (WATCH-LEASE/DESIGN.md §1.5): an older server offers no Watch at all
  if (!padWatchOffered()) {
    log.info(`watch ${roomId} refused: this server doesn't mint Watch tokens`);
    setStatus(WATCH_NOT_HERE_TEXT);
    return;
  }
  // (PAD-PHONE Step B) the Watch press is This phone · Watch: from Mic / Camera it switches
  padUse(roomId, "watch");
}

/** A Pad episode's press (Watch, Mic or Camera: padWant says which) — the capture bar closes from here on. */
function watchPress(roomId: string): void {
  // Layer 2: the press revokes every capture lease BEFORE anything else runs (a queued watch too): what they hold
  // stops now, work still inside a platform call stops what it gets back; the watch join waits for them (beginJoin)
  const d = watchLedger.pressWatch(roomId, callPhase());
  if (watchLedger.watching()) {
    const n = leases.revoke("watch");
    if (n) log.info(`[lease] the Watch press stopped ${n} capture(s) still starting`);
    if (padModeFor(roomId) === "watch") setStatus(WATCH_MIC_NOTE); // Step A: the plain note (the server refuses anything sent while watching)
    retireMicMonitorForWatch(); // (a queued watch too: no meter capture from the press on)
    setKeysReceiveOnly(true); // no media key leaves this device from the press on (§1.7)
  }
  runDecision(d, "watch");
}

/** Watching: talk from this device (captures + publishes the mic, unmuted; hearing comes on too — talking deaf is a
 *  trap) or stop talking (mutes it). Only ever a press on THIS device; a Pad receiver is off while watching. */
export function watchTalk(on: boolean): void {
  const st = getCall();
  if (!st.watching) return;
  if (!on) return forceMicMuted(true);
  // a moderator's mute holds here as on the mic button (review #2): nothing changes, the lock notice says why
  if (st.serverMuted) {
    setStatus(`${st.serverMutedBy || "A moderator"} muted your mic for everyone — ask them to unmute you`);
    return;
  }
  // Talk here (WATCH-LEASE/DESIGN.md §1.6): the watch connection's token is subscribe-only, so it can never be given
  // the mic. Talking = Stop watching + a Join PRESS of the same call, queued behind the teardown: a new normal episode
  // with a normal token and identity. The bar stays closed until that normal join starts (the ledger).
  const room = st.callRoomId;
  if (!room) return;
  log.info(`[watch] Talk here: leaving the watch connection of ${room}, then a normal join`);
  leaveCall();
  joinCallPressed(room);
}

/** Watching: hear the call on this device or not (off also mutes the mic if talking). */
export function watchHear(on: boolean): void {
  const st = getCall();
  if (!st.watching) return;
  if (!on && !st.noCapture) forceMicMuted(true);
  applyDeafen(!on);
}

/** A Join PRESS (the call buttons, the palette, a Pad's join, Answer, the guest hand-off): always a NORMAL join — a new
 *  episode (assembly-042 / 12.1.7). Only the Watch press starts a watching one; internal rejoins go through the ledger. */
export function joinCallPressed(roomId: string): void {
  if (joinNatively(roomId)) return; // a Tin Hat app with "calls": the app joins (features/native; false everywhere else)
  const st = getCall();
  if (roomId && !st.inCall && !st.connecting) primeAudioInGesture();
  runDecision(watchLedger.pressJoin(roomId, callPhase()), "join press");
}

/** = joinCallPressed (a join from outside the engine is a press). There is no way to ask for a watch join here. */
export function joinCall(roomId: string): void {
  joinCallPressed(roomId);
}

let watchPendingSince = 0;
/** The join of ledger episode `id` really starts: its mode comes from the ledger (startJoin), never from the caller. */
function beginJoin(id: number, roomId: string): void {
  const st = getCall();
  if (!roomId || st.inCall || st.connecting || st.hangingUp) {
    log.info(`[watch-ledger] episode ${id}: not joining ${roomId} (in=${st.inCall} connecting=${st.connecting} hangingUp=${st.hangingUp})`);
    return;
  }
  // Layer 2 "Watch pending": a watch join starts only once every revoked capture has come back from its platform call
  // and been stopped (leases.pending() = 0) — never on a timeout: after 15 s it gives up instead
  if (watchLedger.watching() && leases.pending() > 0) {
    if (!watchPendingSince) watchPendingSince = Date.now();
    if (Date.now() - watchPendingSince > 15_000) {
      watchPendingSince = 0;
      log.warn(`[lease] episode ${id}: a capture didn't stop within 15 s — not starting the watch`);
      watchLedger.gaveUp();
      setStatus("Couldn't start watching — a microphone or screen capture didn't stop. Try again.");
      return;
    }
    setTimeout(() => beginJoin(id, roomId), 50);
    return;
  }
  watchPendingSince = 0;
  const m = watchLedger.startJoin(id);
  if (!m) {
    log.info(`[watch-ledger] episode ${id} is no longer current — not joining ${roomId}`);
    return;
  }
  const watch = m.watch;
  // a watch join never goes to the native app (the native call would open its microphone)
  if (!watch && joinNatively(roomId)) return;
  if (watch) retireMicMonitorForWatch();
  // PAD-PHONE Step B: a watch episode joins in the phone's chosen mode (Watch / Mic / Camera); a normal join ends it
  const padMode: PhoneMode | "" = watch ? padModeFor(roomId) : "";
  if (!watch) {
    padWant = null;
    stopPadMedia("a normal join");
  }
  // a Watch join sends no media key; a Mic / Camera one and a normal join (a press) announce theirs
  setKeysReceiveOnly(watch && padMode === "watch");
  if (st.fake) useCallStore.setState({ fake: false });
  const gen = ++joinGen;
  joinTarget = roomId;
  userHungUp = false;
  const restore = restoreMute;
  restoreMute = null;
  shareNoticeGen = restoreShare ? gen : 0; // D02.2: only the auto-rejoin that follows the drop
  restoreShare = false;
  pressedMuteWhileConnecting = null;
  const pttUp = st.pushToTalk && !st.pttSpeaking;
  patch({
    callRoomId: roomId,
    connecting: true,
    callFailed: false,
    failReason: "",
    removedBy: "",
    serverMuted: false,
    serverMutedBy: "",
    micMuted: watch ? true : restore !== null ? restore : pttUp,
    // watching: deafened + no capture BEFORE connect, so every remote track attached during connect starts cut
    deafened: watch,
    watching: watch,
    noCapture: watch,
    gameChat: false,
    padMode,
    padMicLive: false,
  });
  setStatus("Joining call…");
  // Backstop: every step of a join is bounded, but a join must never sit at "Connecting…" (Join button
  // disabled) for good — e.g. the page was suspended mid-join by an iOS app switch.
  armJoinDeadline(gen, JOIN_DEADLINE_MS);
  void doJoin(roomId, gen, restore, watch, padMode || "");
}

const JOIN_DEADLINE_MS = 60_000;
/** After the page was away during a join: how long the join still gets once it runs again. */
const JOIN_DEADLINE_AFTER_RETURN_MS = 30_000;

/**
 * The backstop counts time the page RAN: a timer that comes due while the page is suspended (an app
 * switch mid-join) fires the moment the page is back — before the join had a single chance to continue —
 * and said "didn't connect within a minute" for a join that was frozen, not stuck. Hidden now → wait for
 * the return; hidden since it was armed → 30 s more from now.
 */
function armJoinDeadline(gen: number, ms: number): void {
  const epoch = pageEpoch();
  const hiddenAtArm = pageHidden();
  const due = Date.now() + ms;
  setTimeout(() => {
    if (stale(gen)) return;
    if (pageHidden()) {
      void whenVisible().then(() => !stale(gen) && armJoinDeadline(gen, JOIN_DEADLINE_AFTER_RETURN_MS));
      return;
    }
    // away since it was armed: hidden then (or since), or the timer came due while the page didn't run
    // (fired late — a suspended page / a sleeping machine runs no timers)
    if (hiddenAtArm || pageEpoch() !== epoch || Date.now() - due > 5000) return armJoinDeadline(gen, JOIN_DEADLINE_AFTER_RETURN_MS);
    if (askingHostFor === gen) return armJoinDeadline(gen, JOIN_DEADLINE_MS); // the user is reading the call-host sheet
    failStuckJoin(gen, "the call didn't connect within a minute. Check your connection and try again.");
  }, ms);
}

/** End a join that is still "Connecting…" (join generation `gen`) with a failure + Try again. */
function failStuckJoin(gen: number, reason: string): void {
  const st = getCall();
  if (stale(gen) || !st.connecting || st.inCall) return;
  const roomId = joinTarget ?? (st.callRoomId || null);
  log.warn(`join ${roomId ?? "?"} (gen ${gen}) is still connecting — giving up: ${reason}`);
  ++joinGen; // the stuck doJoin stands down at its next step and closes what it opened
  watchLedger.gaveUp();
  userHungUp = true; // (no auto-rejoin for this one)
  joinTarget = null;
  restoreMute = null;
  restoreShare = false;
  shareNoticeGen = 0;
  shareLostTo = null;
  rejoinAttempts = 0;
  healthySince = 0;
  const s = sess();
  if (s) s.closing = true;
  if (roomId) lastDropRoom = roomId;
  patch({
    inCall: false,
    connecting: false,
    reconnecting: false,
    hangingUp: true,
    callFailed: true,
    failReason: reason,
    sharing: false,
    deafened: false,
    watching: false,
    noCapture: false,
    gameChat: false,
    localAfk: false,
    callPerms: {},
    canModerateCall: false,
    serverMuted: false,
    serverMutedBy: "",
  });
  setStatus(`Couldn't join the call — ${reason}`);
  clearCallView();
  for (const h of hooks.onTeardown) h(roomId ?? "");
  void teardown(s, roomId, "join gave up");
}

function stale(gen: number): boolean {
  return gen !== joinGen;
}

/** `s` is the current, open call session (async work started for it may still act). */
function live(s: Sess): boolean {
  return sess() === s && !s.closing;
}

async function doJoin(roomId: string, gen: number, restore: boolean | null, watch = false, padMode: PhoneMode | "" = ""): Promise<void> {
  const ses = getSession();
  const me = ses.userId ?? "";
  const dev = ses.deviceId ?? "";
  let myIdentity = `${me}:${dev}`;
  // PAD-PHONE Step B: a Mic / Camera episode publishes (its one source) under its own `~pad-…` identity
  const padPublish = watch && (padMode === "mic" || padMode === "camera");
  let room: Room | null = null;
  let worker: Worker | null = null;
  let prov: Sess | null = null; // the provisional session once wired (its listeners/timers need disposal)
  let membershipLanded = false;
  const dispose = async () => {
    if (prov) {
      prov.closing = true;
      for (const c of prov.cleanups.splice(0)) c();
      for (const t of prov.timers.splice(0)) {
        clearTimeout(t as ReturnType<typeof setTimeout>);
        clearInterval(t as ReturnType<typeof setInterval>);
      }
      if (sess() === prov) setSess(null);
    }
    try {
      await room?.disconnect(true);
    } catch {
      /* ignore */
    }
    worker?.terminate();
    worker = null;
  };
  const fail = async (e: unknown) => {
    if (stale(gen)) {
      log.info(`join ${roomId} (gen ${gen}) superseded: ${errText(e)}`);
      await dispose();
      return;
    }
    log.warn(`join ${roomId} failed: ${errText(e)}`);
    watchLedger.gaveUp(); // 12.1.7 (Astra r1, R37): the episode ends with its join; the next join is a press
    await dispose();
    if (teardowns === 0 && !stale(gen) && watchLedger.settled()) log.info("[watch-ledger] settled after the failed join");
    if (stale(gen)) return; // a leave / newer join happened while we were closing: it owns the state now
    dropMembership(roomId, gen);
    if (membershipLanded || activeCallRoom === roomId) {
      activeCallRoom = null;
      void withdrawMembership(roomId);
    }
    setKeySink(null);
    joinTarget = null;
    releaseCallLock();
    const reason = friendly(e);
    lastDropRoom = roomId;
    patch({ connecting: false, reconnecting: false, callFailed: true, failReason: reason });
    // round 5 (Pad gates): a watch join that failed leaves watch mode — not "watching", not deafened (the capture bar is
    // the ledger's, settled above). Mirrors the desktop's join Err branch.
    if (getCall().watching) {
      patch({ watching: false, noCapture: captureBarred() });
      applyDeafen(false);
    }
    setStatus(e instanceof CallRefused ? reason : `Couldn't join the call — ${reason}`);
  };
  try {
    if (!me || !dev) throw new Error("not signed in");
    if (!isE2EESupported()) throw new Error("this browser can't encrypt calls (end-to-end encryption is not supported here)");
    // (mic-less-join) a microphone the browser already refuses ends the join HERE, before anything is sent (no call
    // membership, no token): the user gets the reason at once, not after 30 s or after peers saw a member who never talks
    if (!watch && !hooks.micPublishBlocked(roomId).muted) {
      const why = await micRefusedBeforeJoin();
      if (why) throw new Error(`mic: ${why}`);
    }
    if (stale(gen)) return fail("superseded"); // a leave / newer join while the browser answered (Astra r1)
    // one owner of the microphone (docs/VOICE-NOTES.md §2): a voice note being recorded stops into review first (≤ 2 s)
    await releaseMicForCall(2000);
    if (!(await takeCallLock(dev, holdsTabLock(), roomId))) {
      if (stale(gen)) return;
      joinTarget = null;
      patch({ connecting: false, callRoomId: "" });
      setStatus("You're in a call in another Tin Hat tab");
      return;
    }
    audio.audioContext(); // created inside the click that started the join (autoplay policy)
    setKeySink({ roomId, myIdentity, provider: null });
    // 2. focus — the call host policy (M1, DESIGN §2): own / trusted join, ask shows the sheet, refuse sends nothing
    const decision = await decideFocus(roomId);
    if (stale(gen)) return fail("superseded");
    const focus = await approveJoin(roomId, decision, gen, me);
    if (stale(gen)) return fail("superseded");
    if (!focus) {
      // Cancel on the sheet: the join ends quietly — no error, no OpenID request, nothing sent anywhere.
      log.info(`join ${roomId}: the user didn't join the call on ${decision.host}`);
      setKeySink(null);
      joinTarget = null;
      releaseCallLock();
      patch({ connecting: false, reconnecting: false, callRoomId: "" });
      setStatus("You didn't join the call");
      return;
    }
    // 3. token (OpenID only now, and only to the approved service). A watch join: the server's subscribe-only Watch
    // token (the SFU refuses any publish from it, WATCH-LEASE/DESIGN.md §1), never a normal one instead.
    const tok = !watch ? await mintSfuToken(focus, dev) : padPublish ? await mintPadToken(focus, me, dev, padMode as "mic" | "camera") : await mintWatchToken(focus, me, dev);
    if (stale(gen)) return fail("superseded");
    if (padPublish) {
      // the encrypting identity is the connection's own (padTokenProblem checked it is `<me>:<dev>~pad-<mode>-<hex>`)
      try {
        const sub = JSON.parse(jwtPayloadText(tok.jwt) ?? "{}").sub;
        if (typeof sub === "string" && sub.startsWith(`${myIdentity}~pad-`)) myIdentity = sub;
      } catch {
        /* checked already */
      }
    }
    // 4. leftover session
    const left = sess();
    if (left) await closeSession(left, "leftover");
    if (stale(gen)) return fail("superseded");
    await av1Probe(); // AV1 hook: the marker below needs the (memoised, early-started) capability probe
    // 5. membership (0 / 1 / 3 s, then every 15 s in the background). Joining is the use that needs members able to
    // publish it: in my own server's rooms an admin lets them (once, logged; rooms are no longer provisioned on open).
    await ensureWritable(roomId, CALL_MEMBER_STATE_EVENTS).catch(() => undefined);
    if (stale(gen)) return fail("superseded");
    const createdTs = ownLiveCreatedTs(roomId, me, dev) ?? Date.now();
    const content = () => membershipContent({ roomId, userId: me, deviceId: dev, createdTs, focus, refresh: Date.now() - createdTs > 60000 });
    wantMembership(roomId, gen); // this generation owns our membership in roomId until it leaves
    let memErr: unknown = null;
    for (const delay of [0, 1000, 2000]) {
      if (delay) await sleep(delay);
      if (stale(gen)) return fail("superseded");
      try {
        if (await putMembership(roomId, content(), gen)) {
          membershipLanded = true;
          break;
        }
        if (stale(gen)) return fail("superseded");
      } catch (e) {
        memErr = e;
        log.warn(`membership publish failed: ${errText(e)}`);
        // 403: the room's power levels don't let us write a call membership — retrying can't help,
        // and without it nobody sees us or keys us (fix/polish item 1: the join used to report
        // "In call" with no error while the user was invisible to everyone).
        if (isForbidden(e)) break;
      }
    }
    // a leave / switch while the PUT was in flight owns the state now: no stale error for it
    if (stale(gen)) return fail("superseded");
    if (!membershipLanded && isForbidden(memErr)) {
      const why = MEMBERSHIP_FORBIDDEN;
      setError(`Couldn't join the call — ${why}`);
      return fail(new Error(why));
    }
    activeCallRoom = roomId;
    if (!membershipLanded) {
      if (memErr) setError("Your call membership couldn't be published yet — others can't see or hear you. Retrying…");
      backgroundMembership(roomId, gen, content);
    }
    // 7. key
    if (stale(gen)) {
      // withdrawMembership stands down by itself when a newer join wants this room again
      dropMembership(roomId, gen);
      void withdrawMembership(roomId);
      return fail("superseded");
    }
    // a watch join mints no key of its own (receive-only, §1.7): nothing to encrypt, nothing to announce
    const keyIndex = watch && !padPublish ? 0 : advanceKeyIndex();
    const key = watch && !padPublish ? null : mintKey();
    void clearStaleAway(roomId, me);
    const provider = new TinHatKeyProvider();
    provider.ownIndex = keyIndex;
    if (key) await provider.setRawKey(myIdentity, keyIndex, key);
    // M2: the planner starts with the join's key; its holders = recipient rule v2 now (DESIGN §3.3)
    const sfuGone = new Map<string, number>();
    const rotation = !(await keyRotationOff());
    const { planner } = createPlanner(keyIndex, Date.now(), await currentRecipients(roomId, sfuGone), rotation ? undefined : NO_ROTATION);
    if (stale(gen)) return fail("superseded");
    if (key) void announceKeys(roomId, [{ index: keyIndex, key }], "join", () => !stale(gen) && planner.announceKeys().includes(keyIndex), {
      sfuGone: () => sfuGone,
      onSend: (ids, idx) => planner.noteHolders(ids, idx),
    }).catch((e) => log.warn(`[send-key-td] ${errText(e)}`));
    // 8. connect
    room = new Room({
      adaptiveStream: false,
      dynacast: false,
      webAudioMix: false,
      disconnectOnPageLeave: false,
      stopLocalTrackOnUnpublish: true,
      e2ee: { keyProvider: provider, worker: (worker = new E2EEWorker()) },
    });
    await room.setE2EEEnabled(true);
    // A newer join may own the key sink by now — never point it back at this (stale) session.
    if (stale(gen)) return fail("superseded");
    if (worker) av1Watch(room, worker, republishMembership); // AV1 hook: safety net + pref switch
    setKeySink({ roomId, myIdentity, provider });
    await replayKeys(provider, roomId);
    const s: Sess = {
      gen,
      roomId,
      room,
      provider,
      keyRing: key ? new Map([[keyIndex, key]]) : new Map<number, Uint8Array>(),
      sendingIndex: keyIndex,
      resend: new Map<string, number>(),
      switching: null,
      planner,
      sfuGone,
      rotation,
      planBusy: false,
      planAgain: false,
      myIdentity,
      me,
      deviceId: dev,
      focus,
      createdTs,
      connectedAt: 0,
      mic: null,
      micWanted: true,
      cam: null,
      screen: null,
      screenAudio: null,
      music: null,
      musicStop: null,
      musicOwned: false,
      musicSrc: "",
      sound: null,
      soundStop: null,
      timers: [],
      cleanups: [],
      worker,
      chimesArmedAt: 0,
      closing: false,
      link: new LinkWatch(),
    };
    prov = s;
    wireRoom(s);
    await withTimeout(room.connect(tok.url, tok.jwt, { autoSubscribe: true }), 15000, "the call didn't connect within 15 seconds — try again");
    if (stale(gen)) return fail("superseded");
    // 9. moderation state at join
    const block = hooks.micPublishBlocked(roomId);
    setSess(s);
    // 12.1.13 (reconnect-wedge): the link watch. Once a second the room's REAL connection state into callHealth (the
    // desktop's watchdog, same rule): reconnecting 60 s without a break, or disconnected with no terminal drop 3 s
    // later = the call is over; it then ends the way a lost connection does (auto-rejoin, or "Call ended — connection
    // lost" + Rejoin), and the teardown stops every capture.
    {
      s.timers.push(
        setInterval(() => {
          if (sess() !== s || s.closing || s.link.isDone()) return;
          const l = linkOf(String(s.room.state));
          if (!l) return;
          const why = s.link.observe(performance.now(), l);
          if (why) {
            log.warn(`the call is no longer connected (${why}): ending it so it can be rejoined`);
            void onTerminalDrop(s, undefined);
          }
        }, 1000),
      );
    }
    // tracks already published were subscribed DURING connect, while sess() was still null, so their tiles got no
    // track (a tile kept from an earlier call, or one mounted meanwhile, showed a <video> without a picture until a
    // remount): give every attached tile its track now
    for (const tileId of [...attached.keys()]) reattach(tileId);
    rebuildTiles();
    if (block.muted) {
      s.micWanted = false;
      patch({ serverMuted: true, serverMutedBy: block.by });
    } else if (captureBarred()) {
      s.micWanted = false; // watching: no capture, no mic-heal (watchTalk turns it on)
      log.info("watching — joined without a microphone");
      // PAD-PHONE Step B: a Mic / Camera episode captures its ONE source (its own path, tied to the episode's epoch)
      const pm = getCall().padMode;
      if ((pm === "mic" || pm === "camera") && padWant && padWant.room === s.roomId) void padMediaStart(s, pm, padWant.epoch);
    } else {
      // (PAD-PHONE Step B, client review r2 #2) the muted barrier BEFORE the mic is first published: the initial roster is
      // known now (connect resolved); my own phone already transmitting -> this mic starts muted
      autoTakeover(s, true);
      try {
        // joinCall seeded micMuted with the restore / PTT state and forceMicMuted keeps it current, so
        // the store is the latest intent; publishMic applies it once the capture is published.
        await micOp(() => publishMic(s), s);
      } catch (e) {
        throw new Error(`mic: ${errText(e)}`);
      }
    }
    if (stale(gen) || !live(s)) return fail("superseded");
    // Mute pressed while the mic was being acquired/published: the store holds the latest intent.
    const finalMuted = getCall().micMuted || (getCall().pushToTalk && !getCall().pttSpeaking);
    if (finalMuted !== getCall().micMuted) patch({ micMuted: finalMuted });
    await reconcileMic(s);
    // Astra finding 9: a leave / switch during that await must not be overwritten by "In call".
    if (stale(gen) || !live(s)) return fail("superseded");
    prov = null; // committed: from here on the session is closed by leave/drop
    // 11. live
    s.connectedAt = Date.now();
    healthySince = Date.now();
    joinTarget = null;
    patch({
      connecting: false,
      inCall: true,
      micMuted: finalMuted,
      callFailed: false,
      reconnecting: false,
      failReason: "",
      localAfk: false,
      speakers: { me: myIdentity, active: [] },
      // the recorder may already be in the SFU (it stays while anyone is in the call): livekit
      // emits no ParticipantConnected for participants present at join → REC cue / Clip were
      // missing for everyone who joined after it (media fix round)
      recActive: [...room.remoteParticipants.values()].some((x) => isRecorder(x.identity)),
    });
    setStatus("In call");
    // D09.5 (2026-11-13): I started it in a room with members on other servers: they will meet "Join a call hosted
    // elsewhere?" — tell me (callannounce.ts startNote)
    {
      const room = peekClient()?.getRoom(s.roomId);
      const alone = ![...s.room.remoteParticipants.values()].some((x) => !isRecorder(x.identity));
      const note = room ? startNote(s.me, room.getJoinedMembers().map((m) => m.userId), alone) : "";
      if (note) setStatus(note);
    }
    // after an auto-rejoin of a call that was sharing, the notice with Share again comes last, so it is the one shown
    if (shareNoticeGen === gen) {
      shareNoticeGen = 0;
      setStatus(SHARE_REJOINED_STATUS); // D02.2: the notice with "Share again" (one click and it is back)
    }
    startLoops(s);
    // Re-send our key to the people already in the call once we are connected too (the pre-connect
    // announce can reach a peer before our membership has synced there; its intake holds it ≤ 30 s,
    // this ladder makes sure a copy arrives after the membership is visible).
    if (s.room.remoteParticipants.size > 0) announceLadder(s, "the members already in the call");
    rebuildTiles();
    for (const h of hooks.onConnected) h(s);
    // watching publishes nothing: no join sound either (assembly-042 review)
    if (!getCall().watching) hooks.joinSound(s);
    audio.reapply();
    for (let i = 1; i <= 4; i++) s.timers.push(setTimeout(() => audio.reapply(), 1500 * i));
    void refreshOutputs();
    ensureLevelLoop();
    log.info(`in call ${roomId} as ${myIdentity} (key #${keyIndex})`);
  } catch (e) {
    await fail(e);
  }
}

function claimsRoomOtherThan(gen: number, roomId: string): boolean {
  return gen !== joinGen && (joinTarget === roomId || pendingSwitch === roomId);
}

function backgroundMembership(roomId: string, gen: number, content: () => Record<string, unknown>) {
  const t = setInterval(async () => {
    const st = getCall();
    if (stale(gen) || activeCallRoom !== roomId || (!st.inCall && !st.connecting)) {
      clearInterval(t);
      return;
    }
    try {
      // (a publish that lands after this call ended tombstones itself inside putMembership)
      const ok = await putMembership(roomId, content(), gen);
      clearInterval(t);
      if (ok) log.info("membership landed (background retry)");
    } catch (e) {
      log.warn(`membership background retry: ${errText(e)}`);
      const now = getCall();
      if (stale(gen) || activeCallRoom !== roomId || (!now.inCall && !now.connecting)) {
        clearInterval(t); // the call this retry belonged to is over — no error for it
        return;
      }
      if (isForbidden(e)) {
        clearInterval(t);
        setError(`Others can't see or hear you — ${MEMBERSHIP_FORBIDDEN}`);
      }
    }
  }, 15000);
}

async function clearStaleAway(roomId: string, me: string) {
  const cur = getState<{ away?: boolean }>(roomId, AFK_TYPE, me);
  if (cur?.away === true) {
    try {
      await ensureWritable(roomId, [AFK_TYPE]);
      await sendState(roomId, AFK_TYPE, me, { away: false, ts: Date.now() });
    } catch (e) {
      log.debug(`clear stale away: ${errText(e)}`);
    }
  }
}

// ---- loops ----------------------------------------------------------------------------------------------------------

function startLoops(s: Sess) {
  // 60 s steady key re-announce
  s.timers.push(
    setInterval(() => {
      if (sess() !== s) return;
      announceOwn(s, "steady");
    }, 60000),
  );
  // M2: the rotate-on-leave planner — 1 s ticks while a departure or a pending key exists, else every 5 s
  let tick = 0;
  s.timers.push(
    setInterval(() => {
      if (sess() !== s) return;
      tick++;
      // the switch away from a leaver's key never waits for a recipient read or a send (Astra final pass, P1)
      if (s.planner.tick(Date.now()).length || s.sendingIndex !== s.planner.inUse) void syncSender(s);
      if ((s.rotation && s.planner.departing) || s.planner.pending !== null || tick % 5 === 0) planStep(s);
    }, 1000),
  );
  watchCallRoom(s);
  s.cleanups.push(() => {
    if (s.planWake) clearTimeout(s.planWake);
    s.planWake = null;
  });
  planStep(s);
  // 30 min membership refresh (same created_ts), then re-announce
  s.timers.push(setInterval(() => void refreshMembership(s), 30 * 60 * 1000));
  // mic health
  s.timers.push(setInterval(() => void micHealthTick(s), 2000));
}

/** The 30-min refresh (rtc.rs:323-335): same `created_ts`, `expires` grows; re-announce the key after. */
async function refreshMembership(s: Sess): Promise<boolean> {
  if (sess() !== s) return false;
  try {
    if (!(await putMembership(s.roomId, membershipContent({ roomId: s.roomId, userId: s.me, deviceId: s.deviceId, createdTs: s.createdTs, focus: s.focus, refresh: true }), s.gen))) return false;
    log.info("membership refreshed");
    announceOwn(s, "refresh");
    return true;
  } catch (e) {
    log.warn(`membership refresh: ${errText(e)}`);
    return false;
  }
}

/** Re-publish the membership now (same created_ts) — "Never record me" flipped mid-call. */
export async function republishMembership(): Promise<void> {
  const s = sess();
  if (!s) return;
  try {
    await putMembership(s.roomId, membershipContent({ roomId: s.roomId, userId: s.me, deviceId: s.deviceId, createdTs: s.createdTs, focus: s.focus, refresh: true }), s.gen);
  } catch (e) {
    log.warn(`membership re-publish: ${errText(e)}`);
  }
}

function announceLadder(s: Sess, who: string) {
  for (const d of [0, 3, 10, 30, 60, 120]) {
    s.timers.push(
      setTimeout(() => {
        if (sess() !== s) return;
        announceOwn(s, `ladder ${d}s for ${who}`);
      }, d * 1000),
    );
  }
}

// ---- M2: rotate on leave (DESIGN §3) -----------------------------------------------------------------------------

/** Kill switch (the own well-known's features.call_key_rotation === false): the planner tracks, nothing is minted. */
const NO_ROTATION = { debounceMs: Number.POSITIVE_INFINITY, useDelayMs: 3000, ring: 255 };

/** What every ladder / steady / refresh / resume announce sends: the key in use, then the pending one. */
function ownKeys(s: Sess): OwnKey[] {
  const out: OwnKey[] = [];
  for (const index of s.planner.announceKeys()) {
    const key = s.keyRing.get(index);
    if (key) out.push({ index, key });
  }
  return out;
}

/** DEV builds only (gate G3): our own key ring + planner state. */
export function ownKeysForTest(): { inUse: number; pending: number | null; keys: Array<{ index: number; key: string }> } | null {
  if (!import.meta.env.DEV) return null; // assembly-037 W5: the body is dead code in a production bundle
  const s = sess();
  if (!s) return null;
  return { inUse: s.planner.inUse, pending: s.planner.pending, keys: ownKeys(s).map((k) => ({ index: k.index, key: b64encode(k.key) })) };
}

/** These keys are still the ones we announce (an announce started before a rotation must not deliver an old index
 *  late — at a receiver's cap of 8 it could evict one still in use). */
function keysCurrent(s: Sess, keys: readonly OwnKey[]): boolean {
  const now = s.planner.announceKeys();
  return keys.every((k) => now.includes(k.index));
}

function announceOpts(s: Sess, only?: readonly string[]) {
  return { sfuGone: () => s.sfuGone, only: only ? new Set(only) : undefined, onSend: (ids: string[], idx: number[]) => s.planner.noteHolders(ids, idx) };
}

/** Ladder / steady / refresh / resume: [current, pending] to recipient rule v2; every receiver becomes a holder. */
function announceOwn(s: Sess, why: string, only?: readonly string[]): Promise<AnnounceResult> {
  const keys = ownKeys(s);
  return announceKeys(s.roomId, keys, why, () => live(s) && keysCurrent(s, keys), announceOpts(s, only)).catch(() => ({ sent: [], failed: [] }));
}

/** Before a planner send starts: these recipients owe-us a delivery of `index` until a send of it (or newer) succeeds
 *  — so a send still running at the switch, or one that threw, is retried by the ladder (Astra final pass, P2). */
function markOutstanding(s: Sess, ids: Iterable<string>, index: number): void {
  for (const id of ids) {
    const cur = s.resend.get(id);
    if (cur === undefined || newerIndex(index, cur)) s.resend.set(id, index);
  }
}

/** Is index `a` the same as or newer than `b` (indices wrap at 255; at most two are ever live)? */
function newerIndex(a: number, b: number): boolean {
  return ((a - b + 255) % 255) < 128;
}

/** A planner send finished: a delivery of `index` clears only obligations for that index or older (a late success of
 *  an old key never clears a newer one); failures stay outstanding. */
function noteFailed(s: Sess, r: AnnounceResult, index: number): void {
  for (const id of r.failed) markOutstanding(s, [id], index);
  for (const id of r.sent) {
    const owed = s.resend.get(id);
    if (owed !== undefined && newerIndex(index, owed)) s.resend.delete(id);
  }
}

/** After a switch: the recipients whose send failed get the keys again at +2 / +5 / +10 s (callrules.resendPlan) —
 *  not 60 s later with the steady copy. The switch itself never waits for them. */
function scheduleResends(s: Sess): void {
  // the rungs are armed even when nothing failed yet: a send still running past its bounded wait may fail later; each
  // rung sends to whoever is on the list when it fires (callrules.resendPlan describes the same ladder)
  for (const d of RESEND_AFTER_USE_MS) {
    s.timers.push(
      setTimeout(() => {
        if (!live(s) || !s.resend.size) return;
        const to = resendPlan(s.resend.keys(), 0)[0]?.to ?? [];
        const top = Math.max(...s.planner.announceKeys());
        void announceOwn(s, `resend +${d / 1000}s after the switch to ${to.length} device(s)`, to).then((r) => noteFailed(s, r, top));
      }, d),
    );
  }
}

/** A planner announce / mint is awaited before the next step, but only up to just under the use delay: the switch must
 *  never come later than DESIGN's ~6 s because a send is slow (the send itself carries on in the background, and stops
 *  by itself once a newer rotation supersedes its key). */
const PLAN_SEND_BOUND_MS = 2_500;

/** Step the planner with recipient rule v2 now (one evaluation at a time; a trigger during one runs another after). */
function planStep(s: Sess): void {
  if (s.planBusy) {
    s.planAgain = true;
    return;
  }
  s.planBusy = true;
  void (async () => {
    try {
      do {
        s.planAgain = false;
        if (!live(s)) return;
        await syncSender(s);
        // bounded (assembly-037 W2): a local crypto-store read that hangs would keep planBusy set, so no departure is
        // evaluated and no key minted while it hangs. A read past the bound skips this round (the catch below; the 1 s
        // tick and the next trigger step again) — never an empty set, which would read as everyone gone.
        const R = await withTimeout(currentRecipients(s.roomId, s.sfuGone), 1500, "recipients read timed out");
        if (!live(s)) return;
        // an obligation ends when its key is superseded (a newer mint owes its own set) — never because a device is
        // briefly missing from R (a transient read failure must not erase it)
        const live2 = s.planner.announceKeys();
        for (const [id, idx] of [...s.resend]) if (!live2.includes(idx)) s.resend.delete(id);
        const acts = s.planner.step(Date.now(), R);
        // W1: this step's new key exists before anything below awaits (the tick may switch to it meanwhile)
        for (const idx of mintAtStep(acts, s.keyRing, mintKey)) persistMintIndex(idx);
        armPlanWake(s); // a mint's use time: armed now, not after the sends below
        for (const a of acts) {
          if (!live(s)) return;
          await planAct(s, a);
        }
        await syncSender(s);
      } while (s.planAgain && live(s));
    } catch (e) {
      log.warn(`[key-rotate] ${errText(e)}`);
    } finally {
      s.planBusy = false;
      armPlanWake(s);
    }
  })();
}

/** Wake at the planner's next due time — a departure's debounce end (→ step: mint) or a pending key's use time (→ tick:
 *  switch) — instead of up to a second later on the 1 s tick, which stays as the fallback (sec-night, 12.1.x: the web
 *  sender went silent ~1 s later than the desktop after a leave; the desktop's driver sleeps to the same times). */
function armPlanWake(s: Sess): void {
  if (s.planWake) clearTimeout(s.planWake);
  s.planWake = null;
  if (!live(s)) return;
  const due = [s.planner.useAt, s.planner.mintAt].filter((x): x is number => x !== null);
  if (!due.length) return;
  const at = Math.min(...due);
  // an overdue time gets one immediate wake; still overdue at the next look (a step that failed before stepping) →
  // back to the tick's cadence, never a tight loop
  const wait = at > Date.now() ? at - Date.now() : s.planWakeAt === at ? 1000 : 0;
  s.planWakeAt = at;
  s.planWake = setTimeout(() => {
    s.planWake = null;
    if (sess() !== s) return;
    if (s.planner.tick(Date.now()).length || s.sendingIndex !== s.planner.inUse) void syncSender(s);
    planStep(s);
  }, wait + 5);
}

/** Our sender encrypts with the planner's key in use (a failed switch is retried at every step, never dropped). */
async function syncSender(s: Sess): Promise<void> {
  if (s.switching) return s.switching;
  s.switching = syncSenderOnce(s).finally(() => (s.switching = null));
  return s.switching;
}

async function syncSenderOnce(s: Sess): Promise<void> {
  const want = s.planner.inUse;
  if (s.sendingIndex === want || !live(s)) return;
  let key = s.keyRing.get(want);
  if (!key) {
    // the mint of this index never completed (an exception after the planner moved on): never stay on the leaver's
    // key — make it now and hand it to the current recipients first (Astra final pass, P1)
    key = mintKey();
    s.keyRing.set(want, key);
    log.warn(`[key-rotate] key #${want} was never minted — minting it now`);
    const k = [{ index: want, key }];
    // bounded: the recovery must not hold the switch behind a slow read (an empty R still switches; the ladder resends)
    const R = await withTimeout(currentRecipients(s.roomId, s.sfuGone), 1500, "recipients").catch(() => [] as string[]);
    markOutstanding(s, R, want);
    const send = announceKeys(s.roomId, k, "rotate (recovery)", () => live(s) && keysCurrent(s, k), announceOpts(s, R));
    void send.then((r) => noteFailed(s, r, want)).catch(() => undefined);
    await withTimeout(send, PLAN_SEND_BOUND_MS, "rotate").catch(() => undefined);
    if (!live(s) || s.planner.inUse !== want) return;
  }
  try {
    // only now: livekit-client switches our sender the moment our own identity's key is set (DESIGN §3.5)
    s.provider.ownIndex = want;
    await s.provider.setRawKey(s.myIdentity, want, key);
    s.sendingIndex = want;
    log.info(`[key-rotate] use #${want}`);
    scheduleResends(s);
  } catch (e) {
    s.provider.ownIndex = s.sendingIndex;
    log.warn(`[key-rotate] switching to #${want} failed (retrying at the next step): ${errText(e)}`);
  }
  pruneKeys(s);
}

/** Keep the key our sender uses and the ones the planner announces; drop the rest. */
function pruneKeys(s: Sess): void {
  const keep = new Set([s.sendingIndex, ...s.planner.announceKeys()]);
  for (const i of [...s.keyRing.keys()]) if (!keep.has(i)) s.keyRing.delete(i);
}

/** Persist a minted index in the device's counter (DESIGN §3.4); the planner's index is the one used. */
function persistMintIndex(index: number): void {
  let persisted = index;
  try {
    persisted = advanceKeyIndex();
  } catch (e) {
    log.warn(`[key-rotate] persisting the key index: ${errText(e)}`);
  }
  if (persisted !== index) log.warn(`[key-rotate] the persisted key index moved to #${persisted}, the planner minted #${index} — using the planner's`);
}

async function planAct(s: Sess, a: PlanAction): Promise<void> {
  if (keysReceiveOnly()) return; // watching: no key minted, announced or switched to (WATCH-LEASE/DESIGN.md §1.7)
  if ("announce" in a) {
    const keys = a.announce.keys.flatMap((index) => (s.keyRing.has(index) ? [{ index, key: s.keyRing.get(index)! }] : []));
    const why = `newcomer${a.announce.to.length > 1 ? "s" : ""}`;
    const top = a.announce.keys[a.announce.keys.length - 1];
    markOutstanding(s, a.announce.to, top);
    const send = announceKeys(s.roomId, keys, why, () => live(s) && keysCurrent(s, keys), announceOpts(s, a.announce.to));
    void send.then((r) => noteFailed(s, r, top)).catch(() => undefined);
    await withTimeout(send, PLAN_SEND_BOUND_MS, "announce").catch(() => undefined);
  } else if ("mint" in a) {
    // the key was made at step time (planStep → mintAtStep); never replace it here: the sender may already use it
    let key = s.keyRing.get(a.mint.index);
    if (!key) {
      key = mintKey();
      s.keyRing.set(a.mint.index, key);
    }
    log.info(`[key-rotate] mint #${a.mint.index} → ${a.mint.to.length} device(s)`);
    const keys = [{ index: a.mint.index, key }];
    if (a.mint.to.length) {
      markOutstanding(s, a.mint.to, a.mint.index);
      const send = announceKeys(s.roomId, keys, "rotate", () => live(s) && keysCurrent(s, keys), announceOpts(s, a.mint.to));
      void send.then((r) => noteFailed(s, r, a.mint.index)).catch(() => undefined);
      await withTimeout(send, PLAN_SEND_BOUND_MS, "rotate").catch(() => undefined);
    }
  } else {
    await syncSender(s); // `use`: the planner moved on — switch our sender (retried at the next step if it fails)
  }
}

/** `@u:s:DEV` → `@u:s:DEV` when it splits into an mxid + device (hashed MSC4143 identities are ignored), else "". */
function sfuMemberId(identity: string): string {
  const u = mxidOf(identity);
  const d = deviceOf(identity);
  return u.startsWith("@") && d ? `${u}:${d}` : "";
}

/** DESIGN §3.1: a device that left the call server (while ours is connected) holds no right to new keys this session. */
function noteSfuLeave(s: Sess, identity: string): void {
  const id = sfuMemberId(identity);
  if (!id || s.room.state !== ConnectionState.Connected) return;
  const u = mxidOf(identity);
  const d = deviceOf(identity);
  const ses = liveSessions(s.roomId).find((x) => x.sender === u && x.deviceId === d);
  if (ses) s.sfuGone.set(id, ses.createdTs);
}

/** Call-room membership / room-member changes and device-list updates step the planner (DESIGN §3.2). */
function watchCallRoom(s: Sess): void {
  const c = peekClient();
  if (!c) return;
  // review r1: only people IN the call rebuild the tiles (loading a big room's members emits one event per member), and a
  // burst of them is one rebuild after the SDK applied it
  const inCall = (uid: string | undefined) =>
    !!uid && (uid === c.getUserId() || [...s.room.remoteParticipants.values()].some((p) => mxidOf(p.identity) === uid));
  let rebuildQueued = false;
  const queueRebuild = () => {
    if (rebuildQueued) return;
    rebuildQueued = true;
    window.setTimeout(() => {
      rebuildQueued = false;
      if (sess() === s) rebuildTiles();
    }, 0);
  };
  const onState = (ev: MatrixEvent) => {
    if (sess() !== s || ev.getRoomId() !== s.roomId) return;
    const t = ev.getType();
    if (t === MEMBER_TYPE || t === "m.room.member") planStep(s);
    // MEMBER_TYPE: a companion's main came or went (fold / unfold). m.room.member (tile-avatars): someone's picture or
    // name changed (a global profile change arrives as a new member event in every room) → the tiles follow at once
    if (t === MEMBER_TYPE || (t === "m.room.member" && inCall(ev.getStateKey()))) queueRebuild();
  };
  // lazily loaded members arriving (RoomState "members" / a new member object, no "events" emit): the tiles of people
  // whose member event wasn't known yet get their real picture and name
  const onMembers = (_e: MatrixEvent, st: { roomId?: string }, m?: { userId?: string }) => {
    if (sess() === s && st?.roomId === s.roomId && inCall(m?.userId)) queueRebuild();
  };
  const onMemberName = (ev: MatrixEvent, m?: { userId?: string }) => {
    if (sess() === s && ev.getRoomId() === s.roomId && inCall(m?.userId ?? ev.getStateKey())) queueRebuild();
  };
  const onDevices = () => sess() === s && planStep(s);
  c.on(RoomStateEvent.Events, onState);
  c.on(RoomStateEvent.Members, onMembers);
  c.on(RoomStateEvent.NewMember, onMembers);
  c.on(RoomMemberEvent.Name, onMemberName);
  c.on(CryptoEvent.DevicesUpdated, onDevices);
  let loadTimer = 0;
  s.cleanups.push(() => {
    c.off(RoomStateEvent.Events, onState);
    c.off(RoomStateEvent.Members, onMembers);
    c.off(RoomStateEvent.NewMember, onMembers);
    c.off(RoomMemberEvent.Name, onMemberName);
    c.off(CryptoEvent.DevicesUpdated, onDevices);
    window.clearTimeout(loadTimer);
  });
  // the call's people may not all be loaded (lazy members): load them so no tile keeps initials for good; a failed load
  // is tried again after the persona delay while the call lasts (review r1: it was swallowed)
  const loadMembers = (attempt: number) => {
    const room = c.getRoom(s.roomId);
    if (!room?.loadMembersIfNeeded || sess() !== s) return;
    room.loadMembersIfNeeded().then(queueRebuild, () => {
      if (sess() !== s) return;
      loadTimer = window.setTimeout(() => loadMembers(attempt + 1), retryDelaySeconds("transient", attempt) * 1000);
    });
  };
  loadMembers(1);
}

// ---- M1: the call host sheet (DESIGN §2.4) --------------------------------------------------------------------------

/** Join generation whose call-host sheet is open (the join deadline waits for it). */
let askingHostFor = -1;
/** "Join" answers: room → the foreign service the user last said Join to. Auto-rejoin and resume reuse it while the
 *  call still runs there; any other service asks again (and replaces it); a leave clears them. */
const joinedOnce = new Map<string, string>();

/** own / trusted → approved; refuse → CallRefused (nothing is requested); ask → the sheet (a remembered Join, or the
 *  user's answer). null = the user chose Cancel. */
async function approveJoin(roomId: string, first: FocusDecision, gen: number, me: string) {
  let d = first;
  // the call may move while the sheet is open: decide again after every answer, ask again for a different service
  for (let round = 0; round < 3; round++) {
    const r = await approveOnce(roomId, d, gen, me);
    if (r === null || stale(gen)) return null;
    const again = await decideFocus(roomId);
    if (stale(gen)) return null;
    if (again.decision === d.decision && again.serviceUrl === r.serviceUrl && again.alias === r.alias) return r;
    if (again.decision === "own" || again.decision === "trusted" || (again.decision === "ask" && joinedOnce.get(roomId) === again.serviceUrl)) return approveOnce(roomId, again, gen, me);
    log.info(`join ${roomId}: the call moved to ${again.serviceUrl ?? again.reason} while deciding — deciding again`);
    d = again;
  }
  throw new CallRefused("This call keeps changing its host, so Tin Hat won't join it.");
}

async function approveOnce(roomId: string, d: FocusDecision, gen: number, me: string) {
  if (d.decision === "refuse") {
    log.warn(`join ${roomId}: refused the call's service (${d.reason}; oldest membership by ${d.advertiser ?? "?"})`);
    throw new CallRefused(REFUSE_TEXT[d.reason ?? "bad-url"]);
  }
  if (d.decision !== "ask") {
    joinedOnce.delete(roomId); // the call left the foreign service: coming back to it asks again
    return approveFocus(d);
  }
  if (d.serviceUrl && joinedOnce.get(roomId) === d.serviceUrl) return approveFocus(d, true);
  askingHostFor = gen;
  let answer: Awaited<ReturnType<typeof askCallHost>>;
  try {
    answer = await askCallHost({
      roomId,
      host: d.host ?? "",
      serviceUrl: d.serviceUrl ?? "",
      me,
      advertiser: d.advertiser ?? "",
      advertiserName: d.advertiser ? displayName(roomId, d.advertiser) : "",
    });
  } finally {
    if (askingHostFor === gen) askingHostFor = -1;
  }
  if (stale(gen) || answer === "cancel") return null;
  if (answer === "always") void trustCallHost(d.host ?? "");
  if (d.serviceUrl) joinedOnce.set(roomId, d.serviceUrl);
  return approveFocus(d, true);
}

// ---- room events --------------------------------------------------------------------------------------------------------

const missingKeySince = new Map<string, number>();
export function missingKeyFor(identity: string): number {
  return missingKeySince.get(identity) ?? 0;
}

function wireRoom(s: Sess) {
  const room = s.room;
  room
    .on(RoomEvent.ParticipantConnected, (p) => {
      if (sess() !== s) return;
      const sid = sfuMemberId(p.identity);
      if (sid) s.sfuGone.delete(sid); // back at the call server
      planStep(s);
      announceLadder(s, p.identity);
      recheckPending(); // a key that arrived before this peer's membership synced
      if (isRecorder(p.identity)) {
        patch({ recActive: true });
        return;
      }
      rebuildTiles();
      // (PAD-PHONE Step B) the chimes are about PEOPLE — a Pad connection of someone already here never chimes
      const joinC = personChimes.join(p.identity, chimeAttrs(s, p), chimePresent(s, p.identity), Date.now());
      if (joinC && s.chimesArmedAt && Date.now() >= s.chimesArmedAt) chime("join");
      for (const h of hooks.onParticipantJoined) h(s, p);
    })
    .on(RoomEvent.ParticipantDisconnected, (p) => {
      if (sess() !== s) return;
      noteSfuLeave(s, p.identity); // (the recorder too: recording off rotates — DESIGN §3.9)
      planStep(s);
      if (isRecorder(p.identity)) {
        patch({ recActive: [...room.remoteParticipants.values()].some((x) => isRecorder(x.identity)) });
        return;
      }
      missingKeySince.delete(p.identity);
      dropKeyAlias(s.roomId, p.identity);
      rebuildTiles();
      if (personChimes.leave(p.identity, chimeAttrs(s, p), chimePresent(s, p.identity), Date.now())) chime("leave");
      else if (personChimes.pending.size) {
        // a Pad connection was its person's last one: the leave chimes only if nobody of theirs is back in 5 s
        const t = setTimeout(() => {
          if (sess() !== s) return;
          if (personChimes.tick(chimeAttrs(s, null), chimePresent(s, ""), Date.now()) > 0) chime("leave");
        }, PAD_LEAVE_GRACE_MS + 50);
        s.timers.push(t);
      }
      for (const h of hooks.onParticipantLeft) h(s, p);
    })
    .on(RoomEvent.TrackSubscribed, (track: RemoteTrack, pub: RemoteTrackPublication, p: RemoteParticipant) => {
      if (sess() !== s && s.gen !== joinGen) return;
      // The advertised "unencrypted" comes from the SFU (trackInfo); the patched E2EE worker drops such a track's frames
      // instead of playing them (never-trust-NONE, with the desktop). Say so in the log.
      if (!pub.isEncrypted) log.warn(`[e2ee] ${p.identity} ${pub.source} ${pub.trackSid} is advertised as UNENCRYPTED: not played (Tin Hat plays only end-to-end encrypted media)`);
      if (track.kind === Track.Kind.Audio) subscribeAudio(track as RemoteAudioTrack, pub, p);
      else {
        reattach(`vid_${pub.trackSid}`);
        rebuildTiles();
      }
      log.info(`${track.kind} TrackSubscribed ${p.identity} ${pub.source} ${pub.trackSid}`);
    })
    .on(RoomEvent.TrackUnsubscribed, (track: RemoteTrack, pub: RemoteTrackPublication) => {
      if (track.kind === Track.Kind.Audio) {
        audio.removeRemote(pub.trackSid);
        forgetReceiver(track.receiver);
      }
      else {
        const el = attached.get(`vid_${pub.trackSid}`);
        if (el) track.detach(el);
        lastEnabled.delete(`vid_${pub.trackSid}`);
        hiddenPlayers.forget(`vid_${pub.trackSid}`);
      }
      if (sess() === s) rebuildTiles();
    })
    .on(RoomEvent.TrackMuted, () => sess() === s && rebuildTiles())
    // Pad on the phone, Step A: the server's attributes (tinhat.person / tinhat.pad) group and chip the tiles
    .on(RoomEvent.ParticipantAttributesChanged, () => sess() === s && rebuildTiles())
    .on(RoomEvent.TrackUnmuted, () => sess() === s && rebuildTiles())
    .on(RoomEvent.TrackPublished, () => sess() === s && rebuildTiles())
    .on(RoomEvent.TrackUnpublished, (pub: RemoteTrackPublication, p: RemoteParticipant) => {
      if (sess() !== s) return;
      rebuildTiles();
      // D02.7 (12.1.16): someone's share ended — say so (unless they left: the leave has its own cue)
      if (pub.source === Track.Source.ScreenShare && p) {
        const who = p.identity;
        window.setTimeout(() => {
          if (sess() !== s) return;
          const rp = s.room.remoteParticipants.get(who);
          const again = !!rp && [...rp.trackPublications.values()].some((x) => x.source === Track.Source.ScreenShare);
          const text = viewerShareEnded(displayName(s.roomId, who), !!rp, isRecorder(who), again);
          if (text) setStatus(text);
        }, SHARE_VIEWER_GRACE_MS);
      }
    })
    .on(RoomEvent.ActiveSpeakersChanged, (speakers: Participant[]) => {
      if (sess() !== s) return;
      patch({ speakers: { me: s.myIdentity, active: speakers.map((p) => p.identity).filter((i) => !isRecorder(i)) } });
    })
    .on(RoomEvent.DataReceived, (payload: Uint8Array, participant?: RemoteParticipant, _kind?: unknown, topic?: string) => {
      if (sess() !== s || !topic || !participant) return;
      let obj: unknown;
      // (the hooks get the text with any byte-order mark kept, as the desktop sees it; the object as before)
      const text = new TextDecoder("utf-8", { ignoreBOM: true }).decode(payload);
      try {
        obj = JSON.parse(text.charCodeAt(0) === 0xfeff ? text.slice(1) : text);
      } catch {
        return;
      }
      if (!obj || typeof obj !== "object" || Array.isArray(obj)) return;
      for (const h of hooks.onData) {
        try {
          h(s, topic, obj as Record<string, unknown>, participant.identity, text);
        } catch (e) {
          log.debug(`data ${topic} from ${participant.identity}: ${errText(e)}`);
        }
      }
    })
    .on(RoomEvent.Reconnecting, () => {
      if (sess() !== s || s.link.isDone()) return; // 12.1.13: already ended (the link watch / the terminal drop)
      patch({ reconnecting: true, speakers: { me: s.myIdentity, active: [] } });
    })
    .on(RoomEvent.Reconnected, () => {
      if (sess() !== s) return;
      if (s.link.isDone()) {
        log.info("reconnected after the call was ended — ignored"); // 12.1.13
        return;
      }
      s.link.observe(performance.now(), "connected"); // 12.1.13: a short reconnect between two polls resets the clock
      s.sfuGone.clear(); // our own reconnect: no false departures (DESIGN §3.7)
      planStep(s);
      patch({ reconnecting: false, callFailed: false });
      s.timers.push(
        setTimeout(() => {
          if (sess() !== s) return;
          const pub = room.localParticipant.getTrackPublication(Track.Source.Microphone);
          if (!pub?.track && s.micWanted && !getCall().serverMuted) void withTimeout(republishOrPublish(s), 6000, "mic check timed out").catch(() => undefined);
        }, 3000),
      );
    })
    .on(RoomEvent.Disconnected, (reason?: DisconnectReason) => {
      if (s.closing) return;
      if (sess() !== s) return;
      if (!s.link.terminal()) return; // 12.1.13: exactly one terminal drop per call (the link watch may have ended it)
      void onTerminalDrop(s, reason);
    })
    .on(RoomEvent.ParticipantPermissionsChanged, (_prev, participant) => {
      if (sess() !== s || participant !== room.localParticipant) return;
      for (const h of hooks.onPermissionChanged) h(s);
    })
    .on(RoomEvent.ParticipantEncryptionStatusChanged, () => undefined)
    .on(RoomEvent.EncryptionError, (err: Error, participant?: Participant) => {
      const id = participant?.identity;
      if (!id) return;
      if (!missingKeySince.has(id)) missingKeySince.set(id, Date.now());
      const since = missingKeySince.get(id)!;
      if (Date.now() - since > 10000 && !missingLogged.has(id)) {
        missingLogged.add(id);
        log.warn(`[e2ee] ${id} stuck without a working key for > 10 s: ${errText(err)}`);
      }
    })
    .on(RoomEvent.LocalTrackPublished, (pub: LocalTrackPublication) => {
      if (sess() === s && pub.source === Track.Source.ScreenShare) for (const h of hooks.onShareChanged) h(s);
    });
  const offKey = onPeerKey((identity) => {
    missingKeySince.delete(identity);
    missingLogged.delete(identity);
  });
  s.cleanups.push(offKey);
  s.chimesArmedAt = 0;
  personChimes.clear(); // (PAD-PHONE Step B) a new call: no held-back leave of the last one
  handoff.joined(Date.now()); // (review #5) the auto takeover is a joining rule; nothing of the last call carries over
  clearKeyAliases();
  s.timers.push(setTimeout(() => (s.chimesArmedAt = Date.now()), 2500));
}
const missingLogged = new Set<string>();

async function republishOrPublish(s: Sess) {
  await micOp(async () => {
    if (!live(s)) return;
    if (s.mic) {
      await s.room.localParticipant.publishTrack(s.mic, { source: Track.Source.Microphone, name: "mic", dtx: true, red: true });
      await reconcileMic(s);
    } else await publishMic(s);
  }, s);
}

/** PAD-PHONE Step B: the person-based call chimes (persontiles PersonChimes), one ledger per call session. */
export const personChimes = new PersonChimes(); // (exported for the lab gate: tools/pad-call-gate.mjs stepb)
/** Everyone in the call but `except`: my own connection (its real identity) + every remote one. */
function chimePresent(s: Sess, except: string): string[] {
  const own = s.room.localParticipant?.identity || s.myIdentity;
  return [own, ...s.room.remoteParticipants.keys()].filter((x) => x && x !== except);
}
/** Attributes by identity (the one that just left still carries its own). */
function chimeAttrs(s: Sess, gone: RemoteParticipant | null): (id: string) => Record<string, string> | undefined {
  return (id) => (gone && id === gone.identity ? gone.attributes : s.room.remoteParticipants.get(id)?.attributes);
}

function chime(kind: "join" | "leave") {
  chimeHook(kind);
}
let chimeHook: (kind: "join" | "leave") => void = () => undefined;
export function setChimeHook(f: (kind: "join" | "leave") => void): void {
  chimeHook = f;
}

// ---- teardown ---------------------------------------------------------------------------------------------------------------

async function closeSession(s: Sess, why: string): Promise<void> {
  s.closing = true;
  for (const c of s.cleanups.splice(0)) {
    try {
      c();
    } catch {
      /* ignore */
    }
  }
  for (const t of s.timers) {
    clearTimeout(t as ReturnType<typeof setTimeout>);
    clearInterval(t as ReturnType<typeof setInterval>);
  }
  s.timers = [];
  try {
    s.soundStop?.();
    s.musicStop?.();
  } catch {
    /* ignore */
  }
  for (const t of [s.mic, s.cam, s.screen, s.music, s.sound]) {
    try {
      t?.stop();
    } catch {
      /* ignore */
    }
  }
  s.screenAudio?.stop();
  micTapTok++;
  micTapClose?.();
  micTapClose = null;
  audio.clearRemotes();
  try {
    await withTimeout(s.room.disconnect(true), 12000, "disconnect timed out");
  } catch (e) {
    log.warn(`disconnect (${why}): ${errText(e)}`);
  }
  s.worker?.terminate();
  if (sess() === s) setSess(null);
  log.info(`session closed (${why})`);
  // GPU.md §2.10 / §2.7: nothing needs the call's audio thread or the level loop now (a meter keeps them)
  if (!sess() && !monitors.mic && !monitors.output) {
    audio.idleContext();
    ensureLevelLoop();
  }
}

function clearCallView() {
  detachAll();
  releaseAvatars();
  releaseProfileRetry();
  hiddenTiles.clear();
  tileSizes.clear();
  tileQuality.clear();
  watched.clear();
  lastEnabled = new Map();
  missingKeySince.clear();
  patch({
    tiles: [],
    recOnlyFlags: {},
    cameraOn: false,
    musicPlaying: false,
    soundPlaying: false,
    sharing: false,
    audioLevels: {},
    micLevel: 0,
    speakers: { me: "", active: [] },
    recActive: false,
    publishStats: [],
    hear: {},
  });
}

/** PAD-PHONE Step B: This phone · Stop — the phone's mode ends: its media stops first, the mic goes back, then it leaves. */
export function padStop(): void {
  const wasMic = getCall().padMode === "mic";
  padEpoch += 1;
  padWant = null;
  stopPadMedia("stopped");
  if (wasMic) for (const h of hooks.onPadMicReleased) h();
  patch({ padMode: "", padNote: "", padNeedsTap: false, padMicLive: false });
  leaveCall();
}

export function leaveCall(): void {
  // 4-9 (2026-11-14): leaving ends a push-to-talk hold (micMode.ts): a hold kept across the leave opened the next call's
  // mic at its join
  cancelPttTail();
  {
    const c = getCall();
    const h = leaveHold(c.pushToTalk, c.micMuted);
    patch({ pttSpeaking: h.speaking });
    if (h.muted && !c.micMuted) forceMicMuted(true);
  }
  // an explicit leave ends the episode: a recovery or a queued join of it never runs (12.1.7: also during a teardown)
  watchLedger.pressLeave();
  const st = getCall();
  if (st.hangingUp) {
    // Leave pressed while a teardown runs: cancel a join / switch queued behind it, and the recovery after a drop
    userHungUp = true;
    if (pendingSwitch || st.reconnecting) {
      pendingSwitch = null;
      patch({ reconnecting: false });
      setStatus("Left call");
    }
    return;
  }
  hangUp();
}

/** The hang-up itself (Leave, or a switch leaving the call up first — the switch's target waits in the ledger). */
function hangUp(): void {
  const st = getCall();
  if (st.hangingUp) return;
  if (!st.inCall && !st.connecting && !st.callFailed) {
    // Hang up during an auto-rejoin's 1.5 s wait (amber "Reconnecting…" banner): cancel it.
    if (st.reconnecting) {
      userHungUp = true;
      ++joinGen;
      patch({ reconnecting: false, callRoomId: "" });
      setStatus("Left call");
    }
    return;
  }
  ++joinGen;
  userHungUp = true;
  joinedOnce.clear(); // "Join" on the call-host sheet lasts until the user leaves the call
  dismissHostAsk();
  joinTarget = null; // the canceled join's claim (a switch's target lives in pendingSwitch)
  restoreMute = null;
  restoreShare = false;
  shareNoticeGen = 0;
  shareLostTo = null;
  rejoinAttempts = 0;
  healthySince = 0;
  const roomId = activeCallRoom ?? st.callRoomId;
  const s = sess();
  if (s) s.closing = true;
  patch({
    inCall: false,
    sharing: false,
    connecting: false,
    callFailed: false,
    failReason: "",
    hangingUp: true,
    deafened: false,
    watching: false,
    noCapture: false,
    gameChat: false,
    localAfk: false,
    callPerms: {},
    canModerateCall: false,
    serverMuted: false,
    serverMutedBy: "",
    reconnecting: false,
  });
  setStatus("Hanging up…");
  clearCallView();
  for (const h of hooks.onTeardown) h(roomId ?? "");
  void teardown(s, roomId, "hang up");
}

/** keepKeys: an auto-rejoin into the same room follows — keep the peers' keys for its replay (a peer that
 *  sees our rejoin as a reconnect of the same identity never re-sends its key; without this we heard
 *  nobody until their 60 s re-announce). */
async function teardown(s: Sess | null, roomId: string | null, why: string, keepKeys = false): Promise<void> {
  teardowns++;
  setKeySink(null);
  if (roomId) dropMembership(roomId); // nobody wants it now: in-flight publishes tombstone, retries skip
  let withdrawn = true;
  try {
    [, withdrawn] = await Promise.all([s ? closeSession(s, why) : Promise.resolve(), roomId ? withdrawMembership(roomId, 8000) : Promise.resolve(true)]);
  } finally {
    // The tombstone didn't land (rate-limited, a socket killed by an app switch, the 8 s bound came due
    // while the page was suspended): nothing else retries it, and peers keep a ghost of us (keyed, shown
    // in the call) for hours — the membership watch takes it from here (withdraws it while nobody wants it).
    if (roomId && !withdrawn) markMemberDirty(roomId, 5000);
    if (roomId && !keepKeys) clearKeysFor(roomId);
    if (activeCallRoom === roomId) activeCallRoom = null;
    teardowns = Math.max(0, teardowns - 1);
    if (teardowns === 0) {
      releaseCallLock();
      pendingSwitch = null;
      const d = watchLedger.teardownDone(); // the episode queued behind it (if still current)
      const target = d.kind === "join" ? d.room : null;
      const st = getCall();
      patch({ hangingUp: false, ...(st.callFailed || st.reconnecting ? {} : { callRoomId: target ?? "" }) });
      if (target) runDecision(d, "teardown done");
      else {
        // r2: no teardown left and no episode current: nothing of a watch call runs any more — the bar may open
        if (watchLedger.settled()) log.info("[watch-ledger] settled: no call, no episode — the capture bar is open again");
        if (why === "hang up") setStatus("Left call");
      }
    }
  }
}

const NON_RECOVERABLE = new Set<DisconnectReason | undefined>([
  DisconnectReason.CLIENT_INITIATED,
  DisconnectReason.DUPLICATE_IDENTITY,
  DisconnectReason.PARTICIPANT_REMOVED,
  DisconnectReason.ROOM_DELETED,
  DisconnectReason.ROOM_CLOSED,
  DisconnectReason.USER_REJECTED,
  DisconnectReason.USER_UNAVAILABLE,
]);

/** 12.1.13 (reconnect-wedge): a publish bounded by callHealth's PUBLISH_TIMEOUT_MS (the desktop's publish_bounded). One
 *  that can't finish means the call isn't connected: the call ends visibly, and the caller gets NOT_CONNECTED_ERR
 *  (the share path shows "Share failed: the call isn't connected"). */
async function boundedPublish<T>(s: Sess, p: Promise<T>, what: string): Promise<T> {
  try {
    return await withTimeout(p, PUBLISH_TIMEOUT_MS, NOT_CONNECTED_ERR);
  } catch (e) {
    // a publish the SDK itself gave up on while the link is down: the same words (the link watch ends the call)
    if (errText(e) !== NOT_CONNECTED_ERR && linkOf(String(s.room.state)) !== "connected") {
      log.warn(`the ${what} publish failed while the call isn't connected: ${errText(e)}`);
      throw new Error(NOT_CONNECTED_ERR);
    }
    if (errText(e) === NOT_CONNECTED_ERR && sess() === s && !s.closing && s.link.publishTimedOut()) {
      log.warn(`the ${what} publish did not finish in ${PUBLISH_TIMEOUT_MS / 1000} s: the call isn't connected — ending it`);
      void onTerminalDrop(s, undefined);
    }
    throw e;
  }
}

async function onTerminalDrop(s: Sess, reason?: DisconnectReason, force = false): Promise<void> {
  const roomId = s.roomId;
  const recoverable = !NON_RECOVERABLE.has(reason);
  const healthy = healthySince > 0 && Date.now() - healthySince >= 45000;
  if (healthy || force) rejoinAttempts = 0;
  // force: back from the background with a dead SFU session — the user was in this call, take them back. P14 (rejoinRule):
  // a young call heals too once its join had completed (healthySince is set only when the join reached live).
  const auto = force ? !userHungUp && rejoinAttempts < MAX_AUTO_REJOINS : autoRejoin(recoverable, userHungUp, healthy, healthySince > 0, rejoinAttempts);
  // the ticket a recovery must present: the episode that dropped (null: no recovery — none, or it is being left)
  const ticket = watchLedger.dropped(roomId, auto);
  let removedBy = "";
  if (reason === DisconnectReason.PARTICIPANT_REMOVED) {
    for (const h of hooks.onRemoved) removedBy = h(s) || removedBy;
    removedBy = removedBy || "A moderator";
  }
  const preMute = getCall().micMuted;
  const preShare = getCall().sharing || shareLostTo === s; // 5-6: or a re-publish that lost this call
  shareLostTo = null;
  log.warn(`terminal disconnect (reason ${reason ?? "?"}) — ${auto ? "auto-rejoin" : "call ended"}`);
  ++joinGen;
  lastDropRoom = roomId;
  healthySince = 0;
  clearCallView();
  patch({
    callFailed: !auto,
    reconnecting: auto,
    inCall: false,
    connecting: false,
    hangingUp: true,
    removedBy,
    failReason: "",
    callPerms: {},
    canModerateCall: false,
    serverMuted: false,
    serverMutedBy: "",
    deafened: false,
    gameChat: false,
  });
  setStatus(removedBy ? `${removedBy} disconnected you from the call` : auto ? "Connection lost — reconnecting…" : "Call ended (connection lost)");
  for (const h of hooks.onTeardown) h(roomId);
  await teardown(s, roomId, "drop", auto);
  if (auto) {
    rejoinAttempts++;
    const myGen = joinGen;
    await sleep(force ? 300 : 1500);
    const st = getCall();
    const d = !userHungUp && joinGen === myGen && !st.inCall && !st.connecting && !st.hangingUp ? watchLedger.recover(ticket) : null;
    if (d && d.kind === "join" && d.room === roomId) {
      restoreMute = preMute;
      restoreShare = preShare;
      patch({ reconnecting: false });
      beginJoin(d.id, d.room);
    } else {
      log.info(`[watch-ledger] recovery of ${roomId}: ${d ? `${d.kind}${"why" in d ? ` (${d.why})` : ""}` : "not attempted (left, or another join runs)"}`);
      patch({ reconnecting: false });
      if (!claimsRoom(roomId)) clearKeysFor(roomId); // no rejoin after all: don't keep its keys
    }
  }
}

export function switchCall(roomId: string): void {
  if (joinNatively(roomId)) return; // a Tin Hat app with "calls": the app joins or switches (features/native)
  // a switch is a press too: the room it joins is joined normally (assembly-042); only the call actually up or joining
  // in that room stays as it is (12.1.7: a kicked / ended watch of the same room is a normal join, R18)
  const st = getCall();
  if (roomId && st.callRoomId !== roomId) primeAudioInGesture();
  const d = watchLedger.pressSwitch(roomId, callPhase(), st.callRoomId);
  if (d.kind === "join" && st.callFailed) patch({ callFailed: false });
  runDecision(d, "switch");
}

/** Rejoin / Try again from the failure banner: the DROPPED call's room (native bug fix, D6). */
export function rejoin(): void {
  const room = lastDropRoom || getCall().callRoomId;
  const st = getCall();
  if (st.hangingUp || !room) return;
  patch({ callFailed: false });
  runDecision(watchLedger.pressJoin(room, callPhase()), "try again"); // a press: a normal join
}

/** Dismiss the failure banner without rejoining. */
export function dismissFailure(): void {
  const st = getCall();
  if (st.inCall || st.connecting || st.hangingUp) return;
  patch({ callFailed: false, failReason: "", removedBy: "", callRoomId: "" });
}

// ---- deafen ---------------------------------------------------------------------------------------------------------

export function applyDeafen(on: boolean): void {
  patch({ deafened: on });
  audio.reapply();
}

// ---- tab close ------------------------------------------------------------------------------------------------------

let leftToBfcache = false;

export function installPageLifecycle(): void {
  window.addEventListener("pagehide", (e) => {
    const roomId = activeCallRoom;
    const s = sess();
    if (!roomId && !s && !getCall().connecting) return;
    if (s) {
      s.closing = true;
      void s.room.disconnect(true).catch(() => undefined);
    }
    if (roomId) withdrawKeepalive(roomId);
    // Kept in the back/forward cache: the page may come back with this call's state still on screen.
    if ((e as PageTransitionEvent).persisted) leftToBfcache = true;
  });
  window.addEventListener("pageshow", (e) => {
    if (!(e as PageTransitionEvent).persisted || !leftToBfcache) return;
    leftToBfcache = false;
    endCallLeftBehind();
  });
  document.addEventListener("visibilitychange", () => reconcileVideo());
  // GPU.md §2.11: the unfocused / hidden video policy, the previews and the level loop follow the window state —
  // and restore the moment the window is focused again (and when the Settings switch flips)
  onWinState(() => {
    reconcileVideo();
    applyLocalPreviews();
    ensureLevelLoop();
  });
  onPrefChange(UNFOCUSED_SAVER_PREF, () => {
    reconcileVideo();
    applyLocalPreviews();
  });
  // PiP opening / closing changes what a hidden tab must keep flowing (inVisiblePopout()).
  document.addEventListener("enterpictureinpicture", () => reconcileVideo(), true);
  document.addEventListener("leavepictureinpicture", () => reconcileVideo(), true);
  const dpip = (window as unknown as { documentPictureInPicture?: EventTarget }).documentPictureInPicture;
  dpip?.addEventListener("enter", (e) => {
    reconcileVideo();
    (e as Event & { window?: Window }).window?.addEventListener("pagehide", () => setTimeout(reconcileVideo, 0));
  });
}

// ---- back from the background (iOS app switch, frozen tab, back/forward cache, sleep) -----------------------
//
// resume.ts calls afterPageResume() when core/lifecycle.ts says the page is back. LiveKit notices a dead
// signal socket itself (its ping timeout fires the moment timers run again) and either resumes, rejoins
// the SFU, or ends with Disconnected → onTerminalDrop (auto-rejoin or "Call ended" + Rejoin). What it
// does not repair is ours: a mic / camera capture iOS ended or left muted, a membership + key that may
// have lapsed while we were away, and engine flags a frozen page may have left behind.

/** The page came back from the back/forward cache: its call was ended at pagehide — say so, offer Rejoin. */
function endCallLeftBehind(): void {
  const s = sess();
  const st = getCall();
  log.warn("page restored from the back/forward cache — its call was ended when the page was left");
  if (s) void onTerminalDrop(s, DisconnectReason.CLIENT_INITIATED);
  else if (st.connecting) failStuckJoin(joinGen, "the page was left while the call was connecting. Try again.");
}

export async function afterPageResume(info: ResumeInfo): Promise<void> {
  sweepStuckFlags();
  const s = sess();
  if (!s || s.closing || !getCall().inCall) return;
  // iOS pauses media elements in the background; muted call video may autoplay again without a tap
  for (const el of attached.values()) if (el.paused && el.srcObject) void el.play().catch(() => undefined);
  reconcileVideo();
  if (s.room.state === ConnectionState.Disconnected) {
    // (the Disconnected event can't have been handled: onTerminalDrop would have replaced the session)
    log.warn("[resume] the call's room is disconnected — handling it as a drop");
    void onTerminalDrop(s, undefined, true);
    return;
  }
  // Away longer than the SFU token lives (lk-jwt: 10 min; LiveKit refreshes it only while connected):
  // LiveKit's own resume would present the expired token and retry ~45 s before giving up. Rejoin at once
  // with a fresh one instead (native call_ctl.rs does the same after a late drop).
  const exp = sfuTokenExp(s);
  if (exp && exp - Date.now() < 5000 && info.suspect) {
    log.warn(`[resume] the call's SFU token expired ${Math.round((Date.now() - exp) / 1000)} s ago while Tin Hat was away — rejoining with a fresh one`);
    setStatus("Reconnecting to the call…");
    void onTerminalDrop(s, undefined, true);
    return;
  }
  // Let iOS un-mute the capture and livekit finish its own reconnect / mic restart first.
  await sleep(1500);
  if (!(await waitConnected(s, 20000))) return; // still reconnecting: livekit ends it with Disconnected if it can't
  const mic = await ensureMicAlive(s, "back from the background");
  // refused (iOS wants a tap) or failed: a tap retries the capture inside the gesture — the best chance
  if ((mic === "blocked" || mic === "failed") && sess() === s) patch({ needsTap: "mic" });
  void ensureCameraAlive(s);
  if (info.suspended && Math.max(info.hiddenMs, info.gapMs) >= 20000) {
    // Away long enough for peers to have dropped us (SFU departure timeout) or our membership to lapse:
    // refresh it (same created_ts) — that re-sends our key on success — and ladder the key once more.
    log.info(`[resume] away ${Math.round(Math.max(info.hiddenMs, info.gapMs) / 1000)} s — refreshing the membership + re-sending our key`);
    void refreshMembership(s);
    announceLadder(s, "everyone, after the app came back");
    recheckPending();
  }
}

/** Expiry (ms) of the token LiveKit would present on a reconnect (its latest refresh), 0 = unknown. */
function sfuTokenExp(s: Sess): number {
  try {
    const tok = Reflect.get(s.room.engine, "token") as string | undefined;
    const part = tok?.split(".")[1];
    if (!part) return 0;
    const json = JSON.parse(atob(part.replace(/-/g, "+").replace(/_/g, "/").padEnd(Math.ceil(part.length / 4) * 4, "="))) as { exp?: number };
    return typeof json.exp === "number" ? json.exp * 1000 : 0;
  } catch {
    return 0;
  }
}

async function waitConnected(s: Sess, ms: number): Promise<boolean> {
  const end = Date.now() + ms;
  while (live(s) && s.room.state !== ConnectionState.Connected) {
    if (Date.now() > end) return false;
    await sleep(250);
  }
  return live(s);
}

/** The CAPTURE itself: livekit's `mediaStreamTrack` is the processor's output when one runs ("Strong"
 *  noise suppression) — that one stays live while the microphone under it has ended. */
function rawCapture(t: LocalAudioTrack | LocalVideoTrack): MediaStreamTrack {
  return (Reflect.get(t, "_mediaStreamTrack") as MediaStreamTrack | undefined) ?? t.mediaStreamTrack;
}

function captureDead(t: LocalAudioTrack | LocalVideoTrack | null): string {
  const m = t ? rawCapture(t) : undefined;
  if (!t || !m) return "missing";
  if (m.readyState !== "live") return "ended";
  if (m.muted) return "muted by the system";
  return "";
}

/** The mic capture is ended / muted by the OS (or missing while wanted): re-acquire it, keeping the mute. */
export function ensureMicAlive(s: Sess, why: string): Promise<"ok" | "fixed" | "failed" | "blocked"> {
  return micOp(async () => {
    if (!live(s) || !s.micWanted || getCall().serverMuted) return "ok" as const;
    const dead = captureDead(s.mic);
    if (!dead) return "ok" as const;
    log.warn(`[mic-resume] capture ${dead} (${why}) — re-acquiring`);
    lastMicError = null;
    let ok = false;
    if (s.mic) ok = await republishMicNow(why);
    else {
      try {
        await publishMic(s);
        ok = true;
      } catch (e) {
        lastMicError = e;
        log.warn(`[mic-resume] ${errText(e)}`);
      }
    }
    if (ok) {
      micRecoverDelay = 5000;
      micHealthyAt = Date.now();
      if (getCall().needsTap === "mic") patch({ needsTap: "" });
      return "fixed" as const;
    }
    const name = (lastMicError as { name?: string } | null)?.name ?? "";
    return name === "NotAllowedError" || name === "SecurityError" || name === "InvalidStateError" ? ("blocked" as const) : ("failed" as const);
  }, s);
}

/** Is the call mic in need of a fresh capture (the tap-to-resume action re-acquires it in the gesture)? */
export function micNeedsReacquire(): boolean {
  const s = sess();
  return !!s && s.micWanted && !getCall().serverMuted && !!captureDead(s.mic);
}

async function ensureCameraAlive(s: Sess): Promise<void> {
  if (!s.cam || !live(s)) return;
  const dead = captureDead(s.cam);
  if (dead) await restartCameraCapture(s, `camera ${dead} after the return`);
}

async function restartCameraCapture(s: Sess, why: string): Promise<void> {
  const cam = s.cam;
  if (!cam || !live(s)) return;
  const q = parseCamQuality(getCall().camQuality);
  const dev = getPref("call-camera", "");
  const facing = getPref("call-facing", "");
  try {
    await withTimeout(
      cam.restartTrack({
        deviceId: dev || undefined,
        facingMode: !dev && (facing === "environment" || facing === "user") ? facing : undefined,
        resolution: { width: q.w, height: q.h, frameRate: q.fps },
      }),
      15000,
      "camera restart timed out",
    );
    if (sess() !== s || s.cam !== cam) return;
    patch({ selfviewGen: getCall().selfviewGen + 1 });
    reattach("vid_selfview");
    log.info(`[cam] capture restarted (${why})`);
  } catch (e) {
    log.warn(`[cam] restart (${why}) failed: ${errText(e)}`);
    if (sess() === s && s.cam === cam) {
      await stopCamera(s);
      setStatus("Your camera stopped while Tin Hat was in the background — turn it back on");
    }
  }
}

let hangingUpSince = 0;
let stuckTeardownLogged = false;
useCallStore.subscribe((st, prev) => {
  if (st.hangingUp !== prev.hangingUp) hangingUpSince = st.hangingUp ? Date.now() : 0;
});

/**
 * Flags a frozen page (or a bug) may have left behind. Every step they wait on is bounded, so these are
 * backstops: "Hanging up…" with no teardown running (15 s) or a teardown that never finished (45 s), and a
 * one-call-per-device lock still held with no call (other tabs of this device could never call).
 */
export function sweepStuckFlags(): void {
  const st = getCall();
  const idle = !st.inCall && !st.connecting && !st.reconnecting && !joinTarget && !pendingSwitch && !activeCallRoom && !sess();
  if (st.hangingUp && hangingUpSince) {
    const age = Date.now() - hangingUpSince;
    // Only when NO teardown runs: a running one still owns the lock + the queued join (clearing the flag
    // under it would let a new join overlap its cleanup — every await in it is bounded, so it ends).
    if (teardowns === 0 && age > 15000) {
      log.warn(`[stuck] "hanging up" for ${Math.round(age / 1000)} s with no teardown running — clearing it`);
      patch({ hangingUp: false });
      pendingSwitch = null;
      if (idle) releaseCallLock();
      runDecision(watchLedger.teardownDone(), "stuck teardown cleared");
      return;
    }
    if (teardowns > 0 && age > 45000 && !stuckTeardownLogged) {
      stuckTeardownLogged = true;
      log.warn(`[stuck] a teardown has been running for ${Math.round(age / 1000)} s`);
    }
  } else stuckTeardownLogged = false;
  if (lockRelease && idle && !st.hangingUp && teardowns === 0) {
    log.warn("[stuck] releasing a call lock no call owns");
    releaseCallLock();
  }
}

/** After a reload that ended a call (resume.ts: IndexedDB lost on iOS): join it again with the old mute; a device that
 *  was watching (and hadn't chosen Talk here) rejoins as a watcher: still no microphone, still deafened. */
export function rejoinAfterReload(roomId: string, muted: boolean, watching = false): void {
  const st = getCall();
  if (st.inCall || st.connecting || st.hangingUp) return;
  if (!watching) restoreMute = muted;
  log.info(`rejoining ${roomId} after the reload${watching ? " (watching)" : ""}`);
  runDecision(watchLedger.reloadRejoin(roomId, watching, callPhase()), "reload rejoin");
}

/** The AudioContext was replaced (resume.ts): the meter / hear taps of the mic live in the old one. */
export function retapMic(): void {
  const t = sess()?.mic ?? monitors.micTrack;
  if (t) void tapMic(t.mediaStreamTrack);
}

/** Music from a file / URL and soundboard clips are produced INSIDE the call's AudioContext. */
const ctxBoundMusic = new WeakSet<MediaStreamTrack>();
audio.onContextReplaced(() => {
  retapMic();
  const s = sess();
  if (!s) return;
  if (s.sound) void stopSound();
  if (s.music && ctxBoundMusic.has(s.music.mediaStreamTrack)) {
    void stopMusic(true);
    setStatus("Your music stopped when the call's sound restarted — start it again");
  }
});

// ---- our own membership as the server has it (fix/ios-resume, Astra review 6) ----------------------------
//
// A membership PUT that timed out (15 s, rtc.ts) may still land later, AFTER a newer write: a late publish
// resurrects a membership we withdrew (peers key a ghost), a late tombstone wipes the call we are in
// (peers stop seeing / keying us). Watch our own state event and put it right, 3 s after it changes.

let memberWatch: MatrixClient | null = null;
const memberDirty = new Map<string, { timer: ReturnType<typeof setTimeout>; tries: number }>();
const memberFixAt = new Map<string, number>();

function onOwnMemberEvent(ev: MatrixEvent) {
  if (ev.getType() !== MEMBER_TYPE) return;
  const ses = getSession();
  const roomId = ev.getRoomId();
  // only our OWN device's key (never the phone app's native call device: another device of this account)
  if (!roomId || !pageOwnsMembership(ev.getStateKey(), ses.userId, ses.deviceId, nativeDeviceId())) return;
  markMemberDirty(roomId, 3000);
}

/** One pending check per room; re-armed while a join / leave is in flight or after a failed repair. */
function markMemberDirty(roomId: string, delay: number, tries = 0) {
  const cur = memberDirty.get(roomId);
  if (cur) clearTimeout(cur.timer);
  const entry = { tries, timer: setTimeout(() => void reconcileOwnMembership(roomId, entry), delay) };
  memberDirty.set(roomId, entry);
}

async function reconcileOwnMembership(roomId: string, entry: { tries: number }) {
  if (memberDirty.get(roomId) !== (entry as unknown)) return;
  memberDirty.delete(roomId);
  const ses = getSession();
  const c = peekClient();
  // one tab owns this device's session (core's Web Lock) — only that tab ever corrects its membership
  if (!c || c !== memberWatch || !ses.userId || !ses.deviceId || !holdsTabLock()) return;
  if (!pageOwnsMembership(ownStateKey(ses.userId, ses.deviceId), ses.userId, ses.deviceId, nativeDeviceId())) return;
  const again = (ms: number) => entry.tries < 12 && markMemberDirty(roomId, ms, entry.tries + 1);
  const st = getCall();
  // a join / leave / switch in flight owns the membership right now: look again once it has settled
  if (st.hangingUp || st.connecting || teardowns > 0 || (joinTarget === roomId && !st.inCall) || pendingSwitch === roomId) return void again(5000);
  const last = memberFixAt.get(roomId) ?? 0;
  if (Date.now() - last < 10000) return void again(10000 - (Date.now() - last) + 500);
  const ev = c.getRoom(roomId)?.currentState.getStateEvents(MEMBER_TYPE, ownStateKey(ses.userId, ses.deviceId));
  const content = (ev?.getContent() ?? {}) as Record<string, unknown>;
  const live = !!ev && contentLive(content, ev.getTs());
  const s = sess();
  const inThisCall = st.inCall && activeCallRoom === roomId && s?.roomId === roomId && membershipWanted(roomId);
  let fix: (() => Promise<boolean>) | null = null;
  if (live && !claimsRoom(roomId) && !membershipWanted(roomId)) {
    log.warn(`[member] our membership in ${roomId} is live but we are not in its call (a write landed late, or our leave's tombstone never did) — withdrawing it`);
    fix = () => withdrawMembership(roomId);
  } else if (inThisCall && s && (!live || content.created_ts !== s.createdTs)) {
    // wiped by a late tombstone, or replaced by an OLDER session's late publish
    log.warn(`[member] our membership in ${roomId} ${live ? "is an older session's" : "was wiped"} while we are in its call (a late write) — publishing ours again`);
    fix = async () => {
      await republishMembership();
      return true;
    };
  }
  if (!fix) return;
  memberFixAt.set(roomId, Date.now());
  const ok = await fix().catch(() => false);
  if (!ok) again(15000); // (rate-limited / offline: try again; the next state event re-arms it anyway)
}

export function installMembershipWatch(): void {
  const attach = () => {
    const c = peekClient();
    if (c === memberWatch) return;
    memberWatch?.off(RoomStateEvent.Events, onOwnMemberEvent);
    memberWatch = c;
    c?.on(RoomStateEvent.Events, onOwnMemberEvent);
  };
  attach();
  onClientChanged(attach);
}

// ---- session loss (Astra finding 6) -----------------------------------------------------------------------

let sessionLossRun: Promise<void> | null = null;

/**
 * The Matrix session is going away (sign-out, token rejected, another tab took over, the client was
 * replaced): stop every capture NOW, cancel pending joins / rejoins, withdraw our membership while
 * the token still works (not for "token": it is already dead) and disconnect from the SFU.
 * Idempotent; also safe when no call is going on.
 */
export function endCallForSessionLoss(why: string): Promise<void> {
  if (sessionLossRun) return sessionLossRun;
  const st = getCall();
  const s = sess();
  // callui's fake call (?fakecall=1, QA captures) is no call at all: the client coming up at boot
  // used to "end" it here and wipe its tiles (black stage in every fake-call capture).
  if (st.fake && !s) return Promise.resolve();
  const roomId = activeCallRoom ?? (st.inCall || st.connecting || st.hangingUp ? st.callRoomId || null : null);
  if (!s && !roomId && !st.connecting && !st.reconnecting && !joinTarget && !pendingSwitch) return Promise.resolve();
  log.warn(`session ${why}: ending the call`);
  const myGen = ++joinGen; // pending joins, publishes and the auto-rejoin all stand down
  watchLedger.sessionLost();
  leases.revoke("session lost"); // Layer 2: every capture still starting stops now
  userHungUp = true;
  joinTarget = null;
  pendingSwitch = null;
  restoreMute = null;
  restoreShare = false;
  shareNoticeGen = 0;
  shareLostTo = null;
  rejoinAttempts = 0;
  healthySince = 0;
  shareOp++;
  musicOp++;
  if (s) {
    s.closing = true;
    for (const t of [s.mic, s.cam, s.screen, s.music, s.sound]) {
      try {
        t?.stop(); // capture off immediately — before anything asynchronous
      } catch {
        /* ignore */
      }
    }
    s.screenAudio?.stop();
  }
  stopMicMonitor();
  setKeySink(null);
  if (roomId) dropMembership(roomId);
  clearCallView();
  patch({
    inCall: false,
    connecting: false,
    reconnecting: false,
    hangingUp: false,
    callFailed: false,
    failReason: "",
    callRoomId: "",
    sharing: false,
    deafened: false,
    watching: false,
    noCapture: false,
    gameChat: false,
    localAfk: false,
    callPerms: {},
    canModerateCall: false,
    serverMuted: false,
    serverMutedBy: "",
  });
  for (const h of hooks.onTeardown) h(roomId ?? "");
  sessionLossRun = (async () => {
    try {
      // The tombstone goes through the room's write chain only (after any publish still in flight, whose
      // own late-landing check then sees nobody wants the membership), bounded. No unordered keepalive
      // fallback: if it can't finish, the next start's ghost sweep tombstones it. Not for a dead token.
      const withdraw = async () => {
        if (!roomId || why === "token") return;
        // Taken over while suspended, and the new tab (same device → same state key) joined THIS room's call:
        // the membership is its now — a tombstone from here would wipe it.
        if (why === "takeover" && (await callLockStolenFor(getSession().deviceId ?? "", roomId))) {
          log.info(`session takeover: the tab that took over is in ${roomId}'s call — leaving the membership to it`);
          return;
        }
        if (!(await withdrawMembership(roomId, 3000))) log.warn(`session ${why}: membership withdrawal didn't finish — the next start sweeps it`);
      };
      await Promise.all([withdraw(), s ? closeSession(s, `session ${why}`) : Promise.resolve()]);
    } finally {
      // Only what is still ours: a newer join (after a re-login) owns its own keys, room and lock.
      if (joinGen === myGen) {
        if (roomId) clearKeysFor(roomId);
        if (activeCallRoom === roomId) activeCallRoom = null;
        releaseCallLock();
      }
      sessionLossRun = null;
    }
  })();
  return sessionLossRun;
}

/** Start-up sweep of our own ghost memberships (a killed tab). */
export function sweepGhosts(): void {
  const idle = () => {
    const st = getCall();
    return !(st.inCall || st.connecting || st.hangingUp || st.reconnecting || joinTarget || pendingSwitch || activeCallRoom);
  };
  // Never while a join / call / teardown is in flight (it would tombstone our own fresh membership).
  if (!idle()) return;
  void (async () => {
    // Another tab of this device holding the call lock is IN that call — its membership is no ghost.
    const dev = getSession().deviceId ?? "";
    const q = await navigator.locks?.query?.().catch(() => null);
    if (q?.held?.some((l) => l.name === `tinhat-web-call:${dev}`) && !lockRelease) return;
    await sweepOwnGhosts(activeCallRoom, (roomId) => idle() && !claimsRoom(roomId));
  })().catch(() => undefined);
}

export { rnnoiseAvailable };
export const _debug = { sess, engineState, peekClient, refreshNow: () => (sess() ? refreshMembership(sess()!) : Promise.resolve(false)) };

// PAD-PHONE Step B: when no call is up any more, nothing holds this device's mic, and with no episode current the phone is
// in no Pad mode (its media already stopped with the call's session)
useCallStore.subscribe((st, prev) => {
  if (st.inCall || st.connecting) return;
  if (handoff.hold || handoff.restorePending) { handoff.ended(); publishHold(); }
  // only on the edge from a call (or its teardown) to none: a press that sets the mode before its episode exists
  // (This phone · Mic while not in a call) must keep it
  const was = prev.inCall || prev.connecting || prev.hangingUp;
  if (was && !st.hangingUp && !watchLedger.ep && (st.padMode || st.padNote)) {
    padWant = null;
    if (st.padMode === "mic") for (const h of hooks.onPadMicReleased) h();
    patch({ padMode: "", padNote: "", padNeedsTap: false, padMicLive: false });
  }
});
// (PAD-PHONE Step B, review #2) a deferred mic restore is re-checked twice a second (the phone's publication going away
// may come without a tile change)
if (typeof window !== "undefined") window.setInterval(() => maybeRestore(), 500);
