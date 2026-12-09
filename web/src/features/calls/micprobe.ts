// (mic-less-join) What the browser already says about the microphone, BEFORE a join sends anything. Self-contained
// (no imports): unit-tested in micprobe.test.ts.

type Nav = { permissions?: { query?: (d: { name: string }) => Promise<{ state: string }> }; mediaDevices?: { enumerateDevices?: () => Promise<{ kind: string }[]> } };

/** "Permission denied" (the site's microphone permission is denied), "no microphone" (allowed, and no audio input
 *  exists), "" = go ahead and capture (prompt / unknown: the capture decides, and a refusal there still fails the join
 *  with its reason). Bounded (`ms`); a browser without the microphone permission query (Firefox, some WebViews) or
 *  one that throws answers "". */
export async function micRefusedBeforeJoin(nav: Nav | undefined = typeof navigator !== "undefined" ? (navigator as unknown as Nav) : undefined, ms = 2000): Promise<string> {
  const probe = async (): Promise<string> => {
    const st = await nav?.permissions?.query?.({ name: "microphone" });
    if (st?.state === "denied") return "Permission denied";
    // the device list is only trustworthy once the permission is granted (Safari lists nothing before)
    if (st?.state === "granted") {
      const devs = await nav?.mediaDevices?.enumerateDevices?.();
      if (Array.isArray(devs) && !devs.some((d) => d.kind === "audioinput")) return "no microphone";
    }
    return "";
  };
  let t: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([probe(), new Promise<string>((res) => (t = setTimeout(() => res(""), ms)))]);
  } catch {
    return "";
  } finally {
    if (t) clearTimeout(t);
  }
}
