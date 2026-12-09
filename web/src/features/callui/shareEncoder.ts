// The share encoder words on the web (12.2.3, "honest encoder text"). The desktop names the encoder its own PC really
// has (ShareEncoderText.qml, from the share ladder's answer); a page can't know: the browser picks and drives its own
// encoder (hardware or software) and tells a page nothing about it. So the web rows name the codec only, and the
// web's best is always H.264 (engine.ts shareCodec), which makes "force H.264" the same choice twice: dropped, as the
// desktop drops it wherever it is the same encoder. docs/WEB-EXCEPTIONS.md "Share encoder words".

/** The share quality menu's "Encoder (advanced)" rows: [label, tag stored in shareQuality's 5th field]. */
export const SHARE_ENC: [string, string][] = [
  ["Automatic · H.264 (browser's encoder)", "nvenc"],
  ["Sharpest · VP9 — best for text/docs", "vp9"],
];

/** The row a saved encoder tag shows as picked: a saved "h264" (an older choice) is the Automatic row's H.264. */
export function shareEncRow(enc: string): string {
  return enc === "vp9" ? "vp9" : "nvenc";
}

/** Settings → Calls → Encoder: the choices (code = callbridge.applyShareEncoder) and the row's description. */
export const SHARE_ENC_SETTINGS = [
  { label: "Automatic · H.264", code: 0, tag: "nvenc" },
  { label: "Sharpest · VP9", code: 1, tag: "vp9" },
];
export const SHARE_ENC_DESCRIPTION =
  "Your browser picks the encoder: its GPU one when it has one, else the CPU. VP9 keeps text and documents sharpest.";
