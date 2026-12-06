import { Gtk } from "ags/gtk4"
import Gio from "gi://Gio?version=2.0"
import GLib from "gi://GLib?version=2.0"
import { execAsync } from "ags/process"
import { detached, EmptyState } from "./Pane"
import type { PaneDef } from "./types"

type Entry = { id: string; preview: string; image?: { path?: string; info: string } }

const MAX_ITEMS = 60
const THUMB_HEIGHT = 72
const THUMB_WIDTH = 128

// cliphist's placeholder for an image entry, e.g. "[[ binary data 241 KiB png 496x376 ]]"
const IMAGE_PREVIEW = /^\[\[ binary data [\d.]+ \S+ (png|jpe?g|gif|bmp|webp|tiff) (\d+)x(\d+) \]\]$/i

const THUMB_DIR = GLib.build_filenamev([GLib.get_user_cache_dir(), "wufufu-powermenu", "clipboard-thumbs"])

// cliphist's payload can be arbitrary binary (image bytes), so it's decoded
// via Gio.Subprocess directly rather than ags' execAsync, which reads
// stdout as UTF-8 and would corrupt it.
function decodeBytes(id: string): Promise<GLib.Bytes> {
  const proc = Gio.Subprocess.new(
    ["cliphist", "decode", id],
    Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_PIPE,
  )
  return new Promise((resolve, reject) => {
    proc.communicate_async(null, null, (_, res) => {
      try {
        const [, stdout] = proc.communicate_finish(res)
        if (proc.get_successful() && stdout) resolve(stdout)
        else reject(new Error(`cliphist decode ${id} failed`))
      } catch (e) {
        reject(e)
      }
    })
  })
}

async function ensureThumb(id: string): Promise<string | undefined> {
  const path = GLib.build_filenamev([THUMB_DIR, id])
  if (GLib.file_test(path, GLib.FileTest.EXISTS)) return path
  try {
    GLib.mkdir_with_parents(THUMB_DIR, 0o755)
    const bytes = await decodeBytes(id)
    Gio.File.new_for_path(path).replace_contents(
      bytes.toArray(),
      null,
      false,
      Gio.FileCreateFlags.REPLACE_DESTINATION,
      null,
    )
    return path
  } catch (e) {
    console.error(e)
    return undefined
  }
}

export const clipboard: PaneDef = {
  id: "clipboard",
  title: "Clipboard",
  icon: "edit-paste-symbolic",
  min: { w: 300, h: 320 },
  create(ctx) {
    let list: Gtk.Box
    let count: Gtk.Label
    let clear: Gtk.Button
    let armTimer = 0
    // Guards against a slow refresh landing after a newer one.
    let generation = 0

    async function copy(entry: Entry) {
      try {
        // Piped through the shell so binary payloads (images) reach wl-copy
        // intact instead of round-tripping through a UTF-8 JS string.
        await execAsync(["bash", "-c", 'cliphist decode "$1" | wl-copy', "clipcopy", entry.id])
        ctx.close()
      } catch (e) {
        console.error(e)
      }
    }

    function row(entry: Entry) {
      if (entry.image) {
        return (
          <button class="row clip-image" onClicked={() => copy(entry)}>
            <box spacing={12}>
              {entry.image.path ? (
                // A bare Gtk.Picture requests the source image's natural
                // size; the non-propagating scrolled window clips it to
                // the thumbnail rectangle.
                <scrolledwindow
                  class="thumb"
                  widthRequest={THUMB_WIDTH}
                  heightRequest={THUMB_HEIGHT}
                  hscrollbarPolicy={Gtk.PolicyType.EXTERNAL}
                  vscrollbarPolicy={Gtk.PolicyType.EXTERNAL}
                  overflow={Gtk.Overflow.HIDDEN}
                >
                  <Gtk.Picture
                    file={Gio.File.new_for_path(entry.image.path)}
                    contentFit={Gtk.ContentFit.COVER}
                    canShrink
                  />
                </scrolledwindow>
              ) : (
                <image iconName="image-x-generic-symbolic" pixelSize={28} />
              )}
              <label class="dim" label={entry.image.info} xalign={0} hexpand ellipsize={3} />
            </box>
          </button>
        ) as Gtk.Widget
      }
      return (
        <button class="row" onClicked={() => copy(entry)}>
          <label label={entry.preview.replace(/\s+/g, " ").trim()} xalign={0} ellipsize={3} />
        </button>
      ) as Gtk.Widget
    }

    function render(entries: Entry[], total: number) {
      let child: Gtk.Widget | null
      while ((child = list.get_first_child())) list.remove(child)
      detached(() => {
        if (entries.length === 0) list.append((<EmptyState label="Clipboard history is empty" />) as Gtk.Widget)
        for (const e of entries) list.append(row(e))
      })
      count.label = total > entries.length ? `${entries.length} of ${total}` : `${total}`
      clear.sensitive = total > 0
    }

    async function refresh() {
      const mine = ++generation
      try {
        const lines = (await execAsync(["cliphist", "list"])).split("\n").filter((l) => l.trim().length > 0)
        // cliphist lists newest first, which is the order shown.
        const entries: Entry[] = await Promise.all(
          lines.slice(0, MAX_ITEMS).map(async (line) => {
            const tab = line.indexOf("\t")
            const id = line.slice(0, tab)
            const preview = line.slice(tab + 1)
            const m = IMAGE_PREVIEW.exec(preview)
            if (!m) return { id, preview }
            return { id, preview, image: { path: await ensureThumb(id), info: `image · ${m[1]} ${m[2]}×${m[3]}` } }
          }),
        )
        if (mine === generation) render(entries, lines.length)
      } catch (e) {
        console.error(e)
        if (mine === generation) render([], 0)
      }
    }

    function disarm() {
      if (armTimer) GLib.source_remove(armTimer)
      armTimer = 0
      clear.label = "clear"
      clear.remove_css_class("armed")
    }

    // Wiping the history can't be undone, so it takes two presses.
    function onClear() {
      if (!armTimer) {
        clear.label = "wipe all?"
        clear.add_css_class("armed")
        armTimer = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 3000, () => {
          armTimer = 0
          disarm()
          return GLib.SOURCE_REMOVE
        })
        return
      }
      disarm()
      execAsync(["cliphist", "wipe"])
        .catch((e: Error) => console.error(e))
        .finally(refresh)
    }

    return {
      header: [
        (<label class="dim" $={(self) => (count = self)} />) as Gtk.Widget,
        (
          <button class="text-btn" label="clear" tooltipText="Wipe clipboard history" $={(self) => (clear = self)} onClicked={onClear} />
        ) as Gtk.Widget,
      ],
      body: (
        <scrolledwindow vexpand hscrollbarPolicy={Gtk.PolicyType.NEVER}>
          <box class="list" orientation={Gtk.Orientation.VERTICAL} spacing={2} $={(self) => (list = self)} />
        </scrolledwindow>
      ) as Gtk.Widget,
      onShow: () => void refresh(),
      onHide: disarm,
      focus: () => void list.get_first_child()?.grab_focus(),
    }
  },
}
