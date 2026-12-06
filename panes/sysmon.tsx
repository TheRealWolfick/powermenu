import { Gtk } from "ags/gtk4"
import Gio from "gi://Gio?version=2.0"
import GLib from "gi://GLib?version=2.0"
import type { PaneDef } from "./types"

const INTERVAL_S = 2

function read(path: string): string | null {
  try {
    const [ok, bytes] = GLib.file_get_contents(path)
    return ok ? new TextDecoder().decode(bytes) : null
  } catch {
    return null
  }
}

/** Busy and total jiffies summed over all CPUs. */
function cpuTimes(): [number, number] | null {
  const line = read("/proc/stat")?.split("\n")[0]
  if (!line?.startsWith("cpu ")) return null
  const v = line.trim().split(/\s+/).slice(1).map(Number)
  const idle = v[3] + (v[4] ?? 0)
  const total = v.reduce((a, b) => a + b, 0)
  return [total - idle, total]
}

function memory(): { used: number; total: number } | null {
  const text = read("/proc/meminfo")
  if (!text) return null
  const kb = (key: string) => Number(new RegExp(`^${key}:\\s+(\\d+)`, "m").exec(text)?.[1] ?? NaN)
  const total = kb("MemTotal")
  const available = kb("MemAvailable")
  return Number.isFinite(total) && Number.isFinite(available) ? { used: total - available, total } : null
}

// The CPU package sensor if there is one, else the first thermal zone.
let tempPath: string | null | undefined
function temperature(): number | null {
  if (tempPath === undefined) {
    tempPath = null
    for (let i = 0; i < 32; i++) {
      const type = read(`/sys/class/thermal/thermal_zone${i}/type`)?.trim()
      if (type === undefined) break
      const path = `/sys/class/thermal/thermal_zone${i}/temp`
      if (type === "x86_pkg_temp") {
        tempPath = path
        break
      }
      tempPath ??= path
    }
  }
  const raw = tempPath ? Number(read(tempPath)) : NaN
  return Number.isFinite(raw) ? raw / 1000 : null
}

function disk(): { used: number; total: number } | null {
  try {
    const info = Gio.File.new_for_path(GLib.get_home_dir()).query_filesystem_info("filesystem::size,filesystem::free", null)
    const total = info.get_attribute_uint64("filesystem::size")
    const free = info.get_attribute_uint64("filesystem::free")
    return total > 0 ? { used: total - free, total } : null
  } catch {
    return null
  }
}

const gib = (bytes: number) => `${(bytes / 1024 ** 3).toFixed(bytes < 10 * 1024 ** 3 ? 1 : 0)} GiB`

export const sysmon: PaneDef = {
  id: "sysmon",
  title: "System monitor",
  icon: "utilities-system-monitor-symbolic",
  min: { w: 300, h: 200 },
  create() {
    type Meter = { bar: Gtk.Scale; value: Gtk.Label }
    const meters: Record<string, Meter> = {}
    let last = cpuTimes()
    let timer = 0

    function set(key: string, fraction: number | null, text: string) {
      const m = meters[key]
      if (!m) return
      m.bar.set_value(fraction === null ? 0 : Math.max(0, Math.min(1, fraction)))
      m.value.label = text
    }

    function tick() {
      const now = cpuTimes()
      if (now && last && now[1] > last[1]) {
        const f = (now[0] - last[0]) / (now[1] - last[1])
        set("cpu", f, `${Math.round(f * 100)}%`)
      }
      last = now
      const mem = memory()
      if (mem) set("mem", mem.used / mem.total, `${gib(mem.used * 1024)} of ${gib(mem.total * 1024)}`)
      const t = temperature()
      // Scaled so 100 °C fills the bar.
      set("temp", t === null ? null : t / 100, t === null ? "n/a" : `${Math.round(t)} °C`)
      const d = disk()
      if (d) set("disk", d.used / d.total, `${gib(d.used)} of ${gib(d.total)}`)
    }

    const Row = ({ id, label, icon }: { id: string; label: string; icon: string }) => {
      let bar!: Gtk.Scale
      return (
        <box spacing={10} tooltipText={label}>
          <image iconName={icon} pixelSize={16} />
          <label label={label} xalign={0} widthChars={5} />
          <slider class="level" hexpand min={0} max={1} canTarget={false} canFocus={false} $={(self) => (bar = self)} />
          <label class="dim small sysmon-value" xalign={1} $={(self) => (meters[id] = { bar, value: self })} />
        </box>
      )
    }

    return {
      body: (
        <box class="sysmon" orientation={Gtk.Orientation.VERTICAL} homogeneous vexpand>
          <Row id="cpu" label="CPU" icon="applications-engineering-symbolic" />
          <Row id="mem" label="RAM" icon="media-flash-symbolic" />
          <Row id="temp" label="Temp" icon="temperature-symbolic" />
          <Row id="disk" label="Disk" icon="drive-harddisk-symbolic" />
        </box>
      ) as Gtk.Widget,
      onShow() {
        last = cpuTimes()
        tick()
        if (!timer) {
          timer = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, INTERVAL_S, () => {
            tick()
            return GLib.SOURCE_CONTINUE
          })
        }
      },
      onHide() {
        if (timer) GLib.source_remove(timer)
        timer = 0
      },
    }
  },
}
