import { Gtk } from "ags/gtk4"
import { execAsync } from "ags/process"
import type { PaneDef } from "./types"

type Toggle = {
  label: string
  icon: string
  tooltip: string
  /** Resolves to whether the toggle is currently on. */
  read(): Promise<boolean>
  set(on: boolean): Promise<unknown>
}

const MAKO_DND = "do-not-disturb"

// Add an entry here to get another toggle.
const TOGGLES: Toggle[] = [
  {
    label: "Do not disturb",
    icon: "notifications-disabled-symbolic",
    tooltip: "Hide notifications (mako's do-not-disturb mode)",
    read: async () => (await execAsync(["makoctl", "mode"])).split("\n").includes(MAKO_DND),
    set: (on) => execAsync(["makoctl", "mode", on ? "-a" : "-r", MAKO_DND]),
  },
  {
    label: "Keep awake",
    icon: "preferences-desktop-screensaver-symbolic",
    tooltip: "Stop the screen locking and the laptop suspending when idle (pauses hypridle)",
    // "On" means hypridle is not running.
    read: () =>
      execAsync(["pgrep", "-x", "hypridle"]).then(
        () => false,
        () => true,
      ),
    set: (on) =>
      on
        ? execAsync(["pkill", "-x", "hypridle"])
        : execAsync(["bash", "-c", "setsid -f hypridle >/dev/null 2>&1"]),
  },
]

export const quick: PaneDef = {
  id: "quick",
  title: "Quick toggles",
  icon: "preferences-system-symbolic",
  min: { w: 240, h: 140 },
  create() {
    const buttons: { toggle: Toggle; button: Gtk.Button; on: boolean }[] = []

    function paint(entry: (typeof buttons)[number], on: boolean) {
      entry.on = on
      if (on) entry.button.add_css_class("on")
      else entry.button.remove_css_class("on")
    }

    const refresh = () =>
      buttons.forEach((entry) =>
        entry.toggle
          .read()
          .then((on) => paint(entry, on))
          .catch(() => paint(entry, false)),
      )

    return {
      body: (
        <box class="scripts" spacing={10} homogeneous vexpand>
          {TOGGLES.map((toggle) => (
            <button
              class="script-btn toggle"
              tooltipText={toggle.tooltip}
              $={(self) => buttons.push({ toggle, button: self, on: false })}
              onClicked={(self) => {
                const entry = buttons.find((b) => b.button === self)!
                const next = !entry.on
                paint(entry, next)
                toggle
                  .set(next)
                  .catch((e: Error) => console.error(e))
                  // Show what actually happened, not what was hoped for.
                  .finally(() => setTimeout(refresh, 300))
              }}
            >
              <box orientation={Gtk.Orientation.VERTICAL} spacing={10} valign={Gtk.Align.CENTER}>
                <image iconName={toggle.icon} pixelSize={26} />
                <label label={toggle.label} ellipsize={3} />
              </box>
            </button>
          ))}
        </box>
      ) as Gtk.Widget,
      onShow: refresh,
      focus: () => void buttons[0]?.button.grab_focus(),
    }
  },
}
