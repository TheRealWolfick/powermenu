import { Gtk, Gdk } from "ags/gtk4"
import AstalApps from "gi://AstalApps"
import { detached, Key } from "./Pane"
import type { PaneDef } from "./types"

const MAX_RESULTS = 40

export const search: PaneDef = {
  id: "search",
  title: "App search",
  icon: "system-search-symbolic",
  min: { w: 400, h: 420 },
  header: false,
  create(ctx) {
    const apps = new AstalApps.Apps()
    let entry: Gtk.Entry
    let list: Gtk.ListBox
    let scroller: Gtk.ScrolledWindow
    let count: Gtk.Label
    let results: AstalApps.Application[] = []

    function launch(app?: AstalApps.Application) {
      if (!app) return
      app.launch()
      ctx.close()
    }

    function row(app: AstalApps.Application) {
      return (
        <box class="result" spacing={14}>
          <image iconName={app.iconName || "application-x-executable-symbolic"} pixelSize={36} />
          <box orientation={Gtk.Orientation.VERTICAL} valign={Gtk.Align.CENTER} hexpand>
            <label class="result-name" label={app.name} xalign={0} ellipsize={3} />
            <label class="dim small" label={app.description ?? ""} xalign={0} ellipsize={3} visible={!!app.description} />
          </box>
        </box>
      ) as Gtk.Widget
    }

    function update(text: string) {
      const matches = text ? apps.fuzzy_query(text) : apps.get_list().sort((a, b) => a.name.localeCompare(b.name))
      results = matches.slice(0, MAX_RESULTS)
      list.remove_all()
      detached(() => results.forEach((app) => list.append(row(app))))
      const first = list.get_row_at_index(0)
      if (first) list.select_row(first)
      scroller.vadjustment.value = 0
      const total = apps.get_list().length
      count.label = text ? `${matches.length} of ${total} apps` : `${total} apps`
    }

    /** Moves the selection by `delta` rows and keeps it in view. */
    function move(delta: number) {
      if (results.length === 0) return
      const current = list.get_selected_row()?.get_index() ?? -1
      const next = list.get_row_at_index(Math.min(results.length - 1, Math.max(0, current + delta)))
      if (!next) return
      list.select_row(next)
      const [ok, bounds] = next.compute_bounds(list)
      if (!ok) return
      const adj = scroller.vadjustment
      const top = bounds.get_y()
      const bottom = top + bounds.get_height()
      if (top < adj.value) adj.value = top
      else if (bottom > adj.value + adj.pageSize) adj.value = bottom - adj.pageSize
    }

    function onKey(_c: Gtk.EventControllerKey, keyval: number) {
      if (keyval === Gdk.KEY_Down) move(1)
      else if (keyval === Gdk.KEY_Up) move(-1)
      else if (keyval === Gdk.KEY_Page_Down) move(8)
      else if (keyval === Gdk.KEY_Page_Up) move(-8)
      else return false
      return true
    }

    const body = (
      <box class="search" orientation={Gtk.Orientation.VERTICAL} vexpand>
        <entry
          class="search-entry"
          placeholderText="Search apps"
          primaryIconName="system-search-symbolic"
          $={(self) => (entry = self)}
          onNotifyText={({ text }) => update(text)}
          onActivate={() => launch(results[list.get_selected_row()?.get_index() ?? 0])}
        >
          <Gtk.EventControllerKey onKeyPressed={onKey} />
        </entry>
        <scrolledwindow
          vexpand
          hscrollbarPolicy={Gtk.PolicyType.NEVER}
          $={(self) => (scroller = self)}
        >
          <Gtk.ListBox
            class="results"
            selectionMode={Gtk.SelectionMode.SINGLE}
            // Rows are driven from the entry; focus stays there.
            canFocus={false}
            $={(self) => (list = self)}
            onRowActivated={(_l, r) => launch(results[r.get_index()])}
          />
        </scrolledwindow>
        <box class="pane-footer" spacing={8}>
          <Key label="↑↓" />
          <label class="dim" label="select" />
          <Key label="Enter" />
          <label class="dim" label="launch" />
          <label class="dim" hexpand xalign={1} $={(self) => (count = self)} />
        </box>
      </box>
    ) as Gtk.Widget

    update("")

    return {
      body,
      onShow() {
        // Pick up apps installed since the last open, and start clean.
        apps.reload()
        if (entry.text) entry.text = ""
        else update("")
      },
      focus: () => void entry.grab_focus_without_selecting(),
      type(text) {
        entry.grab_focus_without_selecting()
        entry.text += text
        entry.set_position(-1)
      },
      escape() {
        if (!entry.text) return false
        entry.text = ""
        return true
      },
    }
  },
}
