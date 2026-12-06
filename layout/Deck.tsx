import { Gtk } from "ags/gtk4"
import { computeRects, panes as panesOf, type Rect } from "./tree"
import type { Page } from "./config"
import { buildPane, EmptyState, type BuiltPane } from "../panes/Pane"
import { paneDef } from "../panes/registry"
import type { PaneCtx } from "../panes/types"
import type { LampTarget } from "../theme/theme"

export type BuiltPage = {
  page: Page
  widget: Gtk.Widget
  /** Live panes in reading order. */
  panes: BuiltPane[]
  /** Positions every pane for a page area of w x h. */
  layout(w: number, h: number, gap: number): void
  /** Each pane's position within the page, for the shared lamp. */
  lampTargets(): LampTarget[]
}

let placeholders = 0

/**
 * Builds one page. Panes are placed in a Gtk.Fixed at the rectangles the
 * split tree computes, rather than in nested boxes: GTK boxes size
 * themselves from their content, whereas here the layout dictates the
 * size and the content has to fit.
 */
export function buildPage(page: Page, ctx: PaneCtx): BuiltPage {
  const fixed = new Gtk.Fixed()
  let rects = new Map<string, Rect>()

  if (page.kind === "widgets" && page.tree) {
    const tree = page.tree
    const built = panesOf(tree).map((node) => buildPane(node, paneDef(node.widget), ctx))
    for (const b of built) fixed.put(b.frame, 0, 0)
    const warned = new Set<string>()

    return {
      page,
      widget: fixed,
      panes: built,
      layout(w, h, gap) {
        rects = computeRects(tree, { x: 0, y: 0, w, h }, gap)
        for (const b of built) {
          const r = rects.get(b.node.id)
          if (!r) continue
          b.frame.set_size_request(r.w, r.h)
          fixed.move(b.frame, r.x, r.y)
          const min = b.def?.min
          if (min && (r.w < min.w || r.h < min.h) && !warned.has(b.node.id)) {
            warned.add(b.node.id)
            console.warn(
              `wufufu: pane "${b.node.id}" on page "${page.id}" is ${r.w}x${r.h}, below its recommended ${min.w}x${min.h}`,
            )
          }
        }
      },
      lampTargets: () =>
        built.flatMap((b) => {
          const r = rects.get(b.node.id)
          return r ? [{ name: b.name, x: r.x, y: r.y }] : []
        }),
    }
  }

  // Pages with nothing to tile yet: one full-size placeholder tile.
  const name = `page-placeholder-${placeholders++}`
  const message =
    page.kind === "files"
      ? "The file explorer arrives in a later phase."
      : "This page has no panes yet.\nAdd some under its \"tree\" in ~/.config/wufufu/layout.json."
  const tile = (
    <box name={name} class="pane">
      <EmptyState label={message} />
    </box>
  ) as Gtk.Widget
  fixed.put(tile, 0, 0)
  return {
    page,
    widget: fixed,
    panes: [],
    layout: (w, h) => tile.set_size_request(w, h),
    lampTargets: () => [{ name, x: 0, y: 0 }],
  }
}
