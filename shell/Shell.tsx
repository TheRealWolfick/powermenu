import { Astal, Gtk, Gdk } from "ags/gtk4"
import app from "ags/gtk4/app"
import { exec } from "ags/process"
import { loadLayout, loadState, saveState } from "../layout/config"
import { buildPage, type BuiltPage } from "../layout/Deck"
import { Key } from "../panes/Pane"
import { setBand, setLampTargets, setOpacity } from "../theme/theme"
import { createPowerButtons } from "./PowerButtons"

const { TOP, BOTTOM, LEFT, RIGHT } = Astal.WindowAnchor

/** Distance from the screen edge to the band and corner controls: the width of the dark border. */
const MARGIN = 40
const RAIL_WIDTH = 56

/**
 * The whole menu is one layer-shell surface: backdrop, the tiled band,
 * the page rail and the corner controls. (It used to be ~25 surfaces, one
 * per panel and per list row, because Hyprland blurs whole surfaces; the
 * `ignore_alpha` layer rule now limits blur to the opaque panes instead.)
 * One surface means one keyboard focus, so Esc/Tab work from anywhere.
 */
export function createShell() {
  const layout = loadLayout()
  const state = loadState()
  setOpacity(layout.opacity)

  let win: Astal.Window
  let band: Gtk.Box
  let stack: Gtk.Stack
  let sizedFor = ""
  const railButtons = new Map<string, Gtk.Button>()

  const hide = () => {
    if (!win.visible) return
    power.disarm()
    current().panes.forEach((p) => p.inst.onHide?.())
    win.visible = false
  }

  const power = createPowerButtons(hide)
  const pages: BuiltPage[] = layout.pages.map((page) => buildPage(page, { close: hide }))
  let currentId = pages.some((p) => p.page.id === state.lastPage) ? state.lastPage! : pages[0].page.id

  const current = () => pages.find((p) => p.page.id === currentId)!

  function updateLamp() {
    const offset = RAIL_WIDTH + layout.gap
    setLampTargets([
      { name: "rail", x: 0, y: 0 },
      ...current()
        .lampTargets()
        .map((t) => ({ ...t, x: t.x + offset })),
    ])
  }

  /** Index of the pane holding keyboard focus on the current page, or -1. */
  function focusedPane(): number {
    const focus = win.get_focus()
    if (!focus) return -1
    return current().panes.findIndex((p) => focus === p.frame || focus.is_ancestor(p.frame))
  }

  function focusPane(index: number) {
    const list = current().panes
    if (list.length === 0) return
    const pane = list[((index % list.length) + list.length) % list.length]
    if (pane.inst.focus) pane.inst.focus()
    else pane.frame.child_focus(Gtk.DirectionType.TAB_FORWARD)
  }

  /** Where focus lands when a page opens: a pane that accepts typing, else the first. */
  function focusDefault() {
    const list = current().panes
    const typed = list.findIndex((p) => p.inst.type)
    focusPane(typed >= 0 ? typed : 0)
  }

  function setPage(id: string) {
    const next = pages.find((p) => p.page.id === id)
    if (!next) return false
    if (id !== currentId) {
      if (win.visible) current().panes.forEach((p) => p.inst.onHide?.())
      currentId = id
      // Remembered across close/reopen and across restarts.
      saveState({ ...state, lastPage: id })
      if (win.visible) next.panes.forEach((p) => p.inst.onShow?.())
    }
    stack.visibleChildName = id
    for (const [pageId, button] of railButtons) {
      if (pageId === id) button.add_css_class("active")
      else button.remove_css_class("active")
    }
    updateLamp()
    if (win.visible) focusDefault()
    return true
  }

  function stepPage(delta: number) {
    const i = pages.findIndex((p) => p.page.id === currentId)
    setPage(pages[(i + delta + pages.length) % pages.length].page.id)
  }

  function focusedMonitor(): Gdk.Monitor {
    const monitors = app.get_monitors()
    try {
      // Asked of Hyprland directly at open time (a few ms): GDK has no
      // notion of which output has focus.
      const list = JSON.parse(exec(["hyprctl", "monitors", "-j"])) as { name: string; focused: boolean }[]
      const name = list.find((m) => m.focused)?.name
      return monitors.find((m) => m.get_connector() === name) ?? monitors[0]
    } catch {
      return monitors[0]
    }
  }

  /** Sizes the band for `monitor`: full width inside the border, half the height. */
  function fit(monitor: Gdk.Monitor) {
    const geo = monitor.get_geometry()
    const key = `${geo.width}x${geo.height}`
    if (key === sizedFor) return
    sizedFor = key
    const bandW = geo.width - 2 * MARGIN
    const bandH = Math.round(geo.height / 2)
    band.set_size_request(bandW, bandH)
    for (const p of pages) p.layout(bandW - RAIL_WIDTH - layout.gap, bandH, layout.gap)
    setBand(bandW, bandH)
    updateLamp()
  }

  function show() {
    if (win.visible) return
    const monitor = focusedMonitor()
    win.gdkmonitor = monitor
    fit(monitor)
    current().panes.forEach((p) => p.inst.onShow?.())
    win.visible = true
    focusDefault()
  }

  function onKey(_c: Gtk.EventControllerKey, keyval: number, _code: number, mods: Gdk.ModifierType) {
    const ctrl = (mods & Gdk.ModifierType.CONTROL_MASK) !== 0
    const alt = (mods & Gdk.ModifierType.ALT_MASK) !== 0
    const shift = (mods & Gdk.ModifierType.SHIFT_MASK) !== 0
    const superKey = (mods & Gdk.ModifierType.SUPER_MASK) !== 0
    const activates = keyval === Gdk.KEY_Return || keyval === Gdk.KEY_KP_Enter || keyval === Gdk.KEY_space

    if (keyval === Gdk.KEY_Escape) {
      // Esc backs out one step at a time: pending power confirmation,
      // then whatever a pane wants cleared (the search query), then close.
      if (power.disarm()) return true
      if (current().panes.some((p) => p.inst.escape?.())) return true
      hide()
      return true
    }
    // Any other key cancels a pending power confirmation.
    if (!activates) power.disarm()

    const isTab = keyval === Gdk.KEY_Tab || keyval === Gdk.KEY_ISO_Left_Tab
    if (isTab && ctrl) {
      stepPage(shift ? -1 : 1)
      return true
    }
    if (isTab) {
      const i = focusedPane()
      focusPane(i < 0 ? 0 : i + (shift ? -1 : 1))
      return true
    }
    const digit = keyval >= Gdk.KEY_1 && keyval <= Gdk.KEY_9 ? keyval - Gdk.KEY_1 : -1
    if (digit >= 0 && ctrl) {
      if (digit < pages.length) setPage(pages[digit].page.id)
      return true
    }
    if (digit >= 0 && alt) {
      if (digit < current().panes.length) focusPane(digit)
      return true
    }

    // Typing anywhere searches: printable keys pressed while no text
    // field has focus are handed to the first pane that takes text.
    if (!ctrl && !alt && !superKey) {
      const focus = win.get_focus()
      const inText = focus instanceof Gtk.Text || focus instanceof Gtk.Entry
      const code = Gdk.keyval_to_unicode(keyval)
      if (!inText && code > 32 && code !== 127) {
        const target = current().panes.find((p) => p.inst.type)
        if (target) {
          target.inst.type!(String.fromCodePoint(code))
          return true
        }
      }
    }
    return false
  }

  win = (
    <window
      name="deck"
      namespace="wufufu-deck"
      class="deck-window"
      anchor={TOP | BOTTOM | LEFT | RIGHT}
      exclusivity={Astal.Exclusivity.IGNORE}
      layer={Astal.Layer.OVERLAY}
      // The menu owns the keyboard while open; that is what makes Esc and
      // Tab reliable no matter what was clicked last.
      keymode={Astal.Keymode.EXCLUSIVE}
      application={app}
      visible={false}
    >
      <Gtk.EventControllerKey propagationPhase={Gtk.PropagationPhase.CAPTURE} onKeyPressed={onKey} />
      <overlay>
        <box class="backdrop" hexpand vexpand>
          <Gtk.GestureClick onPressed={hide} />
        </box>
        <box
          $type="overlay"
          class="band"
          halign={Gtk.Align.CENTER}
          valign={Gtk.Align.CENTER}
          spacing={layout.gap}
          $={(self) => (band = self)}
        >
          <box name="rail" class="pane rail" orientation={Gtk.Orientation.VERTICAL} spacing={6} widthRequest={RAIL_WIDTH}>
            {pages.map(({ page }) => (
              <button
                class="rail-btn"
                tooltipText={page.name}
                $={(self) => railButtons.set(page.id, self)}
                onClicked={() => setPage(page.id)}
              >
                <box orientation={Gtk.Orientation.VERTICAL} spacing={3}>
                  <image iconName={page.icon} pixelSize={20} />
                  <label class="rail-label" label={page.name} ellipsize={3} maxWidthChars={7} />
                </box>
              </button>
            ))}
            <label class="key" label="^Tab" halign={Gtk.Align.CENTER} visible={pages.length > 1} />
          </box>
          <stack
            hexpand
            transitionType={Gtk.StackTransitionType.CROSSFADE}
            transitionDuration={120}
            $={(self) => {
              stack = self
              for (const p of pages) self.add_named(p.widget, p.page.id)
            }}
          />
        </box>
        <box
          $type="overlay"
          class="legend"
          spacing={8}
          halign={Gtk.Align.START}
          valign={Gtk.Align.END}
          marginStart={MARGIN + 4}
          marginBottom={MARGIN + 22}
        >
          <Key label="Esc" />
          <label label="close" />
          <Key label="Tab" />
          <label label="next pane" />
          <Key label="Ctrl+Tab" />
          <label label="next page" />
          <Key label="Alt+1…9" />
          <label label="jump to pane" />
        </box>
        <box $type="overlay" halign={Gtk.Align.END} valign={Gtk.Align.END} marginEnd={MARGIN} marginBottom={MARGIN}>
          {power.widget}
        </box>
      </overlay>
    </window>
  ) as Astal.Window

  setPage(currentId)

  return {
    show,
    hide,
    toggle: () => (win.visible ? hide() : show()),
    /** Switches page by id or by 1-based position; false if there is no such page. */
    page(arg: string) {
      const n = Number(arg)
      const byIndex = Number.isInteger(n) && n >= 1 && n <= pages.length ? pages[n - 1].page.id : null
      return setPage(byIndex ?? arg)
    },
    pages: () => pages.map((p) => p.page.id),
  }
}
