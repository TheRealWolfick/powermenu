import { Gtk } from "ags/gtk4"
import { createState } from "ags"
import { execAsync } from "ags/process"

type Action = {
  name: string
  icon: string
  cmd: string[]
  confirm: string
}

const ACTIONS: Action[] = [
  { name: "Lock", icon: "system-lock-screen-symbolic", cmd: ["hyprlock"], confirm: "" },
  { name: "Logout", icon: "system-log-out-symbolic", cmd: ["hyprctl", "dispatch", "exit"], confirm: "Log out?" },
  { name: "Suspend", icon: "weather-clear-night-symbolic", cmd: ["systemctl", "suspend"], confirm: "" },
  { name: "Reboot", icon: "system-reboot-symbolic", cmd: ["systemctl", "reboot"], confirm: "Restart the system?" },
  { name: "Shutdown", icon: "system-shutdown-symbolic", cmd: ["systemctl", "poweroff"], confirm: "Shut down the system?" },
]

function PowerButton({ action }: { action: Action }) {
  const [armed, setArmed] = createState(false)

  function onClicked() {
    if (!action.confirm || armed()) {
      execAsync(action.cmd).catch((e: Error) => console.error(e))
      setArmed(false)
      return
    }
    setArmed(true)
    setTimeout(() => setArmed(false), 3000)
  }

  return (
    <button
      class={armed((a: boolean) => (a ? "power-btn armed" : "power-btn"))}
      onClicked={onClicked}
      tooltipText={action.confirm || action.name}
    >
      <image iconName={action.icon} pixelSize={30} />
    </button>
  )
}

export default function PowerButtons() {
  return (
    <box class="power-buttons" spacing={14} halign={Gtk.Align.END}>
      {ACTIONS.map((action) => (
        <PowerButton action={action} />
      ))}
    </box>
  )
}
