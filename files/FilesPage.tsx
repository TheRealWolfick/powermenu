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
  const selection = new Gtk.SingleSelection({
    model: new Gtk.SortListModel({ model: new Gtk.FilterListModel({ model: directory, filter }), sorter }),
    autoselect: false,
    canUnselect: true,
  })
  const selected = () => selection.get_selected_item() as Gio.FileInfo | null

  // ---- widgets, assigned as the tree below is built ----
  let root: Gtk.Box
  let placesBox: Gtk.Box
  let tabBar: Gtk.Box
  let pathEntry: Gtk.Entry
  let filterEntry: Gtk.Entry
  let listView: Gtk.ListView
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
    setStatus(
      `${shown} ${shown === 1 ? "item" : "items"}` +
        (hidden > 0 ? ` · ${hidden} ${filterText ? "filtered out or hidden" : "hidden"}` : ""),
    )
  }

  // ---- navigation ----

  /** Points the list at the active tab's folder and refreshes everything around it. */
  function load() {
    const { uri } = tab()
    if (filterEntry.text) filterEntry.text = ""
    directory.set_file(Gio.File.new_for_uri(uri))
    selection.set_selected(Gtk.INVALID_LIST_POSITION)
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

  function copyPath(info: Gio.FileInfo) {
    const file = fileOf(info)
    execAsync(["wl-copy", "--", file.get_path() ?? file.get_uri()])
      .then(() => setStatus("Path copied"))
      .catch((e: Error) => setStatus(e.message, true))
  }

  function trash(info: Gio.FileInfo) {
    const name = info.get_display_name()
    fileOf(info).trash_async(GLib.PRIORITY_DEFAULT, null, (file, res) => {
      try {
        file!.trash_finish(res)
        setStatus(`Moved "${name}" to the trash`)
      } catch (e) {
        setStatus(String((e as Error).message ?? e), true)
      }
    })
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
    const info = selected()
    let child: Gtk.Widget | null
    while ((child = previewBox.get_first_child())) previewBox.remove(child)

    detached(() => {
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
      actions.append(action("Copy path", "edit-copy-symbolic", () => copyPath(info), "Ctrl+Shift+C"))
      actions.append(action("Rename", "document-edit-symbolic", () => startRename(), "F2"))
      actions.append(action("Move to trash", "user-trash-symbolic", () => trash(info), "Del"))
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
    source.connect("prepare", () => {
      const info = item.get_item() as Gio.FileInfo | null
      // Only real files: other programs can't read trash: or remote URIs.
      if (!info || !fileOf(info).get_path()) return null
      const file = fileOf(info)
      const bytes = (text: string) => new GLib.Bytes(new TextEncoder().encode(text))
      return Gdk.ContentProvider.new_union([
        Gdk.ContentProvider.new_for_bytes("text/uri-list", bytes(file.get_uri() + "\r\n")),
        Gdk.ContentProvider.new_for_bytes("text/plain;charset=utf-8", bytes(file.get_path()!)),
      ])
    })
    source.connect("drag-begin", (_s, drag) => {
      cancelled = false
      const info = item.get_item() as Gio.FileInfo
      selection.set_selected(item.get_position())
      const chip = detached(
        () =>
          (
            <box class="drag-chip" spacing={8}>
              <image gicon={info.get_symbolic_icon() ?? Gio.ThemedIcon.new("text-x-generic-symbolic")} pixelSize={18} />
              <label label={info.get_display_name()} ellipsize={Pango.EllipsizeMode.MIDDLE} maxWidthChars={32} />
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

  selection.connect("notify::selected-item", () => {
    renameEntry = null
    renderPreview()
  })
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
    // go <path> | select <name> | sort <key> | favorite | newtab | closetab | hidden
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
      } else if (op === "select") {
        for (let i = 0; i < selection.get_n_items(); i++) {
          if ((selection.get_item(i) as Gio.FileInfo).get_display_name() === arg) {
            selection.set_selected(i)
            return "selected"
          }
        }
        return "not found"
      } else return "unknown files op"
      return `${tabs.length} tabs, active ${active}: ${displayPath(tab().uri)}, ${selection.get_n_items()} items`
    },
    key(keyval, mods) {
      const ctrl = (mods & Gdk.ModifierType.CONTROL_MASK) !== 0
      const alt = (mods & Gdk.ModifierType.ALT_MASK) !== 0
      const shift = (mods & Gdk.ModifierType.SHIFT_MASK) !== 0
      const info = selected()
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
            if (shift && info) {
              copyPath(info)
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
      else if (keyval === Gdk.KEY_Delete && info) trash(info)
      else return false
      return true
    },
  }
}
