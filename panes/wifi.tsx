import { Gtk } from "ags/gtk4"
import { execAsync } from "ags/process"
import { detached, EmptyState } from "./Pane"
import { parseWifiList, splitTerse, type AccessPoint } from "./nmcli"
import type { PaneDef } from "./types"

const MAX_NETWORKS = 20

function signalIcon(signal: number) {
  const level = signal >= 75 ? "excellent" : signal >= 50 ? "good" : signal >= 25 ? "ok" : "weak"
  return `network-wireless-signal-${level}-symbolic`
}

export const wifi: PaneDef = {
  id: "wifi",
  title: "Wi-Fi",
  icon: "network-wireless-symbolic",
  min: { w: 320, h: 300 },
  create() {
    let list: Gtk.Box
    let radio: Gtk.Switch
    // Set while the switch is being synced from nmcli, so that doesn't
    // read as the user flipping it.
    let syncing = false

    let enabled = true
    let aps: AccessPoint[] = []
    let scanning = false
    /** SSID currently being joined. */
    let busy: string | null = null
    /** SSID whose password field is open. */
    let asking: string | null = null
    /** Last failure, shown under the network it belongs to. */
    let failed: { ssid: string; message: string } | null = null

    function row(ap: AccessPoint) {
      const status = ap.active ? "connected" : busy === ap.ssid ? "connecting…" : ""
      return (
        <box orientation={Gtk.Orientation.VERTICAL}>
          <button
            class={ap.active ? "row selected" : "row"}
            sensitive={!busy}
            onClicked={() => {
              if (!ap.active) void connect(ap)
            }}
          >
            <box spacing={10}>
              <image iconName={signalIcon(ap.signal)} pixelSize={18} />
              <label label={ap.ssid} xalign={0} hexpand ellipsize={3} />
              <label class="dim small" label={status} visible={!!status} />
              <image visible={ap.secure && !status} iconName="channel-secure-symbolic" pixelSize={14} />
            </box>
          </button>
          {asking === ap.ssid && (
            <box class="wifi-password" spacing={8}>
              <entry
                hexpand
                visibility={false}
                placeholderText="Password"
                inputPurpose={Gtk.InputPurpose.PASSWORD}
                $={(self) => setTimeout(() => self.grab_focus(), 0)}
                onActivate={(self) => void connect(ap, self.text)}
              />
              <button
                class="text-btn"
                label="cancel"
                onClicked={() => {
                  asking = null
                  render()
                }}
              />
            </box>
          )}
          {failed?.ssid === ap.ssid && <label class="error small" label={failed.message} xalign={0} wrap />}
        </box>
      ) as Gtk.Widget
    }

    function render() {
      let child: Gtk.Widget | null
      while ((child = list.get_first_child())) list.remove(child)
      detached(() => {
        if (!enabled) list.append((<EmptyState label="Wi-Fi is off" />) as Gtk.Widget)
        else if (aps.length === 0)
          list.append((<EmptyState label={scanning ? "Scanning…" : "No networks found"} />) as Gtk.Widget)
        else for (const ap of aps) list.append(row(ap))
      })
    }

    async function refresh(rescan = false) {
      try {
        enabled = (await execAsync(["nmcli", "radio", "wifi"])).trim() === "enabled"
        syncing = true
        radio.active = enabled
        syncing = false
        if (!enabled) {
          aps = []
          return render()
        }
        if (rescan) {
          scanning = true
          render()
          // Fails harmlessly when a scan is already running.
          await execAsync(["nmcli", "device", "wifi", "rescan"]).catch(() => {})
          scanning = false
        }
        const out = await execAsync(["nmcli", "-t", "-f", "ACTIVE,SSID,SIGNAL,SECURITY", "device", "wifi", "list"])
        aps = parseWifiList(out).slice(0, MAX_NETWORKS)
      } catch (e) {
        console.error(e)
        aps = []
      }
      scanning = false
      render()
    }

    /** Names of saved Wi-Fi profiles; nmcli names a new one after its SSID. */
    async function savedProfiles(): Promise<Set<string>> {
      try {
        const out = await execAsync(["nmcli", "-t", "-f", "TYPE,NAME", "connection", "show"])
        return new Set(
          out
            .split("\n")
            .map(splitTerse)
            .filter(([type]) => type === "802-11-wireless")
            .map(([, name]) => name),
        )
      } catch {
        return new Set()
      }
    }

    async function connect(ap: AccessPoint, password?: string) {
      // A secured network that has never been joined needs its password
      // before anything is sent to NetworkManager: ask first.
      if (ap.secure && password === undefined && !(await savedProfiles()).has(ap.ssid)) {
        failed = null
        asking = ap.ssid
        return render()
      }
      busy = ap.ssid
      failed = null
      if (password === undefined) asking = null
      render()
      try {
        // "private yes" saves a new profile for this user only. A
        // system-wide profile needs polkit authorisation, and with no
        // polkit agent in the session that fails with "Insufficient
        // privileges"; a private one needs no authorisation at all. It
        // has to be on every attempt, password or not — an open network
        // creates a profile too. Existing profiles are unaffected.
        const args = ["nmcli", "device", "wifi", "connect", ap.ssid]
        if (password) args.push("password", password)
        args.push("private", "yes")
        await execAsync(args)
        asking = null
      } catch (e) {
        const message = String((e as Error)?.message ?? e)
        // No saved profile and no password yet: ask for one rather than
        // reporting an error.
        if (ap.secure && password === undefined && /secrets were required|password/i.test(message)) {
          asking = ap.ssid
        } else {
          asking = ap.secure ? ap.ssid : null
          failed = {
            ssid: ap.ssid,
            message: /secrets|password|802-11-wireless-security/i.test(message)
              ? "Wrong password?"
              : message.replace(/^Error:\s*/i, "").split("\n")[0] || "Could not connect",
          }
        }
      }
      busy = null
      await refresh()
    }

    return {
      header: [
        (
          <button class="icon-btn" tooltipText="Rescan" onClicked={() => void refresh(true)}>
            <image iconName="view-refresh-symbolic" pixelSize={14} />
          </button>
        ) as Gtk.Widget,
        (
          <switch
            valign={Gtk.Align.CENTER}
            tooltipText="Wi-Fi on/off"
            $={(self) => (radio = self)}
            onNotifyActive={({ active }) => {
              if (syncing) return
              execAsync(["nmcli", "radio", "wifi", active ? "on" : "off"])
                .catch((e: Error) => console.error(e))
                // Give the radio a moment before listing.
                .finally(() => setTimeout(() => void refresh(active), 1500))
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
        asking = null
        failed = null
        // Listing takes a second or so; show the previous list meanwhile,
        // or say that one is on its way the first time.
        scanning = aps.length === 0
        render()
        void refresh()
      },
      focus: () => void list.get_first_child()?.child_focus(Gtk.DirectionType.TAB_FORWARD),
    }
  },
}
