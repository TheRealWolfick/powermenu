import { Gtk, Gdk } from "ags/gtk4"
import Gio from "gi://Gio?version=2.0"
import GLib from "gi://GLib?version=2.0"
import GdkPixbuf from "gi://GdkPixbuf?version=2.0"
import Pango from "gi://Pango?version=1.0"
import Graphene from "gi://Graphene?version=1.0"
import { execAsync } from "ags/process"
import System from "system"
import type { BuiltPage } from "../layout/Deck"
import { getState, updateState, type Page } from "../layout/config"
import { detached, Key, timeMarkup } from "../panes/Pane"
import type { PaneCtx } from "../panes/types"
import { type Choice, children, deleteTree, isCancelled, isFolder, measure, namesIn, place, type Resolve, sameFileSystem, stampOf, Tally } from "./transfer"
import { archiveStem, countEntries, extract, isArchive } from "./archive"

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
/** How long an operation runs before its progress bar appears; quicker ones never show one. */
const PROGRESS_DELAY_MS = 300
const TEXT_TYPES = /^(text\/|application\/(json|javascript|xml|x-shellscript|toml|x-yaml|x-desktop|sql))/

type Tab = { uri: string; back: string[]; forward: string[] }
type Place = {
  label: string
  icon: string
  /** The drive's own icon, when it has one. */
  gicon?: Gio.Icon | null
  uri: string
  favorite?: boolean
  /** Instead of opening `uri`: for a drive that is not mounted yet. */
  open?: () => void
  tooltip?: string
  /** A button at the end of the row, such as eject. */
  action?: { icon: string; tooltip: string; run: () => void }
}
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
  // Tabs whose folder has gone since are kept: opening one says so (see showGone).
  let tabs: Tab[] = (saved?.tabs ?? [])
    .filter((uri) => typeof uri === "string")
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
  let progressBox: Gtk.Box
  let progressLabel: Gtk.Label
  let progressBar: Gtk.ProgressBar
  let launchers: Gtk.Box
  let goneBox: Gtk.Box
  let listScroller: Gtk.ScrolledWindow
  let goneHome: Gtk.Button
  let nvimFile: Gtk.Button
  let backBtn: Gtk.Button
  let forwardBtn: Gtk.Button
  let previewBox: Gtk.Box
  let overlay!: Gtk.Overlay
  // The name dialog (new folder, rename): a card floating over the page.
  let nameScrim: Gtk.Box
  let nameCard: Gtk.Box
  let nameTitle: Gtk.Label
  let nameEntry: Gtk.Entry
  let nameError: Gtk.Label
  let conflictScrim: Gtk.Box
  let conflictCard: Gtk.Box
  let conflictTitle: Gtk.Label
  let conflictExisting: Gtk.Label
  let conflictIncoming: Gtk.Label
  let conflictAll: Gtk.CheckButton
  let conflictMerge: Gtk.Button
  let conflictReplace: Gtk.Button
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

  // Drives as they are plugged in, mounted, unmounted and pulled out.
  const volumes = Gio.VolumeMonitor.get()
  volumes.connect("mount-added", () => {
    renderPlaces()
    // The drive the folder showing is on may be back.
    if (gone) checkFolder()
  })
  volumes.connect("mount-changed", () => renderPlaces())
  volumes.connect("volume-added", () => renderPlaces())
  volumes.connect("volume-removed", () => {
    renderPlaces()
    checkFolder()
  })
  volumes.connect("volume-changed", () => renderPlaces())
  volumes.connect("mount-removed", (_m, mount: Gio.Mount) => {
    // Pulled out while showing: nothing is left to show there.
    if (isInside(tab().uri, mount)) showGone(tab().uri)
    else checkFolder()
    renderPlaces()
  })

  const isInside = (uri: string, mount: Gio.Mount) => {
    const file = Gio.File.new_for_uri(uri)
    const top = mount.get_root()
    return file.equal(top) || file.has_prefix(top)
  }

  /** Mounted drives (USB sticks, phones, network shares), then the plugged-in ones not mounted yet. */
  function devicePlaces(): Place[] {
    const places: Place[] = []
    for (const mount of volumes.get_mounts()) {
      if (mount.is_shadowed()) continue
      const ejects = mount.can_eject()
      places.push({
        label: mount.get_name(),
        icon: "drive-removable-media-symbolic",
        gicon: mount.get_symbolic_icon(),
        uri: mount.get_root().get_uri(),
        action:
          ejects || mount.can_unmount()
            ? { icon: "media-eject-symbolic", tooltip: ejects ? "Eject" : "Unmount", run: () => unmount(mount) }
            : undefined,
      })
    }
    for (const volume of volumes.get_volumes()) {
      if (volume.get_mount() || !volume.can_mount()) continue
      const id = volume.get_uuid() ?? volume.get_identifier("unix-device") ?? volume.get_name()
      places.push({
        label: volume.get_name(),
        icon: "drive-removable-media-symbolic",
        gicon: volume.get_symbolic_icon(),
        uri: `volume:${id}`,
        open: () => mountVolume(volume),
        tooltip: "Not mounted · click to mount",
      })
    }
    return places
  }

  /** Asks for a password or the like, should the drive need one. */
  const mountOperation = () => new Gtk.MountOperation({ parent: (root.get_root() as Gtk.Window | null) ?? null })

  function mountVolume(volume: Gio.Volume) {
    const name = volume.get_name()
    setStatus(`Mounting "${name}"…`)
    volume.mount(Gio.MountMountFlags.NONE, mountOperation(), null, (_v, res) => {
      try {
        volume.mount_finish(res)
        const mount = volume.get_mount()
        if (mount) navigate(mount.get_root().get_uri())
        setStatus(`Mounted "${name}"`)
      } catch (e) {
        setStatus(messageOf(e), true)
      }
    })
  }

  function unmount(mount: Gio.Mount) {
    const name = mount.get_name()
    const ejects = mount.can_eject()
    // Let go of the folder first, or the drive is busy.
    if (isInside(tab().uri, mount)) navigate(homeUri())
    setStatus(`${ejects ? "Ejecting" : "Unmounting"} "${name}"…`)
    const done = (_m: unknown, res: Gio.AsyncResult) => {
      try {
        if (ejects) mount.eject_with_operation_finish(res)
        else mount.unmount_with_operation_finish(res)
        setStatus(ejects ? `"${name}" can be unplugged` : `Unmounted "${name}"`)
      } catch (e) {
        setStatus(messageOf(e), true)
      }
    }
    if (ejects) mount.eject_with_operation(Gio.MountUnmountFlags.NONE, mountOperation(), null, done)
    else mount.unmount_with_operation(Gio.MountUnmountFlags.NONE, mountOperation(), null, done)
  }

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
    const devices = devicePlaces()
    const known = new Set([...fixed.top, ...fixed.bottom, ...devices].map((p) => p.uri))
    const favorites: Place[] = readFavorites()
      .filter((f) => !known.has(f.uri))
      .map((f) => ({
        label: f.label || tabTitle(f.uri),
        icon: "folder-symbolic",
        uri: f.uri,
        favorite: true,
      }))

    const row = (place: Place) =>
      (
        <box>
          <button
            class="row"
            hexpand
            $={(self) => placeButtons.set(place.uri, self)}
            onClicked={() => (place.open ? place.open() : openPlace(place.uri))}
          >
            <box spacing={10}>
              <image gicon={place.gicon ?? Gio.ThemedIcon.new(place.icon)} pixelSize={18} />
              <label
                class={place.open ? "dim" : ""}
                label={place.label}
                xalign={0}
                hexpand
                ellipsize={3}
                tooltipText={place.tooltip ?? displayPath(place.uri)}
              />
            </box>
          </button>
          {place.action && (
            <button class="icon-btn" tooltipText={place.action.tooltip} valign={Gtk.Align.CENTER} onClicked={place.action.run}>
              <image iconName={place.action.icon} pixelSize={14} />
            </button>
          )}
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
      favorites.forEach((p) => placesBox.append(row(p)))
      placesBox.append((<label class="section spaced places-heading" label="DEVICES" xalign={0} />) as Gtk.Widget)
      fixed.bottom.forEach((p) => placesBox.append(row(p)))
      // What is plugged in, set apart from the computer's own.
      if (devices.length) placesBox.append((<Gtk.Separator class="places-divider" />) as Gtk.Widget)
      devices.forEach((p) => placesBox.append(row(p)))
    })
    paintPlaces()
    // Favourites on a drive that isn't connected show greyed out.
    for (const f of favorites)
      void reachable(f.uri).then((ok) => {
        const button = placeButtons.get(f.uri)
        if (!button) return
        button.set_css_classes(ok ? ["row"] : ["row", "unavailable"])
        button.tooltipText = ok ? null : `${displayPath(f.uri)} · can't be accessed right now`
        paintPlaces()
      })
  }

  function setStatus(text: string, error = false) {
    status.label = text
    if (error) status.add_css_class("error-text")
    else status.remove_css_class("error-text")
  }

  // ---- progress ----
  // Copies, moves and trashings that take a while show a bar in the footer.
  // Several at once share it.

  type Job = {
    verb: string
    /** Top-level items asked for, and how many of them are done. */
    count: number
    finished: number
    /** Bytes to copy, once they have been counted. */
    total: number
    measured: boolean
    tally: Tally
    started: number
  }
  const jobs = new Set<Job>()
  let progressTimer = 0

  function startJob(verb: string, count: number, measured = true): Job {
    const job: Job = {
      verb,
      count,
      finished: 0,
      total: 0,
      measured,
      tally: new Tally(new Gio.Cancellable()),
      started: GLib.get_monotonic_time(),
    }
    jobs.add(job)
    progressTimer ||= GLib.timeout_add(GLib.PRIORITY_DEFAULT, 100, () => {
      paintProgress()
      return GLib.SOURCE_CONTINUE
    })
    return job
  }

  function endJob(job: Job) {
    jobs.delete(job)
    if (jobs.size === 0 && progressTimer) {
      GLib.source_remove(progressTimer)
      progressTimer = 0
    }
    paintProgress()
  }

  function stopJobs() {
    for (const job of jobs) job.tally.cancellable.cancel()
  }

  function paintProgress() {
    const now = GLib.get_monotonic_time()
    const shown = [...jobs].filter((job) => now - job.started >= PROGRESS_DELAY_MS * 1000)
    progressBox.visible = shown.length > 0
    if (shown.length === 0) return
    let count = 0
    let finished = 0
    let total = 0
    let done = 0
    let measuring = false
    for (const job of shown) {
      count += job.count
      finished += job.finished
      if (!job.measured) measuring = true
      total += job.total
      done += job.tally.bytes + job.tally.current
    }
    const verb = shown.length === 1 ? shown[0].verb : `${shown.length} operations`
    let text = `${verb} ${Math.min(finished + 1, count)} of ${count}`
    if (measuring) {
      progressBar.pulse()
      text = `${verb} ${countOf(count)} · counting…`
    } else if (total > 0) {
      progressBar.fraction = Math.min(done / total, 1)
      text += ` · ${formatSize(done)} of ${formatSize(total)}`
    } else {
      progressBar.fraction = finished / count
    }
    progressLabel.label = text
    progressBox.tooltipText = text
  }

  /** Said ahead of the counts until the next folder is opened, so they can't push it out. */
  let notice: { text: string; error: boolean } | null = null

  function setNotice(text: string, error = false) {
    notice = { text, error }
    updateStatus()
  }

  function updateStatus() {
    // The message in the middle says it all.
    if (gone) return setStatus("")
    const err = directory.get_error()
    if (err) return setStatus(err.message, true)
    const prefix = notice ? notice.text + " · " : ""
    if (directory.is_loading()) return setStatus(prefix + "Loading…", notice?.error)
    const shown = selection.get_n_items()
    const total = directory.get_n_items()
    const hidden = total - shown
    const chosen = selection.get_selection().get_size()
    setStatus(
      prefix +
        countOf(shown) +
        (chosen > 1 ? ` · ${chosen} selected` : "") +
        (hidden > 0 ? ` · ${hidden} ${filterText ? "filtered out or hidden" : "hidden"}` : ""),
      notice?.error,
    )
  }

  // ---- navigation ----

  /** Points the list at the active tab's folder and refreshes everything around it. */
  function load() {
    notice = null
    gone = false
    // The folder's modification time as it is read, for lookAtFolder to compare against.
    const opened = tab().uri
    seen = { uri: "", stamp: null }
    void stampOf(Gio.File.new_for_uri(opened)).then((stamp) => {
      if (tab().uri === opened && seen.uri !== opened) seen = { uri: opened, stamp }
    })
    goneBox.visible = false
    watchFolder()
    paintLaunchers()
    checkFolder()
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

  /**
   * Whether a local folder can be opened now. Asked off the main thread and
   * given up on after a while: a folder on a network share whose server has
   * gone can leave the asking stuck. Remote locations are taken as they are
   * (they can be slow to answer, and say so themselves when they fail).
   */
  function reachable(uri: string, ms = 1500): Promise<boolean> {
    const file = Gio.File.new_for_uri(uri)
    if (!file.get_path()) return Promise.resolve(true)
    return new Promise((resolve) => {
      const cancellable = new Gio.Cancellable()
      const timer = setTimeout(() => {
        cancellable.cancel()
        resolve(false)
      }, ms)
      file.query_info_async("standard::type", Gio.FileQueryInfoFlags.NONE, GLib.PRIORITY_DEFAULT, cancellable, (_f, res) => {
        clearTimeout(timer)
        try {
          resolve(file.query_info_finish(res).get_file_type() === Gio.FileType.DIRECTORY)
        } catch {
          resolve(false)
        }
      })
    })
  }

  /**
   * Whether the folder showing can't be reached (deleted, its drive pulled
   * out or not plugged in): the list then gives way to a message saying so.
   */
  let gone = false

  function showGone(uri: string) {
    if (tab().uri !== uri || gone) return
    gone = true
    const hadFocus = listView.has_focus
    // Nothing tells the list its folder has gone (a drive pulled out sends no
    // events for its files), so it would go on showing what was there.
    directory.set_file(null)
    goneBox.visible = true
    launchers.visible = false
    selection.unselect_all()
    updateStatus()
    if (hadFocus) goneHome.grab_focus()
  }

  /**
   * Reads the folder again, keeping the scroll position and selection. For
   * when the list has missed a change: not every file system reports them
   * (the list otherwise follows the folder by itself).
   */
  function refresh() {
    if (gone) return
    const adjustment = listScroller.get_vadjustment()
    const scrolled = adjustment.get_value()
    const kept = new Set(selectedItems().map((info) => fileOf(info).get_uri()))
    const { uri } = tab()
    directory.set_file(null)
    directory.set_file(Gio.File.new_for_uri(uri))
    const id = directory.connect("notify::loading", () => {
      if (directory.loading) return
      directory.disconnect(id)
      if (tab().uri !== uri) return
      selectUris(kept)
      adjustment.set_value(scrolled)
    })
  }

  /**
   * After the menu's own changes to the folder showing: once the list has had
   * a moment to notice, makes sure `gone` are out of it and `arrived` in it,
   * and reads the folder again if not.
   */
  function settle(gone: string[], arrived: string[] = []) {
    const { uri } = tab()
    const dir = Gio.File.new_for_uri(uri)
    setTimeout(() => {
      if (tab().uri !== uri || directory.loading) return
      const listed = new Set<string>()
      for (let i = 0; i < directory.get_n_items(); i++) listed.add(fileOf(directory.get_item(i) as Gio.FileInfo).get_uri())
      const inHere = (u: string) => !!Gio.File.new_for_uri(u).get_parent()?.equal(dir)
      const stale = gone.some((u) => inHere(u) && listed.has(u)) || arrived.some((u) => inHere(u) && !listed.has(u))
      if (stale) refresh()
    }, 600)
  }

  // While the page shows, the folder is looked at every couple of seconds.
  // The list normally follows the folder by itself, but that rests on file
  // system events, and those don't always come: a drive pulled out sends
  // none, and once one has been, GLib's watching can stop for every folder.
  // So: when the folder's modification time moves (an entry added, removed
  // or renamed), its names are compared with the list's, and the folder is
  // read again if they differ. One look at a time, so a folder on a network
  // share that has stopped answering can't pile them up.
  let watchTimer = 0
  let looking = false
  /** The folder's modification time when last looked at, for the folder it was. */
  let seen = { uri: "", stamp: "" as string | null }

  async function lookAtFolder() {
    if (looking || gone) return
    const { uri } = tab()
    const dir = Gio.File.new_for_uri(uri)
    if (!dir.get_path()) return
    looking = true
    try {
      const stamp = await stampOf(dir)
      if (tab().uri !== uri) return
      if (stamp === null) return checkFolder()
      if (seen.uri !== uri) {
        // First look since the folder was opened: nothing to compare yet.
        seen = { uri, stamp }
        return
      }
      if (stamp === seen.stamp || directory.loading) return
      seen.stamp = stamp
      const names = await namesIn(dir)
      if (tab().uri !== uri || directory.loading) return
      const listed = new Set<string>()
      for (let i = 0; i < directory.get_n_items(); i++) listed.add((directory.get_item(i) as Gio.FileInfo).get_name())
      const differs = names.size !== listed.size || [...names].some((n) => !listed.has(n))
      if (differs) refresh()
    } catch {
      // Unreadable just now; the next look tries again.
    } finally {
      looking = false
    }
  }

  function startWatching() {
    watchTimer ||= GLib.timeout_add(GLib.PRIORITY_DEFAULT_IDLE, 2000, () => {
      void lookAtFolder()
      return GLib.SOURCE_CONTINUE
    })
  }
  function stopWatching() {
    if (watchTimer) GLib.source_remove(watchTimer)
    watchTimer = 0
  }

  /** Re-checks the folder showing: shows it gone, or, if it has come back (drive plugged in again), reloads it. */
  function checkFolder() {
    const { uri } = tab()
    void reachable(uri).then((ok) => {
      if (tab().uri !== uri) return
      if (!ok) showGone(uri)
      else if (gone) load()
    })
  }

  // The folder showing is watched, so that if it is deleted or moved away
  // the tab leaves at once (the list on its own would just go empty).
  let folderMonitor: Gio.FileMonitor | null = null

  function watchFolder() {
    folderMonitor?.cancel()
    folderMonitor = null
    const file = Gio.File.new_for_uri(tab().uri)
    if (!file.get_path()) return
    try {
      folderMonitor = file.monitor_directory(Gio.FileMonitorFlags.WATCH_MOVES, null)
      folderMonitor.connect("changed", (_m, changed: Gio.File) => {
        if (changed.equal(file)) checkFolder()
      })
    } catch {}
  }

  /** Opens a place or favourite (one that can't be reached shows as such: see showGone). */
  const openPlace = (uri: string) => navigate(uri)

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

  // ---- terminal launchers (footer) ----

  /** The user's terminal: $TERMINAL if set, else alacritty. */
  const terminal = () => GLib.getenv("TERMINAL") || "alacritty"

  /** Opens a terminal in the folder showing, running `command` if given. */
  function openTerminal(command: string[] = []) {
    const dir = Gio.File.new_for_uri(tab().uri).get_path()
    if (!dir) return setStatus("Only folders on this computer can open in a terminal", true)
    try {
      const launcher = new Gio.SubprocessLauncher({ flags: Gio.SubprocessFlags.NONE })
      launcher.set_cwd(dir)
      launcher.spawnv(command.length ? [terminal(), "-e", ...command] : [terminal()])
      ctx.close()
    } catch (e) {
      setStatus(messageOf(e), true)
    }
  }

  /** The one file selected, if it is a file on this computer (what "nvim" on a file opens). */
  function selectedLocalFile(): Gio.File | null {
    const info = selected()
    if (!info || isDir(info)) return null
    const file = fileOf(info)
    return file.get_path() ? file : null
  }

  function openSelectedInNvim() {
    const file = selectedLocalFile()
    if (file) openTerminal(["nvim", "--", file.get_path()!])
  }

  /** The launchers apply to folders on this computer; nvim on a file needs one file selected. */
  function paintLaunchers() {
    launchers.visible = !gone && !!Gio.File.new_for_uri(tab().uri).get_path()
    const file = selectedLocalFile()
    nvimFile.visible = !!file
    nvimFile.tooltipText = file ? `Open ${file.get_basename()} in nvim` : null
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
    let stopped = false
    const job = startJob("Moving to trash", items.length)
    for (const info of items) {
      fileOf(info).trash_async(GLib.PRIORITY_DEFAULT, job.tally.cancellable, (file, res) => {
        try {
          file!.trash_finish(res)
          job.finished++
        } catch (e) {
          if (isCancelled(e)) stopped = true
          else failed.push(messageOf(e))
        }
        if (--left > 0) return
        endJob(job)
        settle(items.map((i) => fileOf(i).get_uri()))
        const moved = job.finished
        if (failed.length) setStatus(failed[0] + (failed.length > 1 ? ` (and ${failed.length - 1} more)` : ""), true)
        else if (stopped) setStatus(`Stopped · moved ${countOf(moved)} to the trash`)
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

  /**
   * Copies (or, after a cut, moves) `uris` into `dir`. Where a name is taken
   * the user chooses: replace, merge folders, skip or keep both. A copy
   * pasted back where it came from is kept as "name (copy)" without asking.
   */
  async function pasteFiles(uris: string[], cut: boolean, dir: string) {
    if (uris.length === 0) return setStatus("There are no files on the clipboard", true)
    const dest = Gio.File.new_for_path(dir)
    const failed: string[] = []
    const arrived = new Set<string>()
    // "Apply to all", per kind of clash, for the rest of this paste.
    const remembered = new Map<ConflictKind, Choice>()
    const resolve: Resolve = (source, target) => askConflict(source, target, remembered)
    let stopped = false

    // What goes where, settled before any work starts.
    const items: { source: Gio.File; target: Gio.File; choice?: Choice; counted: boolean }[] = []
    for (const uri of uris) {
      const source = Gio.File.new_for_uri(uri)
      const name = source.get_basename() ?? uri
      if (!source.get_path() || !source.query_exists(null)) {
        failed.push(`${name} is no longer there`)
        continue
      }
      const here = !!source.get_parent()?.equal(dest)
      // Cut and pasted where it already is: nothing to do.
      if (here && cut) continue
      if (dest.equal(source) || dest.has_prefix(source)) {
        failed.push(`"${name}" can't be pasted inside itself`)
        continue
      }
      const target = dest.get_child(name)
      let choice: Choice | undefined
      if (here) choice = "keep"
      else if (target.query_exists(null)) {
        const answer = await resolve(source, target)
        if (!answer) {
          stopped = true
          break
        }
        if (answer === "skip") continue
        choice = answer
      }
      items.push({ source, target, choice, counted: !(cut && sameFileSystem(source, dest)) })
    }
    if (stopped) return setStatus("Paste cancelled")

    if (items.length) {
      const job = startJob(cut ? "Moving" : "Copying", items.length, false)
      const { tally } = job
      try {
        for (const item of items) if (item.counted) job.total += await measure(item.source, tally.cancellable)
        job.measured = true
        for (const { source, target, choice, counted } of items) {
          try {
            const placed = await place(source, target, { cut, tally, resolve, counted }, choice)
            if (placed) arrived.add(placed.get_uri())
          } catch (e) {
            if (isCancelled(e)) throw e
            failed.push(messageOf(e))
          }
          job.finished++
        }
      } catch (e) {
        if (!isCancelled(e)) failed.push(messageOf(e))
        else stopped = true
      } finally {
        endJob(job)
      }
    }
    // What was cut has moved; pasting it again would find nothing.
    const clipboard = root.get_clipboard()
    if (cut && !stopped && clipboard.is_local()) clipboard.set_content(null)
    if (failed.length) setStatus(failed[0] + (failed.length > 1 ? ` (and ${failed.length - 1} more)` : ""), true)
    else if (stopped) setStatus(`Stopped · ${cut ? "moved" : "pasted"} ${countOf(arrived.size)}`)
    else setStatus(`${cut ? "Moved" : "Pasted"} ${countOf(arrived.size)}`)
    // Select what arrived, once the folder has noticed it.
    if (Gio.File.new_for_uri(tab().uri).get_path() === dir) {
      settle(cut ? uris : [], [...arrived])
      if (arrived.size) setTimeout(() => selectUris(arrived), 700)
    }
  }

  // ---- extracting archives ----

  /** Asks which folder to extract the selected archive into, its name without the ending to start with. */
  function startExtract() {
    const info = selected()
    if (!info || isDir(info) || !isArchive(info.get_display_name(), info.get_content_type())) return
    const archive = fileOf(info)
    const dir = archive.get_parent()
    if (!archive.get_path() || !dir?.get_path()) return setStatus("Only archives on this computer can be extracted", true)
    const folder = displayPath(dir.get_uri())
    askName({
      title: "Extract to",
      initial: `${folder === "/" ? "" : folder}/${archiveStem(info.get_display_name())}`,
      stem: false,
      base: dir,
      // A folder that exists already is fine: the conflict card asks what to do with it.
      problem: (path) => {
        const target = resolvePath(path, dir)
        if (!target.get_path()) return "Only folders on this computer can be extracted to"
        if (!target.get_parent()) return "Can't extract over the whole file system"
        return null
      },
      done: (path) => void extractTo(archive, resolvePath(path, dir)),
    })
  }

  /**
   * Extracts into a hidden folder beside `target` first, then moves that into
   * place the way a paste would: if `target` exists, the conflict card asks
   * (merge, replace, keep both, skip).
   */
  async function extractTo(archive: Gio.File, target: Gio.File) {
    const dir = target.get_parent()!
    const temp = dir.get_child(`.${target.get_basename()}.wufufu-extract-${GLib.uuid_string_random().slice(0, 8)}`)
    const { uri } = tab()
    const job = startJob("Extracting", 1, false)
    let ended = false
    const finish = () => {
      if (!ended) endJob(job)
      ended = true
    }
    try {
      // The folders on the way there, if they aren't yet.
      if (!dir.query_exists(null)) dir.make_directory_with_parents(null)
      temp.make_directory(null)
      job.count = Math.max(1, await countEntries(archive.get_path()!, job.tally.cancellable))
      job.measured = true
      await extract(archive.get_path()!, temp.get_path()!, job.tally.cancellable, () => job.finished++)
      finish()
      // Into place: a rename, as it is on the same file system.
      const remembered = new Map<ConflictKind, Choice>()
      const placed = await place(temp, target, {
        cut: true,
        tally: new Tally(new Gio.Cancellable()),
        resolve: (source, existing) => askConflict(source, existing, remembered),
        counted: false,
      })
      if (!placed) setStatus("Extracting skipped")
      else {
        setStatus(`Extracted to "${placed.get_basename()}"`)
        if (tab().uri === uri) {
          settle([], [placed.get_uri()])
          setTimeout(() => selectUris(new Set([placed.get_uri()])), 700)
        }
      }
    } catch (e) {
      setStatus(isCancelled(e) ? "Extracting stopped" : messageOf(e), !isCancelled(e))
    } finally {
      finish()
      // Whatever is left: all of it if stopped or failed, what was skipped inside a merge.
      if (temp.query_exists(null)) await deleteTree(temp).catch(() => {})
    }
  }

  // ---- conflicts: a pasted name that is taken ----
  // Asked in a card floating over the page. Esc or a click outside stops the paste.

  /** Folder onto folder (which can merge), or anything else. */
  type ConflictKind = "folder" | "file"
  let conflictDone: ((choice: Choice | null) => void) | null = null

  /** Size (or "Folder") and when it was last changed. */
  function describeFile(file: Gio.File): string {
    try {
      const info = file.query_info("standard::type,standard::size,time::modified", Gio.FileQueryInfoFlags.NOFOLLOW_SYMLINKS, null)
      return `${isDir(info) ? "Folder" : formatSize(info.get_size())} · modified ${formatTime(info)}`
    } catch {
      return ""
    }
  }

  // Two operations running at once (a paste and an extract, say) may both
  // need to ask: they take turns, one card at a time.
  let conflictTurn: Promise<unknown> = Promise.resolve()

  function askConflict(source: Gio.File, target: Gio.File, remembered: Map<ConflictKind, Choice>): Promise<Choice | null> {
    const turn = conflictTurn.then(() => showConflict(source, target, remembered))
    conflictTurn = turn.catch(() => {})
    return turn
  }

  function showConflict(source: Gio.File, target: Gio.File, remembered: Map<ConflictKind, Choice>): Promise<Choice | null> {
    const folders = isFolder(source) && isFolder(target)
    const kind: ConflictKind = folders ? "folder" : "file"
    // ("Apply to all" may have been ticked while this one waited its turn.)
    const known = remembered.get(kind)
    if (known) return Promise.resolve(known)
    return new Promise((resolve) => {
      conflictTitle.label = `"${target.get_basename()}" already exists`
      conflictExisting.label = `Already here: ${describeFile(target)}`
      conflictIncoming.label = `Pasting: ${describeFile(source)}`
      conflictMerge.visible = folders
      conflictAll.active = false
      conflictScrim.visible = true
      ;(folders ? conflictMerge : conflictReplace).grab_focus()
      conflictDone = (choice) => {
        conflictDone = null
        conflictScrim.visible = false
        listView.grab_focus()
        if (choice && conflictAll.active) remembered.set(kind, choice)
        resolve(choice)
      }
    })
  }

  function closeConflict(): boolean {
    if (!conflictDone) return false
    conflictDone(null)
    return true
  }

  /** Clicks on `scrim` outside `card` call `cancel`. */
  function cancelOutside(scrim: Gtk.Widget, card: () => Gtk.Widget, cancel: () => void) {
    const click = new Gtk.GestureClick()
    click.connect("pressed", (_g, _n, x, y) => {
      const [, bounds] = card().compute_bounds(scrim)
      if (!bounds.contains_point(new Graphene.Point({ x, y }))) cancel()
    })
    scrim.add_controller(click)
  }

  // ---- naming: new folder, rename ----
  // Both ask for a name in a card floating over the page. Enter confirms;
  // Esc or a click outside the card cancels.

  type NameAsk = {
    title: string
    initial: string
    /** Preselect the name without its extension. */
    stem: boolean
    /** Why `name` can't be used, or null if it can. */
    problem: (name: string) => string | null
    done: (name: string) => void
    /**
     * Takes a path rather than a name: relative to this folder, from ~ or
     * from /. Tab completes folder names. The selection starts on the last part.
     */
    base?: Gio.File
  }
  let asking: NameAsk | null = null

  /** `name` inside `dir`, or null if it is not a name a file can have. */
  function childOf(dir: Gio.File, name: string): Gio.File | null {
    try {
      return dir.get_child_for_display_name(name)
    } catch {
      return null
    }
  }

  const takenIn = (dir: Gio.File | null, name: string) => !!dir && !!childOf(dir, name)?.query_exists(null)

  function askName(ask: NameAsk) {
    asking = ask
    nameTitle.label = ask.title
    nameEntry.text = ask.initial
    checkName()
    nameScrim.visible = true
    nameEntry.grab_focus()
    // A path: select its last part, so typing replaces the name and keeps the folder.
    const from = ask.base ? ask.initial.lastIndexOf("/") + 1 : 0
    const dot = ask.stem ? ask.initial.lastIndexOf(".") : -1
    nameEntry.select_region(from, dot > from ? dot : -1)
  }

  /** What a typed path names: relative to `base`, or from ~ or /. */
  function resolvePath(text: string, base: Gio.File): Gio.File {
    const t = text.trim()
    const home = GLib.get_home_dir()
    if (t === "~") return Gio.File.new_for_path(home)
    if (t.startsWith("~/")) return Gio.File.new_for_path(home + t.slice(1))
    if (t.startsWith("/")) return Gio.File.new_for_path(t)
    return base.resolve_relative_path(t)
  }

  /** Tab in a path field: completes the last part to the folders it could be (as far as they agree). */
  async function completePath() {
    const ask = asking
    if (!ask?.base) return
    const text = nameEntry.text
    const slash = text.lastIndexOf("/")
    const head = text.slice(0, slash + 1)
    const partial = text.slice(slash + 1)
    const dir = head ? resolvePath(head, ask.base) : ask.base
    let names: string[]
    try {
      names = (await children(dir, null))
        .filter((info) => isDir(info) && info.get_name().startsWith(partial))
        // Hidden folders only when asked for with a leading dot.
        .filter((info) => partial.startsWith(".") || !info.get_name().startsWith("."))
        .map((info) => info.get_name())
    } catch {
      return
    }
    if (asking !== ask || nameEntry.text !== text || names.length === 0) return
    let common = names[0]
    for (const name of names) while (!name.startsWith(common)) common = common.slice(0, -1)
    nameEntry.text = head + common + (names.length === 1 ? "/" : "")
    nameEntry.set_position(-1)
  }

  function closeName(): boolean {
    if (!asking) return false
    asking = null
    nameScrim.visible = false
    listView.grab_focus()
    return true
  }

  /** null when the name can be used; "" when it can't but there is nothing to say (empty). */
  function nameProblem(): string | null {
    const name = nameEntry.text.trim()
    if (!asking || !name) return ""
    if (!asking.base) {
      if (name.includes("/")) return "A name can't contain /"
      if (name === "." || name === "..") return `"${name}" can't be used as a name`
    }
    return asking.problem(name)
  }

  function checkName() {
    const problem = nameProblem()
    nameError.label = problem ?? ""
    nameError.visible = !!problem
  }

  function confirmName() {
    if (!asking || nameProblem() !== null) return
    const { done } = asking
    const name = nameEntry.text.trim()
    closeName()
    done(name)
  }

  function newFolder() {
    const { uri } = tab()
    const dir = Gio.File.new_for_uri(uri)
    if (uri.startsWith("trash:")) return setStatus("Can't create a folder here", true)
    let initial = "New folder"
    for (let n = 2; takenIn(dir, initial); n++) initial = `New folder ${n}`
    askName({
      title: "New folder",
      initial,
      stem: false,
      problem: (name) => (takenIn(dir, name) ? `"${name}" already exists here` : null),
      done: (name) => {
        const folder = childOf(dir, name)!
        folder.make_directory_async(GLib.PRIORITY_DEFAULT, null, (_f, res) => {
          try {
            folder.make_directory_finish(res)
            setStatus(`Created "${name}"`)
            settle([], [folder.get_uri()])
            // Select it, once the folder has noticed it.
            if (tab().uri === uri) setTimeout(() => selectUris(new Set([folder.get_uri()])), 300)
          } catch (e) {
            setStatus(messageOf(e), true)
          }
        })
      },
    })
  }

  function startRename() {
    const info = selected()
    if (!info) return
    const current = info.get_display_name()
    const parent = fileOf(info).get_parent()
    askName({
      title: isDir(info) ? "Rename folder" : "Rename file",
      initial: current,
      stem: !isDir(info),
      problem: (name) => (name !== current && takenIn(parent, name) ? `"${name}" already exists here` : null),
      done: (name) => rename(info, name),
    })
  }

  function rename(info: Gio.FileInfo, name: string) {
    if (name === info.get_display_name()) return
    const { uri } = tab()
    fileOf(info).set_display_name_async(name, GLib.PRIORITY_DEFAULT, null, (file, res) => {
      try {
        const renamed = file!.set_display_name_finish(res)
        setStatus(`Renamed to "${name}"`)
        settle([file!.get_uri()], [renamed.get_uri()])
        if (tab().uri === uri) setTimeout(() => selectUris(new Set([renamed.get_uri()])), 300)
      } catch (e) {
        setStatus(messageOf(e), true)
      }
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
            </box>
          ) as Gtk.Widget,
        )
        const actions = (<box orientation={Gtk.Orientation.VERTICAL} spacing={2} class="preview-actions" />) as Gtk.Box
        actions.append(action("New folder", "folder-new-symbolic", newFolder, "Ctrl+Shift+N"))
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

      previewBox.append((<label class="preview-name" label={info.get_display_name()} xalign={0} wrap wrapMode={Pango.WrapMode.WORD_CHAR} lines={2} ellipsize={3} />) as Gtk.Widget)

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
      if (!dir && isArchive(info.get_display_name(), type))
        actions.append(action("Extract…", "package-x-generic-symbolic", startExtract))
      actions.append(action("Copy", "edit-copy-symbolic", () => copyFiles([info]), "Ctrl+C"))
      actions.append(action("Cut", "edit-cut-symbolic", () => copyFiles([info], true), "Ctrl+X"))
      actions.append(action("Copy path", "edit-copy-symbolic", () => copyPath([info]), "Ctrl+Shift+C"))
      actions.append(action("Rename", "document-edit-symbolic", () => startRename(), "F2"))
      actions.append(action("Move to trash", "user-trash-symbolic", () => trash([info]), "Del"))
      previewBox.append(actions)
    })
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
        <scrolledwindow class="hinted" vexpand hscrollbarPolicy={Gtk.PolicyType.NEVER}>
          <box class="list" orientation={Gtk.Orientation.VERTICAL} spacing={2} $={(self) => (placesBox = self)} />
        </scrolledwindow>
      </box>

      <box name={names[1]} class="pane" orientation={Gtk.Orientation.VERTICAL} hexpand>
        <box class="tab-bar" spacing={4}>
          <box spacing={4} $={(self) => (tabBar = self)} />
          <box hexpand />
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
          <button class="icon-btn" tooltipText="New folder (Ctrl+Shift+N)" onClicked={newFolder}>
            <image iconName="folder-new-symbolic" pixelSize={16} />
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
        <overlay vexpand>
          <scrolledwindow
            class="hinted"
            vexpand
            hscrollbarPolicy={Gtk.PolicyType.NEVER}
            $={(self) => (listScroller = self)}
          >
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
          <box
            $type="overlay"
            class="gone"
            orientation={Gtk.Orientation.VERTICAL}
            spacing={14}
            halign={Gtk.Align.CENTER}
            valign={Gtk.Align.CENTER}
            visible={false}
            $={(self) => (goneBox = self)}
          >
            <label class="gone-title" label="This location is inaccessible" />
            <button class="btn" halign={Gtk.Align.CENTER} $={(self) => (goneHome = self)} onClicked={() => navigate(homeUri())}>
              <box spacing={8}>
                <image iconName="user-home-symbolic" pixelSize={16} />
                <label label="Home" />
              </box>
            </button>
          </box>
        </overlay>
        <box class="pane-footer" spacing={8}>
          <label class="dim" hexpand xalign={0} ellipsize={3} $={(self) => (status = self)} />
          <box class="transfer" spacing={8} visible={false} $={(self) => (progressBox = self)}>
            <label class="small" xalign={1} ellipsize={3} $={(self) => (progressLabel = self)} />
            <Gtk.ProgressBar
              class="transfer-bar"
              widthRequest={140}
              valign={Gtk.Align.CENTER}
              pulseStep={0.08}
              $={(self) => (progressBar = self)}
            />
            <button class="icon-btn" tooltipText="Stop" valign={Gtk.Align.CENTER} onClicked={stopJobs}>
              <image iconName="process-stop-symbolic" pixelSize={14} />
            </button>
          </box>
          <box class="launchers" spacing={4} valign={Gtk.Align.CENTER} $={(self) => (launchers = self)}>
            <button class="footer-btn" tooltipText="Open a terminal in this folder" onClicked={() => openTerminal()}>
              <box spacing={6}>
                <image iconName="utilities-terminal-symbolic" pixelSize={14} />
                <label label="Terminal" />
              </box>
            </button>
            <button class="footer-btn" tooltipText="Open this folder in nvim" onClicked={() => openTerminal(["nvim", "."])}>
              <box spacing={6}>
                <image iconName="folder-symbolic" pixelSize={14} />
                <label label="nvim" />
              </box>
            </button>
            <button class="footer-btn" visible={false} $={(self) => (nvimFile = self)} onClicked={openSelectedInNvim}>
              <box spacing={6}>
                <image iconName="text-x-generic-symbolic" pixelSize={14} />
                <label label="nvim" />
              </box>
            </button>
          </box>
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

  // The page: the tiles, and the name dialog floating over them when asked.
  overlay = (
    <overlay>
      {root}
      <box
        $type="overlay"
        class="name-scrim"
        visible={false}
        $={(self) => {
          nameScrim = self
          cancelOutside(self, () => nameCard, closeName)
        }}
      >
        <box
          class="name-card"
          orientation={Gtk.Orientation.VERTICAL}
          spacing={10}
          halign={Gtk.Align.CENTER}
          valign={Gtk.Align.CENTER}
          hexpand
          vexpand
          widthRequest={440}
          $={(self) => (nameCard = self)}
        >
          <label class="name-title" xalign={0} $={(self) => (nameTitle = self)} />
          <entry
            $={(self) => (nameEntry = self)}
            onNotifyText={checkName}
            onActivate={confirmName}
          />
          <label class="error-text small" xalign={0} wrap visible={false} $={(self) => (nameError = self)} />
        </box>
      </box>
      <box
        $type="overlay"
        class="name-scrim"
        visible={false}
        $={(self) => {
          conflictScrim = self
          cancelOutside(self, () => conflictCard, closeConflict)
        }}
      >
        <box
          class="name-card"
          orientation={Gtk.Orientation.VERTICAL}
          spacing={8}
          halign={Gtk.Align.CENTER}
          valign={Gtk.Align.CENTER}
          hexpand
          vexpand
          widthRequest={520}
          $={(self) => (conflictCard = self)}
        >
          <label class="name-title" xalign={0} ellipsize={3} $={(self) => (conflictTitle = self)} />
          <label class="dim small" xalign={0} ellipsize={3} $={(self) => (conflictExisting = self)} />
          <label class="dim small" xalign={0} ellipsize={3} $={(self) => (conflictIncoming = self)} />
          <box class="conflict-actions" spacing={8}>
            <Gtk.CheckButton class="small" label="Apply to all" hexpand $={(self) => (conflictAll = self)} />
            <button class="btn" onClicked={() => conflictDone?.("skip")}>
              <label label="Skip" />
            </button>
            <button class="btn" onClicked={() => conflictDone?.("keep")}>
              <label label="Keep both" />
            </button>
            <button class="btn" $={(self) => (conflictReplace = self)} onClicked={() => conflictDone?.("replace")}>
              <label label="Replace" />
            </button>
            <button class="btn primary" $={(self) => (conflictMerge = self)} onClicked={() => conflictDone?.("merge")}>
              <label label="Merge" />
            </button>
          </box>
        </box>
      </box>
    </overlay>
  ) as Gtk.Overlay

  selection.connect("selection-changed", () => {
    paintLaunchers()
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
  // A click on empty space in the list (not on a row) clears the selection.
  const blankClick = new Gtk.GestureClick()
  blankClick.connect("pressed", (_g, _n, x, y) => {
    for (let w = listView.pick(x, y, Gtk.PickFlags.DEFAULT); w && w !== listView; w = w.get_parent())
      if (w.get_css_name() === "row") return
    selection.unselect_all()
    listView.grab_focus()
  })
  listView.add_controller(blankClick)
  selection.connect("items-changed", updateStatus)
  directory.connect("notify::loading", updateStatus)
  directory.connect("notify::error", () => {
    // A tab saved (or gone back to) on a folder that is no longer there.
    const err = directory.get_error()
    const missing =
      err && (err.matches(Gio.IOErrorEnum, Gio.IOErrorEnum.NOT_FOUND) || err.matches(Gio.IOErrorEnum, Gio.IOErrorEnum.NOT_MOUNTED))
    if (missing) showGone(tab().uri)
    else updateStatus()
  })

  renderPlaces()
  paintSort()
  load()

  const inText = () => {
    const focus = root.get_root()?.get_focus()
    return focus instanceof Gtk.Text || focus instanceof Gtk.Entry
  }

  return {
    page,
    widget: overlay,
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
      // The folder may have gone while the menu was hidden.
      checkFolder()
      startWatching()
      // Favourites' drives may have come or gone; free space, trash contents and the like changed.
      renderPlaces()
      renderPreview()
    },
    hide() {
      stopWatching()
      stopAnimation()
      closeName()
      closeConflict()
    },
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
      if (closeConflict()) return true
      if (closeName()) return true
      if (filterEntry.text) {
        filterEntry.text = ""
        listView.grab_focus()
        return true
      }
      return false
    },
    // go <path> | select <name> | also <name> | selection | copy | cut | paste | trash
    // | sort <key> | favorite | newtab | closetab | hidden | status | places | place <path> (as clicking a place)
    // | newfolder | rename | name <text> (into the open name dialog, then Enter)
    // | launchers | launch terminal|nvim|file | conflict [skip|keep|replace|merge [all] | cancel]
    // | pastepaths copy|cut <path>|<path>… | clickblank | monitored on|off | extract
    // | typename <text> | tab (completes the path) | nametext
    debug([op, ...rest]) {
      const arg = rest.join(" ")
      if (op === "go") goToTyped(arg)
      else if (op === "status") return `${tab().uri} | ${gone ? "GONE | " : ""}${status.label}`
      else if (op === "places") return JSON.stringify([...placeButtons.keys()])
      else if (op === "extract") {
        // As choosing Extract… on the selected archive: opens the name card.
        startExtract()
        return asking ? `${nameTitle.label}: ${nameEntry.text}` : status.label
      }
      else if (op === "monitored") {
        // monitored on|off: GTK's own following of the folder, off to test the fallback (lookAtFolder).
        directory.monitored = arg !== "off"
        return String(directory.monitored)
      }
      else if (op === "clickblank") {
        // A click near the bottom of the list, below the rows when there are few.
        const h = listView.get_height()
        blankClick.emit("pressed", 1, 20, h - 5)
        return JSON.stringify(selectedItems().map((i) => i.get_display_name()))
      }
      else if (op === "pastepaths") {
        // As pasting, without the system clipboard: pastepaths copy|cut <path>|<path>…
        const dir = Gio.File.new_for_uri(tab().uri).get_path()
        if (!dir) return "not a local folder"
        const uris = rest.slice(1).join(" ").split("|").map((p) => Gio.File.new_for_path(p).get_uri())
        void pasteFiles(uris, rest[0] === "cut", dir)
        return "pasting"
      }
      else if (op === "conflict") {
        // What the open conflict card says; or answers it: conflict skip|keep|replace|merge [all]
        if (!conflictDone) return "none"
        if (!rest[0]) return `${conflictTitle.label} | merge: ${conflictMerge.visible}`
        if (rest[0] === "cancel") return String(closeConflict())
        conflictAll.active = rest[1] === "all"
        conflictDone(rest[0] as Choice)
        return "answered"
      }
      else if (op === "launchers") return JSON.stringify({ shown: launchers.visible, nvimFile: nvimFile.visible })
      else if (op === "launch") {
        // As clicking a footer button: terminal | nvim | file
        if (arg === "terminal") openTerminal()
        else if (arg === "nvim") openTerminal(["nvim", "."])
        else if (arg === "file") openSelectedInNvim()
        return status.label
      }
      else if (op === "newfolder" || op === "rename") {
        if (op === "newfolder") newFolder()
        else startRename()
        return asking ? `${nameTitle.label}: ${nameEntry.text}` : status.label
      } else if (op === "typename") {
        // Puts text in the open name field without confirming: typename <text>
        nameEntry.text = arg
        nameEntry.set_position(-1)
        return `${nameEntry.text} | ${nameError.label}`
      } else if (op === "tab") {
        void completePath()
        return "completing"
      } else if (op === "nametext") {
        return nameEntry.text
      } else if (op === "name") {
        // Types a name into the open dialog and presses Enter.
        nameEntry.text = arg
        confirmName()
        return asking ? `still open: ${nameError.label}` : "confirmed"
      }
      else if (op === "place") openPlace(Gio.File.new_for_path(arg).get_uri())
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
      const isTab = keyval === Gdk.KEY_Tab || keyval === Gdk.KEY_ISO_Left_Tab
      // While naming, keys belong to the name field (Tab must not wander off behind
      // the card; in a path field it completes folder names).
      if (asking) {
        if (isTab && asking.base) void completePath()
        return isTab
      }
      // While a conflict is asked: Tab and the arrows move between its controls,
      // Enter / Space press the one focused, and nothing reaches the page behind.
      if (conflictDone) {
        const back = keyval === Gdk.KEY_ISO_Left_Tab || keyval === Gdk.KEY_Left || keyval === Gdk.KEY_Up
        if (isTab || back || keyval === Gdk.KEY_Right || keyval === Gdk.KEY_Down) {
          const dir = back ? Gtk.DirectionType.TAB_BACKWARD : Gtk.DirectionType.TAB_FORWARD
          // Round from the last control to the first (and back).
          if (!conflictCard.child_focus(dir)) {
            conflictCard.get_root()?.set_focus(null)
            conflictCard.child_focus(dir)
          }
          return true
        }
        return !(keyval === Gdk.KEY_Return || keyval === Gdk.KEY_KP_Enter || keyval === Gdk.KEY_space)
      }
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
          case Gdk.KEY_n:
            if (!shift) return false
            newFolder()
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
