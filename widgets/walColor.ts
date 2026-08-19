import Gio from "gi://Gio?version=2.0"
import GLib from "gi://GLib?version=2.0"

// next-wallpaper (see /usr/bin/next-wallpaper) runs `wal` on every
// wallpaper change, which re-renders every template under
// ~/.config/wal/templates/ — including pywal.json, whose "accent_color"
// field is already the color this rice's own theming treats as *the*
// accent (mapped from color12, matching color4's value for the "wal"
// backend). Reusing it here — rather than reaching into colors.json and
// picking an index ourselves — keeps the panels' tint consistent with
// whatever the rest of the desktop already calls "accent".
const PYWAL_JSON = GLib.build_filenamev([GLib.get_home_dir(), ".cache", "wal", "pywal.json"])

export type Rgb = [number, number, number]

function hexToRgb(hex: string): Rgb {
  const h = hex.replace("#", "")
  return [parseInt(h.slice(0, 2), 16), parseInt(h.slice(2, 4), 16), parseInt(h.slice(4, 6), 16)]
}

/** The current wallpaper's accent color, or null if pywal hasn't run yet. */
export function readAccentColor(): Rgb | null {
  try {
    const [ok, bytes] = Gio.File.new_for_path(PYWAL_JSON).load_contents(null)
    if (!ok) return null
    const parsed = JSON.parse(new TextDecoder().decode(bytes))
    const hex: string | undefined = parsed?.variables?.accent_color
    return hex ? hexToRgb(hex) : null
  } catch {
    return null
  }
}

/** `base` blended toward `tint` by `weight` (0 = pure base, 1 = pure tint). */
export function blend(base: Rgb, tint: Rgb, weight: number): Rgb {
  return [0, 1, 2].map((i) => Math.round(base[i] + (tint[i] - base[i]) * weight)) as Rgb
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
  let h: number
  switch (max) {
    case r:
      h = (g - b) / d + (g < b ? 6 : 0)
      break
    case g:
      h = (b - r) / d + 2
      break
    default:
      h = (r - g) / d + 4
  }
  return [h / 6, s, l]
}

function hslToRgb(h: number, s: number, l: number): Rgb {
  if (s === 0) {
    const v = Math.round(l * 255)
    return [v, v, v]
  }
  const hue2rgb = (p: number, q: number, t: number) => {
    if (t < 0) t += 1
    if (t > 1) t -= 1
    if (t < 1 / 6) return p + (q - p) * 6 * t
    if (t < 1 / 2) return q
    if (t < 2 / 3) return p + (q - p) * (2 / 3 - t) * 6
    return p
  }
  const q = l < 0.5 ? l * (1 + s) : l + s - l * s
  const p = 2 * l - q
  return [hue2rgb(p, q, h + 1 / 3), hue2rgb(p, q, h), hue2rgb(p, q, h - 1 / 3)].map((v) =>
    Math.round(v * 255),
  ) as Rgb
}

/**
 * `base` recolored to `accent`'s hue and saturation, keeping `base`'s own
 * lightness. Used to re-theme the panels' fixed warm-gold "light bulb"
 * ramp (bright core -> amber mid -> dark edge) onto whatever hue the
 * current wallpaper's accent color carries, without flattening the ramp's
 * own light-to-dark falloff.
 */
export function matchHue(base: Rgb, accent: Rgb): Rgb {
  const [, , l] = rgbToHsl(base)
  const [h, s] = rgbToHsl(accent)
  return hslToRgb(h, s, l)
}

/**
 * Calls `onChange` whenever pywal regenerates its cache (i.e. whenever
 * next-wallpaper runs), so already-built widgets can re-tint themselves —
 * see subscribeAccentColor() in glow.ts, which is what widgets actually
 * use; this is the low-level watch it's built on.
 */
export function watchAccentColor(onChange: () => void): Gio.FileMonitor {
  const monitor = Gio.File.new_for_path(PYWAL_JSON).monitor_file(Gio.FileMonitorFlags.NONE, null)
  monitor.connect("changed", (_m, _f, _of, event) => {
    if (event === Gio.FileMonitorEvent.CHANGES_DONE_HINT) onChange()
  })
  return monitor
}
