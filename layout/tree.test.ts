import { expect, test } from "bun:test"
import { computeHandles, computeRects, dragHandle, freshId, insert, normalize, panes, remove, setRatios, swap, type Node } from "./tree"

const p = (id: string): Node => ({ type: "pane", id, widget: id })
const tree: Node = {
  type: "split",
  dir: "row",
  ratios: [1, 2, 1],
  children: [{ type: "split", dir: "col", ratios: [1, 1], children: [p("a"), p("b")] }, p("c"), p("d")],
}

test("rects tile the area exactly", () => {
  const r = computeRects(tree, { x: 0, y: 0, w: 1003, h: 501 }, 10)
  const [a, b, c, d] = ["a", "b", "c", "d"].map((k) => r.get(k)!)
  expect(a.x).toBe(0)
  expect(c.x).toBe(a.w + 10)
  expect(d.x).toBe(c.x + c.w + 10)
  expect(d.x + d.w).toBe(1003)
  expect(a.w + c.w + d.w).toBe(1003 - 20)
  expect(b.y).toBe(a.h + 10)
  expect(b.y + b.h).toBe(501)
  expect(c.h).toBe(501)
  expect(Math.abs(c.w - 2 * a.w)).toBeLessThanOrEqual(2)
})

test("panes are listed in reading order", () => {
  expect(panes(tree).map((x) => x.id)).toEqual(["a", "b", "c", "d"])
})

test("remove collapses single-child splits", () => {
  const t = remove(tree, "a")!
  expect(panes(t).map((x) => x.id)).toEqual(["b", "c", "d"])
  expect(t.type === "split" && t.children[0].type).toBe("pane")
  expect(remove(p("a"), "a")).toBeNull()
  expect(remove(remove(remove(remove(tree, "a")!, "b")!, "c")!, "d")).toBeNull()
})

test("insert joins a same-direction parent, nests otherwise", () => {
  const joined = insert(tree, "c", "right", p("x"))
  expect(joined.type === "split" && joined.children.length).toBe(4)
  expect(joined.type === "split" && joined.ratios).toEqual([1, 1, 1, 1])
  expect(panes(joined).map((x) => x.id)).toEqual(["a", "b", "c", "x", "d"])

  const nested = insert(tree, "c", "top", p("x"))
  expect(nested.type === "split" && nested.children.length).toBe(3)
  expect(panes(nested).map((x) => x.id)).toEqual(["a", "b", "x", "c", "d"])

  const root = insert(p("a"), "a", "left", p("x"))
  expect(panes(root).map((x) => x.id)).toEqual(["x", "a"])
})

test("swap exchanges two panes", () => {
  expect(panes(swap(tree, "a", "d")).map((x) => x.id)).toEqual(["d", "b", "c", "a"])
  expect(swap(tree, "a", "nope")).toBe(tree)
})

test("setRatios targets a split by path and rejects bad input", () => {
  const t = setRatios(tree, [0], [3, 1])
  expect(t.type === "split" && t.children[0].type === "split" && t.children[0].ratios).toEqual([3, 1])
  expect(setRatios(tree, [], [1, 1])).toBe(tree)
  expect(setRatios(tree, [], [1, 0, 1])).toBe(tree)
})

test("normalize repairs trees read from disk", () => {
  expect(normalize(null)).toBeNull()
  expect(normalize({ type: "split", children: [] })).toBeNull()
  const n = normalize({
    type: "split",
    dir: "sideways",
    ratios: ["x", -1],
    children: [{ type: "pane", widget: "clock" }, { type: "pane", widget: "clock" }, { type: "bogus" }],
  })!
  expect(n.type === "split" && n.dir).toBe("row")
  expect(n.type === "split" && n.ratios).toEqual([1, 1])
  expect(panes(n).map((x) => x.id)).toEqual(["clock", "clock-2"])
  expect(normalize({ type: "split", children: [{ type: "pane", widget: "a" }] })).toEqual({
    type: "pane",
    id: "a",
    widget: "a",
  })
})

test("handles sit in the gaps and dragging one resizes its two neighbours", () => {
  const area = { x: 0, y: 0, w: 1020, h: 500 }
  const handles = computeHandles(tree, area, 10)
  // two between the three columns, one inside the first column
  expect(handles.length).toBe(3)
  const first = handles[0]
  const before = computeRects(tree, area, 10)
  expect(first.rect).toEqual({ x: before.get("a")!.w, y: 0, w: 10, h: 500 })
  expect(handles[2].path).toEqual([0])
  expect(handles[2].dir).toBe("col")

  const after = computeRects(dragHandle(tree, first, 40), area, 10)
  expect(after.get("a")!.w).toBe(before.get("a")!.w + 40)
  expect(after.get("c")!.w).toBe(before.get("c")!.w - 40)
  expect(after.get("d")!.w).toBe(before.get("d")!.w)

  // clamped so the shrinking neighbour keeps its minimum
  const clamped = computeRects(dragHandle(tree, first, -5000), area, 10)
  expect(clamped.get("a")!.w).toBe(80)
})

test("freshId avoids ids already on the page", () => {
  expect(freshId(tree, "clock")).toBe("clock")
  expect(freshId(tree, "a")).toBe("a-2")
  expect(freshId(null, "a")).toBe("a")
})
