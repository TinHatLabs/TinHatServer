// popupMotion.tsx — menus, popups and dialogs: the house enter / exit (ui-audit ws06; the desktop's ThPopupEnter /
// ThPopupExit with Motion.qml popup*). The values live in ONE place, tokens.css `--th-popup-*` (shared vector:
// testvectors/popup-motion/popup-motion.json); this file only names the classes and runs the exit.
//
//   enter  the box gets POPUP_IN (menus, popovers) or DIALOG_IN (dialogs), its modal dim VEIL_IN: a CSS animation that
//          fades in while growing from 97 % (dialogs 95 %). Under `data-animate` off (Reduce motion, an unfocused or
//          hidden window) tokens.css snaps every animation, so it simply appears.
//   exit   React removes a closed popup at once (its focus return, popup stack and Escape handling stay exactly as
//          they were). <PopupExit> leaves a GHOST in the overlay layer for the exit's 100 ms: a copy of the last frame
//          that is `inert`, `aria-hidden` and takes no pointer, fading out and shrinking to 98 %, then removed. Nothing in
//          it can be clicked, focused or read, and the real popup is already gone. No ghost while motion is off.
import { useLayoutEffect, type RefObject } from "react";
import { animate, durMs } from "./motion";
import { overlayLayer } from "./overlay";

/** a menu / popover box: fades in from --th-popup-enter-scale */
export const POPUP_IN = "th-popup-in";
/** a dialog box: the same, from --th-dialog-enter-scale */
export const DIALOG_IN = "th-dialog-in";
/** a modal dim: fades in */
export const VEIL_IN = "th-veil-in";
const GHOST = "th-popup-ghost";
const VEIL_GHOST = "th-veil-ghost";
const ENTER = [POPUP_IN, DIALOG_IN, VEIL_IN];

/** Snapshot `el` now (just before React removes it) and, once it has really left the document, leave a fading, inert
 *  copy of it in the overlay layer for the exit. A popup that is still there after the commit (a React StrictMode
 *  re-run of the effect, a popup that moved) gets no ghost. */
export function ghostOut(el: HTMLElement | null, veil = false): void {
  if (!el || !el.isConnected || !animate()) return;
  const g = el.cloneNode(true) as HTMLElement;
  const copies = [g, ...g.querySelectorAll<HTMLElement>("*")];
  for (const n of copies) {
    n.removeAttribute("id"); // no duplicate ids while both exist
    n.classList.remove(...ENTER); // the copy must not play the enter again
  }
  g.setAttribute("inert", "");
  g.setAttribute("aria-hidden", "true");
  g.style.pointerEvents = "none";
  g.classList.add(veil ? VEIL_GHOST : GHOST);
  // what a copy does not carry: typed text, ticks and scroll offsets (read now, set once the copy is in the document)
  const live = [el, ...el.querySelectorAll<HTMLElement>("*")];
  const state = live.map((s) => ({
    value: s instanceof HTMLInputElement || s instanceof HTMLTextAreaElement || s instanceof HTMLSelectElement ? s.value : null,
    checked: s instanceof HTMLInputElement ? s.checked : null,
    top: s.scrollTop,
    left: s.scrollLeft,
  }));
  queueMicrotask(() => {
    if (el.isConnected) return; // not removed after all
    overlayLayer().appendChild(g); // the popup's own wrapper is gone with it; the layer keeps the stacking
    state.forEach((st, i) => {
      const d = copies[i];
      if (!d) return;
      if (st.value !== null) (d as HTMLInputElement).value = st.value;
      if (st.checked !== null) (d as HTMLInputElement).checked = st.checked;
      if (st.top || st.left) {
        d.scrollTop = st.top;
        d.scrollLeft = st.left;
      }
    });
    let gone = false;
    const drop = () => {
      if (gone) return;
      gone = true;
      g.remove();
    };
    g.addEventListener("animationend", (e) => {
      if (e.target === g) drop();
    });
    setTimeout(drop, durMs("short") + 80); // a backstop: an animation that never ends (a hidden tab) still goes
  });
}

/** Render as the LAST child inside a popup's OverlayPortal: when the popup is removed, its box (and dim) leave a
 *  ghost that plays the exit. `box` / `veil` are read once, at mount (React has cleared refs by the time it removes). */
export function PopupExit({ box, veil }: { box: RefObject<HTMLElement | null>; veil?: RefObject<HTMLElement | null> }) {
  useLayoutEffect(() => {
    const b = box.current;
    const v = veil?.current ?? null;
    return () => {
      ghostOut(v, true);
      ghostOut(b, false);
    };
  }, [box, veil]);
  return null;
}
