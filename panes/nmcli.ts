// Pure helpers for nmcli's terse (-t) output, kept GTK-free for tests.

/**
 * Splits one `nmcli -t` line into fields. Fields are colon-separated, with
 * literal colons and backslashes inside a value escaped by a backslash —
 * a plain split(":") breaks any SSID that contains a colon.
 */
export function splitTerse(line: string): string[] {
  const out: string[] = []
  let cur = ""
  for (let i = 0; i < line.length; i++) {
    const c = line[i]
    if (c === "\\" && i + 1 < line.length) cur += line[++i]
    else if (c === ":") {
      out.push(cur)
      cur = ""
    } else cur += c
  }
  out.push(cur)
  return out
}

export type AccessPoint = { ssid: string; signal: number; secure: boolean; active: boolean }

/** Parses `nmcli -t -f ACTIVE,SSID,SIGNAL,SECURITY device wifi list`, strongest AP per SSID. */
export function parseWifiList(out: string): AccessPoint[] {
  const seen = new Map<string, AccessPoint>()
  for (const line of out.split("\n")) {
    if (!line.trim()) continue
    const [active, ssid, signal, security] = splitTerse(line)
    if (!ssid) continue
    const sig = parseInt(signal, 10) || 0
    const prev = seen.get(ssid)
    const isActive = active === "yes"
    if (!prev || isActive || (!prev.active && sig > prev.signal)) {
      seen.set(ssid, {
        ssid,
        signal: isActive || !prev ? sig : Math.max(sig, prev.signal),
        secure: !!security && security !== "--",
        active: isActive || !!prev?.active,
      })
    }
  }
  return [...seen.values()].sort((a, b) => Number(b.active) - Number(a.active) || b.signal - a.signal)
}
