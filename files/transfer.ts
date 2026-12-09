// Copying, moving and deleting whole trees with GIO, so the bytes can be
// counted as they go (cp and mv say nothing until they are done) and the
// work can be cancelled part way.

import Gio from "gi://Gio?version=2.0"
import GLib from "gi://GLib?version=2.0"
import { execAsync } from "ags/process"

/** Running totals for one operation; `current` is the part of the file being copied now. */
export class Tally {
  bytes = 0
  current = 0
  constructor(readonly cancellable: Gio.Cancellable) {}
}

const NOFOLLOW = Gio.FileQueryInfoFlags.NOFOLLOW_SYMLINKS
const COPY_FLAGS = Gio.FileCopyFlags.NOFOLLOW_SYMLINKS | Gio.FileCopyFlags.ALL_METADATA
const PRIORITY = GLib.PRIORITY_DEFAULT
/** What a copied folder keeps of the original, besides its contents. */
const FOLDER_METADATA = "unix::mode,time::modified,time::modified-usec,time::access,time::access-usec"

/** Turns a GIO start/finish pair into a promise. */
export function call<T>(start: (done: (_: unknown, res: Gio.AsyncResult) => void) => void, finish: (res: Gio.AsyncResult) => T) {
  return new Promise<T>((resolve, reject) =>
    start((_, res) => {
      try {
        resolve(finish(res))
      } catch (e) {
        reject(e)
      }
    }),
  )
}

export const isCancelled = (e: unknown) => e instanceof GLib.Error && e.matches(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED)

function query(file: Gio.File, cancellable: Gio.Cancellable | null) {
  return call(
    (cb) => file.query_info_async("standard::type,standard::size", NOFOLLOW, PRIORITY, cancellable, cb),
    (res) => file.query_info_finish(res),
  )
}

/** The entries of a folder, asked for a hundred at a time. */
export async function children(dir: Gio.File, cancellable: Gio.Cancellable | null): Promise<Gio.FileInfo[]> {
  const attrs = "standard::name,standard::type,standard::size"
  const en = await call(
    (cb) => dir.enumerate_children_async(attrs, NOFOLLOW, PRIORITY, cancellable, cb),
    (res) => dir.enumerate_children_finish(res),
  )
  const all: Gio.FileInfo[] = []
  try {
    for (;;) {
      const batch = await call(
        (cb) => en.next_files_async(100, PRIORITY, cancellable, cb),
        (res) => en.next_files_finish(res),
      )
      if (batch.length === 0) break
      all.push(...batch)
    }
  } finally {
    en.close(null)
  }
  return all
}

/** Bytes of all the regular files under `file`, itself included. */
export async function measure(file: Gio.File, cancellable: Gio.Cancellable): Promise<number> {
  const info = await query(file, cancellable)
  return sizeOf(file, info, cancellable)
}

async function sizeOf(file: Gio.File, info: Gio.FileInfo, cancellable: Gio.Cancellable): Promise<number> {
  const type = info.get_file_type()
  if (type === Gio.FileType.REGULAR) return info.get_size()
  if (type !== Gio.FileType.DIRECTORY) return 0
  let total = 0
  for (const child of await children(file, cancellable))
    total += await sizeOf(file.get_child(child.get_name()), child, cancellable)
  return total
}

/** Copies `source` to `target` (which must not exist yet) with everything inside it. */
export async function copyTree(source: Gio.File, target: Gio.File, tally: Tally): Promise<void> {
  const { cancellable } = tally
  const info = await query(source, cancellable)
  const type = info.get_file_type()
  if (type === Gio.FileType.DIRECTORY) {
    await call(
      (cb) => target.make_directory_async(PRIORITY, cancellable, cb),
      (res) => target.make_directory_finish(res),
    )
    for (const child of await children(source, cancellable))
      await copyTree(source.get_child(child.get_name()), target.get_child(child.get_name()), tally)
    // Last, so that writing the contents does not change the folder's times again.
    // (Best effort, as cp -a: the folder itself is there either way.)
    try {
      target.set_attributes_from_info(source.query_info(FOLDER_METADATA, NOFOLLOW, null), NOFOLLOW, null)
    } catch {}
  } else if (type === Gio.FileType.REGULAR || type === Gio.FileType.SYMBOLIC_LINK) {
    await call(
      (cb) =>
        source.copy_async(target, COPY_FLAGS, PRIORITY, cancellable, (copied: number) => (tally.current = copied), cb),
      (res) => source.copy_finish(res),
    )
    tally.current = 0
    if (type === Gio.FileType.REGULAR) tally.bytes += info.get_size()
  } else {
    // Pipes, sockets, devices: GIO won't copy those, cp will.
    cancellable.set_error_if_cancelled()
    await execAsync(["cp", "-a", "--", source.get_path()!, target.get_path()!])
  }
}

/** Deletes `file` and, if it is a folder, everything inside it. */
export async function deleteTree(file: Gio.File, cancellable: Gio.Cancellable | null = null): Promise<void> {
  const info = await query(file, cancellable)
  if (info.get_file_type() === Gio.FileType.DIRECTORY)
    for (const child of await children(file, cancellable)) await deleteTree(file.get_child(child.get_name()), cancellable)
  await call(
    (cb) => file.delete_async(PRIORITY, cancellable, cb),
    (res) => file.delete_finish(res),
  )
}

/**
 * Renames `source` to `target` if both are on the same file system, which
 * is instant. False if they are not, and the move needs a copy instead.
 */
export async function renameTo(source: Gio.File, target: Gio.File): Promise<boolean> {
  try {
    await call(
      (cb) =>
        source.move_async(target, COPY_FLAGS | Gio.FileCopyFlags.NO_FALLBACK_FOR_MOVE, PRIORITY, null, () => {}, cb),
      (res) => source.move_finish(res),
    )
    return true
  } catch (e) {
    const crossDevice =
      e instanceof GLib.Error &&
      (e.matches(Gio.IOErrorEnum, Gio.IOErrorEnum.NOT_SUPPORTED) || e.matches(Gio.IOErrorEnum, Gio.IOErrorEnum.WOULD_RECURSE))
    if (crossDevice) return false
    throw e
  }
}

// ---- pasting where names are taken ----

/** What to do when a name is taken: put the new one in its place, merge two folders, leave it, or keep both. */
export type Choice = "replace" | "merge" | "skip" | "keep"
/** Asked when `target` exists already. null stops the whole operation. */
export type Resolve = (source: Gio.File, target: Gio.File) => Promise<Choice | null>
export type Placing = {
  cut: boolean
  tally: Tally
  resolve: Resolve
  /** Whether this item's bytes were counted for the progress bar (a move within one file system isn't). */
  counted: boolean
}

export const isFolder = (file: Gio.File) => file.query_file_type(NOFOLLOW, null) === Gio.FileType.DIRECTORY

/** Whether `a` and `b` are on the same file system, so that a move between them is a rename. */
export function sameFileSystem(a: Gio.File, b: Gio.File): boolean {
  try {
    const id = (f: Gio.File) => f.query_info("id::filesystem", NOFOLLOW, null).get_attribute_string("id::filesystem")
    return id(a) === id(b)
  } catch {
    return false
  }
}

/** `target`, or if that is taken a free name beside it: "name (copy).ext", "name (copy 2).ext", … */
export function freeSibling(target: Gio.File, folder: boolean): Gio.File {
  if (!target.query_exists(null)) return target
  const dir = target.get_parent()!
  const name = target.get_basename()!
  const dot = folder ? -1 : name.lastIndexOf(".")
  const stem = dot > 0 ? name.slice(0, dot) : name
  const ext = dot > 0 ? name.slice(dot) : ""
  for (let n = 1; ; n++) {
    const candidate = dir.get_child(`${stem} (copy${n > 1 ? " " + n : ""})${ext}`)
    if (!candidate.query_exists(null)) return candidate
  }
}

const stopped = () => GLib.Error.new_literal(Gio.io_error_quark(), Gio.IOErrorEnum.CANCELLED, "Stopped")

/** Moves or copies `source` to `target`, which must not exist; a cancelled copy leaves nothing behind. */
async function transfer(source: Gio.File, target: Gio.File, how: Placing) {
  if (how.cut && (await renameTo(source, target))) return
  try {
    await copyTree(source, target, how.tally)
  } catch (e) {
    if (isCancelled(e) && target.query_exists(null)) await deleteTree(target).catch(() => {})
    throw e
  }
  // The copy is whole; only now is the original let go.
  if (how.cut) await deleteTree(source)
}

/**
 * Puts `source` at `target`, asking (or following `choice`) if the name is
 * taken; inside merged folders each taken name is asked about in turn.
 * Returns where it ended up, or null if it was skipped.
 */
export async function place(source: Gio.File, target: Gio.File, how: Placing, choice?: Choice): Promise<Gio.File | null> {
  if (!target.query_exists(null)) {
    await transfer(source, target, how)
    return target
  }
  const folder = isFolder(source)
  choice ??= (await how.resolve(source, target)) ?? undefined
  if (!choice) throw stopped()
  switch (choice) {
    case "skip":
      // Its bytes won't be copied; count them done so the bar still ends full.
      if (how.counted) how.tally.bytes += await measure(source, how.tally.cancellable)
      return null
    case "keep": {
      const free = freeSibling(target, folder)
      await transfer(source, free, how)
      return free
    }
    case "merge":
      if (folder && isFolder(target)) {
        for (const child of await children(source, how.tally.cancellable))
          await place(source.get_child(child.get_name()), target.get_child(child.get_name()), how)
        // Emptied by the move, unless something inside was skipped; then it stays
        // (a plain delete, which refuses a folder that isn't empty).
        if (how.cut)
          await call(
            (cb) => source.delete_async(PRIORITY, null, cb),
            (res) => source.delete_finish(res),
          ).catch(() => {})
        return target
      }
    // Not two folders: nothing to merge, so the new one takes the place.
    // falls through
    case "replace": {
      if (source.equal(target) || source.has_prefix(target))
        throw new Error(`"${target.get_basename()}" can't be replaced by something inside it`)
      // The new one goes in under a hidden name first: if anything fails, the old one is still there.
      const temp = target.get_parent()!.get_child(`.${target.get_basename()}.wufufu-${GLib.uuid_string_random().slice(0, 8)}`)
      await transfer(source, temp, how)
      await deleteTree(target)
      await renameTo(temp, target)
      return target
    }
  }
}

/** The names in a folder, read off the main thread. */
export async function namesIn(dir: Gio.File, cancellable: Gio.Cancellable | null = null): Promise<Set<string>> {
  return new Set((await children(dir, cancellable)).map((info) => info.get_name()))
}

/** When a folder's list of entries last changed (its modification time), or null if it can't be asked. */
export async function stampOf(dir: Gio.File, cancellable: Gio.Cancellable | null = null): Promise<string | null> {
  try {
    const info = await call(
      (cb) => dir.query_info_async("time::modified,time::modified-usec", Gio.FileQueryInfoFlags.NONE, PRIORITY, cancellable, cb),
      (res) => dir.query_info_finish(res),
    )
    return `${info.get_attribute_uint64("time::modified")}.${info.get_attribute_uint32("time::modified-usec")}`
  } catch {
    return null
  }
}
