// contrast.ts — High contrast (12.3, UI audit ws11; the desktop's AppCore.contrastTheme + os_a11y.rs).
//
//   high contrast = Settings → Appearance → High contrast (pref `high-contrast`: Follow the system · On · Off,
//                   core/lowgpu.ts FollowPref) over the OS: `prefers-contrast: more` (GNOME / KDE high contrast,
//                   macOS "Increase contrast") or `forced-colors: active` (Windows contrast themes), followed live.
//   While on, the theme store (themeStore.ts) PAINTS the high-contrast built-in (`high-contrast-dark` /
//   `high-contrast-light`) instead of the person's theme; theirs stays chosen, synced and shown in Settings. The
//   variant: the OS's light/dark (`prefers-color-scheme`) while following the OS's high contrast, else the person's
//   theme's. <html data-high-contrast> marks it for CSS.
//   Under `forced-colors: active` the browser itself replaces the page's colours with the Windows contrast theme's
//   (system colours); the house controls keep their edges and states there through outlines and system colours
//   (tools/forced-colors-sweep.mjs).
import { useSyncExternalStore } from "react";
import { followOn, parseFollowPref, type FollowPref } from "../core/lowgpu";

let pref: FollowPref = "system";
let osMore = false;
let osForced = false;
let osLight = false;
const listeners = new Set<() => void>();
let installed = false;

/** The OS asks for high contrast (`prefers-contrast: more` or `forced-colors: active`). */
export function osHighContrast(): boolean {
  return osMore || osForced;
}

/** High contrast is on: the person's choice, else the OS's. */
export function highContrast(): boolean {
  return followOn(pref, osHighContrast());
}

/** The high-contrast built-in to paint over a theme of `personVariant` (null = High contrast is off). */
export function contrastThemeFor(personVariant: string): string | null {
  if (!highContrast()) return null;
  const variant = pref === "system" && osHighContrast() ? (osLight ? "light" : "dark") : personVariant;
  return variant === "light" ? "high-contrast-light" : "high-contrast-dark";
}

/** The person's setting, its stored value (themeStore.ts at boot and on every change of the pref). */
export function applyHighContrastPref(raw: unknown): void {
  const next = parseFollowPref(raw);
  if (next === pref) return;
  pref = next;
  changed();
}

/** Subscribe to changes of highContrast() / contrastThemeFor(). */
export function onContrastChange(cb: () => void): () => void {
  listeners.add(cb);
  return () => void listeners.delete(cb);
}

/** React: High contrast is on (the setting or the OS). */
export function useHighContrast(): boolean {
  return useSyncExternalStore(onContrastChange, highContrast, highContrast);
}

function changed() {
  if (typeof document !== "undefined") {
    if (highContrast()) document.documentElement.setAttribute("data-high-contrast", "");
    else document.documentElement.removeAttribute("data-high-contrast");
  }
  for (const l of [...listeners]) l();
}

/** The OS listeners (once; themeStore.ts bootTheme, before the first paint). */
export function installContrast(): void {
  if (installed || typeof window === "undefined" || typeof window.matchMedia !== "function") return;
  installed = true;
  const watch = (q: string, set: (on: boolean) => void) => {
    try {
      const mq = window.matchMedia(q);
      set(mq.matches);
      mq.addEventListener("change", () => {
        set(mq.matches);
        changed();
      });
    } catch {
      /* an old engine without the query: off */
    }
  };
  watch("(prefers-contrast: more)", (on) => (osMore = on));
  watch("(forced-colors: active)", (on) => (osForced = on));
  watch("(prefers-color-scheme: light)", (on) => (osLight = on));
  changed();
}
