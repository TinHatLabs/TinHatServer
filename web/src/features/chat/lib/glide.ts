// glide.ts — the timeline's wheel / key glide (UI audit ws02; the desktop's wheelAnim + _glideY/_glideShift). One record
// per glide: `target` is where it ends (the wheel adds its next notch to it), `shift` how far an anchor correction moved
// the content while it ran. A page that lands mid-glide moves the content by the new rows' height; shiftGlide() moves
// the glide with it, so the next frame continues from the corrected place instead of undoing the correction.

export interface Glide {
  raf: number;
  target: number;
  shift: number;
}

/** The glide's scroll position at progress k (0…1, OutCubic) from `from` to the target it started with. */
export function glideAt(from: number, to: number, shift: number, k: number): number {
  const e = 1 - Math.pow(1 - Math.min(1, Math.max(0, k)), 3);
  return from + (to - from) * e + shift;
}

/** An anchor correction of `d` px while a glide runs: the glide (and where it ends) moves by the same amount. */
export function shiftGlide(g: Glide | null, d: number): void {
  if (!g) return;
  g.shift += d;
  g.target += d;
}
