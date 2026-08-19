import { Gtk } from "ags/gtk4"

export default function CalendarPanel() {
  return (
    <box class="calendar-panel" orientation={Gtk.Orientation.VERTICAL} spacing={16}>
      <Gtk.Calendar class="calendar" hexpand vexpand />
      <box class="events-section" orientation={Gtk.Orientation.VERTICAL} spacing={4}>
        <label class="no-events" label="No events for this account yet" xalign={0} />
      </box>
    </box>
  )
}
