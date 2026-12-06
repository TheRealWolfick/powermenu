import { Gtk } from "ags/gtk4"
import { createBinding, type Accessor } from "ags"
import { execAsync } from "ags/process"
import GLib from "gi://GLib?version=2.0"
import AstalWp from "gi://AstalWp"
import type { PaneDef } from "./types"

function Row({
  icon,
  tooltip,
  value,
  onChange,
  onIconClicked,
  setup,
}: {
  icon: string | Accessor<string>
  tooltip: string
  value: number | Accessor<number>
  onChange: (value: number) => void
  onIconClicked?: () => void
  setup?: (slider: Gtk.Scale, label: Gtk.Label) => void
}) {
  let pct: Gtk.Label
  const show = (v: number) => pct && (pct.label = `${Math.round(v * 100)}%`)
  return (
    <box class="level-row" spacing={10}>
      <button class="icon-btn" tooltipText={tooltip} sensitive={!!onIconClicked} onClicked={() => onIconClicked?.()}>
        <image iconName={icon} pixelSize={18} />
      </button>
      <slider
        class="level"
        hexpand
        min={0}
        max={1}
        value={value}
        $={(self) => {
          // The adjustment is the one place every change passes through:
          // user drags, bound volume updates and set_value() alike.
          const adj = self.get_adjustment()
          adj.connect("value-changed", () => show(adj.value))
          // Deferred a tick: the label below doesn't exist yet.
          setTimeout(() => {
            show(adj.value)
            setup?.(self, pct)
          }, 0)
        }}
        onChangeValue={(_self, _scroll, v) => onChange(Math.max(0, Math.min(1, v)))}
      />
      <label class="dim small level-pct" xalign={1} $={(self) => (pct = self)} />
    </box>
  )
}

export const levels: PaneDef = {
  id: "levels",
  title: "Levels",
  icon: "audio-volume-high-symbolic",
  min: { w: 280, h: 160 },
  create() {
    const audio = AstalWp.get_default()?.audio
    const speaker = audio?.defaultSpeaker
    const mic = audio?.defaultMicrophone

    let brightness: Gtk.Scale | undefined
    let pending: number | null = null
    let sendTimer = 0

    // brightnessctl goes through logind, so it needs no group membership
    // or setuid helper (unlike `light`, whose writes are refused here).
    // Running it for every drag event would still queue
    // up dozens of processes; send the latest value at most every 60 ms.
    function setBrightness(value: number) {
      pending = value
      if (sendTimer) return
      sendTimer = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 60, () => {
        sendTimer = 0
        if (pending !== null) {
          execAsync(["brightnessctl", "-q", "-c", "backlight", "set", `${Math.max(1, Math.round(pending * 100))}%`]).catch(
            (e: Error) => console.error(e),
          )
          pending = null
        }
        return GLib.SOURCE_REMOVE
      })
    }

    function readBrightness() {
      // Machine-readable form: "device,class,current,percent%,max".
      execAsync(["brightnessctl", "-m", "-c", "backlight"])
        .then((out) => {
          const v = parseFloat(out.trim().split("\n").pop()?.split(",")[3] ?? "") / 100
          if (brightness && Number.isFinite(v)) brightness.set_value(Math.max(0, Math.min(1, v)))
        })
        .catch(() => {})
    }

    return {
      header: speaker
        ? [(<label class="dim" label={createBinding(speaker, "description")((d) => d ?? "")} ellipsize={3} maxWidthChars={28} />) as Gtk.Widget]
        : [],
      body: (
        <box class="levels" orientation={Gtk.Orientation.VERTICAL} homogeneous vexpand>
          {speaker && (
            <Row
              icon={createBinding(speaker, "volumeIcon")}
              tooltip="Mute output"
              value={createBinding(speaker, "volume")}
              onChange={(v) => (speaker.volume = v)}
              onIconClicked={() => (speaker.mute = !speaker.mute)}
            />
          )}
          {mic && (
            <Row
              icon={createBinding(mic, "volumeIcon")}
              tooltip="Mute microphone"
              value={createBinding(mic, "volume")}
              onChange={(v) => (mic.volume = v)}
              onIconClicked={() => (mic.mute = !mic.mute)}
            />
          )}
          <Row
            icon="display-brightness-symbolic"
            tooltip="Brightness"
            value={0.5}
            onChange={setBrightness}
            setup={(slider) => {
              brightness = slider
              readBrightness()
            }}
          />
        </box>
      ) as Gtk.Widget,
      // Brightness keys change it behind our back; re-read on every open.
      onShow: readBrightness,
      focus: () => void brightness?.grab_focus(),
    }
  },
}
