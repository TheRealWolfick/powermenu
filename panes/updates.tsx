import { Gtk } from "ags/gtk4"
import Gio from "gi://Gio?version=2.0"
import GLib from "gi://GLib?version=2.0"
import { execAsync } from "ags/process"
import { detached, EmptyState } from "./Pane"
import type { PaneDef } from "./types"

const SYNC_DB = "/var/lib/pacman/sync/core.db"
// Opens a terminal for the upgrade: it needs a password and may ask questions.
const UPGRADE = ["alacritty", "-e", "yay"]

function age(seconds: number): string {
  if (seconds < 3600) return "under an hour ago"
  if (seconds < 86400) return `${Math.round(seconds / 3600)} h ago`
  const days = Math.round(seconds / 86400)
  return days === 1 ? "yesterday" : `${days} days ago`
}

/** When pacman's package lists were last refreshed, as text. */
function lastSync(): string {
  try {
    const info = Gio.File.new_for_path(SYNC_DB).query_info("time::modified", Gio.FileQueryInfoFlags.NONE, null)
    const mtime = info.get_attribute_uint64("time::modified")
    return `lists refreshed ${age(GLib.get_real_time() / 1e6 - mtime)}`
  } catch {
    return ""
  }
}

export const updates: PaneDef = {
  id: "updates",
  title: "Updates",
  icon: "software-update-available-symbolic",
  min: { w: 280, h: 200 },
  create(ctx) {
    let list: Gtk.Box
    let count: Gtk.Label
    let synced: Gtk.Label

    async function refresh() {
      // `pacman -Qu` compares against the package lists already on disk:
      // no root and no network, but only as fresh as the last `pacman -Sy`.
      // It exits 1 when there is nothing to upgrade.
      const out = await execAsync(["pacman", "-Qu"]).catch(() => "")
      const lines = out.split("\n").filter((l) => l.trim())
      count.label = `${lines.length}`
      synced.label = lastSync()
      let child: Gtk.Widget | null
      while ((child = list.get_first_child())) list.remove(child)
      detached(() => {
        if (lines.length === 0) list.append((<EmptyState label="Everything is up to date" />) as Gtk.Widget)
        for (const line of lines) {
          // "name 1.0-1 -> 1.1-1"
          const [name, from, , to] = line.split(/\s+/)
          list.append(
            (
              <box class="row" spacing={10}>
                <label label={name} xalign={0} hexpand ellipsize={3} />
                <label class="dim small" label={to ? `${from} → ${to}` : (from ?? "")} ellipsize={1} maxWidthChars={24} />
              </box>
            ) as Gtk.Widget,
          )
        }
      })
    }

    return {
      header: [
        (<label class="dim" $={(self) => (count = self)} />) as Gtk.Widget,
        (
          <button
            class="text-btn"
            label="upgrade"
            tooltipText={`Run ${UPGRADE.slice(2).join(" ")} in a terminal`}
            onClicked={() => {
              ctx.close()
              execAsync(UPGRADE).catch((e: Error) => console.error(e))
            }}
          />
        ) as Gtk.Widget,
      ],
      body: (
        <box orientation={Gtk.Orientation.VERTICAL} vexpand>
          <scrolledwindow vexpand hscrollbarPolicy={Gtk.PolicyType.NEVER}>
            <box class="list" orientation={Gtk.Orientation.VERTICAL} spacing={2} $={(self) => (list = self)} />
          </scrolledwindow>
          <label class="dim small pane-note" xalign={0} $={(self) => (synced = self)} />
        </box>
      ) as Gtk.Widget,
      onShow: () => void refresh(),
    }
  },
}
