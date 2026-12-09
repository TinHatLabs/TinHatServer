// wheelRoute.ts — the timeline's wheel rules (ui-audit ws03), the web twin of the desktop's TimelineWheel.qml route().
// A browser reports a mouse notch as one line-mode event (deltaMode 1, ~3 lines) or a pixel event of ~100 px
// (more with display scaling); a touchpad or a free-spinning wheel as many small pixel events. Notches glide
// NOTCH_PX each; small deltas move 1:1 at once. A fast touchpad swipe can also send one pixel delta of 100+:
// for PRECISE_HOLD_MS after a small one, every pixel delta stays direct, so one stream never mixes glides into
// direct moves (the desktop holds the same 250 ms after a sub-notch angleDelta).
export const NOTCH_PX = 108; // px one notch moves (the desktop's wheelStep = 6 × gridUnit)
export const PRECISE_HOLD_MS = 250;
export const NOTCH_MIN_PX = 100; // a pixel delta this big, outside a precise stream, is a wheel notch

export type WheelState = { preciseUntil: number };
export type WheelMove = { kind: "glide"; notches: number } | { kind: "direct"; px: number } | null;

export function wheelRoute(deltaY: number, deltaMode: number, nowMs: number, st: WheelState): WheelMove {
  if (deltaY === 0) return null;
  if (deltaMode === 1) return { kind: "glide", notches: deltaY / 3 };
  const precise = Math.abs(deltaY) < NOTCH_MIN_PX || nowMs < st.preciseUntil;
  if (precise) {
    st.preciseUntil = nowMs + PRECISE_HOLD_MS;
    return { kind: "direct", px: deltaY };
  }
  return { kind: "glide", notches: deltaY / NOTCH_MIN_PX };
}
