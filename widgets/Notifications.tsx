import Gtk from "gi://Gtk?version=4.0"
import Gdk from "gi://Gdk?version=4.0"
import { execAsync } from "ags/process"
import { createItemStack } from "./ItemStack"
import { applyGlow, groupSpan, randomFocal, randomAcross, subscribeAccentColor } from "./glow"

type HistoryItem = {
  id: number
  app_name: string
  summary: string
  body: string
  urgency: string
  glowX?: number
  glowY?: number
  glowRadius?: number
}

const ITEM_HEIGHT = 56
const ITEM_GAP = 10

export function createNotifications({ gdkmonitor }: { gdkmonitor: Gdk.Monitor }) {
  // mako has no per-item history removal, so dismissed ids are tracked here
  // (persists for the life of this component, i.e. the whole session) and
  // filtered back out on every refresh so they don't reappear.
  const dismissed = new Set<number>()

  function dismiss(item: HistoryItem) {
    dismissed.add(item.id)
    refresh()
  }

  const stack = createItemStack<HistoryItem>({
    gdkmonitor,
    namespace: "wufufu-notification-item",
    marginLeft: 380,
    marginBottom: 40,
    itemHeight: ITEM_HEIGHT,
    itemGap: ITEM_GAP,
    render: (item) =>
      (
        <button
          class="event-row"
          widthRequest={300}
          overflow={Gtk.Overflow.HIDDEN}
          onClicked={() => dismiss(item)}
          $={(self) =>
            applyGlow(self, item.glowX ?? 150, item.glowY ?? ITEM_HEIGHT / 4, item.glowRadius ?? 160)
          }
        >
          <box orientation={Gtk.Orientation.VERTICAL} hexpand>
            <label class="event-app" label={item.app_name || "notification"} xalign={0} />
            <label
              class="event-summary"
              label={item.summary || item.body || ""}
              xalign={0}
              maxWidthChars={32}
              ellipsize={3}
            />
          </box>
        </button>
      ) as Gtk.Widget,
  })

  async function refresh() {
    try {
      const out = await execAsync(["makoctl", "history", "-j"])
      const items = (JSON.parse(out) as HistoryItem[]).filter((i) => !dismissed.has(i.id))
      // mako returns oldest-first; keep the 8 most recent, newest last
      // so it stays closest to the bottom screen edge.
      const recent = items.slice(-8)

      // One shared "light source" across the whole stack (see glow.ts):
      // each item is its own layer-shell window, so its glow position has
      // to be computed relative to a focal point shared by the whole
      // group, then translated into each item's own local coordinates.
      const bottomOffsets: number[] = []
      let cursor = 0
      for (let i = 0; i < recent.length; i++) {
        bottomOffsets.push(cursor)
        cursor += ITEM_HEIGHT + ITEM_GAP
      }
      const { span, radius } = groupSpan(recent.map((_, i) => ({ offset: bottomOffsets[i], size: ITEM_HEIGHT })))
      const focalY = randomFocal(span)
      const focalX = randomAcross(300)
      const positioned = recent.map((item, i) => ({
        ...item,
        glowX: focalX,
        glowY: focalY - (span - (bottomOffsets[i] + ITEM_HEIGHT)),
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
