import Gtk from "gi://Gtk?version=4.0"
import GLib from "gi://GLib"
import AstalMpris from "gi://AstalMpris"

const PLAYED_RGBA = [0.612, 0.812, 0.847, 0.95]
const REMAINING_RGBA = [1, 1, 1, 0.16]

export default function WaveSlider({ player }: { player: AstalMpris.Player }) {
  let area: Gtk.DrawingArea
  let phase = 0
  let timerId = 0

  function isPlaying() {
    return player.playbackStatus === AstalMpris.PlaybackStatus.PLAYING
  }

  function draw(_a: Gtk.DrawingArea, cr: any, width: number, height: number) {
    const len = player.length > 0 ? player.length : 1
    const pos = player.position > 0 ? player.position : 0
    const frac = Math.max(0, Math.min(1, pos / len))
    const midY = height / 2
    const playedX = width * frac
    const amp = isPlaying() ? 2.4 : 0

    cr.setLineWidth(2)
    cr.moveTo(0, midY)
    for (let x = 0; x <= playedX; x += 3) {
      const y = midY + Math.sin(x / 13 + phase) * amp
      cr.lineTo(x, y)
    }
    cr.setSourceRGBA(...PLAYED_RGBA)
    cr.stroke()

    cr.moveTo(playedX, midY)
    cr.lineTo(width, midY)
    cr.setSourceRGBA(...REMAINING_RGBA)
    cr.stroke()
  }

  function stopTicking() {
    if (timerId) {
      GLib.source_remove(timerId)
      timerId = 0
    }
  }

  function syncTicking() {
    if (isPlaying()) {
      if (!timerId) {
        timerId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 55, () => {
          phase += 0.28
          area?.queue_draw()
          return GLib.SOURCE_CONTINUE
        })
      }
    } else {
      stopTicking()
      area?.queue_draw()
    }
  }

  function onClick(_g: Gtk.GestureClick, _n: number, x: number) {
    const w = area.get_width()
    if (w > 0 && player.length > 0) {
      const frac = Math.max(0, Math.min(1, x / w))
      player.position = frac * player.length
      area.queue_draw()
    }
  }

  return (
    <Gtk.DrawingArea
      class="wave-slider"
      hexpand
      heightRequest={32}
      $={(self) => {
        area = self
        self.set_draw_func(draw)

        const click = new Gtk.GestureClick()
        click.connect("pressed", onClick)
        self.add_controller(click)

        const posId = player.connect("notify::position", () => self.queue_draw())
        const statusId = player.connect("notify::playback-status", syncTicking)
        syncTicking()

        self.connect("destroy", () => {
          stopTicking()
          player.disconnect(posId)
          player.disconnect(statusId)
        })
      }}
    />
  )
}
