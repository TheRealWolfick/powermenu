import { Gtk } from "ags/gtk4"
import GLib from "gi://GLib?version=2.0"
import { timeMarkup } from "./Pane"
import type { PaneDef } from "./types"

export const clock: PaneDef = {
  id: "clock",
  title: "Clock",
  icon: "preferences-system-time-symbolic",
  min: { w: 240, h: 140 },
  header: false,
  create() {
    let time: Gtk.Label
    let date: Gtk.Label
    let timer = 0

    function tick() {
      const now = GLib.DateTime.new_now_local()
      time.set_markup(timeMarkup(now.format("%H:%M") ?? ""))
      date.label = now.format("%A, %-d %B") ?? ""
    }

    return {
      body: (
        <box
          class="clock"
          orientation={Gtk.Orientation.VERTICAL}
          valign={Gtk.Align.CENTER}
          halign={Gtk.Align.CENTER}
          hexpand
          vexpand
        >
          <label class="clock-time" $={(self) => (time = self)} />
          <label class="dim clock-date" $={(self) => (date = self)} />
        </box>
      ) as Gtk.Widget,
      onShow() {
        tick()
        if (!timer) {
          timer = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, 1, () => {
            tick()
            return GLib.SOURCE_CONTINUE
          })
        }
      },
      onHide() {
        if (timer) GLib.source_remove(timer)
        timer = 0
      },
    }
  },
}
