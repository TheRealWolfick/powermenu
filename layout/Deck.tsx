import { Gtk, Gdk } from "ags/gtk4"
import GObject from "gi://GObject?version=2.0"
import {
  computeHandles,
  computeRects,
  dragHandle,
  freshId,
  insert,
  panes as panesOf,
  remove,
  swap,
  type Edge,
  type Handle,
  type Node,
  type Rect,
} from "./tree"
import type { Page } from "./config"
import { buildPane, detached, type BuiltPane } from "../panes/Pane"
import { paneDef } from "../panes/registry"
import type { PaneCtx } from "../panes/types"
import type { LampTarget } from "../theme/theme"

/** Where on a pane something was dropped. */
export type Zone = Edge | "center"

export type BuiltPage = {
  page: Page
  widget: Gtk.Widget
  /** False for pages whose content isn't tiled panes (Files). */
  editable: boolean
  /** Live panes in reading order. */
  panes(): BuiltPane[]
  /** Positions every pane for a page area of w x h. */
  layout(w: number, h: number, gap: number): void
  /** Each pane's position within the page, for the shared lamp. */
  lampTargets(): LampTarget[]
  /** The menu opened on this page / left it: start and stop pane activity. */
  show(): void
  hide(): void
  setEditing(on: boolean): void
  /** Replaces the page's layout; panes that survive keep their state. */
  setTree(tree: Node | undefined): void
  /** Adds a pane by splitting the largest one on the page. */
  addWidget(widget: string): void
  /** Applies a drag-and-drop: "pane:<id>" moves a pane, "new:<widget>" adds one. */
  drop(payload: string, targetId: string | null, zone: Zone): boolean
  /** Moves resize boundary `index` by `delta` px (scripted equivalent of dragging it). */
  dragBoundary(index: number, delta: number): boolean
  /** Number of panes smaller than their recommended minimum. */
  warnings(): number
  widgets(): string[]
  /** For pages that are not made of panes: where focus goes when the page opens. */
  focus?(): void
  /** Receives text typed while no text field has focus; true if taken. */
  type?(text: string): boolean
  /** Handles Esc before the menu closes; true if consumed. */
  escape?(): boolean
  /** Page-specific shortcuts; true if the key was handled. */
  key?(keyval: number, mods: number): boolean
  /** Page-specific scripted input, for testing (see Shell.debug). */
  debug?(argv: string[]): string
}

const BAR_LENGTH = 80
const BAR_THICKNESS = 6
/** How far outside the gap a press still grabs the resize boundary. */
const GRAB_SLOP = 6

let serial = 0

function zoneAt(x: number, y: number, w: number, h: number): Zone {
  const fx = x / Math.max(w, 1)
  const fy = y / Math.max(h, 1)
  if (fx > 0.3 && fx < 0.7 && fy > 0.3 && fy < 0.7) return "center"
  const edges: [Edge, number][] = [
    ["left", fx],
    ["right", 1 - fx],
    ["top", fy],
    ["bottom", 1 - fy],
  ]
  return edges.sort((a, b) => a[1] - b[1])[0][0]
}

const ZONES: Zone[] = ["left", "right", "top", "bottom", "center"]

/**
 * Builds one page. Panes are placed in a Gtk.Fixed at the rectangles the
 * split tree computes, rather than in nested boxes: GTK boxes size
 * themselves from their content, whereas here the layout dictates the
 * size and the content has to fit.
 *
 * In edit mode an "edit face" is laid over every pane (title, size, drag
 * grip, remove button) and a bar is drawn in every gap that can be
 * dragged. `onChanged` fires after every relayout.
 */
export function buildPage(page: Page, ctx: PaneCtx, onChanged: () => void): BuiltPage {
  const editable = page.kind === "widgets"
  const fixed = new Gtk.Fixed()
  const built = new Map<string, BuiltPane>()
  let rects = new Map<string, Rect>()
  let area = { w: 0, h: 0, gap: 10 }
  let live = false
  let editing = false

  type Face = { root: Gtk.Box; size: Gtk.Label; note: Gtk.Label }
  const faces = new Map<string, Face>()
  let bars: Gtk.Widget[] = []
  let handles: Handle[] = []
  /** The tree's structure (ratios aside) the edit layer was built for. */
  let shape = ""

  // Shown while the page has no panes.
  const placeholderName = `page-placeholder-${serial++}`
  let message: Gtk.Label
  const placeholder = (
    <box name={placeholderName} class="pane">
      <label
        class="empty"
        wrap
        justify={Gtk.Justification.CENTER}
        halign={Gtk.Align.CENTER}
        valign={Gtk.Align.CENTER}
        hexpand
        vexpand
        $={(self) => (message = self)}
      />
    </box>
  ) as Gtk.Box
  fixed.put(placeholder, 0, 0)

  const ordered = () => panesOf(page.tree).flatMap((n) => built.get(n.id) ?? [])

  /** Creates panes the tree gained and drops the ones it lost. */
  function sync() {
    const wanted = editable ? panesOf(page.tree) : []
    const ids = new Set(wanted.map((n) => n.id))
    for (const [id, b] of built) {
      if (ids.has(id)) continue
      if (live) b.inst.onHide?.()
      fixed.remove(b.frame)
      built.delete(id)
    }
    detached(() => {
      for (const node of wanted) {
        if (built.has(node.id)) continue
        const b = buildPane(node, paneDef(node.widget), ctx)
        fixed.put(b.frame, 0, 0)
        built.set(node.id, b)
        if (live) b.inst.onShow?.()
      }
    })
  }

  function tooSmall(b: BuiltPane): boolean {
    const r = rects.get(b.node.id)
    const min = b.def?.min
    return !!r && !!min && (r.w < min.w || r.h < min.h)
  }

  function clearEditLayer() {
    for (const f of faces.values()) fixed.remove(f.root)
    for (const b of bars) fixed.remove(b)
    faces.clear()
    bars = []
    shape = ""
  }

  function markZone(face: Face, zone: Zone | null) {
    for (const z of ZONES) face.root.remove_css_class(`drop-${z}`)
    if (zone) face.root.add_css_class(`drop-${zone}`)
  }

  function acceptDrops(widget: Gtk.Widget, targetId: string | null, face?: Face) {
    const target = Gtk.DropTarget.new(GObject.TYPE_STRING, Gdk.DragAction.COPY)
    const zone = (x: number, y: number) => {
      const r = targetId ? rects.get(targetId) : undefined
      return r ? zoneAt(x, y, r.w, r.h) : "center"
    }
    target.connect("motion", (_t, x: number, y: number) => {
      if (face) markZone(face, zone(x, y))
      return Gdk.DragAction.COPY
    })
    target.connect("leave", () => face && markZone(face, null))
    target.connect("drop", (_t, value: unknown, x: number, y: number) => {
      if (face) markZone(face, null)
      const where = zone(x, y)
      // Deferred: applying the drop rebuilds the edit layer, including
      // the widget this handler is running on.
      setTimeout(() => drop(String(value), targetId, where), 0)
      return true
    })
    widget.add_controller(target)
  }

  function buildFace(b: BuiltPane): Face {
    const id = b.node.id
    let size!: Gtk.Label
    let note!: Gtk.Label
    const root = (
      <box class="edit-face" orientation={Gtk.Orientation.VERTICAL}>
        <box>
          <image class="grip" iconName="open-menu-symbolic" pixelSize={16} tooltipText="Drag to move" />
          <box hexpand />
          <button
            class="icon-btn"
            tooltipText={`Remove ${b.def?.title ?? id}`}
            onClicked={() => setTree(page.tree ? (remove(page.tree, id) ?? undefined) : undefined)}
          >
            <image iconName="window-close-symbolic" pixelSize={14} />
          </button>
        </box>
        <box orientation={Gtk.Orientation.VERTICAL} spacing={4} valign={Gtk.Align.CENTER} vexpand>
          <label class="face-title" label={b.def?.title ?? id} ellipsize={3} />
          <label class="face-size" $={(self) => (size = self)} />
          <label class="face-note" wrap justify={Gtk.Justification.CENTER} $={(self) => (note = self)} />
        </box>
      </box>
    ) as Gtk.Box
    const face = { root, size, note }
    const source = new Gtk.DragSource({ actions: Gdk.DragAction.COPY })
    source.connect("prepare", () => Gdk.ContentProvider.new_for_value(`pane:${id}`))
    source.connect("drag-end", () => ctx.regrab())
    source.connect("drag-cancel", () => {
      ctx.regrab()
      return false
    })
    root.add_controller(source)
    acceptDrops(root, id, face)
    return face
  }

  /** Builds (when the tree's structure changed) and positions faces and bars. */
  function layoutEditLayer() {
    const tree = page.tree
    const nextShape = JSON.stringify(tree ?? null, (k, v) => (k === "ratios" ? undefined : v))
    handles = tree ? computeHandles(tree, { x: 0, y: 0, w: area.w, h: area.h }, area.gap) : []
    // Rebuilt only on structural change: a resize drag relayouts on every
    // motion event, and must not destroy what is under the pointer.
    if (nextShape !== shape) {
      clearEditLayer()
      shape = nextShape
      detached(() => {
        for (const b of ordered()) {
          const face = buildFace(b)
          faces.set(b.node.id, face)
          fixed.put(face.root, 0, 0)
        }
        bars = handles.map((h) => {
          const bar = (<box class="resize-bar" />) as Gtk.Widget
          bar.set_cursor(Gdk.Cursor.new_from_name(h.dir === "row" ? "col-resize" : "row-resize", null))
          fixed.put(bar, 0, 0)
          return bar
        })
      })
    }
    for (const b of ordered()) {
      const face = faces.get(b.node.id)
      const r = rects.get(b.node.id)
      if (!face || !r) continue
      face.root.set_size_request(r.w, r.h)
      fixed.move(face.root, r.x, r.y)
      face.size.label = `${r.w} × ${r.h}`
      const min = b.def?.min
      if (tooSmall(b)) {
        face.root.add_css_class("warn")
        face.note.label = `Below recommended ${min!.w} × ${min!.h}.\nContent may scroll or clip.`
      } else {
        face.root.remove_css_class("warn")
        face.note.label = min ? `min ${min.w} × ${min.h}` : ""
      }
    }
    handles.forEach((h, i) => {
      const bar = bars[i]
      if (!bar) return
      const row = h.dir === "row"
      const w = row ? BAR_THICKNESS : Math.min(BAR_LENGTH, h.rect.w)
      const hgt = row ? Math.min(BAR_LENGTH, h.rect.h) : BAR_THICKNESS
      bar.set_size_request(w, hgt)
      fixed.move(bar, h.rect.x + (h.rect.w - w) / 2, h.rect.y + (h.rect.h - hgt) / 2)
    })
  }

  function relayout() {
    const { w, h, gap } = area
    if (w <= 0 || h <= 0) return
    rects = page.tree && editable ? computeRects(page.tree, { x: 0, y: 0, w, h }, gap) : new Map()
    for (const b of built.values()) {
      const r = rects.get(b.node.id)
      if (!r) continue
      b.frame.set_size_request(r.w, r.h)
      fixed.move(b.frame, r.x, r.y)
    }
    placeholder.visible = built.size === 0
    placeholder.set_size_request(w, h)
    message.label = !editable
      ? "The file explorer arrives in a later phase."
      : editing
        ? "Drag a pane here from the shelf, or click one to add it."
        : "This page is empty.\nOpen Configure (bottom left) to add panes."
    if (editing && editable) layoutEditLayer()
    else clearEditLayer()
    onChanged()
  }

  function setTree(tree: Node | undefined) {
    page.tree = tree
    sync()
    relayout()
  }

  function drop(payload: string, targetId: string | null, zone: Zone): boolean {
    if (!editable) return false
    const [kind, value] = [payload.slice(0, payload.indexOf(":")), payload.slice(payload.indexOf(":") + 1)]
    const tree = page.tree
    if (kind === "new") {
      if (!paneDef(value)) return false
      const node: Node = { type: "pane", id: freshId(tree, value), widget: value }
      if (!tree || !targetId) setTree(tree ? insert(tree, panesOf(tree).at(-1)!.id, "right", node) : node)
      // A new pane has nothing to swap with: the centre means "beside".
      else setTree(insert(tree, targetId, zone === "center" ? "right" : zone, node))
      return true
    }
    if (kind === "pane" && tree && targetId && value !== targetId) {
      const moved = panesOf(tree).find((p) => p.id === value)
      if (!moved) return false
      if (zone === "center") setTree(swap(tree, value, targetId))
      else {
        const without = remove(tree, value)
        setTree(without ? insert(without, targetId, zone, moved) : moved)
      }
      return true
    }
    return false
  }

  // Resizing. The gesture lives on the page, not on the bars: a bar moves
  // as it is dragged, and offsets measured against a moving widget
  // oscillate. Capture phase, so a press in a gap never starts a pane drag.
  let grabbed: Handle | null = null
  const resize = new Gtk.GestureDrag()
  resize.set_propagation_phase(Gtk.PropagationPhase.CAPTURE)
  resize.connect("drag-begin", (g, x: number, y: number) => {
    grabbed = !editing
      ? null
      : (handles.find(
          ({ rect: r }) =>
            x >= r.x - GRAB_SLOP && x <= r.x + r.w + GRAB_SLOP && y >= r.y - GRAB_SLOP && y <= r.y + r.h + GRAB_SLOP,
        ) ?? null)
    g.set_state(grabbed ? Gtk.EventSequenceState.CLAIMED : Gtk.EventSequenceState.DENIED)
  })
  resize.connect("drag-update", (_g, dx: number, dy: number) => {
    if (!grabbed || !page.tree) return
    page.tree = dragHandle(page.tree, grabbed, Math.round(grabbed.dir === "row" ? dx : dy))
    relayout()
  })
  resize.connect("drag-end", () => {
    grabbed = null
  })
  fixed.add_controller(resize)
  acceptDrops(placeholder, null)

  sync()

  return {
    page,
    widget: fixed,
    editable,
    panes: ordered,
    layout(w, h, gap) {
      area = { w, h, gap }
      relayout()
    },
    lampTargets: () =>
      built.size === 0
        ? [{ name: placeholderName, x: 0, y: 0 }]
        : ordered().flatMap((b) => {
            const r = rects.get(b.node.id)
            return r ? [{ name: b.name, x: r.x, y: r.y }] : []
          }),
    show() {
      if (live) return
      live = true
      ordered().forEach((b) => b.inst.onShow?.())
    },
    hide() {
      if (!live) return
      live = false
      ordered().forEach((b) => b.inst.onHide?.())
    },
    setEditing(on) {
      editing = on
      relayout()
    },
    setTree,
    addWidget(widget) {
      if (!editable || !paneDef(widget)) return
      const node: Node = { type: "pane", id: freshId(page.tree, widget), widget }
      if (!page.tree) return setTree(node)
      // Split whichever pane has the most room, across its longer side.
      const [id, r] = [...rects.entries()].sort((a, b) => b[1].w * b[1].h - a[1].w * a[1].h)[0]
      setTree(insert(page.tree, id, r.w >= r.h ? "right" : "bottom", node))
    },
    drop,
    dragBoundary(index, delta) {
      const h = handles[index]
      if (!h || !page.tree) return false
      page.tree = dragHandle(page.tree, h, delta)
      relayout()
      return true
    },
    warnings: () => ordered().filter(tooSmall).length,
    widgets: () => ordered().map((b) => b.node.widget),
  }
}
