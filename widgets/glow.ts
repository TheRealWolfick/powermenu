import Gtk from "gi://Gtk?version=4.0"
import { readAccentColor, watchAccentColor, blend, type Rgb } from "./walColor"

// "Light bulb" backlight used behind panels and item rows: a gold-white
// core diffusing out through rich amber into a deep brassy brown, staying
// fully inside each widget's own bounds (never bled via box-shadow past a
// border) so it reads as a lamp glowing through the translucent glass
// rather than a shadow cast outward. Mirrors the fallback in style.css —
// keep the two in sync.
const CORE = "247,230,194" // @bulbCore
const MID = "201,154,84" // @bulbMid
const EDGE: Rgb = [92, 69, 38] // @bulbEdge

// The "glass" tone (EDGE, above) picks up a slight tint from the current
// wallpaper's accent color — the lamp itself (CORE/MID) always stays warm
// gold, but the pane it shines through subtly reflects whatever's on
// screen. Border gets more of it than the fill since it's a thin line and
// can afford to read more distinctly.
const FILL_TINT_WEIGHT = 0.16
const BORDER_TINT_WEIGHT = 0.38

function tintedEdge(weight: number): Rgb {
  const accent = readAccentColor()
  return accent ? blend(EDGE, accent, weight) : EDGE
}

// Widgets built once at startup (every standalone panel, the script
// buttons) need to re-tint themselves when the wallpaper — and so the
// accent color — changes; grouped items (clipboard/notifications) already
// get a fresh read of it on every open since they're rebuilt each refresh.
// Lazily started so a plain `import` of this module has no side effect.
const accentSubscribers = new Set<() => void>()
// GJS doesn't keep a GObject alive just because a signal is connected to
// it — with nothing else referencing the FileMonitor it was liable to be
// garbage-collected shortly after creation, silently killing the watch.
let monitor: ReturnType<typeof watchAccentColor> | undefined

export function subscribeAccentColor(cb: () => void) {
  accentSubscribers.add(cb)
  if (!monitor) {
    monitor = watchAccentColor(() => accentSubscribers.forEach((fn) => fn()))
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
  const fill = tintedEdge(FILL_TINT_WEIGHT).join(",")
  const border = tintedEdge(BORDER_TINT_WEIGHT).join(",")

  const css = `* {
    background-color: rgba(${fill}, 0.1);
    border-color: rgba(${border}, 0.75);
    background-repeat: repeat, no-repeat;
    background-image: ${FROST_TEXTURE}, radial-gradient(
      circle ${Math.round(s5)}px at ${x}px ${y}px,
      rgba(${CORE}, 0.3) 0px,
      rgba(${CORE}, 0.24) ${Math.round(CORE_SIZE)}px,
      rgba(${MID}, 0.2) ${Math.round(s2)}px,
      rgba(${MID}, 0.11) ${Math.round(s3)}px,
      rgba(${fill}, 0.1) ${Math.round(s4)}px,
      rgba(${fill}, 0.1) ${Math.round(s5)}px
    );
  }`
  const provider = new Gtk.CssProvider()
  provider.load_from_string(css)
  // USER priority so this per-instance override always wins over the
  // shared .panel-card/.clipboard-item/.event-row rule in style.css,
  // regardless of selector specificity.
  widget.get_style_context().add_provider(provider, Gtk.STYLE_PROVIDER_PRIORITY_USER)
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
