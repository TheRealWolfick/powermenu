import { Gtk } from "ags/gtk4"
import GLib from "gi://GLib?version=2.0"
import type { PaneDef } from "./types"

export const calendar: PaneDef = {
  id: "calendar",
  title: "Calendar",
  icon: "x-office-calendar-symbolic",
  min: { w: 320, h: 420 },
  // Gtk.Calendar already carries its own month/year header.
  header: false,
  create() {
    let cal: Gtk.Calendar
    return {
      body: (
        <box class="calendar-pane" orientation={Gtk.Orientation.VERTICAL} spacing={8} vexpand>
          <Gtk.Calendar class="calendar" hexpand vexpand $={(self) => (cal = self)} />
          <box class="events" orientation={Gtk.Orientation.VERTICAL}>
            <label class="section" label="TODAY" xalign={0} />
            <label class="dim" label="No calendar connected yet." xalign={0} wrap />
          </box>
        </box>
      ) as Gtk.Widget,
      // Reopening the menu days later should not still show last week.
      onShow: () => cal.select_day(GLib.DateTime.new_now_local()),
      focus: () => void cal.grab_focus(),
    }
  },
}
