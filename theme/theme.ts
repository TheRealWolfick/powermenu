import Gtk from "gi://Gtk?version=4.0"
import Gdk from "gi://Gdk?version=4.0"
import { blend, currentAccent, highlightOf, onAccentChange, type Rgb } from "./accent"

// Everything colour-related that changes at runtime lives in one
// display-wide stylesheet, regenerated as a whole:
//
//  - named colours (@accent, @hi, @edge, @paneBg) that style.css refers to,
//    so a wallpaper change or an opacity change restyles every widget
//    without touching them individually;
//  - one background rule per pane (matched by widget name) placing the
//    shared "lamp": a single light source in band coordinates, so the
//    panes read as one sheet of glass cut into tiles rather than each
//    having its own bulb.

/**
 * How a pane's background is painted, from most to least see-through:
 *
 *  - glass:   translucent (the configured opacity) over blur, frost grain
 *             and the full lamp glow. The wallpaper tints everything.
 *  - frosted: nearly opaque, same grain, a dimmer lamp. Keeps the glass
 *             character but the wallpaper barely shows.
 *  - matte:   fully opaque and smooth — no grain, no blur showing through —
 *             with only a faint wash of the accent. Easiest to read.
 *  - flat:    fully opaque, one plain colour, no lamp at all.
 */
export type Surface = "glass" | "frosted" | "matte" | "flat"
export const SURFACES: Surface[] = ["glass", "frosted", "matte", "flat"]

/** A pane's position inside the band, keyed by its widget name. */
export type LampTarget = { name: string; x: number; y: number; surface?: Surface }

const PANE_BASE: Rgb = [19, 16, 25]
const EDGE_BASE: Rgb = [11, 9, 16]

let provider: Gtk.CssProvider | null = null
let opacity = 0.88
let targets: LampTarget[] = []
let focal = { x: 600, y: 90, radius: 1400 }

function render() {
  const accent = currentAccent()
  const hi = highlightOf(accent)
  const edge = blend(EDGE_BASE, accent, 0.3)
  const frost = `url("file://${SRC}/assets/frost.png")`
  const pane = PANE_BASE.join(",")
  const lamp = targets
    .map(({ name, x, y, surface = "glass" }) => {
      const at = `circle ${focal.radius}px at ${Math.round(focal.x - x)}px ${Math.round(focal.y - y)}px`
      const glow = (core: number, mid: number) =>
        `radial-gradient(${at}, alpha(@accent, ${core}), alpha(@accent, ${mid}) 42%, alpha(@accent, 0))`
      switch (surface) {
        case "flat":
          return `#${name} { background-color: rgb(${pane}); background-image: none; }`
        case "matte":
          return `#${name} { background-color: rgb(${pane}); background-repeat: no-repeat; background-image: ${glow(0.1, 0.035)}; }`
        case "frosted":
          return `#${name} { background-color: rgba(${pane}, ${Math.max(opacity, 0.96)}); background-repeat: repeat, no-repeat; background-image: ${frost}, ${glow(0.15, 0.05)}; }`
        default:
          return `#${name} { background-color: rgba(${pane}, ${opacity}); background-repeat: repeat, no-repeat; background-image: ${frost}, ${glow(0.24, 0.08)}; }`
      }
    })
    .join("\n")
  const css = `@define-color accent rgb(${accent.join(",")});
@define-color hi rgb(${hi.join(",")});
@define-color edge rgb(${edge.join(",")});
@define-color paneBg rgba(${PANE_BASE.join(",")}, ${opacity});
${lamp}`
  if (!provider) {
    provider = new Gtk.CssProvider()
    Gtk.StyleContext.add_provider_for_display(
      Gdk.Display.get_default()!,
      provider,
      // Above the app stylesheet so these definitions are the ones in force.
      Gtk.STYLE_PROVIDER_PRIORITY_USER + 1,
    )
    onAccentChange((settled) => {
      // A new wallpaper "relights the room": once the colour has settled
      // the lamp also moves to a new spot.
      if (settled) relight()
      render()
    })
  }
  provider.load_from_string(css)
}

let band = { w: 2224, h: 768 }

function relight() {
  focal = {
    x: (0.2 + Math.random() * 0.6) * band.w,
    y: (0.08 + Math.random() * 0.18) * band.h,
    radius: Math.round(band.w * 0.65),
  }
}

/** Sets the band size the lamp is positioned within and picks a focal point. */
export function setBand(w: number, h: number) {
  band = { w, h }
  relight()
  render()
}

export function setLampTargets(next: LampTarget[]) {
  targets = next
  render()
}

/** Pane background opacity, clamped to the range the blur rule supports. */
export function setOpacity(value: number) {
  opacity = Math.min(1, Math.max(0.5, value))
  render()
}

/** The highlight colour as 0..1 components, for Cairo drawing. */
export function highlightRgb(): [number, number, number] {
  const [r, g, b] = highlightOf(currentAccent())
  return [r / 255, g / 255, b / 255]
}

/** Runs `cb` whenever the accent changes, for widgets that draw with Cairo. */
export function onThemeChange(cb: () => void) {
  onAccentChange(() => cb())
}
