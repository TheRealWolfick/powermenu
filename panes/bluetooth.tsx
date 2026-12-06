import { Gtk } from "ags/gtk4"
import AstalBluetooth from "gi://AstalBluetooth"
import { detached, EmptyState } from "./Pane"
import type { PaneDef } from "./types"

export const bluetooth: PaneDef = {
  id: "bluetooth",
  title: "Bluetooth",
  icon: "bluetooth-active-symbolic",
  min: { w: 280, h: 220 },
  create() {
    const bt = AstalBluetooth.get_default()
    let list: Gtk.Box
    let power: Gtk.Switch
    let syncing = false
    /** Address of a device whose connect/disconnect failed, with why. */
    let failed: { address: string; message: string } | null = null
    // Per-device signal handlers, so rows update as devices connect.
    const watched = new Map<AstalBluetooth.Device, number[]>()

    function watch() {
      const present = new Set(bt.devices)
      for (const [device, ids] of watched) {
        if (present.has(device)) continue
        ids.forEach((id) => device.disconnect(id))
        watched.delete(device)
      }
      for (const device of present) {
        if (watched.has(device)) continue
        watched.set(
          device,
          ["connected", "connecting", "paired", "alias", "battery-percentage"].map((p) =>
            device.connect(`notify::${p}`, render),
          ),
        )
      }
    }

    async function toggle(device: AstalBluetooth.Device) {
      failed = null
      try {
        if (device.connected) await device.disconnect_device()
        else await device.connect_device()
      } catch (e) {
        failed = { address: device.address, message: String((e as Error)?.message ?? e).split("\n")[0] }
      }
      render()
    }

    function row(device: AstalBluetooth.Device) {
      const battery = device.batteryPercentage
      const status = device.connecting
        ? "connecting…"
        : device.connected
          ? battery > 0
            ? `connected · ${Math.round(battery * 100)}%`
            : "connected"
          : ""
      return (
        <box orientation={Gtk.Orientation.VERTICAL}>
          <button
            class={device.connected ? "row selected" : "row"}
            sensitive={!device.connecting}
            onClicked={() => void toggle(device)}
          >
            <box spacing={10}>
              <image iconName={`${device.icon || "bluetooth"}-symbolic`} pixelSize={18} />
              <label label={device.alias || device.name || device.address} xalign={0} hexpand ellipsize={3} />
              <label class="dim small" label={status} visible={!!status} />
            </box>
          </button>
          {failed?.address === device.address && <label class="error small" label={failed.message} xalign={0} wrap />}
        </box>
      ) as Gtk.Widget
    }

    function render() {
      if (!list) return
      syncing = true
      power.active = bt.isPowered
      power.sensitive = !!bt.adapter
      syncing = false
      // Only devices this machine already knows; pairing new ones is not
      // done from here.
      const devices = bt.devices
        .filter((d) => d.paired)
        .sort((a, b) => Number(b.connected) - Number(a.connected) || (a.alias ?? "").localeCompare(b.alias ?? ""))
      let child: Gtk.Widget | null
      while ((child = list.get_first_child())) list.remove(child)
      detached(() => {
        if (!bt.adapter) list.append((<EmptyState label="No Bluetooth adapter" />) as Gtk.Widget)
        else if (!bt.isPowered) list.append((<EmptyState label="Bluetooth is off" />) as Gtk.Widget)
        else if (devices.length === 0) list.append((<EmptyState label="No paired devices" />) as Gtk.Widget)
        else for (const d of devices) list.append(row(d))
      })
    }

    const sync = () => {
      watch()
      render()
    }
    bt.connect("notify::devices", sync)
    bt.connect("notify::is-powered", render)

    return {
      header: [
        (
          <switch
            valign={Gtk.Align.CENTER}
            tooltipText="Bluetooth on/off"
            $={(self) => (power = self)}
            onNotifyActive={({ active }) => {
              if (!syncing && bt.adapter && active !== bt.isPowered) bt.adapter.powered = active
            }}
          />
        ) as Gtk.Widget,
      ],
      body: (
        <scrolledwindow vexpand hscrollbarPolicy={Gtk.PolicyType.NEVER}>
          <box class="list" orientation={Gtk.Orientation.VERTICAL} spacing={2} $={(self) => (list = self)} />
        </scrolledwindow>
      ) as Gtk.Widget,
      onShow() {
        failed = null
        sync()
      },
      focus: () => void list.get_first_child()?.child_focus(Gtk.DirectionType.TAB_FORWARD),
    }
  },
}
