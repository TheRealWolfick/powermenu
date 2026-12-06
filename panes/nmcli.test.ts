import { expect, test } from "bun:test"
import { parseWifiList, splitTerse } from "./nmcli"

test("escaped colons stay inside the field", () => {
  expect(splitTerse("no:neighbour\\:5G:70:WPA2")).toEqual(["no", "neighbour:5G", "70", "WPA2"])
  expect(splitTerse("no:back\\\\slash:10:")).toEqual(["no", "back\\slash", "10", ""])
})

test("list keeps one entry per ssid, active first", () => {
  const aps = parseWifiList(
    ["no:home:40:WPA2", "yes:home:35:WPA2", "no:cafe\\:guest:80:", "no::90:WPA2", "no:open:20:--", ""].join("\n"),
  )
  expect(aps.map((a) => a.ssid)).toEqual(["home", "cafe:guest", "open"])
  expect(aps[0]).toEqual({ ssid: "home", signal: 35, secure: true, active: true })
  expect(aps[1].secure).toBe(false)
  expect(aps[2].secure).toBe(false)
})
