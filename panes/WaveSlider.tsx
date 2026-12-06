import Gtk from "gi://Gtk?version=4.0"
import GLib from "gi://GLib"
import AstalMpris from "gi://AstalMpris"
import { highlightRgb, onThemeChange } from "../theme/theme"

const REMAINING_RGBA = [1, 1, 1, 0.16] as const

/**
 * Seek bar drawn as a line whose played part ripples while music plays.
 * Click anywhere to seek. `onTick` fires on every redraw-worthy change so
 * the owner can keep its time labels in step.
 */
export default function WaveSlider({ player, onTick }: { player: AstalMpris.Player; onTick?: () => void }) {
  let area: Gtk.DrawingArea
  let phase = 0
  let timerId = 0

  const isPlaying = () => player.playbackStatus === AstalMpris.PlaybackStatus.PLAYING

  function draw(_a: Gtk.DrawingArea, cr: any, width: number, height: number) {
    const len = player.length > 0 ? player.length : 1
    const pos = player.position > 0 ? player.position : 0
    const frac = Math.max(0, Math.min(1, pos / len))
    const midY = height / 2
    const playedX = width * frac
    const amp = isPlaying() ? 2.4 : 0
    const [r, g, b] = highlightRgb()

    cr.setLineWidth(2)
    cr.moveTo(0, midY)
    for (let x = 0; x <= playedX; x += 3) cr.lineTo(x, midY + Math.sin(x / 13 + phase) * amp)
    cr.setSourceRGBA(r, g, b, 0.95)
    cr.stroke()

    cr.moveTo(playedX, midY)
    cr.lineTo(width, midY)
    cr.setSourceRGBA(...REMAINING_RGBA)
    cr.stroke()

    cr.arc(playedX, midY, 4, 0, 2 * Math.PI)
    cr.setSourceRGBA(r, g, b, 1)
    cr.fill()
  }

  function stopTicking() {
    if (timerId) GLib.source_remove(timerId)
    timerId = 0
  }

  // Only animates while mapped (menu open on this page) and playing, so a
  // hidden menu costs nothing.
  function syncTicking() {
    if (isPlaying() && area?.get_mapped()) {
      if (!timerId) {
        let frames = 0
        timerId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 55, () => {
          phase += 0.28
          area.queue_draw()
          // Time labels only need refreshing about once a second.
          if (++frames % 18 === 0) onTick?.()
          return GLib.SOURCE_CONTINUE
        })
      }
    } else {
      stopTicking()
      area?.queue_draw()
    }
    onTick?.()
  }

  function onClick(_g: Gtk.GestureClick, _n: number, x: number) {
    const w = area.get_width()
    if (w > 0 && player.length > 0) {
      player.position = Math.max(0, Math.min(1, x / w)) * player.length
      area.queue_draw()
      onTick?.()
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

        const statusId = player.connect("notify::playback-status", syncTicking)
        const lengthId = player.connect("notify::length", syncTicking)
        self.connect("map", syncTicking)
        self.connect("unmap", stopTicking)
        onThemeChange(() => self.queue_draw())

        self.connect("destroy", () => {
          stopTicking()
          player.disconnect(statusId)
          player.disconnect(lengthId)
        })
      }}
    />
  )
}
