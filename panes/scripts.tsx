import { Gtk } from "ags/gtk4"
import { execAsync } from "ags/process"
import type { PaneDef } from "./types"

type Action = { label: string; icon: string; cmd: string[] }

// Add a line here to get another button.
const ACTIONS: Action[] = [
  { label: "Next wallpaper", icon: "image-x-generic-symbolic", cmd: ["next-wallpaper"] },
  { label: "Next gif", icon: "video-x-generic-symbolic", cmd: ["next-wallpaper", "gif"] },
]

export const scripts: PaneDef = {
  id: "scripts",
  title: "Wallpaper & scripts",
  icon: "applications-utilities-symbolic",
  min: { w: 240, h: 160 },
  create() {
    let first: Gtk.Button | undefined
    return {
      header: [
        (<box class="accent-swatch" valign={Gtk.Align.CENTER} />) as Gtk.Widget,
        (<label class="dim" label="accent" />) as Gtk.Widget,
      ],
      body: (
        <box class="scripts" spacing={10} homogeneous vexpand>
          {ACTIONS.map((action, i) => (
            <button
              class="script-btn"
              $={(self) => {
                if (i === 0) first = self
              }}
              onClicked={() => execAsync(action.cmd).catch((e: Error) => console.error(e))}
            >
              <box orientation={Gtk.Orientation.VERTICAL} spacing={10} valign={Gtk.Align.CENTER}>
                <image iconName={action.icon} pixelSize={28} />
                <label label={action.label} ellipsize={3} />
              </box>
            </button>
          ))}
        </box>
      ) as Gtk.Widget,
      focus: () => void first?.grab_focus(),
    }
  },
}
