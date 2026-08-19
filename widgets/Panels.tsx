import { Astal, Gtk, Gdk } from "ags/gtk4"
import app from "ags/gtk4/app"
import { execAsync } from "ags/process"
import Media from "./Media"
import Levels from "./Levels"
import AppSearch from "./AppSearch"
import CalendarPanel from "./Calendar"
import Network from "./Network"
import PowerButtons from "./PowerButtons"
import { applyGlow, groupSpan, randomFocal, randomAcross, subscribeAccentColor } from "./glow"

const { TOP, BOTTOM, LEFT, RIGHT } = Astal.WindowAnchor

// A standalone panel is a "group of one": pick its own random bulb focal
// point (see glow.ts) and size the glow to comfortably reach every corner
// from wherever that point landed, using its known rendered w/h. These
// windows are built once at startup and just shown/hidden after, so unlike
// the clipboard/notification stacks (rebuilt — and re-tinted — on every
// refresh) they need their own subscription to notice a new wallpaper's
// accent color and re-tint themselves.
function panelGlow(self: Gtk.Widget, w: number, h: number) {
  const apply = () => {
    const x = randomAcross(w)
    const y = randomFocal(h)
    const radius = Math.hypot(Math.max(x, w - x), Math.max(y, h - y))
    applyGlow(self, x, y, radius)
  }
  apply()
  subscribeAccentColor(apply, self)
}

export function BackdropWindow({
  gdkmonitor,
  onClose,
}: {
  gdkmonitor: Gdk.Monitor
  onClose: () => void
}) {
  return (
    <window
      name="backdrop"
      namespace="wufufu-backdrop"
      gdkmonitor={gdkmonitor}
      anchor={TOP | BOTTOM | LEFT | RIGHT}
      exclusivity={Astal.Exclusivity.IGNORE}
      keymode={Astal.Keymode.NONE}
      application={app}
      class="backdrop"
    >
      <Gtk.GestureClick onPressed={onClose} />
      <box hexpand vexpand />
    </window>
  )
}

export function MediaWindow({ gdkmonitor }: { gdkmonitor: Gdk.Monitor }) {
  return (
    <window
      name="media-panel"
      namespace="wufufu-media"
      gdkmonitor={gdkmonitor}
      anchor={TOP | LEFT}
      exclusivity={Astal.Exclusivity.IGNORE}
      keymode={Astal.Keymode.NONE}
      application={app}
      marginTop={40}
      marginLeft={40}
    >
      <box
        class="panel-card media-card"
        widthRequest={570}
        overflow={Gtk.Overflow.HIDDEN}
        $={(self) => panelGlow(self, 570, 190)}
      >
        <Media />
      </box>
    </window>
  )
}

export function LevelsWindow({ gdkmonitor, marginTop }: { gdkmonitor: Gdk.Monitor; marginTop: number }) {
  return (
    <window
      name="levels-panel"
      namespace="wufufu-levels"
      gdkmonitor={gdkmonitor}
      anchor={TOP | LEFT}
      exclusivity={Astal.Exclusivity.IGNORE}
      keymode={Astal.Keymode.NONE}
      application={app}
      marginTop={marginTop}
      marginLeft={40}
    >
      <box
        class="panel-card levels-card"
        widthRequest={280}
        overflow={Gtk.Overflow.HIDDEN}
        $={(self) => panelGlow(self, 280, 140)}
      >
        <Levels />
      </box>
    </window>
  )
}

type ScriptAction = { icon: string; cmd: string[]; tooltip: string }

const SCRIPT_ACTIONS: ScriptAction[] = [
  { icon: "image-x-generic-symbolic", cmd: ["next-wallpaper"], tooltip: "Next wallpaper" },
  { icon: "video-x-generic-symbolic", cmd: ["next-wallpaper", "gif"], tooltip: "Next gif wallpaper" },
]

// Matches the rendered size of .script-btn (icon 20 + padding 16*2 + border
// 2*2), and the marginLeft step below — used to compute one shared glow
// focal point across both buttons (see glow.ts). This is a horizontal
// row, so the shared axis is X (left-anchored, same direction CSS already
// measures in); Y only needs to vary "10%-30% down" within one button's
// own height, no cross-window offset math required.
const BUTTON_SIZE = 56
const BUTTON_GAP = 64
const { span: scriptSpan, radius: scriptRadius } = groupSpan(
  SCRIPT_ACTIONS.map((_, i) => ({ offset: i * BUTTON_GAP, size: BUTTON_SIZE })),
)
const scriptFocalX = randomAcross(scriptSpan)
const scriptFocalY = randomFocal(BUTTON_SIZE)

export function ScriptButtonWindows({
  gdkmonitor,
  marginTop,
}: {
  gdkmonitor: Gdk.Monitor
  marginTop: number
}): Gtk.Window[] {
  return SCRIPT_ACTIONS.map((action, index) => (
    <window
      name={`script-btn-${index}`}
      namespace="wufufu-wallpaper"
      gdkmonitor={gdkmonitor}
      anchor={TOP | LEFT}
      exclusivity={Astal.Exclusivity.IGNORE}
      keymode={Astal.Keymode.NONE}
      application={app}
      marginTop={marginTop}
      marginLeft={40 + index * BUTTON_GAP}
    >
      <button
        class="panel-card script-btn"
        tooltipText={action.tooltip}
        overflow={Gtk.Overflow.HIDDEN}
        onClicked={() => execAsync(action.cmd).catch((e: Error) => console.error(e))}
        $={(self) => {
          const apply = () => applyGlow(self, scriptFocalX - index * BUTTON_GAP, scriptFocalY, scriptRadius)
          apply()
          subscribeAccentColor(apply, self)
        }}
      >
        <image iconName={action.icon} pixelSize={20} />
      </button>
    </window>
  )) as unknown as Gtk.Window[]
}

export function SearchWindow({
  gdkmonitor,
  onClose,
}: {
  gdkmonitor: Gdk.Monitor
  onClose: () => void
}) {
  let searchEntry: Gtk.Entry

  function onKey(_e: Gtk.EventControllerKey, keyval: number) {
    if (keyval === Gdk.KEY_Escape) onClose()
  }

  return (
    <window
      name="search-panel"
      namespace="wufufu-search"
      gdkmonitor={gdkmonitor}
      anchor={TOP | RIGHT}
      exclusivity={Astal.Exclusivity.IGNORE}
      keymode={Astal.Keymode.ON_DEMAND}
      application={app}
      marginTop={40}
      marginRight={640}
      onNotifyVisible={({ visible }) => {
        if (visible) searchEntry?.grab_focus()
      }}
    >
      <Gtk.EventControllerKey onKeyPressed={onKey} />
      <box
        class="panel-card search-card"
        widthRequest={460}
        overflow={Gtk.Overflow.HIDDEN}
        $={(self) => panelGlow(self, 460, 460)}
      >
        <AppSearch onSearchEntry={(entry) => (searchEntry = entry)} onLaunch={onClose} />
      </box>
    </window>
  )
}

export function CalendarWindow({ gdkmonitor }: { gdkmonitor: Gdk.Monitor }) {
  return (
    <window
      name="calendar-panel"
      namespace="wufufu-calendar"
      gdkmonitor={gdkmonitor}
      anchor={TOP | RIGHT}
      exclusivity={Astal.Exclusivity.IGNORE}
      keymode={Astal.Keymode.NONE}
      application={app}
      marginTop={40}
      marginRight={40}
    >
      <box
        class="panel-card calendar-card"
        widthRequest={560}
        overflow={Gtk.Overflow.HIDDEN}
        $={(self) => panelGlow(self, 560, 600)}
      >
        <CalendarPanel />
      </box>
    </window>
  )
}

export function NetworkWindow({ gdkmonitor }: { gdkmonitor: Gdk.Monitor }) {
  let refresh = () => {}

  return (
    <window
      name="network-panel"
      namespace="wufufu-network"
      gdkmonitor={gdkmonitor}
      anchor={BOTTOM}
      exclusivity={Astal.Exclusivity.IGNORE}
      keymode={Astal.Keymode.NONE}
      application={app}
      marginBottom={40}
      onNotifyVisible={({ visible }) => {
        if (visible) refresh()
      }}
    >
      <box
        class="panel-card network-card"
        overflow={Gtk.Overflow.HIDDEN}
        $={(self) => panelGlow(self, 320, 380)}
      >
        <Network refreshSignal={(cb) => (refresh = cb)} />
      </box>
    </window>
  )
}

export function PowerWindow({ gdkmonitor }: { gdkmonitor: Gdk.Monitor }) {
  return (
    <window
      name="power-panel"
      namespace="wufufu-power"
      gdkmonitor={gdkmonitor}
      anchor={BOTTOM | RIGHT}
      exclusivity={Astal.Exclusivity.IGNORE}
      keymode={Astal.Keymode.NONE}
      application={app}
      marginBottom={40}
      marginRight={40}
    >
      <box class="borderless-panel power-card">
        <PowerButtons />
      </box>
    </window>
  )
}
