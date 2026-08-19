import { Gtk } from "ags/gtk4"
import { For, createState } from "ags"
import AstalApps from "gi://AstalApps"

export default function AppSearch({
  onSearchEntry,
  onLaunch,
}: {
  onSearchEntry: (entry: Gtk.Entry) => void
  onLaunch: () => void
}) {
  const apps = new AstalApps.Apps()
  const [list, setList] = createState(new Array<AstalApps.Application>())

  function search(text: string) {
    setList(apps.fuzzy_query(text).slice(0, 12))
  }

  function launch(app?: AstalApps.Application) {
    if (app) {
      app.launch()
      onLaunch()
    }
  }

  return (
    <box class="search-panel" orientation={Gtk.Orientation.VERTICAL} spacing={14}>
      <entry
        class="search-entry"
        $={(self) => {
          onSearchEntry(self)
          search("")
        }}
        onNotifyText={({ text }) => search(text)}
        primaryIconName="system-search-symbolic"
      />
      <Gtk.ScrolledWindow
        heightRequest={380}
        hscrollbarPolicy={Gtk.PolicyType.NEVER}
        vscrollbarPolicy={Gtk.PolicyType.AUTOMATIC}
      >
        <box class="search-results" orientation={Gtk.Orientation.VERTICAL} spacing={4}>
          <For each={list}>
            {(app) => (
              <button class="search-result" onClicked={() => launch(app)}>
                <box spacing={14}>
                  <image iconName={app.iconName} pixelSize={38} />
                  <box orientation={Gtk.Orientation.VERTICAL} valign={Gtk.Align.CENTER} hexpand>
                    <label class="result-name" label={app.name} xalign={0} maxWidthChars={34} ellipsize={3} />
                    <label
                      class="result-desc"
                      label={app.description ?? ""}
                      xalign={0}
                      maxWidthChars={42}
                      ellipsize={3}
                      visible={!!app.description}
                    />
                  </box>
                </box>
              </button>
            )}
          </For>
        </box>
      </Gtk.ScrolledWindow>
    </box>
  )
}
