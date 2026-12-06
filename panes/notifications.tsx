import { Gtk } from "ags/gtk4"
import { execAsync } from "ags/process"
import { detached, EmptyState } from "./Pane"
import type { PaneDef } from "./types"

type Item = { id: number; app_name: string; summary: string; body: string; urgency: string }

// mako has no per-item history removal, so dismissed ids are remembered
// here for the life of the process and filtered out on every refresh.
// Module-level so several notification panes agree with each other.
const dismissed = new Set<number>()

/** mako bodies may carry Pango-ish markup; show them as one plain line. */
const plain = (s: string) => s.replace(/<[^>]*>/g, "").replace(/\s+/g, " ").trim()

export const notifications: PaneDef = {
  id: "notifications",
  title: "Notifications",
  icon: "preferences-system-notifications-symbolic",
  min: { w: 300, h: 240 },
  create() {
    let list: Gtk.Box
    let count: Gtk.Label
    let clear: Gtk.Button
    let items: Item[] = []

    function row(item: Item) {
      const body = plain(item.body ?? "")
      return (
        <box class="row note" spacing={8}>
          <box orientation={Gtk.Orientation.VERTICAL} hexpand>
            <label class="section" label={(item.app_name || "notification").toUpperCase()} xalign={0} ellipsize={3} />
            <label label={plain(item.summary ?? "") || body} xalign={0} ellipsize={3} />
            <label class="dim small" label={body} xalign={0} ellipsize={3} visible={!!body && !!item.summary} />
          </box>
          <button
            class="icon-btn"
            tooltipText="Dismiss"
            valign={Gtk.Align.CENTER}
            onClicked={() => {
              dismissed.add(item.id)
              render()
            }}
          >
            <image iconName="window-close-symbolic" pixelSize={14} />
          </button>
        </box>
      ) as Gtk.Widget
    }

    function render() {
      const shown = items.filter((i) => !dismissed.has(i.id))
      let child: Gtk.Widget | null
      while ((child = list.get_first_child())) list.remove(child)
      detached(() => {
        if (shown.length === 0) list.append((<EmptyState label="No notifications" />) as Gtk.Widget)
        for (const item of shown) list.append(row(item))
      })
      count.label = `${shown.length}`
      clear.sensitive = shown.length > 0
    }

    async function refresh() {
      try {
        const parsed = JSON.parse(await execAsync(["makoctl", "history", "-j"]))
        // mako lists oldest first; newest goes on top.
        items = Array.isArray(parsed) ? (parsed as Item[]).slice().reverse() : []
      } catch (e) {
        console.error(e)
        items = []
      }
      render()
    }

    return {
      header: [
        (<label class="dim" $={(self) => (count = self)} />) as Gtk.Widget,
        (
          <button
            class="text-btn"
            label="clear all"
            $={(self) => (clear = self)}
            onClicked={() => {
              items.forEach((i) => dismissed.add(i.id))
              render()
            }}
          />
        ) as Gtk.Widget,
      ],
      body: (
        <scrolledwindow vexpand hscrollbarPolicy={Gtk.PolicyType.NEVER}>
          <box class="list" orientation={Gtk.Orientation.VERTICAL} spacing={2} $={(self) => (list = self)} />
        </scrolledwindow>
      ) as Gtk.Widget,
      onShow: () => void refresh(),
      focus: () => void clear.grab_focus(),
    }
  },
}
