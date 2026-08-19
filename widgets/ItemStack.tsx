import { Astal, Gdk } from "ags/gtk4"
import Gtk from "gi://Gtk?version=4.0"
import app from "ags/gtk4/app"

const { BOTTOM, LEFT } = Astal.WindowAnchor

// Hyprland only blurs whole layer-shell surfaces, not individual widgets
// within one. To get blur bounded tightly to each list item (rather than
// the whole panel's bounding box), each item is its own tiny window.
export function createItemStack<T extends { id: string | number }>({
  gdkmonitor,
  namespace,
  marginLeft,
  marginBottom,
  itemHeight,
  itemGap,
  render,
}: {
  gdkmonitor: Gdk.Monitor
  namespace: string
  marginLeft: number
  marginBottom: number
  // A flat number when every item is the same size, or a function when
  // item size varies (e.g. image thumbnails taller than text rows) and
  // stacking offsets need to be computed from each item's real height.
  itemHeight: number | ((item: T) => number)
  itemGap: number
  render: (item: T) => Gtk.Widget
}) {
  let currentVisible = false
  const windows = new Map<string | number, Gtk.Window>()

  const heightOf = (item: T) => (typeof itemHeight === "function" ? itemHeight(item) : itemHeight)

  function makeWindow(item: T, offset: number): Gtk.Window {
    const win = (
      <window
        name={`${namespace}-${item.id}`}
        namespace={namespace}
        gdkmonitor={gdkmonitor}
        anchor={BOTTOM | LEFT}
        exclusivity={Astal.Exclusivity.IGNORE}
        keymode={Astal.Keymode.NONE}
        application={app}
        visible={currentVisible}
        marginBottom={marginBottom + offset}
        marginLeft={marginLeft}
      >
        {render(item)}
      </window>
    ) as Gtk.Window
    app.add_window(win)
    return win
  }

  function sync(items: T[]) {
    for (const [, win] of windows) win.destroy()
    windows.clear()
    let offset = 0
    for (const item of items) {
      windows.set(item.id, makeWindow(item, offset))
      offset += heightOf(item) + itemGap
    }
  }

  function setVisible(visible: boolean) {
    currentVisible = visible
    for (const [, win] of windows) win.visible = visible
  }

  return { sync, setVisible }
}
