// features/calls — the call ENGINE (calls-engine spec). No UI of its own: callui / chat / nav /
// media / settings read `useCall()` and call its actions. See contract.ts for the store shape.
//
//   useCall(sel?)              the zustand store (CallStore = CallState & CallActions & CallUiState)
//   useCallStore               the store itself (callui writes a dev fake call with setState)
//   useRoomCall(roomId)        {active, participants[{mxid,name,avatar}]} — header button, join banner, nav strip
//   useIncomingCalls()         incoming cards; answerIncoming(roomId) = the card's Join/Switch
//   useIncomingRing()          {ringing} — the card pulses only while the 25 s ring runs
//   useHear()                  the "can they hear me" snapshot; heardSummary(...) for tooltips
//   useAway(roomId)            mxids marked away (dev.tinhat.afk) in a room
//   rejoin() / dismissFailure()  the failure banner's Rejoin / Try again (dropped call's room) and close
//   flipCamera()               mobile: front ↔ back camera
//   setPopouts(n)              PiP / pop-outs open (keeps remote video flowing while the tab is hidden)
//   setPopoutTiles(ids)        the tiles a separate visible window shows (GPU.md §2.11: hidden = per track)
//   setPermsProvider(fn)       spaces: roles-aware effectivePerms(roomId, mxid)
//   setRankProvider(fn)        spaces: (roomId, mxid) => effectivePerms(roomId, mxid).rank (moderation packets
//                              are honoured only from a sender ranked above the target; PL fallback)
//   republishMembership()      "Never record me" flipped mid-call (DECISIONS D11)
import { chordEndsHold, otherModifiers, pressStartsIn, pttPopupFocus, pttTextFocus } from "./pttChord";
import { pttPopupOpened } from "./pttPopupHold";
import { isShareStopped, isSoundShareFailed, shareStoppedNotice, soundFailedNotice } from "./shareStopped";
import { isSoundStillShared, soundStillSharedNotice } from "./shareSound";
import { create } from "zustand";
import type { FeatureModule } from "@/core/registry";
import { bus, toast } from "@/core/bus";
import { onClientChanged, onSessionEnding, peekClient, useRoomStateAll, useSessionStore } from "@/core/matrix";
import { onPrefChange } from "@/core/prefs";
import { createLogger } from "@/core/log";
import type { CallStore, HearSnapshot } from "./contract";
import { useCallStore, getCall, patch, setStatus } from "./store";
import * as engine from "./engine";
import type { Sess } from "./session";
import type { RemoteParticipant } from "livekit-client";
import * as audio from "./audio";
import { applyGameChat, applyShareRecordingOnly, joinCorner, leaveCorner, pullAside, setTileTunedIn } from "./topics";
import { installAfk, setAfk } from "./afk";
import { answerAsk, cancelAsk, installSameRoom, linkWith, setHearThrough, unlink } from "./sameroom/link";
export { rememberedPairs, forgetPair, PAIRS_KEY as SAME_ROOM_PAIRS_KEY } from "./sameroom/link";
import { askToUnmute, disconnectParticipant, serverMute, serverUnmute, setPermsProvider, setRankProvider } from "./moderation";
import { answerIncoming, declinableRing, declineIncoming, dismissIncoming, installCallWatch, roomCall, useIncomingCalls, useIncomingRing, useRoomCall } from "./callwatch";
import { heardSummary, I_HEAR_REASON, NOT_ME_REASON, noteMute } from "./hear";
import "./stats";
import "./rxstats";
import { runConnectionTest } from "./extras";
import { receivedKeysForTest, ingestKeyEvent, installKeyIntake } from "./keys";
import { callActive, liveSessions, rawMemberEvents } from "./rtc";
import { companions as companionsOf } from "./companions";
import { AFK_TYPE, mxidOf } from "./util";
import { adoptGuestHandoff } from "./guest";
import { rnnoiseAvailable as rnnoiseAvailableProbe } from "./mic";
import { installCallResume, resumeFromTap } from "./resume";
import { eventKeyName } from "@/core/shortcuts";
import { pttKeys } from "@/actions/shortcutsStore";
import { installScreenShareBridge, installWebCallBridge } from "@/features/native";

export type * from "./contract";
export { useCallStore } from "./store";
export { useRoomCall, useIncomingCalls, useIncomingRing, answerIncoming, roomCall, callActive };
export { heardSummary, NOT_ME_REASON, I_HEAR_REASON, setPermsProvider, setRankProvider };
export const { rejoin, dismissFailure, flipCamera, setPopouts, setPopoutTiles, republishMembership } = engine;
export { outputRoutingSupported, followCallOutput } from "./audio";
/** The engine publishes the join sound itself (joinsound.rs port in extras.ts) — media's fallback stays off. */
export const joinSoundHandledByEngine = true;
/** Accessibility round 2 (M3): someone (never the recorder: the engine stops before its hooks) joined / left the call I
 *  am in — callui says it. `mxid` is the person; `stillHere` = another device of the same person is (still) in the call. */
export function onCallRoster(f: (kind: "join" | "leave", mxid: string, roomId: string, stillHere: boolean) => void): () => void {
  const other = (s: Sess, p: RemoteParticipant) => {
    const m = mxidOf(p.identity);
    return [...s.room.remoteParticipants.values()].some((x) => x.identity !== p.identity && mxidOf(x.identity) === m);
  };
  const j = (s: Sess, p: RemoteParticipant) => f("join", mxidOf(p.identity), s.roomId, other(s, p));
  const l = (s: Sess, p: RemoteParticipant) => f("leave", mxidOf(p.identity), s.roomId, other(s, p));
  engine.hooks.onParticipantJoined.push(j);
  engine.hooks.onParticipantLeft.push(l);
  return () => {
    for (const [list, h] of [[engine.hooks.onParticipantJoined, j], [engine.hooks.onParticipantLeft, l]] as const) {
      const i = list.indexOf(h);
      if (i >= 0) list.splice(i, 1);
    }
  };
}
export { rnnoiseAvailable } from "./mic";
let ncProbe: Promise<void> | null = null;
/** Probe the RNNoise worklet + WASM once per session and store the answer (`ncAvailable`): called by what shows it —
 *  Settings → Audio, the noise-test sheet, the call's mic popover. Until then `ncAvailable` keeps its default. */
export function probeNoiseSuppression(): void {
  if (ncProbe) return;
  ncProbe = rnnoiseAvailableProbe().then(
    (ok) => {
      useCallStore.setState({ ncAvailable: ok });
      if (!ok) ncProbe = null; // a later look may try again (offline at the first)
    },
    () => {
      ncProbe = null;
    },
  );
}
// widgets (Call stats) — ADDITIVE: receiver stats per person, ConnectionQuality, tinhat.rxq (WIDGETS.md §5/§6)
export { useRxStats, useRxStore, watchRxStats, type RxPerson, type RxState } from "./rxstats";
export { foldPeers, type FoldedPeer } from "./companions";
/** The screen-share companions of a room's call (companions.ts over the live sessions): `[companion, main]` pairs. */
export function callCompanions(roomId: string | null | undefined): Array<[string, string]> {
  return roomId ? companionsOf(rawMemberEvents(roomId), liveSessions(roomId)) : [];
}
export { focusServiceUrl } from "./rtc"; // widgets W2: "Is it just me?" probes the call JWT service
// M1 (calls round): the call-host sheet (callui/CallHostSheet.tsx) and Settings → Calls → "Call hosts you trust"
export { setHostAsker, trustCallHost, untrustCallHost, type HostAnswer, type HostQuestion } from "./hostsheet";
export { CALL_HOSTS_TYPE, HOST_SHEET_CANCEL, HOST_SHEET_JOIN, HOST_SHEET_TITLE, callHostsOf, hostSheetAlways } from "./callrules";

const log = createLogger("calls");

/** React: the call state (use a selector for fine-grained re-renders). */
export function useCall(): CallStore;
export function useCall<T>(sel: (s: CallStore) => T): T;
export function useCall<T>(sel?: (s: CallStore) => T) {
  return useCallStore(sel ?? ((s) => s as unknown as T));
}

export function useHear(): HearSnapshot | Record<string, never> {
  return useCallStore((s) => s.hear);
}

const EMPTY: string[] = [];
const awayCache = new Map<string, string[]>();
/** mxids marked away (BRB) in a room — for the call room, restricted to people in the call. */
export function useAway(roomId: string | null | undefined): string[] {
  const all = useRoomStateAll<{ away?: boolean }>(roomId, AFK_TYPE);
  const callRoom = useCallStore((s) => s.callRoomId);
  const inCallAway = useCallStore((s) => s.awayUsers);
  if (roomId && roomId === callRoom) return inCallAway;
  const out: string[] = [];
  for (const [k, v] of all) if (v?.away === true) out.push(k);
  if (!out.length || !roomId) return EMPTY;
  out.sort();
  const prev = awayCache.get(roomId);
  if (prev && prev.join("|") === out.join("|")) return prev;
  awayCache.set(roomId, out);
  return out;
}

// ---- actions → store ------------------------------------------------------------------------------------

useCallStore.setState({
  joinCall: (roomId: string) => engine.joinCallPressed(roomId),
  watchCall: engine.watchCall,
  watchTalk: engine.watchTalk,
  watchHear: engine.watchHear,
  padUse: engine.padUse,
  padStop: engine.padStop,
  padUseMicNow: engine.padUseMicNow,
  takeMicBack: engine.takeMicBack,
  leaveCall: engine.leaveCall,
  switchCall: engine.switchCall,
  toggleMic: engine.toggleMic,
  forceMicMuted: engine.forceMicMuted,
  applyPushToTalk: engine.applyPushToTalk,
  pttHold: engine.pttHold,
  applyDeafen: engine.applyDeafen,
  toggleCamera: engine.toggleCamera,
  setInput: engine.setInput,
  setOutput: engine.setOutput,
  setCamera: engine.setCamera,
  refreshInputs: () => void engine.refreshInputs(),
  refreshOutputs: () => void engine.refreshOutputs(),
  refreshCameras: () => void engine.refreshCameras(),
  shareScreen: (o) => void engine.shareScreen(o),
  stopScreen: () => void engine.stopScreen(),
  cancelShareStart: () => engine.cancelShareStart(),
  startMusicSource: (id) => void engine.startMusicSource(id),
  startMusic: (f) => void engine.startMusic(f),
  stopMusic: () => void engine.stopMusic(),
  pickPendingShareAudio: (a: "none" | "browser") => engine.pickPendingShareAudio(a),
  // (media passes an optional hard cap in ms, e.g. 3000 for join sounds)
  playSound: ((u: string, maxMs?: number) => void engine.playSound(u, maxMs ?? 0)) as CallStore["playSound"],
  stopSound: () => void engine.stopSound(),
  applyMicAec: engine.applyMicAec,
  applyMicAgc: engine.applyMicAgc,
  applyMicNsMode: engine.applyMicNsMode,
  applyShareQuality: engine.applyShareQuality,
  applyShareEncoder: engine.applyShareEncoder,
  applyCamQuality: engine.applyCamQuality,
  applyCamSimulcast: engine.applyCamSimulcast,
  applyRecvQuality: engine.applyRecvQuality,
  setTileVideoHidden: engine.setTileVideoHidden,
  applyTileQuality: engine.applyTileQuality,
  tileQuality: engine.getTileQuality,
  setTileVideoSize: engine.setTileVideoSize,
  setTileWatched: engine.setTileWatched,
  setTileTunedIn,
  pickCamera: engine.pickCamera,
  applyShareRecordingOnly,
  applyGameChat,
  pullAside,
  joinCorner,
  leaveCorner,
  setAfk,
  serverMute,
  serverUnmute,
  disconnectParticipant,
  askToUnmute,
  reconnectMic: () => void engine.reconnectMic(),
  healPeerAudio: (identity: string) => {
    let n = 0;
    for (const r of [...audio.remotes.values()]) if (r.identity === identity && audio.repairRemote(r.sid)) n++;
    log.info(`[heal] rebuilt ${n} playback path(s) for ${identity}`);
  },
  // Web: the only "system mute" we can see is the browser muting the capture (iOS after an app switch):
  // the pill's Unmute re-acquires it (inside the click).
  fixSystemLevel: () => {
    if (engine.micNeedsReacquire()) void engine.reconnectMic();
  },
  startMicMonitor: () => void engine.startMicMonitor(),
  stopMicMonitor: engine.stopMicMonitor,
  startOutputMonitor: engine.startOutputMonitor,
  stopOutputMonitor: engine.stopOutputMonitor,
  runConnectionTest: () => void runConnectionTest(),
  pauseRemoteTiles: engine.pauseRemoteTiles,
  attachVideo: engine.attachVideo,
  volumeFor: audio.volumeFor,
  mutedFor: audio.mutedFor,
  setVolume: audio.setVolume,
  pushVolume: audio.pushVolume,
  setMuted: audio.setMuted,
  reapplyAll: audio.reapply,
  dismissIncoming,
  declineIncoming,
  declinableRing,
  resumeFromTap,
  sameRoomLink: linkWith,
  sameRoomUnlink: unlink,
  sameRoomCancel: cancelAsk,
  sameRoomAnswer: answerAsk,
  sameRoomHearThrough: setHearThrough,
});

// ---- global wiring (once) ---------------------------------------------------------------------------------

let installed = false;
function install() {
  if (installed || typeof window === "undefined") return;
  installed = true;
  installKeyIntake();
  // Sign-out / token loss / tab takeover end the call while the departing session can still withdraw
  // our membership (Astra finding 6); a client swapped under a live call is a hard stop as well.
  onSessionEnding((why) => engine.endCallForSessionLoss(why));
  let callClient = peekClient();
  onClientChanged(() => {
    const c = peekClient();
    if (c !== callClient) {
      callClient = c;
      // (no ownership reset here: a stale publish of the old session tombstones itself with its own writer,
      // and clearing later could erase a NEW join's ownership)
      void engine.endCallForSessionLoss("client-changed");
    }
  });
  installAfk();
  installSameRoom();
  installCallWatch();
  engine.installPageLifecycle();
  installCallResume(); // back from an iOS app switch / frozen tab / sleep (resume.ts)
  engine.installMembershipWatch(); // a membership write that landed out of order is put right
  engine.watchDevices();
  // Status lines → short toasts; lastError → 6 s toast (CALL-19 / CUI-12/13). Toasted HERE only: the
  // round-1 fixes removed them from both the engine and callui's CallEffects (each said the other owns
  // them), so no call status or error was shown at all — fix/polish restored the single owner.
  useCallStore.subscribe((st, prev) => {
    // (a status line that repeats the error just raised is already on screen as the 6 s error toast)
    if (st.statusRev !== prev.statusRev && st.status && !st.fake && st.status !== st.lastError) {
      // a share that ended on its own: a notice with a way back, not a line that passes in three seconds
      if (isShareStopped(st.status)) toast(st.status, shareStoppedNotice(() => bus.emit("openSharePicker", {})));
      // 12.3.1 (testvectors/share-sound stillShared): the screen share ended, the person's own sound goes on: a notice with Stop sound
      else if (isSoundStillShared(st.status)) toast(st.status, soundStillSharedNotice(() => void engine.stopMusic()));
      // 12.3.1 (desktop AppCore.qml): a failed sound share: 12 s, says why, its button leads back to the picker
      else if (isSoundShareFailed(st.status)) toast(st.status, soundFailedNotice(() => bus.emit("openSharePicker", {})));
      else toast(st.status, { timeoutMs: 3000 });
    }
    if (st.errorRev !== prev.errorRev && st.lastError) toast(st.lastError, { kind: "error", timeoutMs: 6000 });
    if (st.micMuted !== prev.micMuted) noteMute(st.micMuted);
  });
  bus.on("startCall", ({ roomId }) => engine.switchCall(roomId));
  // A Tin Hat app that follows the WEB's call (Android: no "calls" cap) — our call's state → tinhatNative.webCall, its
  // notification's Mute / Leave → the call UI's own actions. A no-op everywhere else (features/native/webCall.ts).
  installWebCallBridge({
    subscribe: (cb) => useCallStore.subscribe(cb),
    snapshot: () => {
      const s = getCall();
      const real = !s.fake; // callui's QA fake call is no call
      return { inCall: real && s.inCall, connecting: real && s.connecting, reconnecting: real && s.reconnecting, roomId: s.callRoomId, muted: s.micMuted, camera: s.cameraOn };
    },
    roomName: (id) => peekClient()?.getRoom(id)?.name ?? "",
    actions: {
      inCall: () => {
        const s = getCall();
        return !s.fake && (s.inCall || s.connecting);
      },
      toggleMute: () => {
        const s = getCall();
        // the call bar's mic button (callui CallBar / Mobile, actions call.mic.toggle): a server mute stays and says so
        if (s.serverMuted) toast(`${s.serverMutedBy || "A moderator"} muted your mic for everyone — ask them to unmute you`, { timeoutMs: 3000 });
        else engine.toggleMic();
      },
      leave: () => engine.leaveCall(),
    },
  });
  // The Android app shares the screen for the page (its WebView can't): the Share button asks it, and its events drive
  // the call's "sharing" flag for the room we're in a call in (features/native/screenShare.ts). A no-op elsewhere.
  installScreenShareBridge({
    callRoom: () => {
      const s = getCall();
      return !s.fake && (s.inCall || s.connecting || s.reconnecting) ? s.callRoomId : "";
    },
    setSharing: (on) => patch(on ? { sharing: true } : { sharing: false, shareRecOnly: false }),
    status: (text) => setStatus(text),
  });
  // A killed tab's ghost membership: sweep again once the first NETWORK sync is in (the IndexedDB
  // cache the onReady sweep sees can predate the ghost), and once more 20 s later.
  useSessionStore.subscribe((s, p) => {
    if (s.liveSyncDone && !p.liveSyncDone) {
      engine.sweepGhosts();
      setTimeout(() => engine.sweepGhosts(), 20000);
    }
  });
  onPrefChange("audio_prefs", () => audio.reloadPrefs());
  onPrefChange("record-optout", () => {
    if (getCall().inCall) void engine.republishMembership();
  });
  // Closing the tab mid-call asks first (the native window-close confirmation, TH-SHELL-04) — the
  // browser's own "Leave site?" prompt. Not under test automation (webshot sets __TW_DEBUG__).
  window.addEventListener("beforeunload", (e) => {
    if (!getCall().inCall || (window as unknown as { __TW_DEBUG__?: boolean }).__TW_DEBUG__) return;
    e.preventDefault();
    e.returnValue = "";
  });
  // Push-to-talk: hold its key (Ctrl unless Settings → Shortcuts moved it: a modifier held alone or an F-key,
  // ACTIONS.md §8.4) while Tin Hat has focus; blur / hidden = released.
  let pttHeldKey: string | null = null;
  const isPttKey = (e: KeyboardEvent) => {
    const name = eventKeyName(e);
    return name !== null && pttKeys().includes(name);
  };
  // A chord during a hold ends it as early as possible (capture); a hold STARTS only in the bubble phase, after every
  // handler had its say (4-1: a press a shortcut / menu took — defaultPrevented — and a modified key never start one)
  window.addEventListener(
    "keydown",
    (e) => {
      const isPtt = isPttKey(e);
      if (!isPtt && chordEndsHold(pttHeldKey, isPtt, e.repeat) && getCall().pttSpeaking) {
        pttHeldKey = null;
        engine.pttHold(false);
      }
    },
    true,
  );
  // 12.1.16 (4-2, review round): a dialog, menu or popup that takes the keyboard during a key hold ends it (the ordinary
  // release; a mouse-opened menu too) — a held key isn't meant for what has just opened
  document.addEventListener("focusin", () => {
    if (pttHeldKey !== null && pttPopupOpened()) {
      pttHeldKey = null;
      if (getCall().pttSpeaking) engine.pttHold(false);
    }
  });
  window.addEventListener("keydown", (e) => {
    if (!isPttKey(e) || e.repeat || !getCall().pushToTalk || pttHeldKey !== null) return;
    const name = eventKeyName(e) ?? "";
    if (pressStartsIn(name, pttPopupFocus(), otherModifiers(e, name), e.defaultPrevented, pttTextFocus())) {
      pttHeldKey = name;
      engine.pttHold(true);
    }
  });
  window.addEventListener(
    "keyup",
    (e) => {
      if (!isPttKey(e)) return;
      const held = pttHeldKey !== null;
      pttHeldKey = null;
      if (held && getCall().pushToTalk) engine.pttHold(false);
    },
    true,
  );
  window.addEventListener("blur", () => {
    pttHeldKey = null;
    if (getCall().pttSpeaking) engine.pttHold(false);
  });
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "hidden" && getCall().pttSpeaking) engine.pttHold(false);
  });
  // Wake Lock while in a call (phones sleep mid-call otherwise).
  let wake: { release(): Promise<void>; released?: boolean } | null = null;
  const wl = (navigator as Navigator & { wakeLock?: { request(t: "screen"): Promise<{ release(): Promise<void>; released?: boolean }> } }).wakeLock;
  const takeWake = () => {
    if (!wl || (wake && !wake.released)) return;
    void wl
      .request("screen")
      .then((w) => (wake = w))
      .catch(() => undefined);
  };
  useCallStore.subscribe((st, prev) => {
    if (st.inCall === prev.inCall) return;
    if (st.inCall) takeWake();
    if (!st.inCall && wake) {
      void wake.release().catch(() => undefined);
      wake = null;
    }
  });
  // The browser drops a screen wake lock whenever the tab is hidden: take it again on return.
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible" && getCall().inCall) takeWake();
  });
  // Dev / test hook (window.__twCall) — only with the debug hook enabled.
  const w = window as unknown as { __TW_DEBUG__?: boolean; __twCall?: unknown };
  if (import.meta.env.DEV || w.__TW_DEBUG__) {
    w.__twCall = {
      store: useCallStore,
      get: () => {
        const st = getCall();
        return {
          tiles: st.tiles,
          inCall: st.inCall,
          connecting: st.connecting,
          hangingUp: st.hangingUp,
          reconnecting: st.reconnecting,
          removedBy: st.removedBy,
          serverMutedBy: st.serverMutedBy,
          callFailed: st.callFailed,
          failReason: st.failReason,
          status: st.status,
          micMuted: st.micMuted,
          deafened: st.deafened,
          watching: st.watching,
          noCapture: st.noCapture,
          cameraOn: st.cameraOn,
          sharing: st.sharing,
          hear: st.hear,
          speakers: st.speakers,
          audioLevels: st.audioLevels,
          publishStats: st.publishStats,
          callRoomId: st.callRoomId,
          recActive: st.recActive,
          awayUsers: st.awayUsers,
          localAfk: st.localAfk,
          gameChatPeers: st.gameChatPeers,
          corner: st.corner,
          serverMuted: st.serverMuted,
          incomingCalls: st.incomingCalls,
        };
      },
      engine,
      audio,
      keys: { ingestKeyEvent }, // the app's OWN key-intake instance (tools/calls-security-e2e.mjs)
      // calls-round gate G3 (c): the moderator's "disconnect" (server API); Pad QOL gate: mute / unmute a watching device
      moderation: { disconnectParticipant, serverMute, serverUnmute },
      roomCall,
      mxidOf,
      answerIncoming,
      dismissIncoming,
      ringing: () => useIncomingRing.getState().ringing,
    };
  }
  // Calls-round gate G3 (tools/calls-rotation-e2e.mjs): the keys this tab RECEIVED, so a spy can try them after a
  // leave. DEV builds only — never in a production bundle, not even with __TW_DEBUG__ (security review: `__tw`).
  if (import.meta.env.DEV) {
    const d = window as unknown as { __twCallKeys?: unknown };
    d.__twCallKeys = {
      received: (roomId: string) => receivedKeysForTest(roomId),
      own: () => engine.ownKeysForTest(),
      // the spy's LiveKit room (a connection with a leaver's old keys, no membership)
      lk: async () => ({ ...(await import("livekit-client")), TinHatKeyProvider: (await import("./keys")).TinHatKeyProvider, E2EEWorker: (await import("livekit-client/e2ee-worker?worker")).default }),
    };
  }
}

export const feature: FeatureModule = {
  id: "calls",
  setup(r) {
    adoptGuestHandoff(); // before App's restoreSession(): a #/guest-session hand-off becomes the stored session
    install();
    r.shortcuts.add({
      id: "calls-toggle-mic",
      action: "call.mic.toggle",
      order: 500,
      keys: "Ctrl+Shift+M",
      description: "Mute / unmute the mic (in a call)",
      whenTyping: true,
      inModal: true, // (12.1.16, 4-5) the mic stays yours with a dialog open, also while connecting
      enabled: () => getCall().inCall || getCall().connecting,
      run: () => engine.toggleMic(),
    });
    r.shortcuts.add({
      id: "calls-toggle-deafen",
      action: "call.deafen.toggle",
      order: 510,
      keys: "Ctrl+Shift+D",
      description: "Deafen / undeafen (in a call)",
      whenTyping: true,
      enabled: () => getCall().inCall,
      run: () => engine.applyDeafen(!getCall().deafened),
    });
    r.onReady.add({
      id: "calls-ready",
      order: 50,
      run: () => {
        engine.sweepGhosts();
        void engine.refreshInputs();
        void engine.refreshOutputs();
        void engine.refreshCameras();
        void engine.refreshAudioSources();
        // "Strong (not installed)": the RNNoise probe runs when something shows its answer (probeNoiseSuppression):
        // it used to run 5 s after every start — 129 KB of worklet + WASM and a 48 kHz AudioContext on each phone start
        // that only fed a Settings label (web-perf-2 #8). A call with Strong on loads it in the mic setup anyway.
      },
    });
  },
};
