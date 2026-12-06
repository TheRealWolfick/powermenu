// The deck's tiling model: a tree of splits, like Hyprland's own layout.
// Every node is either a pane or a row/column of nodes with ratios, so a
// page always fills the band exactly — no overlap, no holes. This file is
// pure (no GTK imports) so it can be unit-tested with `bun test`.

export type PaneNode = { type: "pane"; id: string; widget: string }
export type SplitNode = { type: "split"; dir: "row" | "col"; ratios: number[]; children: Node[] }
export type Node = PaneNode | SplitNode
export type Rect = { x: number; y: number; w: number; h: number }
export type Edge = "left" | "right" | "top" | "bottom"

/** Every pane in the tree, in reading order (the order Alt+1..9 uses). */
export function panes(node: Node | null | undefined): PaneNode[] {
  if (!node) return []
  return node.type === "pane" ? [node] : node.children.flatMap(panes)
}

/** Rectangles of a split's direct children; the last absorbs rounding. */
function childRects(node: SplitNode, rect: Rect, gap: number): Rect[] {
  const n = node.children.length
  const horizontal = node.dir === "row"
  const total = (horizontal ? rect.w : rect.h) - gap * (n - 1)
  const sum = node.ratios.reduce((a, b) => a + b, 0) || 1
  let cursor = horizontal ? rect.x : rect.y
  let used = 0
  return node.children.map((_, i) => {
    const size = i === n - 1 ? total - used : Math.round((total * node.ratios[i]) / sum)
    used += size
    const r = horizontal
      ? { x: cursor, y: rect.y, w: size, h: rect.h }
      : { x: rect.x, y: cursor, w: rect.w, h: size }
    cursor += size + gap
    return r
  })
}

/**
 * Pixel rectangle for every pane. Sizes are whole pixels, and each split
 * spans its rectangle exactly.
 */
export function computeRects(node: Node, rect: Rect, gap: number, out = new Map<string, Rect>()) {
  if (node.type === "pane") {
    out.set(node.id, rect)
    return out
  }
  childRects(node, rect, gap).forEach((r, i) => computeRects(node.children[i], r, gap, out))
  return out
}

/** The draggable boundary between two neighbouring children of a split. */
export type Handle = {
  /** Path (child indices from the root) of the split this boundary belongs to. */
  path: number[]
  /** The boundary sits between children `index` and `index + 1`. */
  index: number
  dir: "row" | "col"
  /** The gap itself: `gap` thick, as long as the split is across. */
  rect: Rect
  /** Current pixel size of every child along the split's axis. */
  sizes: number[]
}

/** Every resize boundary in the tree. */
export function computeHandles(node: Node, rect: Rect, gap: number, path: number[] = [], out: Handle[] = []) {
  if (node.type === "pane") return out
  const rects = childRects(node, rect, gap)
  const horizontal = node.dir === "row"
  const sizes = rects.map((r) => (horizontal ? r.w : r.h))
  for (let i = 0; i < rects.length - 1; i++) {
    const r = rects[i]
    out.push({
      path,
      index: i,
      dir: node.dir,
      rect: horizontal ? { x: r.x + r.w, y: rect.y, w: gap, h: rect.h } : { x: rect.x, y: r.y + r.h, w: rect.w, h: gap },
      sizes,
    })
  }
  rects.forEach((r, i) => computeHandles(node.children[i], r, gap, [...path, i], out))
  return out
}

/**
 * Moves the boundary after child `index` of the split at `path` by
 * `delta` px, given the children's sizes when the drag began. Neither
 * neighbour may shrink below `min` px.
 */
export function dragHandle(node: Node, handle: Pick<Handle, "path" | "index" | "sizes">, delta: number, min = 80): Node {
  const sizes = [...handle.sizes]
  const a = sizes[handle.index]
  const b = sizes[handle.index + 1]
  const d = Math.max(Math.min(delta, b - min), min - a)
  if (a + b < 2 * min) return node
  sizes[handle.index] = a + d
  sizes[handle.index + 1] = b - d
  return setRatios(node, handle.path, sizes)
}

/** A pane id not yet used in the tree, derived from the widget's id. */
export function freshId(node: Node | null | undefined, widget: string): string {
  const used = new Set(panes(node).map((p) => p.id))
  let id = widget
  for (let i = 2; used.has(id); i++) id = `${widget}-${i}`
  return id
}

/**
 * Repairs a tree read from disk: drops malformed nodes, fixes ratio arrays
 * whose length or values are wrong, collapses splits left with one child,
 * and de-duplicates pane ids. Returns null when nothing usable remains.
 */
export function normalize(input: unknown, seen = new Set<string>()): Node | null {
  if (!input || typeof input !== "object") return null
  const n = input as Record<string, unknown>
  if (n.type === "pane") {
    if (typeof n.widget !== "string") return null
    let id = typeof n.id === "string" && n.id ? n.id : n.widget
    for (let i = 2; seen.has(id); i++) id = `${n.widget}-${i}`
    seen.add(id)
    return { type: "pane", id, widget: n.widget }
  }
  if (n.type === "split" && Array.isArray(n.children)) {
    const dir = n.dir === "col" ? "col" : "row"
    const rawRatios = Array.isArray(n.ratios) ? n.ratios : []
    const children: Node[] = []
    const ratios: number[] = []
    n.children.forEach((c, i) => {
      const child = normalize(c, seen)
      if (!child) return
      const r = Number(rawRatios[i])
      children.push(child)
      ratios.push(Number.isFinite(r) && r > 0 ? r : 1)
    })
    if (children.length === 0) return null
    if (children.length === 1) return children[0]
    return { type: "split", dir, ratios, children }
  }
  return null
}

/** Removes pane `id`; its siblings grow to fill. Null if the tree is now empty. */
export function remove(node: Node, id: string): Node | null {
  if (node.type === "pane") return node.id === id ? null : node
  const children: Node[] = []
  const ratios: number[] = []
  node.children.forEach((c, i) => {
    const kept = remove(c, id)
    if (kept) {
      children.push(kept)
      ratios.push(node.ratios[i])
    }
  })
  if (children.length === 0) return null
  if (children.length === 1) return children[0]
  return { ...node, children, ratios }
}

/**
 * Splits pane `targetId` along `edge` and puts `added` on that side. When
 * the target's parent already runs in the same direction, `added` joins
 * that split as a sibling (taking half the target's share) instead of
 * nesting a new one.
 */
export function insert(node: Node, targetId: string, edge: Edge, added: Node): Node {
  const dir = edge === "left" || edge === "right" ? "row" : "col"
  const before = edge === "left" || edge === "top"
  if (node.type === "pane") {
    if (node.id !== targetId) return node
    return { type: "split", dir, ratios: [1, 1], children: before ? [added, node] : [node, added] }
  }
  const idx = node.children.findIndex((c) => c.type === "pane" && c.id === targetId)
  if (idx >= 0 && node.dir === dir) {
    const half = node.ratios[idx] / 2
    const children = [...node.children]
    const ratios = [...node.ratios]
    ratios[idx] = half
    children.splice(before ? idx : idx + 1, 0, added)
    ratios.splice(before ? idx : idx + 1, 0, half)
    return { ...node, children, ratios }
  }
  return { ...node, children: node.children.map((c) => insert(c, targetId, edge, added)) }
}

/** Exchanges the positions of panes `a` and `b`. */
export function swap(node: Node, a: string, b: string): Node {
  const all = panes(node)
  const pa = all.find((p) => p.id === a)
  const pb = all.find((p) => p.id === b)
  if (!pa || !pb) return node
  const walk = (n: Node): Node =>
    n.type === "pane"
      ? n.id === a
        ? { ...pb }
        : n.id === b
          ? { ...pa }
          : n
      : { ...n, children: n.children.map(walk) }
  return walk(node)
}

/** Replaces the ratios of the split at `path` (child indices from the root). */
export function setRatios(node: Node, path: number[], ratios: number[]): Node {
  if (node.type === "pane") return node
  if (path.length === 0) {
    if (ratios.length !== node.children.length || ratios.some((r) => !(r > 0))) return node
    return { ...node, ratios: [...ratios] }
  }
  const [head, ...rest] = path
  return { ...node, children: node.children.map((c, i) => (i === head ? setRatios(c, rest, ratios) : c)) }
}
