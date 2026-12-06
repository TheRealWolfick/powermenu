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
import { quick } from "./quick"
import { bluetooth } from "./bluetooth"
import { mixer } from "./mixer"
import { sysmon } from "./sysmon"
import { capture } from "./capture"
import { updates } from "./updates"
import { timer } from "./timer"
import { scratchpad } from "./scratchpad"
import { weather } from "./weather"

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
  quick,
  bluetooth,
  mixer,
  sysmon,
  capture,
  updates,
  timer,
  scratchpad,
  weather,
]

const byId = new Map(PANES.map((p) => [p.id, p]))

export const paneDef = (id: string): PaneDef | undefined => byId.get(id)
