import { Gtk, Gdk } from "ags/gtk4"
import Gio from "gi://Gio?version=2.0"
import GLib from "gi://GLib?version=2.0"
import GdkPixbuf from "gi://GdkPixbuf?version=2.0"
import Pango from "gi://Pango?version=1.0"
import { execAsync } from "ags/process"
import System from "system"
import type { BuiltPage } from "../layout/Deck"
import { getState, updateState, type Page } from "../layout/config"
import { detached, Key, timeMarkup } from "../panes/Pane"
import type { PaneCtx } from "../panes/types"

const PLACES_WIDTH = 280
const PREVIEW_WIDTH = 380
const ATTRIBUTES = [
  "standard::name",
  "standard::display-name",
  "standard::type",
  "standard::size",
  "standard::symbolic-icon",
  "standard::content-type",
  "standard::is-hidden",
  "time::modified",
  "time::created",
].join(",")
/** Largest file that is read to show a text preview. */
const TEXT_PREVIEW_MAX = 512 * 1024
const TEXT_PREVIEW_LINES = 30
/** Height of the picture / text / icon at the top of the preview tile. */
const PREVIEW_VISUAL_HEIGHT = 260
/** Largest image that is decoded for a preview. */
const IMAGE_PREVIEW_MAX = 30 * 1024 * 1024
/** Image types that may hold several frames; their preview plays. */
const ANIMATED_TYPES = new Set(["image/gif", "image/webp", "image/apng", "image/png"])
/** How long a picture must stay selected before its animation is decoded. */
const ANIMATION_START_MS = 150
/** How file managers mark files on the clipboard: "copy" or "cut", then one URI per line. */
const COPIED_FILES = "x-special/gnome-copied-files"
const TEXT_TYPES = /^(text\/|application\/(json|javascript|xml|x-shellscript|toml|x-yaml|x-desktop|sql))/

type Tab = { uri: string; back: string[]; forward: string[] }
type Place = { label: string; icon: string; uri: string; favorite?: boolean }
export type SortKey = "name" | "size" | "modified"
type Sort = { key: SortKey; descending: boolean }

const homeUri = () => Gio.File.new_for_path(GLib.get_home_dir()).get_uri()

function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  const units = ["KiB", "MiB", "GiB", "TiB"]
  let v = bytes / 1024
  let i = 0
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024
    i++
  }
  return `${v < 10 ? v.toFixed(1) : Math.round(v)} ${units[i]}`
}

/** Seconds since the epoch at which the item was last modified; 0 if unknown. */
function modifiedOf(info: Gio.FileInfo): number {
  return info.get_modification_date_time()?.to_unix() ?? 0
}

function formatTime(info: Gio.FileInfo, created = false): string {
  const t = (created ? info.get_creation_date_time() : info.get_modification_date_time())?.to_local()
  return t ? (t.format("%Y-%m-%d %H:%M") ?? "") : ""
}

const isDir = (info: Gio.FileInfo) => info.get_file_type() === Gio.FileType.DIRECTORY
const fileOf = (info: Gio.FileInfo) => info.get_attribute_object("standard::file") as Gio.File

/** What a path shows as: the path itself for local files, the URI otherwise. */
function displayPath(uri: string): string {
  const path = Gio.File.new_for_uri(uri).get_path()
  if (!path) return uri
  const home = GLib.get_home_dir()
  return path === home ? "~" : path.startsWith(home + "/") ? "~" + path.slice(home.length) : path
}

function tabTitle(uri: string): string {
  if (uri.startsWith("trash:")) return "Trash"
  const file = Gio.File.new_for_uri(uri)
  if (file.get_path() === GLib.get_home_dir()) return "Home"
  return file.get_basename() ?? uri
}

// Favourites are GTK's own bookmarks file, so they are the same list the
// GTK file chooser and other file managers show, in both directions.
const BOOKMARKS_DIR = GLib.build_filenamev([GLib.get_user_config_dir(), "gtk-3.0"])
const BOOKMARKS = GLib.build_filenamev([BOOKMARKS_DIR, "bookmarks"])

/** Lines of the bookmarks file: a URI, optionally followed by a label. */
function readFavorites(): { uri: string; label: string }[] {
  try {
    const [ok, bytes] = GLib.file_get_contents(BOOKMARKS)
    if (!ok) return []
    return new TextDecoder()
      .decode(bytes)
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line.length > 0)
      .map((line) => {
        const space = line.indexOf(" ")
        return space < 0 ? { uri: line, label: "" } : { uri: line.slice(0, space), label: line.slice(space + 1) }
      })
  } catch {
    return []
  }
}

function writeFavorites(list: { uri: string; label: string }[]) {
  const file = Gio.File.new_for_path(BOOKMARKS)
  if (list.length === 0) {
    // GIO refuses to write zero bytes; no bookmarks is simply no file.
    if (file.query_exists(null)) file.delete(null)
    return
  }
  GLib.mkdir_with_parents(BOOKMARKS_DIR, 0o755)
  const text = list.map((f) => (f.label ? `${f.uri} ${f.label}` : f.uri)).join("\n")
  file.replace_contents(
    new TextEncoder().encode(text + "\n"),
    null,
    false,
    Gio.FileCreateFlags.REPLACE_DESTINATION,
    null,
  )
}

/** The fixed places: home, the XDG folders that exist, the file system and the trash. */
function fixedPlaces(): { top: Place[]; bottom: Place[] } {
  const top: Place[] = [{ label: "Home", icon: "user-home-symbolic", uri: homeUri() }]
  const special: [GLib.UserDirectory, string, string][] = [
    [GLib.UserDirectory.DIRECTORY_DESKTOP, "Desktop", "user-desktop-symbolic"],
    [GLib.UserDirectory.DIRECTORY_DOCUMENTS, "Documents", "folder-documents-symbolic"],
    [GLib.UserDirectory.DIRECTORY_DOWNLOAD, "Downloads", "folder-download-symbolic"],
    [GLib.UserDirectory.DIRECTORY_MUSIC, "Music", "folder-music-symbolic"],
    [GLib.UserDirectory.DIRECTORY_PICTURES, "Pictures", "folder-pictures-symbolic"],
    [GLib.UserDirectory.DIRECTORY_VIDEOS, "Videos", "folder-videos-symbolic"],
  ]
  for (const [dir, label, icon] of special) {
    const path = GLib.get_user_special_dir(dir)
    if (path && path !== GLib.get_home_dir() && GLib.file_test(path, GLib.FileTest.IS_DIR))
      top.push({ label, icon, uri: Gio.File.new_for_path(path).get_uri() })
  }
  return {
    top,
    bottom: [
      { label: "File system", icon: "drive-harddisk-symbolic", uri: "file:///" },
      { label: "Trash", icon: "user-trash-symbolic", uri: "trash:///" },
    ],
  }
}

const bytesOf = (text: string) => new GLib.Bytes(new TextEncoder().encode(text))
const countOf = (n: number) => `${n} ${n === 1 ? "item" : "items"}`
const messageOf = (e: unknown) => String((e as Error).message ?? e).trim()

/** Files as other programs take them, by drag or from the clipboard: a URI list, and the paths as text. */
function filesContent(files: Gio.File[], verb?: "copy" | "cut"): Gdk.ContentProvider {
  const uris = files.map((f) => f.get_uri())
  // (Not GTK's own file list: that also advertises the sandbox portal's
  // formats, which Chromium prefers and which arrive empty here.)
  const parts = [
    Gdk.ContentProvider.new_for_bytes("text/uri-list", bytesOf(uris.map((u) => u + "\r\n").join(""))),
    Gdk.ContentProvider.new_for_bytes("text/plain;charset=utf-8", bytesOf(files.map((f) => f.get_path()).join("\n"))),
  ]
  if (verb) parts.unshift(Gdk.ContentProvider.new_for_bytes(COPIED_FILES, bytesOf(`${verb}\n${uris.join("\n")}`)))
  return Gdk.ContentProvider.new_union(parts)
}

/** A path in `dir` for `name` that is not taken: "name (copy).ext", "name (copy 2).ext", … */
function freePath(dir: string, name: string, isFolder: boolean): string {
  const at = (n: string) => GLib.build_filenamev([dir, n])
  if (!GLib.file_test(at(name), GLib.FileTest.EXISTS)) return at(name)
  const dot = isFolder ? -1 : name.lastIndexOf(".")
  const stem = dot > 0 ? name.slice(0, dot) : name
  const ext = dot > 0 ? name.slice(dot) : ""
  for (let n = 1; ; n++) {
    const candidate = at(`${stem} (copy${n > 1 ? " " + n : ""})${ext}`)
    if (!GLib.file_test(candidate, GLib.FileTest.EXISTS)) return candidate
  }
}

let serial = 0

/**
 * The Files page: places, a tabbed folder list and a preview, laid out as
 * three tiles in the same band as the widget pages. It is built once and
 * stays alive while the menu is hidden, so tabs, folders and scroll
 * positions are exactly as they were left; open tabs are also remembered
 * across restarts.
 */
export function buildFilesPage(page: Page, ctx: PaneCtx, onChanged: () => void): BuiltPage {
  const id = serial++
  const names = [`files-places-${id}`, `files-main-${id}`, `files-preview-${id}`]
  let area = { w: 0, h: 0, gap: 10 }
  let showHidden = false
  let filterText = ""

  // ---- tabs ----
  const saved = getState().files
  let tabs: Tab[] = (saved?.tabs ?? [])
    .filter((uri) => typeof uri === "string" && Gio.File.new_for_uri(uri).query_exists(null))
    .map((uri) => ({ uri, back: [], forward: [] }))
  if (tabs.length === 0) tabs = [{ uri: homeUri(), back: [], forward: [] }]
  let active = Math.min(Math.max(saved?.active ?? 0, 0), tabs.length - 1)
  const tab = () => tabs[active]
  const sort: Sort = {
    key: (["name", "size", "modified"] as const).includes(saved?.sort?.key as SortKey)
      ? (saved!.sort!.key as SortKey)
      : "name",
    descending: saved?.sort?.descending === true,
  }
  const persist = () => updateState({ files: { tabs: tabs.map((t) => t.uri), active, sort: { ...sort } } })

  // ---- model: directory -> filter -> sort -> selection ----
  const directory = new Gtk.DirectoryList({ attributes: ATTRIBUTES, monitored: true })
  const filter = Gtk.CustomFilter.new((item) => {
    const info = item as Gio.FileInfo
    if (!showHidden && info.get_is_hidden()) return false
    return !filterText || info.get_display_name().toLowerCase().includes(filterText)
  })
  const sorter = Gtk.CustomSorter.new((a, b) => {
    const x = a as unknown as Gio.FileInfo
    const y = b as unknown as Gio.FileInfo
    // Folders always come first; the chosen order applies within each group.
    if (isDir(x) !== isDir(y)) return isDir(x) ? -1 : 1
    // Names the way a person would order them; also the tie-breaker.
    const byName = GLib.utf8_collate(x.get_display_name().toLowerCase(), y.get_display_name().toLowerCase())
    let order = 0
    if (sort.key === "size") order = x.get_size() - y.get_size()
    else if (sort.key === "modified") order = modifiedOf(x) - modifiedOf(y)
    if (order === 0) return sort.key === "name" && sort.descending ? -byName : byName
    return sort.descending ? -order : order
  })
  // Several rows can be selected: Ctrl-click, Shift-click, Shift+arrows, Ctrl+A.
  const selection = new Gtk.MultiSelection({
    model: new Gtk.SortListModel({ model: new Gtk.FilterListModel({ model: directory, filter }), sorter }),
  })
  function selectedItems(): Gio.FileInfo[] {
    const set = selection.get_selection()
    const items: Gio.FileInfo[] = []
    for (let i = 0; i < set.get_size(); i++) items.push(selection.get_item(set.get_nth(i)) as Gio.FileInfo)
    return items
  }
  /** The selected item when there is exactly one: what rename and the preview act on. */
  const selected = () => {
    const items = selectedItems()
    return items.length === 1 ? items[0] : null
  }
  /** Makes the selection exactly the rows for `uris`. */
  function selectUris(uris: Set<string>) {
    const n = selection.get_n_items()
    const chosen = Gtk.Bitset.new_empty()
    for (let i = 0; i < n; i++) {
      if (uris.has(fileOf(selection.get_item(i) as Gio.FileInfo).get_uri())) chosen.add(i)
    }
    selection.set_selection(chosen, Gtk.Bitset.new_range(0, n))
  }
  /** The selection as it was when the pointer was last pressed on the list (see the rows' drag source). */
  let pressed: Gio.File[] = []

  // ---- widgets, assigned as the tree below is built ----
  let root: Gtk.Box
  let placesBox: Gtk.Box
  let tabBar: Gtk.Box
  let pathEntry: Gtk.Entry
  let filterEntry: Gtk.Entry
  let listView!: Gtk.ListView
  let status: Gtk.Label
  let backBtn: Gtk.Button
  let forwardBtn: Gtk.Button
  let previewBox: Gtk.Box
  let renameEntry: Gtk.Entry | null = null
  /** Guards against a slow preview load landing after a newer selection. */
  let previewGeneration = 0
  /** The pending frame (or start) of the animated preview; 0 when nothing is playing. */
  let animationTimer = 0
  let favoriteToggle: Gtk.Button
  const placeButtons = new Map<string, Gtk.Button>()
  const sortButtons = new Map<SortKey, Gtk.Button>()
  const SORT_LABELS: Record<SortKey, string> = { name: "NAME", size: "SIZE", modified: "MODIFIED" }

  // ---- sorting ----

  function paintSort() {
    for (const [key, button] of sortButtons) {
      const on = key === sort.key
      button.label = SORT_LABELS[key] + (on ? (sort.descending ? " ↓" : " ↑") : "")
      if (on) button.add_css_class("active")
      else button.remove_css_class("active")
    }
  }

  /** Sorts by `key`; choosing the current key again reverses the order. */
  function sortBy(key: SortKey) {
    if (key === sort.key) sort.descending = !sort.descending
    else {
      sort.key = key
      // Names read best A to Z; sizes and dates are usually wanted largest / newest first.
      sort.descending = key !== "name"
    }
    sorter.changed(Gtk.SorterChange.DIFFERENT)
    paintSort()
    persist()
  }

  // ---- places and favourites ----

  const isFavorite = (uri: string) => readFavorites().some((f) => f.uri === uri)

  function toggleFavorite(uri: string) {
    const list = readFavorites()
    const fixed = fixedPlaces()
    try {
      if (list.some((f) => f.uri === uri)) {
        writeFavorites(list.filter((f) => f.uri !== uri))
        setStatus(`Removed "${tabTitle(uri)}" from places`)
      } else if ([...fixed.top, ...fixed.bottom].some((p) => p.uri === uri)) {
        setStatus(`"${tabTitle(uri)}" is already in places`)
      } else {
        writeFavorites([...list, { uri, label: "" }])
        setStatus(`Added "${tabTitle(uri)}" to places`)
      }
    } catch (e) {
      setStatus(String((e as Error).message ?? e), true)
    }
    renderPlaces()
    renderPreview()
  }

  function paintPlaces() {
    const { uri } = tab()
    for (const [placeUri, button] of placeButtons) {
      if (placeUri === uri) button.add_css_class("selected")
      else button.remove_css_class("selected")
    }
    const favorite = isFavorite(uri)
    favoriteToggle.iconName = favorite ? "starred-symbolic" : "non-starred-symbolic"
    favoriteToggle.tooltipText = favorite ? "Remove this folder from places (Ctrl+D)" : "Add this folder to places (Ctrl+D)"
  }

  function renderPlaces() {
    let child: Gtk.Widget | null
    while ((child = placesBox.get_first_child())) placesBox.remove(child)
    placeButtons.clear()
    const fixed = fixedPlaces()
    const known = new Set([...fixed.top, ...fixed.bottom].map((p) => p.uri))
    const favorites: Place[] = readFavorites()
      .filter((f) => !known.has(f.uri))
      .map((f) => ({ label: f.label || tabTitle(f.uri), icon: "folder-symbolic", uri: f.uri, favorite: true }))

    const row = (place: Place) =>
      (
        <box>
          <button class="row" hexpand $={(self) => placeButtons.set(place.uri, self)} onClicked={() => navigate(place.uri)}>
            <box spacing={10}>
              <image iconName={place.icon} pixelSize={18} />
              <label label={place.label} xalign={0} hexpand ellipsize={3} tooltipText={displayPath(place.uri)} />
            </box>
          </button>
          {place.favorite && (
            <button class="icon-btn" tooltipText="Remove from places" valign={Gtk.Align.CENTER} onClicked={() => toggleFavorite(place.uri)}>
              <image iconName="window-close-symbolic" pixelSize={12} />
            </button>
          )}
        </box>
      ) as Gtk.Widget

    detached(() => {
      fixed.top.forEach((p) => placesBox.append(row(p)))
      placesBox.append((<label class="section spaced places-heading" label="FAVOURITES" xalign={0} />) as Gtk.Widget)
      if (favorites.length === 0)
        placesBox.append(
          (<label class="dim small places-hint" label="Star a folder to keep it here" xalign={0} wrap />) as Gtk.Widget,
        )
      favorites.forEach((p) => placesBox.append(row(p)))
      placesBox.append((<label class="section spaced places-heading" label="DEVICES" xalign={0} />) as Gtk.Widget)
      fixed.bottom.forEach((p) => placesBox.append(row(p)))
    })
    paintPlaces()
  }

  function setStatus(text: string, error = false) {
    status.label = text
    if (error) status.add_css_class("error-text")
    else status.remove_css_class("error-text")
  }

  function updateStatus() {
    const err = directory.get_error()
    if (err) return setStatus(err.message, true)
    if (directory.is_loading()) return setStatus("Loading…")
    const shown = selection.get_n_items()
    const total = directory.get_n_items()
    const hidden = total - shown
    const chosen = selection.get_selection().get_size()
    setStatus(
      countOf(shown) +
        (chosen > 1 ? ` · ${chosen} selected` : "") +
        (hidden > 0 ? ` · ${hidden} ${filterText ? "filtered out or hidden" : "hidden"}` : ""),
    )
  }

  // ---- navigation ----

  /** Points the list at the active tab's folder and refreshes everything around it. */
  function load() {
    const { uri } = tab()
    if (filterEntry.text) filterEntry.text = ""
    directory.set_file(Gio.File.new_for_uri(uri))
    selection.unselect_all()
    pathEntry.text = displayPath(uri)
    backBtn.sensitive = tab().back.length > 0
    forwardBtn.sensitive = tab().forward.length > 0
    paintPlaces()
    renderTabs()
    renderPreview()
    updateStatus()
    persist()
  }

  function navigate(uri: string) {
    if (uri === tab().uri) return load()
    tab().back.push(tab().uri)
    tab().forward = []
    tab().uri = uri
    load()
    listView.grab_focus()
  }

  function goBack() {
    const uri = tab().back.pop()
    if (!uri) return
    tab().forward.push(tab().uri)
    tab().uri = uri
    load()
  }

  function goForward() {
    const uri = tab().forward.pop()
    if (!uri) return
    tab().back.push(tab().uri)
    tab().uri = uri
    load()
  }

  function goUp() {
    const parent = Gio.File.new_for_uri(tab().uri).get_parent()
    if (parent) navigate(parent.get_uri())
  }

  /** Enter in the path field: accepts ~, absolute paths and URIs. */
  function goToTyped(text: string) {
    const t = text.trim()
    if (!t) return
    const file = t.includes("://")
      ? Gio.File.new_for_uri(t)
      : Gio.File.new_for_path(t === "~" ? GLib.get_home_dir() : t.startsWith("~/") ? GLib.get_home_dir() + t.slice(1) : t)
    const type = file.query_file_type(Gio.FileQueryInfoFlags.NONE, null)
    if (type === Gio.FileType.DIRECTORY) navigate(file.get_uri())
    else if (type === Gio.FileType.UNKNOWN) setStatus(`No such folder: ${t}`, true)
    else {
      // A file: go to its folder.
      const parent = file.get_parent()
      if (parent) navigate(parent.get_uri())
    }
  }

  function newTab(uri = tab().uri) {
    tabs.splice(active + 1, 0, { uri, back: [], forward: [] })
    active++
    load()
  }

  function closeTab(index = active) {
    if (tabs.length === 1) {
      // The last tab can't go away; send it home instead.
      tabs = [{ uri: homeUri(), back: [], forward: [] }]
      active = 0
      return load()
    }
    tabs.splice(index, 1)
    if (active > index || active >= tabs.length) active = Math.max(0, active - 1)
    load()
  }

  function selectTab(index: number) {
    if (index === active || !tabs[index]) return
    active = index
    load()
  }

  // ---- actions on the selected item ----

  function open(info: Gio.FileInfo, app?: Gio.AppInfo) {
    const file = fileOf(info)
    if (isDir(info) && !app) return navigate(file.get_uri())
    try {
      if (app) app.launch_uris([file.get_uri()], null)
      else Gio.AppInfo.launch_default_for_uri(file.get_uri(), null)
      ctx.close()
    } catch (e) {
      setStatus(String((e as Error).message ?? e), true)
    }
  }

  function copyPath(items: Gio.FileInfo[]) {
    const paths = items.map(fileOf).map((file) => file.get_path() ?? file.get_uri())
    execAsync(["wl-copy", "--", paths.join("\n")])
      .then(() => setStatus(paths.length === 1 ? "Path copied" : `${paths.length} paths copied`))
      .catch((e: Error) => setStatus(e.message, true))
  }

  function trash(items: Gio.FileInfo[]) {
    let left = items.length
    const failed: string[] = []
    for (const info of items) {
      fileOf(info).trash_async(GLib.PRIORITY_DEFAULT, null, (file, res) => {
        try {
          file!.trash_finish(res)
        } catch (e) {
          failed.push(messageOf(e))
        }
        if (--left > 0) return
        const moved = items.length - failed.length
        if (failed.length) setStatus(failed[0] + (failed.length > 1 ? ` (and ${failed.length - 1} more)` : ""), true)
        else setStatus(moved === 1 ? `Moved "${items[0].get_display_name()}" to the trash` : `Moved ${moved} items to the trash`)
      })
    }
  }

  // ---- clipboard ----
  // Files go on the system clipboard the way file managers put them
  // there, so copy and paste also work to and from other programs.

  function copyFiles(items: Gio.FileInfo[], cut = false) {
    const files = items.map(fileOf).filter((file) => file.get_path())
    if (files.length === 0) return setStatus("Nothing selected that can be copied", true)
    root.get_clipboard().set_content(filesContent(files, cut ? "cut" : "copy"))
    setStatus(`${cut ? "Cut" : "Copied"} ${countOf(files.length)} · Ctrl+V pastes ${cut ? "(moves)" : "a copy"}`)
  }

  /** Pastes the files on the clipboard into the folder that is showing. */
  function paste() {
    const dir = Gio.File.new_for_uri(tab().uri).get_path()
    if (!dir || tab().uri.startsWith("trash:")) return setStatus("Can't paste into this location", true)
    const clipboard = root.get_clipboard()
    const formats = clipboard.get_formats()
    const mime = [COPIED_FILES, "text/uri-list"].find((m) => formats.contain_mime_type(m))
    if (!mime) return setStatus("There are no files on the clipboard", true)
    clipboard.read_async([mime], GLib.PRIORITY_DEFAULT, null, (_c, res) => {
      try {
        const [stream] = clipboard.read_finish(res)
        const out = Gio.MemoryOutputStream.new_resizable()
        const flags = Gio.OutputStreamSpliceFlags.CLOSE_SOURCE | Gio.OutputStreamSpliceFlags.CLOSE_TARGET
        out.splice_async(stream!, flags, GLib.PRIORITY_DEFAULT, null, (_o, spliced) => {
          try {
            out.splice_finish(spliced)
            const lines = new TextDecoder()
              .decode(out.steal_as_bytes().toArray())
              .split(/\r?\n/)
              .map((line) => line.trim())
              .filter((line) => line && !line.startsWith("#"))
            const cut = mime === COPIED_FILES && lines[0] === "cut"
            if (mime === COPIED_FILES) lines.shift()
            void pasteFiles(lines, cut, dir)
          } catch (e) {
            setStatus(messageOf(e), true)
          }
        })
      } catch (e) {
        setStatus(messageOf(e), true)
      }
    })
  }

  /** Copies (or, after a cut, moves) `uris` into `dir`; a name already taken there gets "(copy)" added. */
  async function pasteFiles(uris: string[], cut: boolean, dir: string) {
    if (uris.length === 0) return setStatus("There are no files on the clipboard", true)
    setStatus(`${cut ? "Moving" : "Copying"} ${countOf(uris.length)}…`)
    const failed: string[] = []
    const arrived = new Set<string>()
    for (const uri of uris) {
      const source = Gio.File.new_for_uri(uri)
      const path = source.get_path()
      if (!path || !source.query_exists(null)) {
        failed.push(`${source.get_basename() ?? uri} is no longer there`)
        continue
      }
      // Cut and pasted where it already is: nothing to do.
      if (cut && source.get_parent()?.get_path() === dir) continue
      const folder = source.query_file_type(Gio.FileQueryInfoFlags.NOFOLLOW_SYMLINKS, null) === Gio.FileType.DIRECTORY
      const target = freePath(dir, source.get_basename()!, folder)
      try {
        // cp and mv rather than GIO: they handle whole folders, and moves across file systems.
        await execAsync(cut ? ["mv", "--", path, target] : ["cp", "-a", "--", path, target])
        arrived.add(Gio.File.new_for_path(target).get_uri())
      } catch (e) {
        failed.push(messageOf(e))
      }
    }
    // What was cut has moved; pasting it again would find nothing.
    const clipboard = root.get_clipboard()
    if (cut && clipboard.is_local()) clipboard.set_content(null)
    if (failed.length) setStatus(failed[0] + (failed.length > 1 ? ` (and ${failed.length - 1} more)` : ""), true)
    else setStatus(`${cut ? "Moved" : "Pasted"} ${countOf(arrived.size)}`)
    // Select what arrived, once the folder has noticed it.
    if (arrived.size && Gio.File.new_for_uri(tab().uri).get_path() === dir) setTimeout(() => selectUris(arrived), 300)
  }

  function rename(info: Gio.FileInfo, name: string) {
    const next = name.trim()
    renameEntry = null
    if (!next || next === info.get_display_name()) return renderPreview()
    fileOf(info).set_display_name_async(next, GLib.PRIORITY_DEFAULT, null, (file, res) => {
      try {
        file!.set_display_name_finish(res)
        setStatus(`Renamed to "${next}"`)
      } catch (e) {
        setStatus(String((e as Error).message ?? e), true)
      }
      renderPreview()
    })
  }

  // ---- rendering ----

  function renderTabs() {
    let child: Gtk.Widget | null
    while ((child = tabBar.get_first_child())) tabBar.remove(child)
    detached(() => {
      tabs.forEach((t, i) => {
        tabBar.append(
          (
            <box class={i === active ? "tab active" : "tab"}>
              <button class="tab-label" tooltipText={displayPath(t.uri)} onClicked={() => selectTab(i)}>
                <label label={tabTitle(t.uri)} ellipsize={3} maxWidthChars={18} />
              </button>
              <button class="icon-btn tab-close" tooltipText="Close tab" onClicked={() => closeTab(i)}>
                <image iconName="window-close-symbolic" pixelSize={12} />
              </button>
            </box>
          ) as Gtk.Widget,
        )
      })
      tabBar.append(
        (
          <button class="icon-btn" tooltipText="New tab (Ctrl+T)" valign={Gtk.Align.CENTER} onClicked={() => newTab()}>
            <image iconName="list-add-symbolic" pixelSize={14} />
          </button>
        ) as Gtk.Widget,
      )
    })
  }

  function action(label: string, icon: string, run: () => void, key?: string) {
    return (
      <button class="row" onClicked={run}>
        <box spacing={10}>
          <image iconName={icon} pixelSize={16} />
          <label label={label} xalign={0} hexpand ellipsize={3} />
          {key && <Key label={key} />}
        </box>
      </button>
    ) as Gtk.Widget
  }

  function stopAnimation() {
    if (animationTimer) GLib.source_remove(animationTimer)
    animationTimer = 0
  }

  /**
   * Plays `path` in `picture` if it turns out to have more than one frame.
   * The picture already shows the first frame; decoding starts only once
   * the selection has rested, so arrowing down a folder of GIFs stays quick.
   * Frames are decoded one at a time as they are shown.
   */
  function playAnimation(picture: Gtk.Picture, path: string, mine: number) {
    animationTimer = GLib.timeout_add(GLib.PRIORITY_DEFAULT_IDLE, ANIMATION_START_MS, () => {
      animationTimer = 0
      if (mine !== previewGeneration) return GLib.SOURCE_REMOVE
      let iter: GdkPixbuf.PixbufAnimationIter
      try {
        const animation = GdkPixbuf.PixbufAnimation.new_from_file(path)
        if (animation.is_static_image()) return GLib.SOURCE_REMOVE
        iter = animation.get_iter(null)
      } catch {
        // Not something the loader can animate: the still frame stays.
        return GLib.SOURCE_REMOVE
      }
      const frame = () => {
        animationTimer = 0
        if (mine !== previewGeneration) return
        // A copy: the iterator draws the next frame into the same pixels.
        const pixbuf = iter.get_pixbuf().copy()
        if (pixbuf) picture.set_paintable(Gdk.Texture.new_for_pixbuf(pixbuf))
        const delay = iter.get_delay_time()
        if (delay < 0) return // the last frame of an animation that does not loop
        animationTimer = GLib.timeout_add(GLib.PRIORITY_DEFAULT_IDLE, Math.max(delay, 20), () => {
          iter.advance(null)
          frame()
          return GLib.SOURCE_REMOVE
        })
      }
      frame()
      return GLib.SOURCE_REMOVE
    })
  }

  function renderPreview() {
    const mine = ++previewGeneration
    stopAnimation()
    const items = selectedItems()
    const info = items.length === 1 ? items[0] : null
    let child: Gtk.Widget | null
    while ((child = previewBox.get_first_child())) previewBox.remove(child)

    detached(() => {
      if (items.length > 1) {
        // Several selected: what they add up to, and what can be done with all of them.
        const folders = items.filter(isDir).length
        const size = items.filter((i) => !isDir(i)).reduce((sum, i) => sum + i.get_size(), 0)
        previewBox.append(
          (
            <box orientation={Gtk.Orientation.VERTICAL} spacing={6} heightRequest={PREVIEW_VISUAL_HEIGHT} vexpand={false}>
              <box vexpand />
              <image iconName="edit-copy-symbolic" pixelSize={64} />
              <label class="preview-name" label={`${items.length} items`} />
              <label
                class="dim small"
                label={[
                  folders > 0 ? `${folders} ${folders === 1 ? "folder" : "folders"}` : "",
                  items.length > folders ? `${items.length - folders} ${items.length - folders === 1 ? "file" : "files"} · ${formatSize(size)}` : "",
                ]
                  .filter(Boolean)
                  .join(" · ")}
              />
              <box vexpand />
            </box>
          ) as Gtk.Widget,
        )
        const actions = (<box orientation={Gtk.Orientation.VERTICAL} spacing={2} class="preview-actions" />) as Gtk.Box
        actions.append(action("Copy", "edit-copy-symbolic", () => copyFiles(items), "Ctrl+C"))
        actions.append(action("Cut", "edit-cut-symbolic", () => copyFiles(items, true), "Ctrl+X"))
        actions.append(action("Copy paths", "edit-copy-symbolic", () => copyPath(items), "Ctrl+Shift+C"))
        actions.append(action("Move to trash", "user-trash-symbolic", () => trash(items), "Del"))
        previewBox.append(actions)
        return
      }
      if (!info) {
        // Nothing selected: describe the folder itself.
        const folder = Gio.File.new_for_uri(tab().uri)
        let free = ""
        try {
          const fs = folder.query_filesystem_info("filesystem::free", null)
          free = `${formatSize(fs.get_attribute_uint64("filesystem::free"))} free`
        } catch {
          // not every location reports free space (trash, remote)
        }
        previewBox.append(
          (
            <box orientation={Gtk.Orientation.VERTICAL} spacing={6} valign={Gtk.Align.CENTER} vexpand>
              <image iconName="folder-symbolic" pixelSize={64} />
              <label class="preview-name" label={tabTitle(tab().uri)} ellipsize={2} />
              <label class="dim small" label={free} visible={!!free} />
              <label class="dim small" label="Select something to preview it" />
            </box>
          ) as Gtk.Widget,
        )
        const actions = (<box orientation={Gtk.Orientation.VERTICAL} spacing={2} class="preview-actions" />) as Gtk.Box
        actions.append(action("Paste here", "edit-paste-symbolic", paste, "Ctrl+V"))
        previewBox.append(actions)
        return
      }

      const file = fileOf(info)
      const type = info.get_content_type() ?? ""
      const size = info.get_size()
      const dir = isDir(info)

      // The visual: a picture, the first lines of text, or a large icon.
      let visual: Gtk.Widget
      if (!dir && type.startsWith("image/") && size <= IMAGE_PREVIEW_MAX) {
        visual = (
          <Gtk.Picture class="preview-image" file={file} contentFit={Gtk.ContentFit.CONTAIN} canShrink heightRequest={PREVIEW_VISUAL_HEIGHT} />
        ) as Gtk.Widget
        const path = file.get_path()
        if (path && ANIMATED_TYPES.has(type)) playAnimation(visual as Gtk.Picture, path, mine)
      } else if (!dir && TEXT_TYPES.test(type) && size <= TEXT_PREVIEW_MAX) {
        let text!: Gtk.Label
        visual = (
          <scrolledwindow class="preview-text" heightRequest={PREVIEW_VISUAL_HEIGHT}>
            <label
              xalign={0}
              yalign={0}
              selectable={false}
              wrap={false}
              ellipsize={Pango.EllipsizeMode.END}
              $={(self) => (text = self)}
            />
          </scrolledwindow>
        ) as Gtk.Widget
        file.load_contents_async(null, (f, res) => {
          if (mine !== previewGeneration) return
          try {
            const [, bytes] = f!.load_contents_finish(res)
            text.label = new TextDecoder("utf-8", { fatal: false })
              .decode(bytes)
              .split("\n")
              .slice(0, TEXT_PREVIEW_LINES)
              .join("\n")
          } catch (e) {
            text.label = String((e as Error).message ?? e)
          }
        })
      } else {
        const image = new Gtk.Image({ pixelSize: 96, heightRequest: PREVIEW_VISUAL_HEIGHT })
        const icon = info.get_symbolic_icon()
        if (icon) image.set_from_gicon(icon)
        visual = image
      }
      previewBox.append(visual)

      // Name, or the rename field while renaming.
      if (renameEntry) previewBox.append(renameEntry)
      else previewBox.append((<label class="preview-name" label={info.get_display_name()} xalign={0} wrap wrapMode={Pango.WrapMode.WORD_CHAR} lines={2} ellipsize={3} />) as Gtk.Widget)

      const kind = dir ? "Folder" : Gio.content_type_get_description(type) || type
      const meta = (<label class="dim small" xalign={0} useMarkup wrap />) as Gtk.Label
      meta.set_markup(
        timeMarkup(GLib.markup_escape_text(`${kind}${dir ? "" : " · " + formatSize(size)}\nModified ${formatTime(info)}` +
              (formatTime(info, true) ? `\nCreated ${formatTime(info, true)}` : ""),
            -1,
          ),
        ),
      )
      previewBox.append(meta)

      const actions = (<box orientation={Gtk.Orientation.VERTICAL} spacing={2} class="preview-actions" />) as Gtk.Box
      actions.append(action(dir ? "Open folder" : "Open", "document-open-symbolic", () => open(info), "Enter"))
      if (dir) {
        actions.append(action("Open in new tab", "tab-new-symbolic", () => newTab(file.get_uri())))
        const favorite = isFavorite(file.get_uri())
        actions.append(
          action(
            favorite ? "Remove from places" : "Add to places",
            favorite ? "starred-symbolic" : "non-starred-symbolic",
            () => toggleFavorite(file.get_uri()),
          ),
        )
      }
      else {
        // Other applications that say they handle this type.
        const fallback = Gio.AppInfo.get_default_for_type(type, false)
        Gio.AppInfo.get_all_for_type(type)
          .filter((a) => !fallback || a.get_id() !== fallback.get_id())
          .slice(0, 3)
          .forEach((app) =>
            actions.append(action(`Open with ${app.get_display_name()}`, "application-x-executable-symbolic", () => open(info, app))),
          )
      }
      actions.append(action("Copy", "edit-copy-symbolic", () => copyFiles([info]), "Ctrl+C"))
      actions.append(action("Cut", "edit-cut-symbolic", () => copyFiles([info], true), "Ctrl+X"))
      actions.append(action("Copy path", "edit-copy-symbolic", () => copyPath([info]), "Ctrl+Shift+C"))
      actions.append(action("Rename", "document-edit-symbolic", () => startRename(), "F2"))
      actions.append(action("Move to trash", "user-trash-symbolic", () => trash([info]), "Del"))
      previewBox.append(actions)
    })
  }

  function startRename() {
    const info = selected()
    if (!info) return
    renameEntry = detached(
      () =>
        (
          <entry class="rename" text={info.get_display_name()} onActivate={(self) => rename(info, self.text)} />
        ) as Gtk.Entry,
    )
    renderPreview()
    renameEntry.grab_focus()
    // Preselect the name without its extension.
    const dot = info.get_display_name().lastIndexOf(".")
    renameEntry.select_region(0, dot > 0 && !isDir(info) ? dot : -1)
  }

  // ---- list rows ----
  const factory = new Gtk.SignalListItemFactory()
  factory.connect("setup", (_f, object) => {
    const item = object as Gtk.ListItem
    const row = detached(
      () =>
        (
          <box class="file-row" spacing={12}>
            <image pixelSize={18} />
            <label xalign={0} hexpand ellipsize={Pango.EllipsizeMode.MIDDLE} />
            <label class="dim small file-size" xalign={1} />
            <label class="dim small file-time" xalign={1} useMarkup />
          </box>
        ) as Gtk.Widget,
    )
    item.set_child(row)

    // Rows drag out of the menu, onto whatever window is underneath: the
    // menu steps aside for as long as the drag lasts (see PaneCtx.dragOut).
    const source = new Gtk.DragSource({ actions: Gdk.DragAction.COPY })
    let cancelled = false
    let dragged: Gio.File[] = []
    source.connect("prepare", () => {
      const info = item.get_item() as Gio.FileInfo | null
      if (!info) return null
      const file = fileOf(info)
      // A drag that starts on one of several selected rows takes them all.
      // Going by the selection at the press, not now: the press itself may
      // already have narrowed the selection to this row.
      const together = pressed.length > 1 && pressed.some((f) => f.equal(file))
      // Only real files: other programs can't read trash: or remote URIs.
      dragged = (together ? pressed : [file]).filter((f) => f.get_path())
      return dragged.length ? filesContent(dragged) : null
    })
    source.connect("drag-begin", (_s, drag) => {
      cancelled = false
      const info = item.get_item() as Gio.FileInfo
      selectUris(new Set(dragged.map((f) => f.get_uri())))
      const many = dragged.length > 1
      const chip = detached(
        () =>
          (
            <box class="drag-chip" spacing={8}>
              {many ? (
                <image iconName="edit-copy-symbolic" pixelSize={18} />
              ) : (
                <image gicon={info.get_symbolic_icon() ?? Gio.ThemedIcon.new("text-x-generic-symbolic")} pixelSize={18} />
              )}
              <label
                label={many ? `${dragged.length} items` : info.get_display_name()}
                ellipsize={Pango.EllipsizeMode.MIDDLE}
                maxWidthChars={32}
              />
            </box>
          ) as Gtk.Widget,
      )
      ;(Gtk.DragIcon.get_for_drag(drag) as Gtk.DragIcon).set_child(chip)
      ctx.dragOut.begin()
    })
    source.connect("drag-cancel", () => {
      cancelled = true
      return false
    })
    source.connect("drag-end", () => {
      ctx.dragOut.end(!cancelled)
      // The compositor treats the drag as still in progress, and withholds
      // clicks from every window, until its data source is destroyed. That
      // happens when the last reference to the drag goes, and the last one
      // is the JavaScript wrapper these handlers were handed: without a
      // collection it lingers for seconds.
      setTimeout(() => System.gc(), 0)
      setTimeout(() => System.gc(), 150)
    })
    row.add_controller(source)
  })
  factory.connect("bind", (_f, object) => {
    const item = object as Gtk.ListItem
    const info = item.get_item() as Gio.FileInfo
    const icon = item.get_child()!.get_first_child() as Gtk.Image
    const name = icon.get_next_sibling() as Gtk.Label
    const size = name.get_next_sibling() as Gtk.Label
    const time = size.get_next_sibling() as Gtk.Label
    const gicon = info.get_symbolic_icon()
    if (gicon) icon.set_from_gicon(gicon)
    else icon.set_from_icon_name("text-x-generic-symbolic")
    name.label = info.get_display_name()
    size.label = isDir(info) ? "" : formatSize(info.get_size())
    time.set_markup(timeMarkup(formatTime(info)))
  })

  root = (
    <box class="files">
      {/* hexpand is set explicitly on the side tiles: left unset, GTK infers it
          from their contents and they would take a third of the width each. */}
      <box name={names[0]} class="pane" orientation={Gtk.Orientation.VERTICAL} widthRequest={PLACES_WIDTH} hexpand={false}>
        <box class="pane-header">
          <label label="places" xalign={0} hexpand />
          <button
            class="icon-btn"
            iconName="non-starred-symbolic"
            $={(self) => (favoriteToggle = self)}
            onClicked={() => toggleFavorite(tab().uri)}
          />
        </box>
        <scrolledwindow vexpand hscrollbarPolicy={Gtk.PolicyType.NEVER}>
          <box class="list" orientation={Gtk.Orientation.VERTICAL} spacing={2} $={(self) => (placesBox = self)} />
        </scrolledwindow>
      </box>

      <box name={names[1]} class="pane" orientation={Gtk.Orientation.VERTICAL} hexpand>
        <box class="tab-bar" spacing={4}>
          <box spacing={4} $={(self) => (tabBar = self)} />
          <box hexpand />
          <box class="legend" spacing={8} valign={Gtk.Align.CENTER}>
            <Key label="Ctrl+T" />
            <label label="new tab" />
            <Key label="Ctrl+W" />
            <label label="close" />
          </box>
        </box>
        <box class="file-toolbar" spacing={4}>
          <button class="icon-btn" tooltipText="Back (Alt+Left)" $={(self) => (backBtn = self)} onClicked={goBack}>
            <image iconName="go-previous-symbolic" pixelSize={16} />
          </button>
          <button class="icon-btn" tooltipText="Forward (Alt+Right)" $={(self) => (forwardBtn = self)} onClicked={goForward}>
            <image iconName="go-next-symbolic" pixelSize={16} />
          </button>
          <button class="icon-btn" tooltipText="Parent folder (Alt+Up)" onClicked={goUp}>
            <image iconName="go-up-symbolic" pixelSize={16} />
          </button>
          <entry
            class="path"
            hexpand
            tooltipText="Path (Ctrl+L)"
            $={(self) => (pathEntry = self)}
            onActivate={(self) => goToTyped(self.text)}
          />
          <entry
            class="filter"
            widthChars={20}
            placeholderText="type to filter"
            primaryIconName="system-search-symbolic"
            $={(self) => (filterEntry = self)}
            onNotifyText={({ text }) => {
              filterText = text.trim().toLowerCase()
              filter.changed(Gtk.FilterChange.DIFFERENT)
              updateStatus()
            }}
            onActivate={() => {
              // Enter in the filter opens the only match, or moves to the list.
              const only = selection.get_n_items() === 1 ? (selection.get_item(0) as Gio.FileInfo) : null
              if (only) open(only)
              else listView.grab_focus()
            }}
          />
        </box>
        <box class="file-columns" spacing={12}>
          {/* Click a heading to sort by it; click it again to reverse. */}
          <box hexpand>
            <button class="sort-btn" tooltipText="Sort by name" $={(self) => sortButtons.set("name", self)} onClicked={() => sortBy("name")} />
          </box>
          <box class="file-size" hexpand={false}>
            <box hexpand />
            <button class="sort-btn" tooltipText="Sort by size" $={(self) => sortButtons.set("size", self)} onClicked={() => sortBy("size")} />
          </box>
          <box class="file-time" spacing={14} hexpand={false}>
            <box hexpand />
            <button class="sort-btn" tooltipText="Sort by date modified" $={(self) => sortButtons.set("modified", self)} onClicked={() => sortBy("modified")} />
          </box>
        </box>
        <scrolledwindow vexpand hscrollbarPolicy={Gtk.PolicyType.NEVER}>
          <Gtk.ListView
            class="file-list"
            model={selection}
            factory={factory}
            $={(self) => (listView = self)}
            onActivate={(_v, position) => {
              const info = selection.get_item(position) as Gio.FileInfo | null
              if (info) open(info)
            }}
          />
        </scrolledwindow>
        <box class="pane-footer" spacing={8}>
          <label class="dim" hexpand xalign={0} ellipsize={3} $={(self) => (status = self)} />
          <Key label="Enter" />
          <label class="dim" label="open" />
          <Key label="Backspace" />
          <label class="dim" label="up" />
          <Key label="Ctrl+C / X / V" />
          <label class="dim" label="copy, cut, paste" />
          <Key label="Ctrl+H" />
          <label class="dim" label="hidden" />
          <Key label="Drag" />
          <label class="dim" label="drop on a window" />
        </box>
      </box>

      <box name={names[2]} class="pane" orientation={Gtk.Orientation.VERTICAL} widthRequest={PREVIEW_WIDTH} hexpand={false}>
        <box class="pane-header">
          <label label="preview" xalign={0} hexpand />
        </box>
        {/* Scrolls rather than grows: a tall preview must not stretch the band. */}
        <scrolledwindow vexpand hscrollbarPolicy={Gtk.PolicyType.NEVER}>
          <box class="preview" orientation={Gtk.Orientation.VERTICAL} spacing={10} $={(self) => (previewBox = self)} />
        </scrolledwindow>
      </box>
    </box>
  ) as Gtk.Box

  selection.connect("selection-changed", () => {
    renameEntry = null
    renderPreview()
    updateStatus()
  })
  // Runs before the list's own handling of the press, which may change the selection.
  // (A plain event controller, which only watches: it takes no part in deciding who gets the click.)
  const press = new Gtk.EventControllerLegacy({ propagationPhase: Gtk.PropagationPhase.CAPTURE })
  press.connect("event", (_c, event: Gdk.Event) => {
    if (event.get_event_type() === Gdk.EventType.BUTTON_PRESS) pressed = selectedItems().map(fileOf)
    return false
  })
  listView.add_controller(press)
  selection.connect("items-changed", updateStatus)
  directory.connect("notify::loading", updateStatus)
  directory.connect("notify::error", updateStatus)

  renderPlaces()
  paintSort()
  load()

  const inText = () => {
    const focus = root.get_root()?.get_focus()
    return focus instanceof Gtk.Text || focus instanceof Gtk.Entry
  }

  return {
    page,
    widget: root,
    editable: false,
    panes: () => [],
    layout(w, h, gap) {
      area = { w, h, gap }
      root.spacing = gap
      root.set_size_request(w, h)
      onChanged()
    },
    lampTargets: () => [
      { name: names[0], x: 0, y: 0 },
      { name: names[1], x: PLACES_WIDTH + area.gap, y: 0 },
      { name: names[2], x: area.w - PREVIEW_WIDTH, y: 0 },
    ],
    show() {
      // Free space, trash contents and the like may have changed meanwhile.
      renderPreview()
    },
    hide: stopAnimation,
    setEditing() {},
    setTree() {},
    addWidget() {},
    drop: () => false,
    dragBoundary: () => false,
    warnings: () => 0,
    widgets: () => [],
    focus: () => void listView.grab_focus(),
    type(text) {
      filterEntry.grab_focus_without_selecting()
      filterEntry.text += text
      filterEntry.set_position(-1)
      return true
    },
    escape() {
      if (renameEntry) {
        renameEntry = null
        renderPreview()
        listView.grab_focus()
        return true
      }
      if (filterEntry.text) {
        filterEntry.text = ""
        listView.grab_focus()
        return true
      }
      return false
    },
    // go <path> | select <name> | also <name> | selection | copy | cut | paste | trash
    // | sort <key> | favorite | newtab | closetab | hidden
    debug([op, ...rest]) {
      const arg = rest.join(" ")
      if (op === "go") goToTyped(arg)
      else if (op === "sort") sortBy(arg as SortKey)
      else if (op === "favorite") toggleFavorite(tab().uri)
      else if (op === "newtab") newTab()
      else if (op === "closetab") closeTab()
      else if (op === "hidden") {
        showHidden = !showHidden
        filter.changed(Gtk.FilterChange.DIFFERENT)
      } else if (op === "select" || op === "also") {
        // select replaces the selection, also extends it (as Ctrl-click would).
        for (let i = 0; i < selection.get_n_items(); i++) {
          if ((selection.get_item(i) as Gio.FileInfo).get_display_name() === arg) {
            selection.select_item(i, op === "select")
            return "selected"
          }
        }
        return "not found"
      } else if (op === "selection") {
        return JSON.stringify(selectedItems().map((i) => i.get_display_name()))
      } else if (op === "copy" || op === "cut") {
        copyFiles(selectedItems(), op === "cut")
        return status.label
      } else if (op === "paste") {
        paste()
        return "pasting"
      } else if (op === "trash") {
        trash(selectedItems())
        return "trashing"
      } else return "unknown files op"
      return `${tabs.length} tabs, active ${active}: ${displayPath(tab().uri)}, ${selection.get_n_items()} items`
    },
    key(keyval, mods) {
      const ctrl = (mods & Gdk.ModifierType.CONTROL_MASK) !== 0
      const alt = (mods & Gdk.ModifierType.ALT_MASK) !== 0
      const shift = (mods & Gdk.ModifierType.SHIFT_MASK) !== 0
      const items = selectedItems()
      const info = items.length === 1 ? items[0] : null
      if (ctrl && !alt) {
        switch (Gdk.keyval_to_lower(keyval)) {
          case Gdk.KEY_t:
            newTab()
            return true
          case Gdk.KEY_w:
            closeTab()
            return true
          case Gdk.KEY_l:
            pathEntry.grab_focus()
            return true
          case Gdk.KEY_d:
            toggleFavorite(tab().uri)
            return true
          case Gdk.KEY_h:
            showHidden = !showHidden
            filter.changed(Gtk.FilterChange.DIFFERENT)
            updateStatus()
            return true
          case Gdk.KEY_c:
            if (shift && items.length) {
              copyPath(items)
              return true
            }
          // Plain Ctrl+C / X / V belong to a text field while one has focus.
          // falls through
          case Gdk.KEY_x:
          case Gdk.KEY_v: {
            if (shift || inText()) return false
            const key = Gdk.keyval_to_lower(keyval)
            if (key === Gdk.KEY_v) paste()
            else if (items.length) copyFiles(items, key === Gdk.KEY_x)
            return true
          }
        }
        return false
      }
      if (alt) {
        if (keyval === Gdk.KEY_Left) goBack()
        else if (keyval === Gdk.KEY_Right) goForward()
        else if (keyval === Gdk.KEY_Up) goUp()
        else return false
        return true
      }
      // The rest only apply while the list, not a text field, has focus.
      if (inText()) return false
      if (keyval === Gdk.KEY_BackSpace) goUp()
      else if (keyval === Gdk.KEY_F2 && info) startRename()
      else if (keyval === Gdk.KEY_Delete && items.length) trash(items)
      else return false
      return true
    },
  }
}
