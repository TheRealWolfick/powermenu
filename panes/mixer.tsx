import { Gtk } from "ags/gtk4"
import { createBinding } from "ags"
import AstalWp from "gi://AstalWp"
import { detached, EmptyState } from "./Pane"
import type { PaneDef } from "./types"

export const mixer: PaneDef = {
  id: "mixer",
  title: "Audio mixer",
  icon: "multimedia-volume-control-symbolic",
  min: { w: 320, h: 240 },
  create() {
    const audio = AstalWp.get_default()?.audio
    let list: Gtk.Box

    function streamRow(stream: AstalWp.Stream) {
      let pct: Gtk.Label
      return (
        <box class="mixer-row" orientation={Gtk.Orientation.VERTICAL}>
          <label
            class="small"
            label={createBinding(stream, "description")((d) => d || stream.name || "Application")}
            xalign={0}
            ellipsize={3}
          />
          <box spacing={10}>
            <button class="icon-btn" tooltipText="Mute" onClicked={() => (stream.mute = !stream.mute)}>
              <image iconName={createBinding(stream, "volumeIcon")} pixelSize={16} />
            </button>
            <slider
              class="level"
              hexpand
              min={0}
              max={1}
              value={createBinding(stream, "volume")}
              $={(self) => {
                const adj = self.get_adjustment()
                const show = () => pct && (pct.label = `${Math.round(adj.value * 100)}%`)
                adj.connect("value-changed", show)
                setTimeout(show, 0)
              }}
              onChangeValue={(_s, _t, v) => {
                stream.volume = Math.max(0, Math.min(1, v))
              }}
            />
            <label class="dim small level-pct" xalign={1} $={(self) => (pct = self)} />
          </box>
        </box>
      ) as Gtk.Widget
    }

    function outputRow(speaker: AstalWp.Endpoint) {
      return (
        <button
          class={speaker.isDefault ? "row selected" : "row"}
          onClicked={() => {
            speaker.isDefault = true
            // The default flag settles a moment later.
            setTimeout(render, 200)
          }}
        >
          <box spacing={10}>
            <image iconName="audio-speakers-symbolic" pixelSize={16} />
            <label label={speaker.description || speaker.name || "Output"} xalign={0} hexpand ellipsize={3} />
            <label class="dim small" label="default" visible={speaker.isDefault} />
          </box>
        </button>
      ) as Gtk.Widget
    }

    function render() {
      if (!list || !audio) return
      const streams = audio.streams ?? []
      const speakers = audio.speakers ?? []
      let child: Gtk.Widget | null
      while ((child = list.get_first_child())) list.remove(child)
      detached(() => {
        list.append((<label class="section" label="APPLICATIONS" xalign={0} />) as Gtk.Widget)
        if (streams.length === 0) list.append((<label class="dim row" label="Nothing is playing audio" xalign={0} />) as Gtk.Widget)
        for (const s of streams) list.append(streamRow(s))
        if (speakers.length > 1) {
          list.append((<label class="section spaced" label="OUTPUT" xalign={0} />) as Gtk.Widget)
          for (const s of speakers) list.append(outputRow(s))
        }
      })
    }

    if (audio) {
      audio.connect("notify::streams", render)
      audio.connect("notify::speakers", render)
    }

    return {
      body: audio
        ? ((
            <scrolledwindow vexpand hscrollbarPolicy={Gtk.PolicyType.NEVER}>
              <box class="list mixer" orientation={Gtk.Orientation.VERTICAL} spacing={4} $={(self) => (list = self)} />
            </scrolledwindow>
          ) as Gtk.Widget)
        : ((<EmptyState label="No audio service" />) as Gtk.Widget),
      onShow: render,
    }
  },
}
