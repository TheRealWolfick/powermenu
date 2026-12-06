import { Astal, Gtk, Gdk } from "ags/gtk4"
import app from "ags/gtk4/app"
import { exec } from "ags/process"
import cairo from "cairo"
import {
  defaultHomeTree,
  getState,
  loadLayout,
  saveLayout,
  updateState,
  type Layout,
  type Page,
} from "../layout/config"
import { buildFilesPage } from "../files/FilesPage"
import { buildPage, type BuiltPage, type Zone } from "../layout/Deck"
import { remove } from "../layout/tree"
import { createShelf, createToolbar, PAGE_ICONS } from "../edit/EditBar"
import { detached, Key } from "../panes/Pane"
import { setBand, setLampTargets, setOpacity, type Surface, type Texture } from "../theme/theme"
import { createPowerButtons } from "./PowerButtons"

const { TOP, BOTTOM, LEFT, RIGHT } = Astal.WindowAnchor

/** Distance from the screen edge to the band and corner controls: the width of the dark border. */
const MARGIN = 40
const RAIL_WIDTH = 56
const SHELF_HEIGHT = 210
const PAGE_TRANSITION_MS = 240

/**
 * The whole menu is one layer-shell surface: backdrop, the tiled band,
 * the page rail and the corner controls. (It used to be ~25 surfaces, one
 * per panel and per list row, because Hyprland blurs whole surfaces; the
 * `ignore_alpha` layer rule now limits blur to the opaque panes instead.)
 * One surface means one keyboard focus, so Esc/Tab work from anywhere.
 *
 * Configure mode edits `layout` in place and live; Done writes it to
 * disk, Cancel restores the copy taken on entry.
 */
export function createShell() {
  let layout: Layout = loadLayout()
  setOpacity(layout.opacity)

  let win: Astal.Window
  let band: Gtk.Box
  let rail: Gtk.Box
  let stack: Gtk.Stack
  let legend: Gtk.Box
  let configure: Gtk.Button
  let bandSize = { w: 0, h: 0 }
  let sizedFor = ""
  let editing = false
  /** True while a drag is on its way out of the menu (see setSteppedAside). */
  let steppedAside = false
  /** The layout as it was when configure mode opened, for Cancel. */
  let snapshot = ""
  let pages: BuiltPage[] = []
  let currentId = getState().lastPage ?? ""
  const railButtons = new Map<string, { button: Gtk.Button; label: Gtk.Label; image: Gtk.Image }>()

  const current = () => pages.find((p) => p.page.id === currentId) ?? pages[0]
  const pageWidth = () => bandSize.w - RAIL_WIDTH - layout.gap

  function hide() {
    if (!win.visible) return
    if (editing) leaveEdit(false)
    power.disarm()
    current().hide()
    win.visible = false
    // Only once the surface is gone, so that it takes effect the next time
    // the menu opens: asking for the keyboard back and then closing in the
    // same breath leaves the window underneath deaf to the next click.
    setSteppedAside(false)
  }

  const power = createPowerButtons(hide)

  /**
   * Makes the compositor hand the keyboard back to the menu, by dropping
   * and immediately re-requesting exclusive keyboard focus (see
   * PaneCtx.regrab for why this is needed after a drag).
   */
  function regrab() {
    if (!win.visible) return
    win.keymode = Astal.Keymode.ON_DEMAND
    setTimeout(() => {
      if (win.visible) win.keymode = Astal.Keymode.EXCLUSIVE
    }, 50)
  }

  /**
   * Steps aside for a drag on its way out of the menu (PaneCtx.dragOut):
   * nothing is drawn, the pointer falls through to the windows below, and
   * the keyboard is given up — while the menu holds it exclusively the
   * compositor keeps the pointer on the menu too. The surface itself stays
   * mapped: the drag belongs to it and would end if it went away.
   */
  function setSteppedAside(aside: boolean) {
    if (aside === steppedAside) return
    steppedAside = aside
    const region = new cairo.Region()
    // Empty takes no input at all; a rectangle larger than any screen takes
    // it all back (the surface may be unmapped by now, and have no size).
    if (!aside) region.unionRectangle({ x: 0, y: 0, width: 1 << 15, height: 1 << 15 })
    win.get_surface()?.set_input_region(region)
    if (aside) win.add_css_class("stepped-aside")
    else win.remove_css_class("stepped-aside")
    win.keymode = aside ? Astal.Keymode.NONE : Astal.Keymode.EXCLUSIVE
  }

  const dragOut = {
    begin: () => setSteppedAside(true),
    end(dropped: boolean) {
      if (!steppedAside) return
      // Dropped on a window: the menu has done its job. Dropped on nothing:
      // come back as it was, keyboard included.
      if (dropped) hide()
      else setSteppedAside(false)
    },
  }

  function updateLamp() {
    if (!pages.length) return
    const offset = RAIL_WIDTH + layout.gap
    const { surface, texture } = layout
    setLampTargets([
      { name: "rail", x: 0, y: 0, surface, texture },
      // The shelf sits above the band, so its lamp position is negative.
      // Always plain: it is a tool, and its small text has to stay readable
      // whatever background the page underneath is using.
      { name: "shelf", x: 0, y: -Math.round(bandSize.h / 2), surface: "matte", texture: "none" },
      // Every page, not just the one showing: during a page transition both
      // are on screen, and a page whose panes had just lost their background
      // rule would visibly change mid-slide.
      ...pages.flatMap((p) => p.lampTargets().map((t) => ({ ...t, x: t.x + offset, surface, texture }))),
    ])
  }

  function refreshEditUi() {
    if (!editing || !pages.length) return
    const { page } = current()
    shelf.update({
      name: page.name,
      icon: page.icon,
      removable: !page.builtin,
      editable: current().editable,
      placed: current().widgets(),
    })
    toolbar.setWarnings(current().warnings())
    toolbar.setSurface(layout.surface, layout.texture)
  }

  /** Runs after any page relayouts itself. */
  function pageChanged() {
    updateLamp()
    refreshEditUi()
  }

  // Pages are also built long after startup (a new page, Cancel), outside
  // the JSX tree, so each gets a scope of its own.
  const make = (page: Page) =>
    detached(() => (page.kind === "files" ? buildFilesPage : buildPage)(page, { close: hide, regrab, dragOut }, pageChanged))

  /** Index of the pane holding keyboard focus on the current page, or -1. */
  function focusedPane(): number {
    const focus = win.get_focus()
    if (!focus) return -1
    return current()
      .panes()
      .findIndex((p) => focus === p.frame || focus.is_ancestor(p.frame))
  }

  function focusPane(index: number) {
    const list = current().panes()
    if (list.length === 0) return
    const pane = list[((index % list.length) + list.length) % list.length]
    if (pane.inst.focus) pane.inst.focus()
    else pane.frame.child_focus(Gtk.DirectionType.TAB_FORWARD)
  }

  /** Where focus lands when a page opens: a pane that accepts typing, else the first. */
  function focusDefault() {
    if (editing) return
    if (current().focus) return current().focus!()
    const list = current().panes()
    const typed = list.findIndex((p) => p.inst.type)
    focusPane(typed >= 0 ? typed : 0)
  }

  function setPage(id: string) {
    const next = pages.find((p) => p.page.id === id)
    if (!next) return false
    const from = pages.findIndex((p) => p.page.id === currentId)
    const to = pages.indexOf(next)
    const switching = id !== currentId && win.visible
    if (id !== currentId) {
      if (win.visible) pages[from]?.hide()
      currentId = id
      // Remembered across close/reopen and across restarts.
      updateState({ lastPage: id })
    }
    if (switching) {
      // Slide the way the rail reads: a page lower in the rail comes up
      // from below. (A slide rather than a cross-fade: fading drops the
      // panes' opacity mid-way, which lets the wallpaper flash through and
      // makes the compositor's blur cut in and out.)
      stack.set_visible_child_full(
        id,
        to > from ? Gtk.StackTransitionType.SLIDE_UP : Gtk.StackTransitionType.SLIDE_DOWN,
      )
      // The page's panes refresh themselves when shown — reloading the app
      // list, re-reading the clipboard, rebuilding rows. Doing that while
      // the slide is running makes it stutter, so it waits until the page
      // has arrived. If the user has moved on by then, skip it.
      setTimeout(() => {
        if (currentId === id && win.visible) next.show()
      }, PAGE_TRANSITION_MS + 20)
    } else {
      if (win.visible) next.show()
      stack.set_visible_child_full(id, Gtk.StackTransitionType.NONE)
    }
    for (const [pageId, { button }] of railButtons) {
      if (pageId === id) button.add_css_class("active")
      else button.remove_css_class("active")
    }
    pageChanged()
    if (win.visible) focusDefault()
    return true
  }

  function stepPage(delta: number) {
    const i = pages.findIndex((p) => p.page.id === currentId)
    setPage(pages[(i + delta + pages.length) % pages.length].page.id)
  }

  function rebuildRail() {
    let child: Gtk.Widget | null
    while ((child = rail.get_first_child())) rail.remove(child)
    railButtons.clear()
    detached(() => {
      for (const { page } of pages) {
        let label!: Gtk.Label
        let image!: Gtk.Image
        const button = (
          <button class="rail-btn" tooltipText={page.name} onClicked={() => setPage(page.id)}>
            <box orientation={Gtk.Orientation.VERTICAL} spacing={3}>
              <image iconName={page.icon} pixelSize={20} $={(self) => (image = self)} />
              <label class="rail-label" label={page.name} ellipsize={3} maxWidthChars={7} $={(self) => (label = self)} />
            </box>
          </button>
        ) as Gtk.Button
        if (page.id === currentId) button.add_css_class("active")
        railButtons.set(page.id, { button, label, image })
        rail.append(button)
      }
      rail.append(
        editing
          ? ((
              <button class="rail-btn add" tooltipText="Add a page" onClicked={addPage}>
                <image iconName="list-add-symbolic" pixelSize={18} />
              </button>
            ) as Gtk.Widget)
          : ((<label class="key" label="^Tab" halign={Gtk.Align.CENTER} visible={pages.length > 1} />) as Gtk.Widget),
      )
    })
  }

  function layoutPages() {
    if (bandSize.w <= 0) return
    band.spacing = layout.gap
    for (const p of pages) p.layout(pageWidth(), bandSize.h, layout.gap)
  }

  /** (Re)creates every page from `layout`: at startup and after Cancel. */
  function buildPages() {
    for (const p of pages) {
      p.hide()
      stack.remove(p.widget)
    }
    pages = layout.pages.map(make)
    for (const p of pages) stack.add_named(p.widget, p.page.id)
    if (!pages.some((p) => p.page.id === currentId)) currentId = pages[0].page.id
    layoutPages()
    rebuildRail()
    setPage(currentId)
  }

  // ---- configure mode ----

  function enterEdit() {
    if (editing) return
    if (!win.visible) show()
    snapshot = JSON.stringify(layout)
    editing = true
    toolbar.load(layout.opacity, layout.gap)
    applyEditMode()
  }

  function leaveEdit(save: boolean) {
    if (!editing) return
    editing = false
    try {
      if (save) saveLayout(layout)
      else {
        layout = JSON.parse(snapshot) as Layout
        setOpacity(layout.opacity)
        buildPages()
      }
    } catch (e) {
      console.error(e)
    } finally {
      // Whatever happened above, never leave the edit controls on screen
      // with configure mode already off: Esc would then seem to do nothing.
      applyEditMode()
    }
    if (win.visible) focusDefault()
  }

  /** Shows or hides everything that only exists while configuring. */
  function applyEditMode() {
    shelf.widget.visible = editing
    toolbar.widget.visible = editing
    legend.visible = !editing
    configure.visible = !editing
    power.widget.sensitive = !editing
    if (editing) win.add_css_class("editing")
    else win.remove_css_class("editing")
    for (const p of pages) p.setEditing(editing)
    rebuildRail()
    refreshEditUi()
    // Hiding the gear passes focus to the next widget, the page-name field,
    // where stray typing would rename the page. Put it on Done instead
    // (so Enter confirms, as Esc cancels) — a tick later, after GTK has
    // finished moving focus on its own.
    if (editing) setTimeout(() => editing && toolbar.focus(), 0)
  }

  function addPage() {
    const taken = new Set(layout.pages.map((p) => p.name))
    let n = layout.pages.length + 1
    while (taken.has(`Page ${n}`)) n++
    const page: Page = {
      id: `page-${Date.now().toString(36)}`,
      name: `Page ${n}`,
      icon: PAGE_ICONS.find((i) => !layout.pages.some((p) => p.icon === i)) ?? PAGE_ICONS[0],
      kind: "widgets",
    }
    layout.pages.push(page)
    const built = make(page)
    built.setEditing(editing)
    pages.push(built)
    stack.add_named(built.widget, page.id)
    built.layout(pageWidth(), bandSize.h, layout.gap)
    rebuildRail()
    setPage(page.id)
  }

  function removePage() {
    const target = current()
    if (target.page.builtin || pages.length <= 1) return
    const i = pages.indexOf(target)
    target.hide()
    pages.splice(i, 1)
    layout.pages.splice(layout.pages.indexOf(target.page), 1)
    currentId = pages[Math.min(i, pages.length - 1)].page.id
    stack.remove(target.widget)
    rebuildRail()
    setPage(currentId)
  }

  function movePage(delta: number) {
    const i = pages.indexOf(current())
    const j = i + delta
    if (j < 0 || j >= pages.length) return
    ;[pages[i], pages[j]] = [pages[j], pages[i]]
    layout.pages = pages.map((p) => p.page)
    rebuildRail()
  }

  const shelf = createShelf({
    addWidget: (widget) => current().addWidget(widget),
    removePane(id) {
      const { page } = current()
      if (page.tree) current().setTree(remove(page.tree, id) ?? undefined)
    },
    renamePage(name) {
      const { page } = current()
      page.name = name
      const entry = railButtons.get(page.id)
      if (entry) {
        entry.label.label = name
        entry.button.tooltipText = name
      }
    },
    setIcon(icon) {
      const { page } = current()
      page.icon = icon
      railButtons.get(page.id)?.image.set_from_icon_name(icon)
      refreshEditUi()
    },
    movePage,
    removePage,
    regrab,
  })

  const toolbar = createToolbar({
    done: () => leaveEdit(true),
    cancel: () => leaveEdit(false),
    reset() {
      const p = current()
      if (p.editable) p.setTree(p.page.id === "home" ? defaultHomeTree() : undefined)
    },
    setOpacity(value) {
      layout.opacity = value
      setOpacity(value)
    },
    setGap(value) {
      if (value === layout.gap) return
      layout.gap = value
      layoutPages()
    },
    setSurface(surface: Surface) {
      layout.surface = surface
      pageChanged()
    },
    setTexture(texture: Texture) {
      layout.texture = texture
      pageChanged()
    },
  })

  // ---- showing ----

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
    bandSize = { w: geo.width - 2 * MARGIN, h: Math.round(geo.height / 2) }
    band.set_size_request(bandSize.w, bandSize.h)
    shelf.widget.set_size_request(bandSize.w, Math.min(SHELF_HEIGHT, Math.round(geo.height / 4) - MARGIN - 20))
    setBand(bandSize.w, bandSize.h)
    layoutPages()
  }

  function show() {
    if (win.visible) return
    const monitor = focusedMonitor()
    win.gdkmonitor = monitor
    fit(monitor)
    current().show()
    win.visible = true
    focusDefault()
  }

  function onKey(_c: Gtk.EventControllerKey, keyval: number, _code: number, mods: Gdk.ModifierType) {
    const ctrl = (mods & Gdk.ModifierType.CONTROL_MASK) !== 0
    const alt = (mods & Gdk.ModifierType.ALT_MASK) !== 0
    const shift = (mods & Gdk.ModifierType.SHIFT_MASK) !== 0
    const superKey = (mods & Gdk.ModifierType.SUPER_MASK) !== 0
    const activates = keyval === Gdk.KEY_Return || keyval === Gdk.KEY_KP_Enter || keyval === Gdk.KEY_space
    const isTab = keyval === Gdk.KEY_Tab || keyval === Gdk.KEY_ISO_Left_Tab
    const digit = keyval >= Gdk.KEY_1 && keyval <= Gdk.KEY_9 ? keyval - Gdk.KEY_1 : -1

    if (keyval === Gdk.KEY_Escape) {
      // Esc backs out one step at a time: configure mode, a pending power
      // confirmation, whatever a pane wants cleared (the search query),
      // and only then the menu itself.
      if (editing) leaveEdit(false)
      else if (power.disarm()) void 0
      else if (current().escape?.()) void 0
      else if (
        !current()
          .panes()
          .some((p) => p.inst.escape?.())
      )
        hide()
      return true
    }
    // Any other key cancels a pending power confirmation.
    if (!activates) power.disarm()

    if (isTab && ctrl) {
      stepPage(shift ? -1 : 1)
      return true
    }
    if (digit >= 0 && ctrl) {
      if (digit < pages.length) setPage(pages[digit].page.id)
      return true
    }
    // While configuring, the remaining keys belong to the edit controls.
    if (editing) return false
    // Pages with their own shortcuts (Files) get the key next.
    if (current().key?.(keyval, mods)) return true
    // A page without panes keeps GTK's ordinary Tab traversal.
    if (isTab && current().panes().length === 0) return false

    if (isTab) {
      const i = focusedPane()
      focusPane(i < 0 ? 0 : i + (shift ? -1 : 1))
      return true
    }
    if (digit >= 0 && alt) {
      if (digit < current().panes().length) focusPane(digit)
      return true
    }

    // Typing anywhere searches: printable keys pressed while no text
    // field has focus are handed to the first pane that takes text.
    if (!ctrl && !alt && !superKey) {
      const focus = win.get_focus()
      const inText = focus instanceof Gtk.Text || focus instanceof Gtk.Entry || focus instanceof Gtk.TextView
      const code = Gdk.keyval_to_unicode(keyval)
      if (!inText && code > 32 && code !== 127) return type(String.fromCodePoint(code))
    }
    return false
  }

  /** Sends text to the first pane on the page that takes it. */
  function type(text: string): boolean {
    if (current().type) return current().type!(text)
    const target = current()
      .panes()
      .find((p) => p.inst.type)
    target?.inst.type!(text)
    return !!target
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
          <Gtk.GestureClick
            onPressed={() => {
              // A stray click must not throw away layout edits.
              if (!editing) hide()
            }}
          />
        </box>
        <box $type="overlay" halign={Gtk.Align.CENTER} valign={Gtk.Align.START} marginTop={MARGIN + 14}>
          {shelf.widget}
        </box>
        <box
          $type="overlay"
          class="band"
          halign={Gtk.Align.CENTER}
          valign={Gtk.Align.CENTER}
          spacing={layout.gap}
          $={(self) => (band = self)}
        >
          <box
            name="rail"
            class="pane rail"
            orientation={Gtk.Orientation.VERTICAL}
            spacing={6}
            widthRequest={RAIL_WIDTH}
            $={(self) => (rail = self)}
          />
          <stack
            hexpand
            transitionDuration={PAGE_TRANSITION_MS}
            // Pages slide inside the band, never over the rail or beyond it.
            overflow={Gtk.Overflow.HIDDEN}
            $={(self) => (stack = self)}
          />
        </box>
        <box
          $type="overlay"
          spacing={12}
          halign={Gtk.Align.START}
          valign={Gtk.Align.END}
          marginStart={MARGIN}
          marginBottom={MARGIN}
        >
          <button
            class="configure-btn"
            tooltipText="Configure layout"
            valign={Gtk.Align.CENTER}
            $={(self) => (configure = self)}
            onClicked={enterEdit}
          >
            <image iconName="emblem-system-symbolic" pixelSize={20} />
          </button>
          <box class="legend" spacing={8} valign={Gtk.Align.CENTER} $={(self) => (legend = self)}>
            <Key label="Esc" />
            <label label="close" />
            <Key label="Tab" />
            <label label="next pane" />
            <Key label="Ctrl+Tab" />
            <label label="next page" />
            <Key label="Alt+1…9" />
            <label label="jump to pane" />
          </box>
          {toolbar.widget}
        </box>
        <box $type="overlay" halign={Gtk.Align.END} valign={Gtk.Align.END} marginEnd={MARGIN} marginBottom={MARGIN}>
          {power.widget}
        </box>
      </overlay>
    </window>
  ) as Astal.Window

  buildPages()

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
    /** Opens configure mode, or with "done" / "cancel" leaves it. */
    edit(arg?: string) {
      if (arg === "done") leaveEdit(true)
      else if (arg === "cancel") leaveEdit(false)
      else enterEdit()
    },
    /**
     * Scripted stand-ins for pointer and keyboard input, for testing
     * without a seat: state | type <text> | add <widget> | drop <payload> <pane>
     * <zone> | drag <boundary> <px> | newpage | rmpage | mvpage <delta>;
     * anything else goes to the current page (Files: go, select, …).
     */
    debug(argv: string[]): string {
      const [op, a, b, c] = argv
      const p = current()
      switch (op) {
        case "press-configure":
          // As a click would: the button has focus when it is activated.
          configure.grab_focus()
          configure.activate()
          break
        case "regrab":
          regrab()
          break
        case "aside":
          // aside on | off | dropped: what a drag out of the menu does to it.
          if (a === "on") dragOut.begin()
          else dragOut.end(a === "dropped")
          return JSON.stringify({ visible: win.visible, steppedAside, keymode: win.keymode })
        case "state":
          return JSON.stringify({ visible: win.visible, editing, page: currentId, focus: win.get_focus()?.constructor.name ?? null })
        case "type":
          return String(type(argv.slice(1).join(" ")))
        case "add":
          p.addWidget(a)
          break
        case "drop":
          return String(p.drop(a, b === "-" ? null : b, (c ?? "center") as Zone))
        case "drag":
          return String(p.dragBoundary(Number(a), Number(b)))
        case "texture":
          layout.texture = a as Texture
          pageChanged()
          break
        case "surface":
          layout.surface = a as Surface
          pageChanged()
          break
        case "newpage":
          addPage()
          break
        case "rmpage":
          removePage()
          break
        case "mvpage":
          movePage(Number(a))
          break
        default:
          return p.debug?.(argv) ?? "unknown debug op"
      }
      return p
        .panes()
        .map((x) => x.node.id)
        .join(" ")
    },
  }
}
