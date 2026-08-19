import { Gtk } from "ags/gtk4"
import { For, createState } from "ags"
import { execAsync } from "ags/process"

type AP = { ssid: string; signal: number; secure: boolean; active: boolean }

export default function Network({ refreshSignal }: { refreshSignal: (cb: () => void) => void }) {
  const [aps, setAps] = createState(new Array<AP>())
  const [pwSsid, setPwSsid] = createState<string | null>(null)

  async function refresh() {
    try {
      const out = await execAsync(["nmcli", "-t", "-f", "ACTIVE,SSID,SIGNAL,SECURITY", "device", "wifi", "list"])
      const seen = new Map<string, AP>()
      for (const line of out.split("\n")) {
        if (!line.trim()) continue
        const [active, ssid, signal, security] = line.split(":")
        if (!ssid) continue
        const sig = parseInt(signal, 10) || 0
        const existing = seen.get(ssid)
        if (!existing || sig > existing.signal) {
          seen.set(ssid, { ssid, signal: sig, secure: !!security, active: active === "yes" })
        }
      }
      setAps(Array.from(seen.values()).sort((a, b) => b.signal - a.signal).slice(0, 15))
    } catch {
      setAps([])
    }
  }

  refreshSignal(refresh)

  async function connect(ap: AP, password?: string) {
    try {
      const args = password
        ? ["nmcli", "device", "wifi", "connect", ap.ssid, "password", password]
        : ["nmcli", "device", "wifi", "connect", ap.ssid]
      await execAsync(args)
      setPwSsid(null)
      refresh()
    } catch {
      // most likely: no saved profile and no password supplied yet
      setPwSsid(password ? null : ap.ssid)
    }
  }

  return (
    <box class="network-panel" orientation={Gtk.Orientation.VERTICAL} spacing={4}>
      <Gtk.ScrolledWindow
        heightRequest={320}
        hscrollbarPolicy={Gtk.PolicyType.NEVER}
        vscrollbarPolicy={Gtk.PolicyType.AUTOMATIC}
      >
        <box orientation={Gtk.Orientation.VERTICAL} spacing={4}>
          <For each={aps}>
            {(ap) => (
              <box orientation={Gtk.Orientation.VERTICAL} spacing={4}>
                <button class="network-item" onClicked={() => connect(ap)}>
                  <box spacing={10}>
                    <image
                      iconName={
                        ap.active ? "network-wireless-connected-symbolic" : "network-wireless-symbolic"
                      }
                      pixelSize={18}
                    />
                    <label label={ap.ssid} xalign={0} hexpand maxWidthChars={22} ellipsize={3} />
                    <image visible={ap.secure} iconName="channel-secure-symbolic" pixelSize={14} />
                  </box>
                </button>
                <entry
                  class="network-pw-entry"
                  visible={pwSsid((s: string | null) => s === ap.ssid)}
                  visibility={false}
                  placeholderText="Password, then Enter"
                  onActivate={(self) => connect(ap, self.text)}
                />
              </box>
            )}
          </For>
          <label class="no-events" label="No networks found" visible={aps((a) => a.length === 0)} />
        </box>
      </Gtk.ScrolledWindow>
    </box>
  )
}
