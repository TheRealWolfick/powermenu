import { Gtk } from "ags/gtk4"
import GLib from "gi://GLib?version=2.0"
import { execAsync } from "ags/process"
import { timeMarkup } from "./Pane"
import type { PaneDef } from "./types"

const PRESETS_MIN = [5, 10, 25, 45]

// One timer for the whole menu, at module level: it has to keep counting
// while the menu is closed, and every Timer pane shows the same one.
let duration = 25 * 60
let remaining = duration
/** Monotonic second at which a running timer ends; 0 when not running. */
let endsAt = 0
let source = 0
const views = new Set<() => void>()

const now = () => GLib.get_monotonic_time() / 1e6
const left = () => (endsAt ? Math.max(0, Math.ceil(endsAt - now())) : remaining)
const repaint = () => views.forEach((v) => v())

function stop() {
  if (source) GLib.source_remove(source)
  source = 0
  remaining = left()
  endsAt = 0
}

function start() {
  if (endsAt || remaining <= 0) return
  endsAt = now() + remaining
  source = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 250, () => {
    if (left() > 0) {
      repaint()
      return GLib.SOURCE_CONTINUE
    }
    source = 0
    endsAt = 0
    remaining = duration
    execAsync(["notify-send", "-u", "critical", "Timer finished", `${Math.round(duration / 60)} minutes are up`]).catch(
      (e: Error) => console.error(e),
    )
    repaint()
    return GLib.SOURCE_REMOVE
  })
}

function format(seconds: number): string {
  const m = Math.floor(seconds / 60)
  return `${m}:${String(seconds % 60).padStart(2, "0")}`
}

export const timer: PaneDef = {
  id: "timer",
  title: "Timer",
  icon: "alarm-symbolic",
  min: { w: 240, h: 140 },
  create() {
    let display: Gtk.Label
    let toggle: Gtk.Button
    const paint = () => {
      display.set_markup(timeMarkup(format(left())))
      toggle.label = endsAt ? "pause" : remaining < duration ? "resume" : "start"
    }

    return {
      header: PRESETS_MIN.map(
        (minutes) =>
          (
            <button
              class="text-btn"
              label={`${minutes}`}
              tooltipText={`${minutes} minutes`}
              onClicked={() => {
                stop()
                duration = remaining = minutes * 60
                repaint()
              }}
            />
          ) as Gtk.Widget,
      ),
      body: (
        <box class="timer" orientation={Gtk.Orientation.VERTICAL} valign={Gtk.Align.CENTER} vexpand spacing={4}>
          <label class="timer-time" $={(self) => (display = self)} />
          <box spacing={16} halign={Gtk.Align.CENTER}>
            <button
              class="text-btn active"
              $={(self) => (toggle = self)}
              onClicked={() => {
                if (endsAt) stop()
                else start()
                repaint()
              }}
            />
            <button
              class="text-btn"
              label="reset"
              onClicked={() => {
                stop()
                remaining = duration
                repaint()
              }}
            />
          </box>
        </box>
      ) as Gtk.Widget,
      onShow() {
        views.add(paint)
        paint()
      },
      onHide: () => void views.delete(paint),
      focus: () => void toggle.grab_focus(),
    }
  },
}
