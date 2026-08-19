import { Gtk } from "ags/gtk4"
import { With, createBinding } from "ags"
import AstalMpris from "gi://AstalMpris"
import WaveSlider from "./WaveSlider"

function PlayerRow({ player }: { player: AstalMpris.Player }) {
  const title = createBinding(player, "title")
  const playbackStatus = createBinding(player, "playbackStatus")

  return (
    <box class="player-row" orientation={Gtk.Orientation.VERTICAL} spacing={10}>
      <label class="player-title" label={title} xalign={0} maxWidthChars={34} ellipsize={3} />
      <WaveSlider player={player} />
      <box class="player-controls" spacing={20} halign={Gtk.Align.CENTER}>
        <button
          class="player-btn"
          onClicked={() => player.previous()}
          visible={createBinding(player, "canGoPrevious")}
        >
          <image iconName="media-seek-backward-symbolic" pixelSize={24} />
        </button>
        <button
          class="player-btn"
          onClicked={() => player.play_pause()}
          visible={createBinding(player, "canControl")}
        >
          <image
            iconName={playbackStatus((s) =>
              s === AstalMpris.PlaybackStatus.PLAYING
                ? "media-playback-pause-symbolic"
                : "media-playback-start-symbolic",
            )}
            pixelSize={27}
          />
        </button>
        <button
          class="player-btn"
          onClicked={() => player.next()}
          visible={createBinding(player, "canGoNext")}
        >
          <image iconName="media-seek-forward-symbolic" pixelSize={24} />
        </button>
      </box>
    </box>
  )
}

export default function Media() {
  const mpris = AstalMpris.get_default()
  const player = createBinding(mpris, "players")((p: AstalMpris.Player[]) => p[0] as AstalMpris.Player | undefined)

  return (
    <box class="media-panel" orientation={Gtk.Orientation.VERTICAL} valign={Gtk.Align.CENTER}>
      <With value={player}>
        {(p) =>
          p ? <PlayerRow player={p} /> : <label class="no-player" label="Nothing is playing" />
        }
      </With>
    </box>
  )
}
