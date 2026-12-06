import type Gtk from "gi://Gtk?version=4.0"

/** What the shell hands every pane. */
export type PaneCtx = {
  /** Closes the whole menu (after launching an app, copying an item, …). */
  close(): void
  /**
   * Re-asserts the menu's hold on the keyboard. A Wayland drag-and-drop
   * takes keyboard focus away from the surface that started it, and it is
   * not reliably handed back to a layer surface afterwards — which would
   * leave Esc and every other shortcut dead until the menu is reopened.
   */
  regrab(): void
  /**
   * Lets a drag leave the menu. The menu covers the whole screen, so a
   * drag that starts in it could otherwise only ever be dropped on it:
   * `begin` makes the menu invisible and transparent to the pointer, so
   * the windows underneath show and take the drop. `end` closes the menu
   * if the drop landed somewhere, and brings it back if it did not.
   */
  dragOut: { begin(): void; end(dropped: boolean): void }
}

/** One live pane on a page. A pane type may be instantiated several times. */
export type PaneInstance = {
  body: Gtk.Widget
  /** Extra widgets for the right side of the header strip. */
  header?: Gtk.Widget[]
  /** Called each time the menu opens on (or switches to) this pane's page. */
  onShow?(): void
  /** Called when the menu closes or leaves the page: stop timers here. */
  onHide?(): void
  /** Moves keyboard focus to the pane's main control. */
  focus?(): void
  /** Receives text typed while no text field has focus (the search pane). */
  type?(text: string): void
  /** Handles Esc before the menu closes; return true if it was consumed. */
  escape?(): boolean
}

/**
 * A pane type. Adding one to the menu is: write a file exporting a
 * PaneDef, add it to the list in registry.ts.
 */
export type PaneDef = {
  id: string
  title: string
  icon: string
  /** Recommended minimum size in px; smaller is allowed but warned about. */
  min: { w: number; h: number }
  /** False for panes whose content is its own header (search, clock). */
  header?: boolean
  create(ctx: PaneCtx): PaneInstance
}
