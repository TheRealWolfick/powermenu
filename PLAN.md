# wufufu powermenu redesign: implementation plan

Design canvas: https://claude.ai/artifact/7k7qzHuVgv41QNX97VieB7

## Decisions

- One layer-shell window instead of ~25. Backdrop, band, rail, power buttons all live in it.
- Band: full width inside the dark border (40px margins), 50% of screen height, vertically centred, 10px gaps.
- Panes: 88% opaque `#131019` over blur, 1px accent hairline, 38px header strip, one lamp shared by the whole band.
- The left rail is a list of pages. Home and Files are built in (movable, not removable); custom pages can be added, renamed, reordered, removed.
- Each widget page has its own split-tree tiling layout. The same pane type may appear on several pages.
- Configure mode (button bottom-left): shelf of pane types on top, drag to split, drag bars to resize, minimum-size warnings, opacity and gap sliders. Rail chrome and power buttons are not editable.
- The menu opens on the focused monitor, on the page last open (persisted across restarts).
- Files is a native GTK page that keeps its tabs and folders while hidden.
- New panes in the first pass: Clock, Battery, plus a mic row in Levels. Later: Bluetooth, System monitor, Audio mixer, Quick toggles, Screenshot & record, Scratchpad, Timer, Updates, Weather (last: needs network and location).

## Status

- All six phases are built (branch `redesign`).
- Verified by scripted requests and screenshots: rendering of every pane, page switching and persistence, type-to-search, and every configure-mode operation (add, move, swap, resize, minimum-size warnings, add / reorder / remove page, cancel, save).
- Verified against NetworkManager: joining a new Wi-Fi network passes authorisation (tested with a deliberately wrong password, which fails on the password, not on privileges).
- Not verified by hand, because the dev session has no way to synthesise input: real pointer drag-and-drop and resize drags, keyboard shortcuts, power actions, and the Files page's file operations (open, rename, trash).
- Differences from the plan as written:
  - Pages are reordered with up / down buttons on the shelf, not by dragging rail icons.
  - Column widths are shown on each pane's edit face rather than as labels above the band.
  - Clicking a shelf card adds the pane (splitting the largest one); this also serves as the fallback if drag-and-drop misbehaves on the layer surface.
  - New Wi-Fi networks are saved as private to the user (`private yes`): without a polkit agent in the session, system-wide profiles are refused. The password is still passed to `nmcli` as an argument.
  - Notifications show no time: mako's history does not record one.
  - Quick toggles has do-not-disturb and keep-awake; there is no night light because no tool for it is installed. Do-not-disturb needs the `[mode=do-not-disturb]` block added to mako's config.
  - "Screenshot & record" is screenshot only: no screen recorder is installed.
  - Updates reads `pacman -Qu` (official repos, as of the last list refresh); AUR packages are not counted.
  - Weather fetches nothing until `~/.config/wufufu/weather.json` names a location.
  - Bluetooth lists paired devices only; pairing new ones is not done from the menu.
  - Files: the preview is always visible (no Space toggle), and "open with" lists up to three other handlers instead of a chooser dialog.
  - Files: column headings sort by name, size, modified or created (click again to reverse; folders stay first). Favourites live in GTK's own bookmarks file (`~/.config/gtk-3.0/bookmarks`), so they are shared with other GTK file choosers.
  - Pane backgrounds: four surfaces (glass, frosted, matte, flat) chosen per page in Configure; a default in `layout.json` (`surface`), with Files defaulting to matte.
  - GTK font hinting is turned off for the app: with it on, the handwriting font loses the top stroke of capitals.
  - The lamp and named colours live in one display-wide stylesheet (`theme/theme.ts`); `shell/Rail.tsx` and `shell/keys.ts` were not split out of `shell/Shell.tsx`.
- Development: `WUFUFU_INSTANCE=wufufu-dev ags run .` runs a copy beside the real one (it shares `layout.json` and `state.json`); `bun test` runs the unit tests; `tsc --noEmit --skipLibCheck` typechecks (after `ags types -d . -u`). `ags request -i <instance> -- debug <op>` scripts input: see `Shell.debug`.

## Target structure

```
app.ts                    start, request handler (toggle/show/hide/page <id>/edit)
shell/Shell.tsx           the single window: backdrop, band, rail, corners, key handling
shell/Rail.tsx            page list
shell/PowerButtons.tsx    moved from widgets/
shell/keys.ts             global shortcuts
layout/tree.ts            split-tree types, rect computation, insert/remove/swap/resize (pure, testable)
layout/Deck.tsx           renders one page's tree into a Gtk.Fixed
layout/config.ts          load/save/validate layout.json and state.json
layout/defaults.ts        default pages (Home matches Screen 1 of the design)
edit/EditMode.tsx         shelf, drag and drop, resize bars, page popover, toolbar
panes/registry.ts         PaneDef type + the list of panes
panes/Pane.tsx            shared chrome: tile, header strip, empty state, focus ring
panes/<name>.tsx          one file per pane type
files/                    Files page (later phase)
theme/lamp.ts             shared glow (replaces widgets/glow.ts)
theme/accent.ts           accent colour (replaces widgets/walColor.ts)
```

Removed: `widgets/Panels.tsx`, `widgets/ItemStack.tsx`, and the per-item window logic in Clipboard and Notifications.

### Data shapes

```ts
type Node =
  | { type: "pane"; id: string; widget: string }            // widget = PaneDef.id
  | { type: "split"; dir: "row" | "col"; ratios: number[]; children: Node[] }

type Page = { id: string; name: string; icon: string; kind: "widgets" | "files"; builtin?: boolean; tree?: Node }

// ~/.config/wufufu/layout.json
type Layout = { version: 1; opacity: number; gap: number; pages: Page[] }

// ~/.local/state/wufufu/state.json
type State = { lastPage: string }

type PaneDef = {
  id: string; title: string; icon: string
  min: { w: number; h: number }
  create(ctx: PaneCtx): Gtk.Widget       // called once per instance
  onShow?(): void; onHide?(): void       // refresh / pause timers
}
```

Adding a pane type = one file in `panes/` plus one line in `registry.ts`. Unknown widget ids in a saved layout render as a placeholder pane instead of crashing.

## Phases

Each phase ends in something runnable. Commit per phase.

### 1. Shell

- Single window anchored to all edges, `keymode` EXCLUSIVE, namespace `wufufu-deck`.
- Backdrop dim + border shadow as CSS on the root; click on empty area closes.
- Band geometry from the monitor size (no hardcoded pixels): `x = 40`, `w = monitorW - 80`, `h = monitorH / 2`, centred.
- Show on the focused monitor: set `gdkmonitor` from Hyprland's focused monitor before each show.
- Rail (static Home page for now), power buttons bottom-right, key legend bottom-left.
- Keys: Esc (clear query, then close), Tab / Shift+Tab pane focus, Ctrl+Tab / Ctrl+Shift+Tab pages, Ctrl+1..9, Alt+1..9 panes, typing anywhere goes to search when a search pane is on the page.
- Hyprland: replace the two `wufufu-*` layer rules (in both `hyprland.lua` and `hyprland.conf`) with one for `wufufu-deck`: blur on, ignore-alpha so only panes blur, fade animation. Check the exact rule name for the installed Hyprland version.
- Power fixes: hide the menu before lock/suspend/logout; one cancellable confirm timer; armed button shows its question; another key disarms.

Check: toggle opens an empty band on whichever monitor has focus; Esc always closes; blur appears only behind the rail.

### 2. Tiling and config

- `layout/tree.ts`: `computeRects(tree, w, h, gap)`, `insert(tree, targetId, edge, node)`, `remove`, `swap`, `setRatio`, with ratio renormalisation and collapse of single-child splits. Unit-test this file; it is the part most likely to hide bugs.
- `Deck.tsx`: place each pane in a `Gtk.Fixed` at its computed rect; re-run on size or tree change.
- `config.ts`: load, validate, fall back to defaults on any error (keep the bad file as `layout.json.bak`); debounced save.
- Pages: rail renders `layout.pages`; one `Gtk.Stack` child per page, built lazily, kept alive; `lastPage` restored on start and saved on switch.
- `Pane.tsx` chrome and `lamp.ts`: one focal point in band coordinates; each pane gets its gradient offset by its own rect. Opacity and gap come from config as CSS variables.
- `accent.ts`: read `pywal.json` if present, else `colors.json` (`color4`); watch both. Fixes the accent being stuck on fallback gold.
- `frost.png` path resolved relative to the app, not hardcoded.

Check: default Home page matches the design; hand-editing `layout.json` changes the layout; reopening lands on the last page.

### 3. Port the panes

| Pane | Min size | Changes while porting |
|---|---|---|
| App search | 400×420 | Enter launches selection, Up/Down move it, query cleared on open, result count |
| Clipboard | 300×320 | one scrolling list, no cap of 8, clear button, image rows |
| Notifications | 300×240 | scrolling list, time, body line, dismiss, clear all |
| Wi-Fi | 320×300 | parse `nmcli -t` with escaped `:`; connecting / failed states; password via stdin, not argv; on/off toggle; rescan |
| Now playing | 360×240 | player switcher, artist, elapsed/total, wave uses accent |
| Levels | 280×160 | percentages, mute toggles, mic row, brightness re-read on show and throttled while dragging |
| Wallpaper & scripts | 240×160 | grid of actions from a list, accent swatch |
| Calendar | 320×420 | resets to today on open; events slot stays a placeholder |
| Clock | 240×140 | new |
| Battery | 240×140 | new (AstalBattery; hides gracefully on desktops) |

All panes: `onShow` refresh instead of rebuild, an explicit empty state, and no pane assumes a fixed size.

Check: every row in the table works by mouse and by keyboard on the default layout.

### 4. Configure mode

- Enter from the bottom-left button or `ags request edit`; panes swap their content for the edit face (title, current size, min size, grip, remove).
- Shelf: horizontally scrolling row generated from the registry.
- Drag source on shelf cards and pane grips; drop target on panes with five zones (four edges split, centre swaps); live highlight of the zone.
- Resize bars in every gap; dragging calls `setRatio`; column widths shown in px above the band.
- Below-minimum panes turn amber with a warning; toolbar shows the count. Resizing is not blocked.
- Pages: + adds an empty page, drag to reorder, popover to rename / pick icon / remove (custom pages only; panes of a removed page are simply dropped).
- Done saves, Cancel restores the snapshot taken on entry, Reset loads defaults for the current page.
- Opacity and gap sliders apply live.

Check: build the "two boxes above a wide pane" layout from the design by drag alone; cancel restores; a page added, reordered and removed survives a restart correctly.

### 5. More panes

In this order unless priorities change: Quick toggles, Bluetooth, Audio mixer, System monitor, Screenshot & record, Updates, Timer, Scratchpad, Weather.

### 6. Files page

- Places sidebar, tab strip, toolbar with breadcrumb and filter, list (`Gtk.ColumnView` over `Gtk.DirectoryList`), preview pane, actions (open, open with, copy path, trash, rename).
- State (tabs, paths, selection) lives for the life of the process; open tabs are also saved to `state.json`.
- Keys: Ctrl+T/W, Alt+Left/Right/Up, Ctrl+L, Space, F2, Del.

## Risks

- **Blur with one surface**: depends on the ignore-alpha layer rule behaving with 88% panes and 0% gaps. Verify in phase 1 before building on it; fallback is no blur at all, which at 88% opacity costs little.
- **Exclusive keyboard**: with EXCLUSIVE keymode nothing else gets keys while the menu is open. That is intended, but the Super-release toggle bind must still close it.
- **Drag and drop inside a layer surface**: GTK4 DnD on layer-shell works but is less travelled. If it misbehaves, fall back to click-to-pick, click-to-place.
