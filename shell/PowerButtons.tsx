import { Gtk } from "ags/gtk4"
import GLib from "gi://GLib?version=2.0"
import { execAsync } from "ags/process"

type Action = {
  name: string
  icon: string
  cmd: string[]
  /** Question shown on the button after the first press; empty = act at once. */
  confirm: string
}

const ACTIONS: Action[] = [
  { name: "Lock", icon: "system-lock-screen-symbolic", cmd: ["hyprlock"], confirm: "" },
  { name: "Log out", icon: "system-log-out-symbolic", cmd: ["hyprctl", "dispatch", "exit"], confirm: "Log out?" },
  { name: "Suspend", icon: "weather-clear-night-symbolic", cmd: ["systemctl", "suspend"], confirm: "" },
  { name: "Reboot", icon: "system-reboot-symbolic", cmd: ["systemctl", "reboot"], confirm: "Restart?" },
  { name: "Shut down", icon: "system-shutdown-symbolic", cmd: ["systemctl", "poweroff"], confirm: "Shut down?" },
]

const ARM_MS = 3000

export function createPowerButtons(close: () => void) {
  // At most one button is armed, with one timer — the old per-button
  // setTimeout stacked a new timer on every press and never cancelled any.
  let armed: { button: Gtk.Button; label: Gtk.Label; timer: number } | null = null

  /** Cancels a pending confirmation. Returns true if there was one. */
  function disarm(): boolean {
    if (!armed) return false
    if (armed.timer) GLib.source_remove(armed.timer)
    armed.button.remove_css_class("armed")
    armed.label.visible = false
    armed = null
    return true
  }

  function run(action: Action) {
    disarm()
    // Close first: otherwise the menu is still up when the session comes
    // back from the lock screen or from suspend.
    close()
    execAsync(action.cmd).catch((e: Error) => console.error(e))
  }

  function press(action: Action, button: Gtk.Button, label: Gtk.Label) {
    if (!action.confirm || armed?.button === button) return run(action)
    disarm()
    button.add_css_class("armed")
    label.visible = true
    const timer = GLib.timeout_add(GLib.PRIORITY_DEFAULT, ARM_MS, () => {
      if (armed) armed.timer = 0
      disarm()
      return GLib.SOURCE_REMOVE
    })
    armed = { button, label, timer }
  }

  const widget = (
    <box class="power" spacing={14} halign={Gtk.Align.END} valign={Gtk.Align.END}>
      {ACTIONS.map((action) => {
        let label: Gtk.Label
        return (
          <button class="power-btn" tooltipText={action.name} onClicked={(self) => press(action, self, label)}>
            <box spacing={10} halign={Gtk.Align.CENTER}>
              <image iconName={action.icon} pixelSize={30} />
              <label label={`${action.confirm} press again`} visible={false} $={(self) => (label = self)} />
            </box>
          </button>
        )
      })}
    </box>
  ) as Gtk.Widget

  return { widget, disarm, isArmed: () => armed !== null }
}
