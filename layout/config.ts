import Gio from "gi://Gio?version=2.0"
import GLib from "gi://GLib?version=2.0"
import { normalize, type Node } from "./tree"
import { defaultHomeTree, defaultLayout } from "./defaults"
import { defaultTexture, SURFACES, TEXTURES, type Surface, type Texture } from "../theme/theme"

export type Page = {
  id: string
  name: string
  icon: string
  kind: "widgets" | "files"
  /** Built-in pages can be moved but not removed. */
  builtin?: boolean
  tree?: Node
}

export type Layout = {
  version: 1
  opacity: number
  gap: number
  /** Pane background, the same on every page (see theme.ts). */
  surface: Surface
  /** Grain laid over that background, also the same on every page. */
  texture: Texture
  pages: Page[]
}

const surfaceOf = (v: unknown): Surface | undefined => (SURFACES.includes(v as Surface) ? (v as Surface) : undefined)

const textureOf = (v: unknown): Texture | undefined => (TEXTURES.includes(v as Texture) ? (v as Texture) : undefined)
export type State = {
  lastPage?: string
  /** Open tabs of the Files page, as URIs, and which one is in front. */
  files?: { tabs: string[]; active: number; sort?: { key: string; descending: boolean } }
}

const CONFIG_DIR = GLib.build_filenamev([GLib.get_user_config_dir(), "wufufu"])
const STATE_DIR = GLib.build_filenamev([GLib.get_user_state_dir(), "wufufu"])
export const LAYOUT_PATH = GLib.build_filenamev([CONFIG_DIR, "layout.json"])
const STATE_PATH = GLib.build_filenamev([STATE_DIR, "state.json"])

function read(path: string): unknown {
  const [ok, bytes] = Gio.File.new_for_path(path).load_contents(null)
  if (!ok) throw new Error(`could not read ${path}`)
  return JSON.parse(new TextDecoder().decode(bytes))
}

function write(dir: string, path: string, data: unknown) {
  GLib.mkdir_with_parents(dir, 0o755)
  Gio.File.new_for_path(path).replace_contents(
    new TextEncoder().encode(JSON.stringify(data, null, 2) + "\n"),
    null,
    false,
    Gio.FileCreateFlags.REPLACE_DESTINATION,
    null,
  )
}

const num = (v: unknown, fallback: number, min: number, max: number) =>
  typeof v === "number" && Number.isFinite(v) ? Math.min(max, Math.max(min, v)) : fallback

/** Coerces whatever was on disk into a usable layout; throws if it has no pages at all. */
function validate(raw: unknown): Layout {
  const d = defaultLayout()
  if (!raw || typeof raw !== "object") throw new Error("layout is not an object")
  const r = raw as Record<string, unknown>
  if (!Array.isArray(r.pages)) throw new Error("layout has no pages")
  const ids = new Set<string>()
  const pages: Page[] = []
  for (const p of r.pages as Record<string, unknown>[]) {
    if (!p || typeof p !== "object" || typeof p.id !== "string" || !p.id || ids.has(p.id)) continue
    ids.add(p.id)
    const kind = p.kind === "files" ? "files" : "widgets"
    pages.push({
      id: p.id,
      name: typeof p.name === "string" && p.name ? p.name : p.id,
      icon: typeof p.icon === "string" && p.icon ? p.icon : "view-grid-symbolic",
      kind,
      builtin: p.builtin === true || undefined,
      tree: kind === "widgets" ? (normalize(p.tree) ?? undefined) : undefined,
    })
  }
  // Built-in pages always exist, even if a hand edit dropped them.
  for (const b of d.pages) if (!ids.has(b.id)) pages.push(b)
  // Backgrounds used to be chosen per page. A layout saved that way keeps
  // the look of its first page, which is the one the menu opens on.
  const first = (r.pages as Record<string, unknown>[]).find((p) => p && typeof p === "object")
  const surface = surfaceOf(r.texture === undefined ? first?.surface : undefined) ?? surfaceOf(r.surface) ?? d.surface
  return {
    version: 1,
    opacity: num(r.opacity, d.opacity, 0.5, 1),
    gap: num(r.gap, d.gap, 0, 24),
    surface,
    texture: textureOf(r.texture) ?? textureOf(first?.texture) ?? defaultTexture(surface),
    pages,
  }
}

/**
 * Reads the layout, writing the defaults on first run so there is a file
 * to edit. A file that can't be used is kept as layout.json.bak and
 * replaced by the defaults rather than taking the menu down with it.
 */
export function loadLayout(): Layout {
  if (!GLib.file_test(LAYOUT_PATH, GLib.FileTest.EXISTS)) {
    const layout = defaultLayout()
    try {
      write(CONFIG_DIR, LAYOUT_PATH, layout)
    } catch (e) {
      console.error(e)
    }
    return layout
  }
  try {
    return validate(read(LAYOUT_PATH))
  } catch (e) {
    console.error(`wufufu: ${LAYOUT_PATH} is unusable (${e}); kept as layout.json.bak, using defaults`)
    try {
      Gio.File.new_for_path(LAYOUT_PATH).copy(
        Gio.File.new_for_path(LAYOUT_PATH + ".bak"),
        Gio.FileCopyFlags.OVERWRITE,
        null,
        null,
      )
    } catch (err) {
      console.error(err)
    }
    return defaultLayout()
  }
}

export function saveLayout(layout: Layout) {
  try {
    write(CONFIG_DIR, LAYOUT_PATH, layout)
  } catch (e) {
    console.error(e)
  }
}

let state: State | null = null

/** What the menu remembers between runs (not configuration): last page, open tabs. */
export function getState(): State {
  if (state) return state
  try {
    const raw = read(STATE_PATH) as State
    state = raw && typeof raw === "object" ? raw : {}
  } catch {
    state = {}
  }
  return state
}

/** Merges `patch` into the remembered state and writes it out. */
export function updateState(patch: Partial<State>) {
  state = { ...getState(), ...patch }
  try {
    write(STATE_DIR, STATE_PATH, state)
  } catch (e) {
    console.error(e)
  }
}

export { defaultHomeTree }
