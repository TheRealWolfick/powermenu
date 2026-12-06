import { Gtk } from "ags/gtk4"
import { createRoot } from "ags"
import type { PaneNode } from "../layout/tree"
import type { PaneCtx, PaneDef, PaneInstance } from "./types"

export type BuiltPane = {
  node: PaneNode
  def?: PaneDef
  inst: PaneInstance
  /** The widget placed on the page; sized exactly to the pane's rect. */
  frame: Gtk.ScrolledWindow
  /** Name the lamp stylesheet targets (see theme.ts). */
  name: string
}

let serial = 0

/** A centred, dimmed message for panes with nothing to show. */
export function EmptyState({ label }: { label: string }) {
  return (
    <label
      class="empty"
      label={label}
      wrap
      justify={Gtk.Justification.CENTER}
      halign={Gtk.Align.CENTER}
      valign={Gtk.Align.CENTER}
      hexpand
      vexpand
    />
  )
}

/**
 * Builds widgets outside the JSX tree that is being constructed — list
 * rows created later from a timer or an async refresh. gnim tracks
 * cleanup per scope and complains when JSX runs with none; this gives
 * such late-built widgets a scope of their own.
 */
export function detached<T>(build: () => T): T {
  return createRoot(() => build())
}

/**
 * Pango markup for a clock string. The handwriting font's colon is an
 * empty glyph ("11:48" renders as "11 48"), so colons alone are drawn in
 * the fallback sans face.
 */
export function timeMarkup(text: string): string {
  return text.replace(/:/g, '<span font_family="sans">:</span>')
}

/** Small keyboard-key hint, e.g. <Key label="Enter" />. */
export function Key({ label }: { label: string }) {
  return <label class="key" label={label} valign={Gtk.Align.CENTER} />
}

/**
 * Wraps a pane's content in the shared chrome: tile, optional header
 * strip, body. The outer scrolled window (scrollbars never shown) is what
 * lets the page give a pane *exactly* its rect — a plain box would grow
 * to its content's minimum size and push into its neighbours.
 */
export function buildPane(node: PaneNode, def: PaneDef | undefined, ctx: PaneCtx): BuiltPane {
  let inst: PaneInstance
  try {
    inst = def
      ? def.create(ctx)
      : { body: (<EmptyState label={`Unknown pane "${node.widget}"`} />) as Gtk.Widget }
  } catch (e) {
    // One broken pane must not take the whole menu down.
    console.error(e)
    inst = { body: (<EmptyState label={`${def?.title ?? node.widget} failed to load`} />) as Gtk.Widget }
  }
  const name = `pane-${serial++}`
  const frame = (
    <scrolledwindow
      class="pane-frame"
      hscrollbarPolicy={Gtk.PolicyType.EXTERNAL}
      vscrollbarPolicy={Gtk.PolicyType.EXTERNAL}
    >
      <box name={name} class="pane" orientation={Gtk.Orientation.VERTICAL} overflow={Gtk.Overflow.HIDDEN}>
        {def && def.header !== false && (
          <box class="pane-header" spacing={10}>
            <label label={def.title.toLowerCase()} xalign={0} hexpand ellipsize={3} />
            {inst.header ?? []}
          </box>
        )}
        {inst.body}
      </box>
    </scrolledwindow>
  ) as Gtk.ScrolledWindow
  return { node, def, inst, frame, name }
}
