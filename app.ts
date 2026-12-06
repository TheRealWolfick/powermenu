import app from "ags/gtk4/app"
import style from "./style.css"
import GLib from "gi://GLib?version=2.0"
import Gtk from "gi://Gtk?version=4.0"
import { createShell } from "./shell/Shell"

let shell: ReturnType<typeof createShell> | undefined

app.start({
  // WUFUFU_INSTANCE lets a development copy run beside the real one.
  instanceName: GLib.getenv("WUFUFU_INSTANCE") ?? "wufufu-powermenu",
  css: style,
  // ags request -i wufufu-powermenu toggle | show | hide | page <id or number>
  //   | edit [done|cancel] | debug <op> … (see Shell.debug)
  requestHandler(argv, res) {
    if (!shell) return res("not ready")
    switch (argv[0]) {
      case "toggle":
        shell.toggle()
        return res("ok")
      case "show":
        shell.show()
        return res("ok")
      case "hide":
        shell.hide()
        return res("ok")
      case "page":
        return res(shell.page(argv[1] ?? "") ? "ok" : `no such page; have: ${shell.pages().join(", ")}`)
      case "edit":
        shell.edit(argv[1])
        return res("ok")
      case "debug":
        return res(shell.debug(argv.slice(1)))
      default:
        return res("unknown command")
    }
  },
  main() {
    // GTK's automatic font rendering hints glyphs onto the pixel grid. The
    // handwriting font's strokes are hairlines that reach exactly to the
    // top of its line box, and hinting pushes the top stroke of capitals
    // and ascenders out of the glyph's box, where it is cut off ("Brave"
    // loses the top of its B). Manual mode with hinting off draws the
    // outlines as designed.
    const settings = Gtk.Settings.get_default()
    if (settings) {
      settings.gtkFontRendering = Gtk.FontRendering.MANUAL
      settings.gtkXftHinting = 0
      settings.gtkXftHintstyle = "hintnone"
      settings.gtkHintFontMetrics = false
    }
    shell = createShell()
  },
})
