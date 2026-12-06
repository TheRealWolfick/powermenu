import { Gtk } from "ags/gtk4"
import { createBinding, createComputed } from "ags"
import AstalBattery from "gi://AstalBattery"
import { EmptyState } from "./Pane"
import type { PaneDef } from "./types"

function duration(seconds: number): string {
  if (!(seconds > 0)) return ""
  const h = Math.floor(seconds / 3600)
  const m = Math.round((seconds % 3600) / 60)
  return h > 0 ? `${h} h ${m} min` : `${m} min`
}

export const battery: PaneDef = {
  id: "battery",
  title: "Battery",
  icon: "battery-symbolic",
  min: { w: 240, h: 140 },
  create() {
    const bat = AstalBattery.get_default()
    if (!bat.isPresent) return { body: (<EmptyState label="No battery" />) as Gtk.Widget }

    const pct = createBinding(bat, "percentage")
    const status = createComputed(
      [createBinding(bat, "charging"), createBinding(bat, "timeToEmpty"), createBinding(bat, "timeToFull"), pct],
      (charging, toEmpty, toFull, p) => {
        if (charging) return toFull > 0 ? `Charging · ${duration(toFull)} to full` : "Charging"
        if (p >= 0.99) return "Full"
        return toEmpty > 0 ? `${duration(toEmpty)} left` : "On battery"
      },
    )

    return {
      body: (
        <box class="battery" orientation={Gtk.Orientation.VERTICAL} spacing={8} valign={Gtk.Align.CENTER} vexpand>
          <box spacing={12}>
            <image iconName={createBinding(bat, "batteryIconName")} pixelSize={28} />
            <label class="battery-pct" label={pct((p) => `${Math.round(p * 100)}%`)} />
            <label class="dim" label={status} hexpand xalign={1} ellipsize={3} />
          </box>
          {/* A display-only copy of the Levels sliders, so the two read alike. */}
          <slider class="level" min={0} max={1} value={pct} canTarget={false} canFocus={false} />
        </box>
      ) as Gtk.Widget,
    }
  },
}
