import Gio from "gi://Gio?version=2.0"
import GLib from "gi://GLib?version=2.0"

// The wallpaper's accent colour. next-wallpaper runs `wal`, which rewrites
// ~/.cache/wal on every change. pywal.json (a user template) carries an
// explicit "accent_color"; when that file isn't being generated — which
// silently left every pane on the fallback gold — colors.json's color4 is
// the same colour for the "wal" backend, so it's read as a fallback.
const WAL_DIR = GLib.build_filenamev([GLib.get_home_dir(), ".cache", "wal"])
const PYWAL_JSON = GLib.build_filenamev([WAL_DIR, "pywal.json"])
const COLORS_JSON = GLib.build_filenamev([WAL_DIR, "colors.json"])

export type Rgb = [number, number, number]

/** Warm gold, used until a wallpaper accent is known. */
export const FALLBACK_ACCENT: Rgb = [201, 154, 84]

const TRANSITION_MS = 500
const TICK_MS = 32

function hexToRgb(hex: string): Rgb | null {
  const m = /^#?([0-9a-f]{6})$/i.exec(hex.trim())
  if (!m) return null
  const h = m[1]
  return [parseInt(h.slice(0, 2), 16), parseInt(h.slice(2, 4), 16), parseInt(h.slice(4, 6), 16)]
}

function readJson(path: string): any {
  try {
    const [ok, bytes] = Gio.File.new_for_path(path).load_contents(null)
    return ok ? JSON.parse(new TextDecoder().decode(bytes)) : null
  } catch {
    return null
  }
}

function readAccent(): Rgb | null {
  const fromTemplate = readJson(PYWAL_JSON)?.variables?.accent_color
  if (typeof fromTemplate === "string") {
    const rgb = hexToRgb(fromTemplate)
    if (rgb) return rgb
  }
  const fromColors = readJson(COLORS_JSON)?.colors?.color4
  return typeof fromColors === "string" ? hexToRgb(fromColors) : null
}

export function blend(a: Rgb, b: Rgb, t: number): Rgb {
  return [0, 1, 2].map((i) => Math.round(a[i] + (b[i] - a[i]) * t)) as Rgb
}

function rgbToHsl([r, g, b]: Rgb): [number, number, number] {
  r /= 255
  g /= 255
  b /= 255
  const max = Math.max(r, g, b)
  const min = Math.min(r, g, b)
  const l = (max + min) / 2
  if (max === min) return [0, 0, l]
  const d = max - min
  const s = l > 0.5 ? d / (2 - max - min) : d / (max + min)
  const h = max === r ? (g - b) / d + (g < b ? 6 : 0) : max === g ? (b - r) / d + 2 : (r - g) / d + 4
  return [h / 6, s, l]
}

function hslToRgb(h: number, s: number, l: number): Rgb {
  if (s === 0) {
    const v = Math.round(l * 255)
    return [v, v, v]
  }
  const hue = (p: number, q: number, t: number) => {
    if (t < 0) t += 1
    if (t > 1) t -= 1
    if (t < 1 / 6) return p + (q - p) * 6 * t
    if (t < 1 / 2) return q
    if (t < 2 / 3) return p + (q - p) * (2 / 3 - t) * 6
    return p
  }
  const q = l < 0.5 ? l * (1 + s) : l + s - l * s
  const p = 2 * l - q
  return [hue(p, q, h + 1 / 3), hue(p, q, h), hue(p, q, h - 1 / 3)].map((v) => Math.round(v * 255)) as Rgb
}

/**
 * The accent's hue at a fixed light tone — used for anything that has to
 * stay readable on the dark panes (selection, slider fill, focus ring)
 * however dark or washed-out the wallpaper's own accent is.
 */
export function highlightOf(accent: Rgb): Rgb {
  const [h, s] = rgbToHsl(accent)
  return hslToRgb(h, Math.min(Math.max(s, 0.35), 0.75), 0.76)
}

let stable: Rgb | null = null
let from: Rgb | null = null
let to: Rgb | null = null
let startMs = 0
let sourceId = 0
// Held at module scope: GJS collects a FileMonitor nothing references,
// which silently ends the watch.
let monitors: Gio.FileMonitor[] = []
const listeners = new Set<(settled: boolean) => void>()

const nowMs = () => GLib.get_monotonic_time() / 1000

/** The accent to paint with right now — mid-sweep during a wallpaper change. */
export function currentAccent(): Rgb {
  if (to) {
    const t = Math.min((nowMs() - startMs) / TRANSITION_MS, 1)
    return blend(from ?? to, to, t * t * (3 - 2 * t))
  }
  if (!stable) stable = readAccent() ?? FALLBACK_ACCENT
  return stable
}

function begin(next: Rgb) {
  from = currentAccent()
  to = next
  startMs = nowMs()
  if (sourceId) GLib.source_remove(sourceId)
  sourceId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, TICK_MS, () => {
    const done = nowMs() - startMs >= TRANSITION_MS
    if (done) {
      stable = to
      from = to = null
      sourceId = 0
    }
    listeners.forEach((fn) => fn(done))
    return done ? GLib.SOURCE_REMOVE : GLib.SOURCE_CONTINUE
  })
}

/**
 * Calls `cb` on every frame of an accent sweep; `settled` is true on the
 * last one. Starts watching the wal cache on first use.
 */
export function onAccentChange(cb: (settled: boolean) => void) {
  listeners.add(cb)
  if (monitors.length) return
  let debounce = 0
  const changed = () => {
    // wal rewrites several files in a burst; read once it has gone quiet.
    if (debounce) GLib.source_remove(debounce)
    debounce = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 150, () => {
      debounce = 0
      const next = readAccent()
      if (next && next.join() !== (to ?? stable ?? []).join()) begin(next)
      return GLib.SOURCE_REMOVE
    })
  }
  for (const path of [PYWAL_JSON, COLORS_JSON]) {
    try {
      const m = Gio.File.new_for_path(path).monitor_file(Gio.FileMonitorFlags.NONE, null)
      m.connect("changed", changed)
      monitors.push(m)
    } catch (e) {
      console.error(e)
    }
  }
}
