import { Gtk } from "ags/gtk4"
import Gio from "gi://Gio?version=2.0"
import GLib from "gi://GLib?version=2.0"
import type { PaneDef } from "./types"

const DIR = GLib.build_filenamev([GLib.get_user_data_dir(), "wufufu"])
const PATH = GLib.build_filenamev([DIR, "scratchpad.txt"])
const SAVE_DELAY_MS = 600

function load(): string {
  try {
    const [ok, bytes] = GLib.file_get_contents(PATH)
    return ok ? new TextDecoder().decode(bytes) : ""
  } catch {
    return ""
  }
}

function save(text: string) {
  try {
    GLib.mkdir_with_parents(DIR, 0o700)
    Gio.File.new_for_path(PATH).replace_contents(
      new TextEncoder().encode(text),
      null,
      false,
      Gio.FileCreateFlags.REPLACE_DESTINATION,
      null,
    )
  } catch (e) {
    console.error(e)
  }
}

export const scratchpad: PaneDef = {
  id: "scratchpad",
  title: "Scratchpad",
  icon: "accessories-text-editor-symbolic",
  min: { w: 300, h: 240 },
  create() {
    let view: Gtk.TextView
    let pending = 0
    let dirty = false
    // Set while the buffer is being loaded, so that isn't saved back.
    let loading = false

    const text = () => {
      const buffer = view.buffer
      return buffer.get_text(buffer.get_start_iter(), buffer.get_end_iter(), false)
    }

    function flush() {
      if (pending) GLib.source_remove(pending)
      pending = 0
      if (dirty) save(text())
      dirty = false
    }

    return {
      body: (
        <scrolledwindow vexpand hscrollbarPolicy={Gtk.PolicyType.NEVER}>
          <Gtk.TextView
            class="scratch"
            wrapMode={Gtk.WrapMode.WORD_CHAR}
            topMargin={10}
            bottomMargin={10}
            leftMargin={14}
            rightMargin={14}
            $={(self) => {
              view = self
              self.buffer.connect("changed", () => {
                if (loading) return
                dirty = true
                if (pending) GLib.source_remove(pending)
                pending = GLib.timeout_add(GLib.PRIORITY_DEFAULT, SAVE_DELAY_MS, () => {
                  pending = 0
                  flush()
                  return GLib.SOURCE_REMOVE
                })
              })
            }}
          />
        </scrolledwindow>
      ) as Gtk.Widget,
      onShow() {
        // Another scratchpad pane, or an editor, may have changed the file.
        if (dirty) return
        const saved = load()
        if (saved !== text()) {
          loading = true
          view.buffer.set_text(saved, -1)
          loading = false
        }
      },
      // Never lose the last few keystrokes to the save delay.
      onHide: flush,
      focus: () => void view.grab_focus(),
    }
  },
}
