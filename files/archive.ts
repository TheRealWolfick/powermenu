// Extracting archives with bsdtar (libarchive: always there on Arch, as
// pacman needs it). It reads zip, tar in all its compressions, 7z and more,
// and by default refuses entries that would land outside the folder given
// (absolute paths, "..").

import Gio from "gi://Gio?version=2.0"
import GLib from "gi://GLib?version=2.0"
import { call } from "./transfer"

/** Endings that make a file an archive, longest first so ".tar.gz" wins over ".gz". */
const ENDINGS = [".tar.gz", ".tar.bz2", ".tar.xz", ".tar.zst", ".tgz", ".tbz2", ".txz", ".tar", ".zip", ".7z"]
const TYPES = new Set([
  "application/zip",
  "application/x-tar",
  "application/x-compressed-tar",
  "application/x-bzip-compressed-tar",
  "application/x-bzip2-compressed-tar",
  "application/x-xz-compressed-tar",
  "application/x-zstd-compressed-tar",
  "application/x-7z-compressed",
])

const ending = (name: string) => ENDINGS.find((e) => name.toLowerCase().endsWith(e))

export function isArchive(name: string, contentType: string | null): boolean {
  return TYPES.has(contentType ?? "") || !!ending(name)
}

/** The name without its archive ending: "photos.tar.gz" → "photos". */
export function archiveStem(name: string): string {
  const e = ending(name)
  const stem = e ? name.slice(0, -e.length) : name.replace(/\.[^.]+$/, "")
  return stem || name
}

function spawn(argv: string[], flags: Gio.SubprocessFlags) {
  return Gio.Subprocess.new(argv, flags)
}

/** How many entries the archive holds. */
export async function countEntries(archive: string, cancellable: Gio.Cancellable): Promise<number> {
  const proc = spawn(["bsdtar", "-tf", archive], Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_PIPE)
  const [out, err] = await call(
    (cb) => proc.communicate_utf8_async(null, cancellable, cb),
    (res) => proc.communicate_utf8_finish(res).slice(1) as [string | null, string | null],
  )
  if (!proc.get_successful()) throw new Error(lastLine(err) || "Can't read the archive")
  return (out ?? "").split("\n").filter(Boolean).length
}

/** Extracts `archive` into the folder `into` (which exists), calling `onEntry` as each entry comes out. */
export async function extract(archive: string, into: string, cancellable: Gio.Cancellable, onEntry: () => void) {
  const proc = spawn(["bsdtar", "-xvf", archive, "-C", into], Gio.SubprocessFlags.STDERR_PIPE)
  const stop = cancellable.connect(() => proc.force_exit())
  // -v lists each entry on stderr as "x name"; anything else there is a complaint.
  const lines = new Gio.DataInputStream({ baseStream: proc.get_stderr_pipe()!, closeBaseStream: true })
  const complaints: string[] = []
  try {
    for (;;) {
      const [line] = await call(
        (cb) => lines.read_line_async(GLib.PRIORITY_DEFAULT, null, cb),
        (res) => lines.read_line_finish_utf8(res),
      )
      if (line === null) break
      if (line.startsWith("x ")) onEntry()
      else if (line.trim()) complaints.push(line.trim())
    }
    await call(
      (cb) => proc.wait_async(null, cb),
      (res) => proc.wait_finish(res),
    )
  } finally {
    cancellable.disconnect(stop)
  }
  cancellable.set_error_if_cancelled()
  if (!proc.get_successful()) throw new Error(complaints.at(-1)?.replace(/^bsdtar: /, "") || "Extracting failed")
}

const lastLine = (text: string | null) =>
  (text ?? "")
    .trim()
    .split("\n")
    .at(-1)
    ?.replace(/^bsdtar: /, "") ?? ""
