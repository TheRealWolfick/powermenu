import { Gtk } from "ags/gtk4"
import { createBinding, createState } from "ags"
import { execAsync } from "ags/process"
import AstalWp from "gi://AstalWp"

function LevelRow({
  iconName,
  value,
  onChange,
}: {
  iconName: string | ReturnType<typeof createBinding>
  value: number | ReturnType<typeof createBinding>
  onChange: (value: number) => void
}) {
  return (
    <box class="level-row" spacing={10}>
      <image iconName={iconName as any} pixelSize={16} />
      <slider
        class="level-slider-h"
        hexpand
        min={0}
        max={1}
        value={value as any}
        onChangeValue={(_self, _scroll, v) => onChange(v)}
      />
    </box>
  )
}

export default function Levels() {
  const speaker = AstalWp.get_default()?.defaultSpeaker
  const [brightness, setBrightness] = createState(0.5)

  execAsync(["light", "-G"])
    .then((out) => setBrightness(Math.max(0, Math.min(1, parseFloat(out) / 100))))
    .catch(() => {})

  function onBrightnessChange(value: number) {
    setBrightness(value)
    execAsync(["light", "-S", (value * 100).toFixed(0)]).catch((e: Error) => console.error(e))
  }

  return (
    <box class="levels-panel" orientation={Gtk.Orientation.VERTICAL} spacing={16}>
      {speaker && (
        <LevelRow
          iconName={createBinding(speaker, "volumeIcon")}
          value={createBinding(speaker, "volume")}
          onChange={(v) => (speaker.volume = v)}
        />
      )}
      <LevelRow
        iconName="display-brightness-symbolic"
        value={brightness}
        onChange={onBrightnessChange}
      />
    </box>
  )
}
