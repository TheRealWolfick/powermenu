import type { Node } from "./tree"
import type { Layout } from "./config"

const pane = (widget: string): Node => ({ type: "pane", id: widget, widget })
const col = (ratios: number[], ...children: Node[]): Node => ({ type: "split", dir: "col", ratios, children })

// Ratios are the pixel sizes from the design at 2304x1536, so the numbers
// can be read against it; they scale to any monitor.
export function defaultHomeTree(): Node {
  return {
    type: "split",
    dir: "row",
    ratios: [480, 530, 390, 370, 348],
    children: [
      col([300, 200, 248], pane("media"), pane("levels"), pane("scripts")),
      pane("search"),
      pane("clipboard"),
      col([420, 338], pane("notifications"), pane("wifi")),
      col([140, 140, 468], pane("clock"), pane("battery"), pane("calendar")),
    ],
  }
}

export function defaultLayout(): Layout {
  return {
    version: 1,
    opacity: 0.88,
    gap: 10,
    surface: "glass",
    texture: "frost",
    pages: [
      { id: "home", name: "Home", icon: "view-grid-symbolic", kind: "widgets", builtin: true, tree: defaultHomeTree() },
      { id: "files", name: "Files", icon: "folder-symbolic", kind: "files", builtin: true },
    ],
  }
}
