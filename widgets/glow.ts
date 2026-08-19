import GLib from "gi://GLib?version=2.0"
import Gtk from "gi://Gtk?version=4.0"
import { readAccentColor, watchAccentColor, blend, matchHue, type Rgb } from "./walColor"

// "Light bulb" backlight used behind panels and item rows: a bright core
// diffusing out through a mid tone into a dark edge, staying fully inside
// each widget's own bounds (never bled via box-shadow past a border) so it
// reads as a lamp glowing through translucent glass rather than a shadow
// cast outward. These are the *fallback* hues — a warm gold-white bulb —
// used until the current wallpaper's accent color is known; once it is,
// every stop is recolored onto that accent's hue via matchHue() below, so
// the whole glow (not just the glass edge) reads as the wallpaper's theme
// color while keeping this same bright->dark falloff. Mirrors the fallback
// in style.css — keep the two in sync.
const CORE_BASE: Rgb = [247, 230, 194] // @bulbCore
const MID_BASE: Rgb = [201, 154, 84] // @bulbMid
const EDGE_BASE: Rgb = [92, 69, 38] // @bulbEdge

// How long a recolor takes to sweep from the old accent to the new one
// after a wallpaper change, instead of snapping instantly.
const TRANSITION_MS = 500
const TICK_MS = 16

// The accent actually in use once any transition has settled — read lazily
// on first use so a plain `import` of this module has no side effect.
let stableAccent: Rgb | null = null
let animFrom: Rgb | null = null
let animTo: Rgb | null = null
let animStartMs = 0
let animSourceId = 0

function easeInOut(t: number): number {
  return t * t * (3 - 2 * t)
}

/** The accent color to paint with right now — mid-sweep during a transition. */
function currentAccent(): Rgb | null {
  if (animTo) {
    const t = Math.min((GLib.get_monotonic_time() / 1000 - animStartMs) / TRANSITION_MS, 1)
    return animFrom ? blend(animFrom, animTo, easeInOut(t)) : animTo
  }
  if (stableAccent === null) stableAccent = readAccentColor()
  return stableAccent
}

// Widgets built once at startup (every standalone panel, the script
// buttons) need to re-tint themselves when the wallpaper — and so the
// accent color — changes; grouped items (clipboard/notifications) get a
// fresh read of it on every open since they're rebuilt each refresh, but
// also subscribe so an *already-open* stack still updates when a change
// lands while it's showing (see Clipboard.tsx / Notifications.tsx).
const accentSubscribers = new Set<() => void>()
// The small, permanent set of widgets (standalone panels, script buttons —
// never destroyed for the app's lifetime) that get repainted every
// animation tick, at their existing focal point, for a smooth sweep.
// Clipboard/notification rows are excluded on purpose: they're destroyed
// and rebuilt on every refresh, so tracking them here forever would leak;
// they simply pick up the settled color via accentSubscribers instead.
const tickTargets = new Set<Gtk.Widget>()
// Last (x, y, radius) passed to applyGlow for each widget — a WeakMap so
// entries vanish on their own once a widget is destroyed, no manual
// cleanup needed. Lets the tick loop repaint color only, without re-
// randomizing the focal point the way a full reposition call would.
const lastGeometry = new WeakMap<Gtk.Widget, { x: number; y: number; radius: number }>()
// One CssProvider reused per widget (instead of piling on a new one every
// tick) — GTK has to re-cascade every provider on a widget on each change,
// so leaving old ones attached made a 500ms sweep add ~30 stacked
// providers per widget and visibly stutter.
const providers = new WeakMap<Gtk.Widget, Gtk.CssProvider>()

// GJS doesn't keep a GObject alive just because a signal is connected to
// it — with nothing else referencing the FileMonitor it was liable to be
// garbage-collected shortly after creation, silently killing the watch.
let monitor: ReturnType<typeof watchAccentColor> | undefined

/** Starts (or redirects, if one is already running) a sweep to `to`. */
function beginTransition(to: Rgb) {
  animFrom = currentAccent()
  animTo = to
  animStartMs = GLib.get_monotonic_time() / 1000
  if (animSourceId) GLib.source_remove(animSourceId)
  animSourceId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, TICK_MS, () => {
    for (const widget of tickTargets) {
      const g = lastGeometry.get(widget)
      if (g) applyGlow(widget, g.x, g.y, g.radius)
    }
    if (GLib.get_monotonic_time() / 1000 - animStartMs >= TRANSITION_MS) {
      stableAccent = animTo
      animFrom = null
      animTo = null
      animSourceId = 0
      // Runs once, now that the color has fully settled: repositions each
      // standalone panel/script button to a new random focal point (the
      // pre-existing "wallpaper change relights the room" behavior) and
      // lets clipboard/notifications rebuild with the final color.
      accentSubscribers.forEach((fn) => fn())
      return GLib.SOURCE_REMOVE
    }
    return GLib.SOURCE_CONTINUE
  })
}

/**
 * Registers `cb` to run once whenever the wallpaper's accent color changes
 * and its transition settles. Pass `widget` for anything built once at
 * startup that should also smoothly repaint (at its current focal point)
 * on every tick of the sweep, not just at the end — every standalone panel
 * and script button does this; clipboard/notification rows, rebuilt fresh
 * on each refresh, omit it and just pick up the settled color.
 */
export function subscribeAccentColor(cb: () => void, widget?: Gtk.Widget) {
  accentSubscribers.add(cb)
  if (widget) tickTargets.add(widget)
  if (!monitor) {
    monitor = watchAccentColor(() => {
      const next = readAccentColor()
      if (next) beginTransition(next)
    })
  }
}

// Frosted-glass grain, laid over the gradient on every glow so light reads
// as diffusing through a textured pane rather than a flat wash. Large
// transparency baked into the PNG itself (see assets/frost.png) — GTK CSS
// has no blend-mode to fake that at paint time. Hardcoded rather than
// derived from cwd: Hyprland's exec-once launches `ags run` with an
// absolute project path and an unrelated working directory. Needs the
// file:// scheme — GTK4's CSS url() silently no-ops on a bare path.
const FROST_TEXTURE = 'url("file:///home/wolfick/Git/wufufu-powermenu/assets/frost.png")'

// The bulb's solid core.
const CORE_SIZE = 26

// Beyond the core, the glow falls off in four bands whose *physical* width
// follows a non-linear 1:3:9:27 ratio — wide and gentle right past the
// core, progressively tighter toward the outer edge, so light reads as
// spreading broadly near the source and cutting off more sharply at its
// limit rather than fading at a constant rate.
const BAND_UNITS = [27, 9, 3, 1]
const BAND_UNIT_TOTAL = BAND_UNITS.reduce((a, b) => a + b, 0)

/**
 * Paints the bulb glow on `widget`, centered at (x, y) — pixels relative to
 * the widget's own top-left corner — reaching out to `radius` px total.
 *
 * Several widgets that are really one logical group (e.g. every clipboard
 * row, or the two wallpaper buttons) are each a separate layer-shell window
 * because Hyprland only blurs whole surfaces. To still read as a single
 * light source across the group, callers compute one shared focal point in
 * the group's own local coordinate space and pass each member's offset
 * within it — see Clipboard.tsx / Notifications.tsx / Panels.tsx.
 */
export function applyGlow(widget: Gtk.Widget, x: number, y: number, radius: number) {
  const bandSpan = Math.max(radius - CORE_SIZE, BAND_UNIT_TOTAL)
  const unit = bandSpan / BAND_UNIT_TOTAL

  let stop = CORE_SIZE
  const bandStops: number[] = []
  for (const units of BAND_UNITS) {
    stop += units * unit
    bandStops.push(stop)
  }
  const [s2, s3, s4, s5] = bandStops
  const accent = currentAccent()
  const core = (accent ? matchHue(CORE_BASE, accent) : CORE_BASE).join(",")
  const mid = (accent ? matchHue(MID_BASE, accent) : MID_BASE).join(",")
  const edge = (accent ? matchHue(EDGE_BASE, accent) : EDGE_BASE).join(",")

  const css = `* {
    background-color: rgba(${edge}, 0.1);
    border-color: rgba(${edge}, 0.75);
    background-repeat: repeat, no-repeat;
    background-image: ${FROST_TEXTURE}, radial-gradient(
      circle ${Math.round(s5)}px at ${x}px ${y}px,
      rgba(${core}, 0.3) 0px,
      rgba(${core}, 0.24) ${Math.round(CORE_SIZE)}px,
      rgba(${mid}, 0.2) ${Math.round(s2)}px,
      rgba(${mid}, 0.11) ${Math.round(s3)}px,
      rgba(${edge}, 0.1) ${Math.round(s4)}px,
      rgba(${edge}, 0.1) ${Math.round(s5)}px
    );
  }`
  lastGeometry.set(widget, { x, y, radius })
  let provider = providers.get(widget)
  if (!provider) {
    provider = new Gtk.CssProvider()
    providers.set(widget, provider)
    // USER priority so this per-instance override always wins over the
    // shared .panel-card/.clipboard-item/.event-row rule in style.css,
    // regardless of selector specificity.
    widget.get_style_context().add_provider(provider, Gtk.STYLE_PROVIDER_PRIORITY_USER)
  }
  provider.load_from_string(css)
}

/** A random point in the top 10%-30% band of `size` — never dead center. */
export function randomFocal(size: number): number {
  return (0.1 + Math.random() * 0.2) * size
}

/** A random point across the middle of `size`, avoiding the very edges. */
export function randomAcross(size: number): number {
  return (0.15 + Math.random() * 0.7) * size
}

/** Cumulative offset (from the group's leading edge) and size of each member of a group. */
export type GroupMember = { offset: number; size: number }

/**
 * The span (total extent) and a fade radius for a group of separately
 * windowed members stacked along one axis (e.g. the clipboard column, or
 * the two wallpaper buttons). Doesn't pick the focal point itself — the
 * conversion from "where in the group" to "where in this particular
 * member's own local coordinates" differs by axis (see Clipboard.tsx's
 * bottom-anchored math vs. Panels.tsx's left-anchored math), so callers
 * pick the point with randomFocal/randomAcross and do that conversion.
 */
export function groupSpan(members: GroupMember[]) {
  const span = members.length ? Math.max(...members.map((m) => m.offset + m.size)) : 0
  const radius = Math.max(span * 0.9, 160)
  return { span, radius }
}
