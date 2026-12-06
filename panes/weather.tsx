import { Gtk } from "ags/gtk4"
import GLib from "gi://GLib?version=2.0"
import { execAsync } from "ags/process"
import { detached, EmptyState } from "./Pane"
import type { PaneDef } from "./types"

// Weather needs a location, and looking one up means telling an outside
// service where you are — so nothing is fetched until this file exists:
//   { "name": "Vienna", "latitude": 48.21, "longitude": 16.37 }
const CONFIG = GLib.build_filenamev([GLib.get_user_config_dir(), "wufufu", "weather.json"])
const MAX_AGE_S = 20 * 60

type Place = { name: string; latitude: number; longitude: number }
type Forecast = {
  current: { temperature_2m: number; weather_code: number; wind_speed_10m: number }
  daily: { time: string[]; temperature_2m_max: number[]; temperature_2m_min: number[]; weather_code: number[] }
}

/** WMO weather codes, as used by open-meteo. */
function describe(code: number): [string, string] {
  if (code === 0) return ["Clear", "weather-clear-symbolic"]
  if (code <= 2) return ["Partly cloudy", "weather-few-clouds-symbolic"]
  if (code === 3) return ["Overcast", "weather-overcast-symbolic"]
  if (code <= 48) return ["Fog", "weather-fog-symbolic"]
  if (code <= 57) return ["Drizzle", "weather-showers-scattered-symbolic"]
  if (code <= 67) return ["Rain", "weather-showers-symbolic"]
  if (code <= 77) return ["Snow", "weather-snow-symbolic"]
  if (code <= 82) return ["Showers", "weather-showers-symbolic"]
  if (code <= 86) return ["Snow showers", "weather-snow-symbolic"]
  return ["Thunderstorm", "weather-storm-symbolic"]
}

function readPlace(): Place | null {
  try {
    const [ok, bytes] = GLib.file_get_contents(CONFIG)
    if (!ok) return null
    const p = JSON.parse(new TextDecoder().decode(bytes))
    return typeof p?.latitude === "number" && typeof p?.longitude === "number"
      ? { name: typeof p.name === "string" ? p.name : "", latitude: p.latitude, longitude: p.longitude }
      : null
  } catch {
    return null
  }
}

export const weather: PaneDef = {
  id: "weather",
  title: "Weather",
  icon: "weather-few-clouds-symbolic",
  min: { w: 240, h: 160 },
  create() {
    let box: Gtk.Box
    let fetchedAt = 0
    let fetchedFor = ""

    function show(children: () => Gtk.Widget[]) {
      let child: Gtk.Widget | null
      while ((child = box.get_first_child())) box.remove(child)
      detached(() => children().forEach((c) => box.append(c)))
    }

    function render(place: Place, f: Forecast) {
      const [text, icon] = describe(f.current.weather_code)
      const days = f.daily.time.slice(1, 4)
      show(() => [
        (
          <box spacing={14} halign={Gtk.Align.CENTER}>
            <image iconName={icon} pixelSize={40} />
            <label class="weather-temp" label={`${Math.round(f.current.temperature_2m)}°`} />
            <box orientation={Gtk.Orientation.VERTICAL} valign={Gtk.Align.CENTER}>
              <label label={text} xalign={0} />
              <label
                class="dim small"
                xalign={0}
                label={`${place.name ? place.name + " · " : ""}${Math.round(f.daily.temperature_2m_min[0])}° / ${Math.round(f.daily.temperature_2m_max[0])}° · wind ${Math.round(f.current.wind_speed_10m)} km/h`}
              />
            </box>
          </box>
        ) as Gtk.Widget,
        (
          <box homogeneous class="weather-days">
            {days.map((iso, i) => {
              const day = GLib.DateTime.new_from_iso8601(`${iso}T12:00:00Z`, null)?.format("%a") ?? iso
              return (
                <box orientation={Gtk.Orientation.VERTICAL} spacing={2}>
                  <label class="dim small" label={day} />
                  <image iconName={describe(f.daily.weather_code[i + 1])[1]} pixelSize={18} />
                  <label
                    class="small"
                    label={`${Math.round(f.daily.temperature_2m_min[i + 1])}° / ${Math.round(f.daily.temperature_2m_max[i + 1])}°`}
                  />
                </box>
              )
            })}
          </box>
        ) as Gtk.Widget,
      ])
    }

    async function refresh() {
      const place = readPlace()
      if (!place) {
        fetchedAt = 0
        return show(() => [
          (
            <EmptyState label={'No location set.\nCreate ~/.config/wufufu/weather.json:\n{ "name": "…", "latitude": 0.0, "longitude": 0.0 }'} />
          ) as Gtk.Widget,
        ])
      }
      const key = `${place.latitude},${place.longitude}`
      if (key === fetchedFor && GLib.get_monotonic_time() / 1e6 - fetchedAt < MAX_AGE_S) return
      const url =
        `https://api.open-meteo.com/v1/forecast?latitude=${encodeURIComponent(place.latitude)}` +
        `&longitude=${encodeURIComponent(place.longitude)}` +
        "&current=temperature_2m,weather_code,wind_speed_10m" +
        "&daily=temperature_2m_max,temperature_2m_min,weather_code&forecast_days=4&timezone=auto"
      try {
        const f = JSON.parse(await execAsync(["curl", "-sf", "-m", "8", url])) as Forecast
        if (!f?.current || !f?.daily) throw new Error("unexpected reply")
        fetchedAt = GLib.get_monotonic_time() / 1e6
        fetchedFor = key
        render(place, f)
      } catch (e) {
        console.error(e)
        if (!fetchedAt) show(() => [(<EmptyState label="Could not fetch the weather" />) as Gtk.Widget])
      }
    }

    return {
      body: (
        <box
          class="weather"
          orientation={Gtk.Orientation.VERTICAL}
          spacing={12}
          valign={Gtk.Align.CENTER}
          vexpand
          $={(self) => (box = self)}
        />
      ) as Gtk.Widget,
      onShow: () => void refresh(),
    }
  },
}
