import { Gtk } from "ags/gtk4"
import { execAsync } from "ags/process"
import type { PaneDef } from "./types"

type Shot = { label: string; icon: string; args: string[] }

// Same hyprshot invocations as the Print-key binds in hyprland.lua.
const SHOTS: Shot[] = [
  { label: "Region", icon: "edit-select-all-symbolic", args: ["-m", "region", "-z"] },
  { label: "Window", icon: "focus-windows-symbolic", args: ["-m", "window", "-z"] },
  { label: "Screen", icon: "video-display-symbolic", args: ["-m", "output"] },
]

/** Long enough for the menu's fade-out to finish, so it isn't in the picture. */
const CLOSE_DELAY_MS = 350

export const capture: PaneDef = {
  id: "capture",
  title: "Screenshot",
  icon: "camera-photo-symbolic",
  min: { w: 240, h: 140 },
  create(ctx) {
    let first: Gtk.Button | undefined
    return {
      body: (
        <box class="scripts" spacing={10} homogeneous vexpand>
          {SHOTS.map((shot, i) => (
            <button
              class="script-btn"
              $={(self) => {
                if (i === 0) first = self
              }}
              onClicked={() => {
                ctx.close()
                setTimeout(
                  () => execAsync(["hyprshot", ...shot.args]).catch((e: Error) => console.error(e)),
                  CLOSE_DELAY_MS,
                )
              }}
            >
              <box orientation={Gtk.Orientation.VERTICAL} spacing={10} valign={Gtk.Align.CENTER}>
                <image iconName={shot.icon} pixelSize={26} />
                <label label={shot.label} ellipsize={3} />
              </box>
            </button>
          ))}
        </box>
      ) as Gtk.Widget,
      focus: () => void first?.grab_focus(),
    }
  },
}
