import { Gtk } from "ags/gtk4"
import { For, With, createBinding, createState } from "ags"
import AstalMpris from "gi://AstalMpris"
import WaveSlider from "./WaveSlider"
import { EmptyState, timeMarkup } from "./Pane"
import type { PaneDef } from "./types"

function clock(seconds: number): string {
  if (!(seconds >= 0)) return "0:00"
  const s = Math.floor(seconds)
  const h = Math.floor(s / 3600)
  const m = Math.floor((s % 3600) / 60)
  const ss = String(s % 60).padStart(2, "0")
  return h > 0 ? `${h}:${String(m).padStart(2, "0")}:${ss}` : `${m}:${ss}`
}

function PlayerView({ player }: { player: AstalMpris.Player }) {
  const status = createBinding(player, "playbackStatus")
  let elapsed: Gtk.Label
  let total: Gtk.Label

  function tick() {
    if (!elapsed || !total) return
    elapsed.set_markup(timeMarkup(clock(player.position)))
    total.set_markup(player.length > 0 ? timeMarkup(clock(player.length)) : "")
  }

  return (
    <box class="player" orientation={Gtk.Orientation.VERTICAL} spacing={6} vexpand>
      <label
        class="player-title"
        label={createBinding(player, "title")((t) => t || "Unknown title")}
        xalign={0}
        ellipsize={3}
      />
      <label
        class="dim"
        label={createBinding(player, "artist")((a) => a ?? "")}
        xalign={0}
        ellipsize={3}
      />
      <WaveSlider player={player} onTick={tick} />
      <box>
        <label class="dim small" hexpand xalign={0} $={(self) => (elapsed = self)} />
        <label class="dim small" xalign={1} $={(self) => (total = self)} />
      </box>
      <box class="player-controls" spacing={18} halign={Gtk.Align.CENTER} valign={Gtk.Align.END} vexpand>
        <button
          class="round"
          tooltipText="Previous"
          valign={Gtk.Align.CENTER}
          onClicked={() => player.previous()}
          sensitive={createBinding(player, "canGoPrevious")}
        >
          <image iconName="media-skip-backward-symbolic" pixelSize={20} />
        </button>
        <button
          class="round primary"
          tooltipText="Play / pause"
          onClicked={() => player.play_pause()}
          sensitive={createBinding(player, "canControl")}
        >
          <image
            iconName={status((s) =>
              s === AstalMpris.PlaybackStatus.PLAYING ? "media-playback-pause-symbolic" : "media-playback-start-symbolic",
            )}
            pixelSize={24}
          />
        </button>
        <button
          class="round"
          tooltipText="Next"
          valign={Gtk.Align.CENTER}
          onClicked={() => player.next()}
          sensitive={createBinding(player, "canGoNext")}
        >
          <image iconName="media-skip-forward-symbolic" pixelSize={20} />
        </button>
      </box>
    </box>
  )
}

export const media: PaneDef = {
  id: "media",
  title: "Now playing",
  icon: "audio-x-generic-symbolic",
  min: { w: 360, h: 240 },
  create() {
    const mpris = AstalMpris.get_default()
    const players = createBinding(mpris, "players")
    // Bus name of the player the user picked; falls back to whichever is
    // playing, then to the first one.
    const [picked, setPicked] = createState<string | null>(null)

    const choose = (list: AstalMpris.Player[], bus: string | null) =>
      list.find((p) => p.busName === bus) ??
      list.find((p) => p.playbackStatus === AstalMpris.PlaybackStatus.PLAYING) ??
      list[0]

    const [current, setCurrent] = createState<AstalMpris.Player | undefined>(choose(mpris.players, null))
    const sync = () => setCurrent(choose(mpris.players, picked.get()))
    mpris.connect("notify::players", sync)

    return {
      header: [
        (
          <box spacing={10} visible={players((p) => p.length > 1)}>
            <For each={players}>
              {(p) => (
                <button
                  class={current((c) => (c === p ? "text-btn active" : "text-btn"))}
                  label={p.identity || "player"}
                  onClicked={() => {
                    setPicked(p.busName)
                    sync()
                  }}
                />
              )}
            </For>
          </box>
        ) as Gtk.Widget,
      ],
      body: (
        <box class="media" vexpand>
          <With value={current}>
            {(p) => (p ? <PlayerView player={p} /> : <EmptyState label="Nothing is playing" />)}
          </With>
        </box>
      ) as Gtk.Widget,
      // Without an explicit pick, follow whatever is playing right now.
      onShow: sync,
    }
  },
}
