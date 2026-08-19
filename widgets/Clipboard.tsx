import Gtk from "gi://Gtk?version=4.0"
import Gdk from "gi://Gdk?version=4.0"
import Gio from "gi://Gio?version=2.0"
import GLib from "gi://GLib?version=2.0"
import { CCProps } from "gnim"
import { intrinsicElements } from "gnim/gtk4/jsx-runtime"
import { execAsync } from "ags/process"
import { createItemStack } from "./ItemStack"
import { applyGlow, groupSpan, randomFocal, randomAcross, subscribeAccentColor } from "./glow"

// Gtk.Picture (unlike Gtk.Image) renders arbitrary file content at its
// actual allocated size with proper aspect-ratio cropping, so it's
// registered here as its own JSX intrinsic for the clipboard thumbnails.
Object.assign(intrinsicElements, { picture: Gtk.Picture })

declare global {
  namespace JSX {
    interface IntrinsicElements {
      picture: CCProps<Gtk.Picture, Partial<Gtk.Picture.ConstructorProps>>
    }
  }
}

type Entry = {
  id: string
  preview: string
  imagePath?: string
  glowX?: number
  glowY?: number
  glowRadius?: number
}

const ITEM_GAP = 10

// The standard clipboard text row (below) is 44 tall. Image thumbnails get
// their own rectangle instead: 16:9, 50% taller than that text row.
const TEXT_ITEM_HEIGHT = 44
const THUMB_HEIGHT = Math.round(TEXT_ITEM_HEIGHT * 1.5)
const THUMB_WIDTH = Math.round((THUMB_HEIGHT * 16) / 9)

// cliphist's placeholder for an image entry, e.g. "[[ binary data 241 KiB png 496x376 ]]"
const IMAGE_PREVIEW = /^\[\[ binary data [\d.]+ \S+ (png|jpe?g|gif|bmp|webp|tiff) \d+x\d+ \]\]$/i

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
        if (proc.get_successful() && stdout) {
          resolve(stdout)
        } else {
          reject(new Error(`cliphist decode ${id} failed`))
        }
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
    if (!GLib.file_test(THUMB_DIR, GLib.FileTest.IS_DIR)) {
      GLib.mkdir_with_parents(THUMB_DIR, 0o755)
    }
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

export function createClipboard({
  gdkmonitor,
  onClose,
}: {
  gdkmonitor: Gdk.Monitor
  onClose: () => void
}) {
  async function copy(entry: Entry) {
    try {
      // Piped through the shell so binary payloads (images) reach wl-copy
      // intact instead of round-tripping through a UTF-8 JS string.
      await execAsync(["bash", "-c", 'cliphist decode "$1" | wl-copy', "clipcopy", entry.id])
      onClose()
    } catch (e) {
      console.error(e)
    }
  }

  const stack = createItemStack<Entry>({
    gdkmonitor,
    namespace: "wufufu-clipboard-item",
    marginLeft: 40,
    marginBottom: 40,
    itemHeight: (entry) => (entry.imagePath ? THUMB_HEIGHT : TEXT_ITEM_HEIGHT),
    itemGap: ITEM_GAP,
    render: (entry) =>
      (entry.imagePath ? (
        <button
          class="clipboard-item clipboard-item-image"
          overflow={Gtk.Overflow.HIDDEN}
          onClicked={() => copy(entry)}
        >
          {/* A plain-sized <picture> still requests the *source* image's
              natural size and inflates the window to match; wrapping it in
              a non-propagating scrolledwindow is what actually clips it
              down to the thumbnail rectangle. */}
          <scrolledwindow
            widthRequest={THUMB_WIDTH}
            heightRequest={THUMB_HEIGHT}
            hscrollbarPolicy={Gtk.PolicyType.EXTERNAL}
            vscrollbarPolicy={Gtk.PolicyType.EXTERNAL}
          >
            <picture
              file={Gio.File.new_for_path(entry.imagePath)}
              contentFit={Gtk.ContentFit.COVER}
              canShrink
            />
          </scrolledwindow>
        </button>
      ) : (
        <button
          class="clipboard-item"
          widthRequest={300}
          overflow={Gtk.Overflow.HIDDEN}
          onClicked={() => copy(entry)}
          $={(self) =>
            applyGlow(self, entry.glowX ?? 150, entry.glowY ?? TEXT_ITEM_HEIGHT / 4, entry.glowRadius ?? 160)
          }
        >
          <label label={entry.preview} xalign={0} maxWidthChars={30} ellipsize={3} />
        </button>
      )) as Gtk.Widget,
  })

  async function refresh() {
    try {
      const out = await execAsync(["cliphist", "list"])
      const items = out
        .split("\n")
        .filter((line) => line.trim().length > 0)
        .map((line) => {
          const tab = line.indexOf("\t")
          return { id: line.slice(0, tab), preview: line.slice(tab + 1) }
        })
        // cliphist lists newest-first; keep the 8 most recent, then reverse
        // so the newest item ends up closest to the bottom screen edge.
        .slice(0, 8)
        .reverse()

      const withThumbs: Entry[] = await Promise.all(
        items.map(async (item) =>
          IMAGE_PREVIEW.test(item.preview) ? { ...item, imagePath: await ensureThumb(item.id) } : item,
        ),
      )

      // One shared "light source" across the whole stack (see glow.ts):
      // each item is its own layer-shell window, so its glow position has
      // to be computed relative to a focal point shared by the whole
      // group, then translated into each item's own local coordinates.
      const heights = withThumbs.map((e) => (e.imagePath ? THUMB_HEIGHT : TEXT_ITEM_HEIGHT))
      const bottomOffsets: number[] = []
      let cursor = 0
      for (const h of heights) {
        bottomOffsets.push(cursor)
        cursor += h + ITEM_GAP
      }
      const { span, radius } = groupSpan(heights.map((size, i) => ({ offset: bottomOffsets[i], size })))
      // focalY is "distance from the group's top" (10%-30% down); offsets
      // are bottom-anchored, so converting to each item's own top-down
      // local Y flips direction: span - (bottomOffset + height) is that
      // item's own top edge distance from the group's top.
      const focalY = randomFocal(span)
      const focalX = randomAcross(300)
      const positioned = withThumbs.map((entry, i) => ({
        ...entry,
        glowX: focalX,
        glowY: focalY - (span - (bottomOffsets[i] + heights[i])),
        glowRadius: radius,
      }))

      stack.sync(positioned)
    } catch {
      stack.sync([])
    }
  }

  // Rebuilds an already-open stack once a wallpaper change's color sweep
  // settles, rather than waiting for the next time the menu is opened.
  subscribeAccentColor(refresh)

  return { refresh, setVisible: stack.setVisible }
}
