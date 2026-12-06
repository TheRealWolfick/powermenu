import type { PaneDef } from "./types"
import { battery } from "./battery"
import { calendar } from "./calendar"
import { clipboard } from "./clipboard"
import { clock } from "./clock"
import { levels } from "./levels"
import { media } from "./media"
import { notifications } from "./notifications"
import { scripts } from "./scripts"
import { search } from "./search"
import { wifi } from "./wifi"

/** Every pane type the menu knows. To add one: write the file, add it here. */
export const PANES: PaneDef[] = [
  media,
  levels,
  scripts,
  search,
  clipboard,
  notifications,
  wifi,
  clock,
  battery,
  calendar,
]

const byId = new Map(PANES.map((p) => [p.id, p]))

export const paneDef = (id: string): PaneDef | undefined => byId.get(id)
