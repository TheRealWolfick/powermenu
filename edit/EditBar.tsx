import { Gtk, Gdk } from "ags/gtk4"
import GObject from "gi://GObject?version=2.0"
import { Key } from "../panes/Pane"
import { PANES } from "../panes/registry"
import { SURFACES, TEXTURES, type Surface, type Texture } from "../theme/theme"

/** Icons offered for pages. */
export const PAGE_ICONS = [
  "view-grid-symbolic",
  "folder-symbolic",
  "applications-system-symbolic",
  "audio-x-generic-symbolic",
  "network-workgroup-symbolic",
  "applications-games-symbolic",
  "user-home-symbolic",
  "starred-symbolic",
]

export type ShelfHooks = {
  addWidget(widget: string): void
  /** A pane dragged back onto the shelf. */
  removePane(id: string): void
  renamePage(name: string): void
  setIcon(icon: string): void
  movePage(delta: number): void
  removePage(): void
  /** Takes the keyboard back after a drag (see PaneCtx.regrab). */
  regrab(): void
}

export type ShelfState = {
  name: string
  icon: string
  removable: boolean
  editable: boolean
  /** Widget ids on the current page. */
  placed: string[]
}

/**
 * The strip across the top of the screen in configure mode: controls for
 * the selected page, then one card per pane type in the registry. Cards
 * can be dragged onto the deck or simply clicked.
 */
export function createShelf(hooks: ShelfHooks) {
  let name: Gtk.Entry
  let remove: Gtk.Button
  let hint: Gtk.Label
  let cardsBox: Gtk.Box
  // True while the entry is being filled in from state, so that doesn't
  // read as the user renaming the page.
  let syncing = false
  const iconButtons = new Map<string, Gtk.Button>()
  const cards = new Map<string, { button: Gtk.Button; status: Gtk.Label }>()

  const widget = (
    <box name="shelf" class="pane shelf" orientation={Gtk.Orientation.VERTICAL} visible={false}>
      <box class="pane-header" spacing={10}>
        <label label="page" />
        <entry
          class="page-name"
          widthChars={14}
          maxLength={24}
          $={(self) => (name = self)}
          onNotifyText={({ text }) => {
            if (!syncing && text.trim()) hooks.renamePage(text.trim())
          }}
        />
        {PAGE_ICONS.map((icon) => (
          <button
            class="icon-btn"
            tooltipText="Use this icon"
            $={(self) => iconButtons.set(icon, self)}
            onClicked={() => hooks.setIcon(icon)}
          >
            <image iconName={icon} pixelSize={16} />
          </button>
        ))}
        <button class="icon-btn" tooltipText="Move page up" onClicked={() => hooks.movePage(-1)}>
          <image iconName="go-up-symbolic" pixelSize={16} />
        </button>
        <button class="icon-btn" tooltipText="Move page down" onClicked={() => hooks.movePage(1)}>
          <image iconName="go-down-symbolic" pixelSize={16} />
        </button>
        <button class="text-btn danger" label="remove page" $={(self) => (remove = self)} onClicked={hooks.removePage} />
        <label class="dim" hexpand xalign={1} ellipsize={3} $={(self) => (hint = self)} />
      </box>
      <scrolledwindow vexpand vscrollbarPolicy={Gtk.PolicyType.NEVER}>
        <box class="cards" spacing={10} $={(self) => (cardsBox = self)}>
          {PANES.map((def) => {
            let status!: Gtk.Label
            return (
              <button
                class="card"
                tooltipText={`Add ${def.title}`}
                onClicked={() => hooks.addWidget(def.id)}
                $={(self) => {
                  const source = new Gtk.DragSource({ actions: Gdk.DragAction.COPY })
                  source.connect("prepare", () => Gdk.ContentProvider.new_for_value(`new:${def.id}`))
                  source.connect("drag-end", () => hooks.regrab())
                  source.connect("drag-cancel", () => {
                    hooks.regrab()
                    return false
                  })
                  self.add_controller(source)
                  // Deferred: the status label is created after this runs.
                  setTimeout(() => cards.set(def.id, { button: self, status }), 0)
                }}
              >
                <box orientation={Gtk.Orientation.VERTICAL} spacing={4} valign={Gtk.Align.CENTER}>
                  <image iconName={def.icon} pixelSize={22} />
                  <label class="card-title" label={def.title} ellipsize={3} />
                  <label class="dim small" label={`min ${def.min.w} × ${def.min.h}`} />
                  <label class="card-status" $={(self) => (status = self)} />
                </box>
              </button>
            )
          })}
        </box>
      </scrolledwindow>
    </box>
  ) as Gtk.Box

  // Dropping a pane on the shelf takes it off the page.
  const target = Gtk.DropTarget.new(GObject.TYPE_STRING, Gdk.DragAction.COPY)
  target.connect("drop", (_t, value: unknown) => {
    const payload = String(value)
    if (!payload.startsWith("pane:")) return false
    setTimeout(() => hooks.removePane(payload.slice(5)), 0)
    return true
  })
  widget.add_controller(target)

  return {
    widget,
    update(state: ShelfState) {
      syncing = true
      if (name.text !== state.name && !name.has_focus) name.text = state.name
      syncing = false
      remove.visible = state.removable
      cardsBox.sensitive = state.editable
      hint.label = state.editable
        ? "drag a card onto the deck or click it · drag a pane back here to remove it"
        : "this page has no panes to arrange"
      for (const [icon, button] of iconButtons) {
        if (icon === state.icon) button.add_css_class("selected")
        else button.remove_css_class("selected")
      }
      for (const [id, card] of cards) {
        const count = state.placed.filter((w) => w === id).length
        card.status.label = count === 0 ? "+ add" : count === 1 ? "on page · add another" : `${count} on page · add another`
        if (count) card.button.add_css_class("placed")
        else card.button.remove_css_class("placed")
      }
    },
  }
}

export type ToolbarHooks = {
  done(): void
  cancel(): void
  reset(): void
  setOpacity(value: number): void
  setGap(value: number): void
  /** Background for the page being edited. */
  setSurface(surface: Surface): void
  /** Grain for the page being edited. */
  setTexture(texture: Texture): void
  /** Use the current page's background and texture on every page. */
  surfaceForAll(): void
}

/** Bottom-left controls in configure mode. */
export function createToolbar(hooks: ToolbarHooks) {
  let opacity: Gtk.Scale
  let opacityLabel: Gtk.Label
  let gap: Gtk.Scale
  let gapLabel: Gtk.Label
  let warning: Gtk.Label
  let done: Gtk.Button
  const surfaceButtons = new Map<Surface, Gtk.Button>()
  const textureButtons = new Map<Texture, Gtk.Button>()

  const widget = (
    <box class="toolbar" orientation={Gtk.Orientation.VERTICAL} spacing={10} visible={false}>
      {/* Appearance of the page being edited, above the main controls. */}
      <box spacing={10}>
        <box class="btn" spacing={10}>
          <label label="background" />
          {SURFACES.map((surface) => (
            <button
              class="text-btn"
              label={surface}
              tooltipText={`Use the ${surface} background on this page`}
              $={(self) => surfaceButtons.set(surface, self)}
              onClicked={() => hooks.setSurface(surface)}
            />
          ))}
          <button class="text-btn" label="→ all pages" tooltipText="Use this page's background and texture on every page" onClicked={hooks.surfaceForAll} />
        </box>
        <box class="btn" spacing={10}>
          <label label="texture" />
          {TEXTURES.map((texture) => (
            <button
              class="text-btn"
              label={texture}
              tooltipText={`Use the ${texture} texture on this page`}
              $={(self) => textureButtons.set(texture, self)}
              onClicked={() => hooks.setTexture(texture)}
            />
          ))}
        </box>
      </box>
      <box spacing={10}>
        <button class="btn primary" $={(self) => (done = self)} onClicked={hooks.done}>
          <box spacing={8}>
            <image iconName="object-select-symbolic" pixelSize={16} />
            <label label="Done" />
          </box>
        </button>
        <button class="btn" onClicked={hooks.cancel}>
          <box spacing={8}>
            <label label="Cancel" />
            <Key label="Esc" />
          </box>
        </button>
        <button class="btn" label="Reset page" tooltipText="Put this page back to its default layout" onClicked={hooks.reset} />
        <box class="btn" spacing={10}>
          <label label="pane opacity" />
          <slider
            class="level"
            widthRequest={150}
            min={0.5}
            max={1}
            $={(self) => (opacity = self)}
            onChangeValue={(_s, _t, v) => {
              const value = Math.min(1, Math.max(0.5, v))
              opacityLabel.label = `${Math.round(value * 100)}%`
              hooks.setOpacity(value)
            }}
          />
          <label class="dim small value" xalign={1} $={(self) => (opacityLabel = self)} />
        </box>
        <box class="btn" spacing={10}>
          <label label="gaps" />
          <slider
            class="level"
            widthRequest={100}
            min={0}
            max={24}
            $={(self) => (gap = self)}
            onChangeValue={(_s, _t, v) => {
              const value = Math.round(Math.min(24, Math.max(0, v)))
              gapLabel.label = `${value} px`
              hooks.setGap(value)
            }}
          />
          <label class="dim small value" xalign={1} $={(self) => (gapLabel = self)} />
        </box>
        <label class="warning" $={(self) => (warning = self)} />
      </box>
    </box>
  ) as Gtk.Box

  return {
    widget,
    /** Loads the sliders from the layout when configure mode opens. */
    load(opacityValue: number, gapValue: number) {
      opacity.set_value(opacityValue)
      opacityLabel.label = `${Math.round(opacityValue * 100)}%`
      gap.set_value(gapValue)
      gapLabel.label = `${gapValue} px`
    },
    setSurface(current: Surface, currentTexture: Texture) {
      for (const [surface, button] of surfaceButtons) {
        if (surface === current) button.add_css_class("active")
        else button.remove_css_class("active")
      }
      for (const [texture, button] of textureButtons) {
        if (texture === currentTexture) button.add_css_class("active")
        else button.remove_css_class("active")
      }
    },
    /** Puts keyboard focus on Done. */
    focus: () => void done.grab_focus(),
    setWarnings(count: number) {
      warning.label = count === 0 ? "" : count === 1 ? "1 pane below its recommended size" : `${count} panes below their recommended size`
    },
  }
}
