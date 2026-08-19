import app from "ags/gtk4/app"
import Gtk from "gi://Gtk?version=4.0"
import style from "./style.css"
import {
  BackdropWindow,
  MediaWindow,
  LevelsWindow,
  ScriptButtonWindows,
  SearchWindow,
  CalendarWindow,
  NetworkWindow,
  PowerWindow,
} from "./widgets/Panels"
import { createClipboard } from "./widgets/Clipboard"
import { createNotifications } from "./widgets/Notifications"

const LEVELS_TOP = 240
const SCRIPTS_TOP = 370

let windows: Gtk.Window[] = []
let clipboard: ReturnType<typeof createClipboard>
let notifications: ReturnType<typeof createNotifications>

function setVisible(visible: boolean) {
  for (const w of windows) w.visible = visible
  clipboard?.setVisible(visible)
  notifications?.setVisible(visible)
  if (visible) {
    clipboard?.refresh()
    notifications?.refresh()
  }
}

app.start({
  instanceName: "wufufu-powermenu",
  css: style,
  requestHandler(argv, res) {
    switch (argv[0]) {
      case "toggle":
        setVisible(!windows[0]?.visible)
        return res("ok")
      case "show":
        setVisible(true)
        return res("ok")
      case "hide":
        setVisible(false)
        return res("ok")
      default:
        return res("unknown command")
    }
  },
  main() {
    const monitor = app.monitors[0]
    const close = () => setVisible(false)

    const backdrop = BackdropWindow({ gdkmonitor: monitor, onClose: close }) as Gtk.Window
    const media = MediaWindow({ gdkmonitor: monitor }) as Gtk.Window
    const levels = LevelsWindow({ gdkmonitor: monitor, marginTop: LEVELS_TOP }) as Gtk.Window
    const scripts = ScriptButtonWindows({ gdkmonitor: monitor, marginTop: SCRIPTS_TOP })
    const search = SearchWindow({ gdkmonitor: monitor, onClose: close }) as Gtk.Window
    const calendar = CalendarWindow({ gdkmonitor: monitor }) as Gtk.Window
    const network = NetworkWindow({ gdkmonitor: monitor }) as Gtk.Window
    const power = PowerWindow({ gdkmonitor: monitor }) as Gtk.Window

    windows = [backdrop, media, levels, ...scripts, search, calendar, network, power]
    windows.forEach((w) => app.add_window(w))

    clipboard = createClipboard({ gdkmonitor: monitor, onClose: close })
    notifications = createNotifications({ gdkmonitor: monitor })
  },
})
