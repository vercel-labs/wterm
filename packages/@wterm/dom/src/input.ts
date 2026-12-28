import type { TerminalCore } from "@wterm/core";
import { InputAccessibility } from "./input-accessibility.js";
import { isLinkActivationModifier } from "./hyperlink.js";
import { markSelectionChanged } from "./selection-state.js";
import {
  encodeKittyKey,
  KITTY_REPORT_ALL,
  KITTY_REPORT_EVENTS,
  legacyControlByte,
} from "./kitty-keys.js";

const NORMAL_KEYS: Record<string, string> = {
  ArrowUp: "\x1b[A",
  ArrowDown: "\x1b[B",
  ArrowRight: "\x1b[C",
  ArrowLeft: "\x1b[D",
  Home: "\x1b[H",
  End: "\x1b[F",
};

const APP_KEYS: Record<string, string> = {
  ArrowUp: "\x1bOA",
  ArrowDown: "\x1bOB",
  ArrowRight: "\x1bOC",
  ArrowLeft: "\x1bOD",
  Home: "\x1bOH",
  End: "\x1bOF",
};

const MODIFIED_CSI_KEYS: Record<string, string> = {
  ArrowUp: "A",
  ArrowDown: "B",
  ArrowRight: "C",
  ArrowLeft: "D",
  Home: "H",
  End: "F",
  F1: "P",
  F2: "Q",
  F3: "R",
  F4: "S",
};

const MODIFIED_TILDE_KEYS: Record<string, number> = {
  Insert: 2,
  Delete: 3,
  PageUp: 5,
  PageDown: 6,
  F5: 15,
  F6: 17,
  F7: 18,
  F8: 19,
  F9: 20,
  F10: 21,
  F11: 23,
  F12: 24,
};

const FIXED_KEYS: Record<string, string> = {
  Enter: "\r",
  Backspace: "\x7f",
  Tab: "\t",
  Escape: "\x1b",
  Insert: "\x1b[2~",
  Delete: "\x1b[3~",
  PageUp: "\x1b[5~",
  PageDown: "\x1b[6~",
  F1: "\x1bOP",
  F2: "\x1bOQ",
  F3: "\x1bOR",
  F4: "\x1bOS",
  F5: "\x1b[15~",
  F6: "\x1b[17~",
  F7: "\x1b[18~",
  F8: "\x1b[19~",
  F9: "\x1b[20~",
  F10: "\x1b[21~",
  F11: "\x1b[23~",
  F12: "\x1b[24~",
};

/** A key press that did not come from a physical keyboard. */
export interface SyntheticKey {
  key: string;
  ctrlKey: boolean;
  altKey: boolean;
  shiftKey: boolean;
  metaKey: boolean;
}

type KeyLike = Pick<
  KeyboardEvent,
  "key" | "ctrlKey" | "altKey" | "shiftKey" | "metaKey"
>;

const COMPOSITION_INPUT_DEDUP_MS = 250;
const SCROLLBACK_BOTTOM_TOLERANCE = 5;
// iOS needs a deletable value to keep emitting input events for held Backspace.
const TOUCH_INPUT_PLACEHOLDER = "\u200b";
// Soft keyboards rewrite the word they are typing, so the input target keeps
// what the keyboard typed and each change is sent as a diff. Bounding it at a
// word boundary keeps that diff small.
const TOUCH_INPUT_LIMIT = 256;
// A placeholder deletion can be the keyboard's own trailing-space edit, so
// wait for the next event before reporting it as a Backspace.
const TOUCH_DELETE_DELAY = 100;

// A terminal application deletes one code point per Backspace, so deleted text
// is counted the same way. Grapheme clusters would undercount sequences such
// as a heart with its variation selector.
function countCodePoints(text: string): number {
  return Array.from(text).length;
}

/**
 * Remove the input target's sentinel from one edge of a value. A keyboard can
 * insert text before the sentinel and leave it at the end, so both edges count.
 * Zero-width spaces elsewhere are content the user pasted and must stay.
 */
function stripTouchSentinel(text: string, hadSentinel: boolean): string {
  if (!hadSentinel) return text;
  if (text.startsWith(TOUCH_INPUT_PLACEHOLDER))
    return text.slice(TOUCH_INPUT_PLACEHOLDER.length);
  if (text.endsWith(TOUCH_INPUT_PLACEHOLDER))
    return text.slice(0, -TOUCH_INPUT_PLACEHOLDER.length);
  return text;
}

function isMacPlatform(view: Window | null): boolean {
  return (view?.navigator ?? navigator).platform.startsWith("Mac");
}

function isAltGraphTextInput(
  event: KeyboardEvent,
  pressedModifiers: ReadonlySet<string>,
): boolean {
  if (
    event.metaKey ||
    !(
      event.getModifierState("AltGraph") ||
      (event.ctrlKey && event.altKey && pressedModifiers.has("AltRight"))
    )
  )
    return false;
  const chars = Array.from(event.key);
  return (
    chars.length === 1 &&
    chars[0].codePointAt(0)! >= 0x20 &&
    chars[0] !== "\x7f"
  );
}

export class InputHandler {
  private element: HTMLElement;
  private textarea: HTMLTextAreaElement;
  private onData: (data: string, preserveScroll?: boolean) => void;
  private onBinary: ((data: Uint8Array) => void) | undefined;
  private getBridge: () => TerminalCore | null;
  private getCellSize: () => {
    charWidth: number;
    rowHeight: number;
  } | null;
  private prepareComposition: () => void;
  private readonly touchPrimary: boolean;
  private composing = false;
  private compositionWidth = 0;
  // The buffer cell, pixel top, and row height where the textarea was last
  // placed. Comparing these against the current buffer catches any shrink or
  // stale-DOM placement without reading layout on ordinary frames.
  private placedRow: number | null = null;
  private placedCol: number | null = null;
  private placedTop = 0;
  private placedRowHeight = 0;
  private needsPosition = false;
  private recentCompositionCommit: { text: string; at: number } | null = null;
  // The first native deletion mirrors the Backspace already sent on keydown.
  private suppressNextTouchDeleteInput = false;
  // Some browsers leave clipboardData empty and insert the paste themselves, so
  // the next edit of the input target is the paste, whatever it reports.
  private pendingNativePaste = false;
  // What the touch input target holds, so each keyboard edit can be sent as a
  // diff instead of resending the whole word.
  private touchValue = "";
  private pendingPlaceholderDelete: ReturnType<typeof setTimeout> | null = null;
  // Enter is sent when the keyboard's line break arrives, or on keyup if none.
  private pendingTouchEnter: string | null = null;
  private mouseButtons = 0;
  private lastMouseMotion: {
    mode: number;
    encoding: string;
    code: number;
    x: number;
    y: number;
  } | null = null;
  // Wheel travel that has not reached a whole step yet, in CSS pixels.
  private wheelTravelX = 0;
  private wheelTravelY = 0;
  // The tracking session the wheel remainder belongs to. A program that turns
  // tracking off ends the gesture even when no pointer event follows.
  private mouseSession: {
    tracking: number;
    encoding: string | null;
    alternate: boolean;
  } | null = null;
  private focused = false;
  private accessibility: InputAccessibility;
  private suppressedKeyUps = new Set<string>();
  private pressedModifiers = new Set<string>();
  private deliveredKeys = new Set<string>();
  private tabExitArmed = false;

  private _onKeyDown: (e: KeyboardEvent) => void;
  private _onKeyUp: (e: KeyboardEvent) => void;
  private _onPaste: (e: ClipboardEvent) => void;
  private _onCompositionStart: () => void;
  private _onCompositionEnd: (e: CompositionEvent) => void;
  private _onInput: (e: Event) => void;
  private _onFocus: () => void;
  private _onBlur: () => void;
  private _onMouseDown: (e: MouseEvent) => void;
  private _onHoverMove: (e: MouseEvent) => void;
  private _onMouseMove: (e: MouseEvent) => void;
  private _onMouseUp: (e: MouseEvent) => void;
  private _onMouseLeave: () => void;
  private _onWheel: (e: WheelEvent) => void;

  constructor(
    element: HTMLElement,
    onData: (data: string, preserveScroll?: boolean) => void,
    getBridge: () => TerminalCore | null,
    getCellSize: () => { charWidth: number; rowHeight: number } | null = () =>
      null,
    prepareComposition: () => void = () => {},
    onBinary?: (data: Uint8Array) => void,
    private selectionActions?: {
      selectAll: () => void;
      hasSelection: () => boolean;
      clearSelection: () => void;
    },
  ) {
    this.element = element;
    this.onData = onData;
    this.onBinary = onBinary;
    this.getBridge = getBridge;
    this.getCellSize = getCellSize;
    this.prepareComposition = prepareComposition;
    this.touchPrimary =
      element.ownerDocument.defaultView?.matchMedia?.("(pointer: coarse)")
        .matches ?? false;

    this.textarea = document.createElement("textarea");
    this.textarea.setAttribute("autocapitalize", "off");
    this.textarea.setAttribute("autocomplete", "off");
    this.textarea.setAttribute("autocorrect", "off");
    this.textarea.setAttribute("spellcheck", "false");
    this.textarea.setAttribute("enterkeyhint", "send");
    this.textarea.wrap = "off";
    const s = this.textarea.style;
    s.position = "absolute";
    s.left = "-9999px";
    s.top = "0";
    s.width = this.touchPrimary ? "var(--term-cell-width, 1ch)" : "1px";
    s.height = this.touchPrimary ? "var(--term-row-height)" : "1px";
    s.boxSizing = "border-box";
    s.font = "inherit";
    s.lineHeight = "var(--term-row-height)";
    s.fontKerning = "none";
    s.fontVariantLigatures = "none";
    s.whiteSpace = "pre";
    s.zIndex = "2";
    // A fully transparent element is ignored by iOS keyboard and paste UI.
    s.opacity = this.touchPrimary ? "1" : "0";
    s.overflow = "hidden";
    s.border = "0";
    s.padding = "0";
    s.margin = "0";
    s.outline = "none";
    s.resize = "none";
    s.pointerEvents = this.touchPrimary ? "auto" : "none";
    s.caretColor = "transparent";
    s.color = "transparent";
    s.background = "transparent";
    element.appendChild(this.textarea);
    this.accessibility = new InputAccessibility(element, this.textarea);

    this._onKeyDown = this.handleKeyDown.bind(this);
    this._onKeyUp = this.handleKeyUp.bind(this);
    this._onPaste = this.handlePaste.bind(this);
    this._onCompositionStart = this.handleCompositionStart.bind(this);
    this._onCompositionEnd = this.handleCompositionEnd.bind(this);
    this._onInput = this.handleInput.bind(this);
    this._onFocus = () => {
      if (this.focused) return;
      this.focused = true;
      this.pendingNativePaste = false;
      if (this.touchPrimary && !this.textarea.value) this.resetInputValue();
      this.positionTextarea();
      this.element.classList.add("focused");
      if (this.getBridge()?.focusEvents?.()) this.onData("\x1b[I", true);
    };
    this._onBlur = () => {
      this.tabExitArmed = false;
      this.focused = false;
      this.composing = false;
      this.pendingNativePaste = false;
      this.recentCompositionCommit = null;
      this.suppressNextTouchDeleteInput = false;
      this.flushPlaceholderDelete();
      this.flushTouchEnter();
      this.hideComposition();
      this.textarea.value = "";
      this.touchValue = "";
      this.element.classList.remove("focused");
      this.stopMouseCapture();
      this.lastMouseMotion = null;
      this.resetWheelTravel();
      this.pressedModifiers.clear();
      this.deliveredKeys.clear();
      if (this.getBridge()?.focusEvents?.()) this.onData("\x1b[O", true);
    };
    this._onMouseDown = (event) => {
      this.tabExitArmed = false;
      this.handleMouse(event, "press");
    };
    this._onHoverMove = (event) => {
      if (this.mouseButtons !== 0) return;
      if (event.buttons !== 0 || event.shiftKey) {
        this.lastMouseMotion = null;
        return;
      }
      this.handleMouse(event, "move");
    };
    this._onMouseMove = (event) => {
      if (this.mouseButtons !== 0) this.handleMouse(event, "move");
    };
    this._onMouseUp = (event) => {
      if (this.mouseButtons === 0) return;
      this.handleMouse(event, "release");
      this.mouseButtons = event.buttons & 7;
      if (this.mouseButtons === 0) this.stopMouseCapture();
    };
    this._onMouseLeave = () => {
      if (this.mouseButtons === 0) this.lastMouseMotion = null;
    };
    this._onWheel = (event) => this.handleMouse(event, "wheel");

    this.textarea.addEventListener("keydown", this._onKeyDown);
    this.textarea.addEventListener("keyup", this._onKeyUp);
    this.textarea.addEventListener("paste", this._onPaste as EventListener);
    this.textarea.addEventListener(
      "compositionstart",
      this._onCompositionStart,
    );
    this.textarea.addEventListener(
      "compositionend",
      this._onCompositionEnd as EventListener,
    );
    this.textarea.addEventListener("input", this._onInput);
    this.textarea.addEventListener("focus", this._onFocus);
    this.textarea.addEventListener("blur", this._onBlur);
    this.element.addEventListener("mousedown", this._onMouseDown);
    this.element.addEventListener("mousemove", this._onHoverMove);
    this.element.addEventListener("mouseleave", this._onMouseLeave);
    this.element.addEventListener("wheel", this._onWheel, { passive: false });
  }

  focus(): void {
    if (this.touchPrimary) this.prepareComposition();
    if (this.touchPrimary && !this.composing && !this.textarea.value) {
      this.resetInputValue();
    }
    this.positionTextarea();
    this.textarea.focus({ preventScroll: true });
  }

  /**
   * Release a stale textarea position before post-render scroll measurement so
   * an absolutely positioned input cannot hold `.wterm`'s `scrollHeight` open
   * past a shrunk grid. Reads no layout.
   */
  clampInputPosition(contentBottom?: number): void {
    if (this.composing || !this.placedPastEnd(contentBottom)) return;
    this.textarea.style.top = "0px";
    this.textarea.style.left = "0px";
    this.placedRow = null;
    this.placedCol = null;
    this.placedTop = 0;
    this.placedRowHeight = 0;
    this.needsPosition = true;
  }

  syncInputPosition(contentBottom?: number): void {
    if (
      this.composing ||
      this.touchPrimary ||
      this.needsPosition ||
      this.placedPastEnd(contentBottom)
    )
      this.positionTextarea();
  }

  /**
   * The textarea stays where it was placed while nothing is typed, but the
   * buffer can shrink under it (a clear with `ESC[3J`, entering an alternate
   * screen, a reflow, or smaller row metrics), or `focus()` can run before a
   * pending shrink paints. Left below the new last row, it holds the scroll
   * area open past the rows. Reads no layout.
   */
  private placedPastEnd(contentBottom?: number): boolean {
    const bridge = this.getBridge();
    if (!bridge) return false;
    const totalRows = (bridge.getScrollbackCount?.() ?? 0) + bridge.getRows();
    if (this.placedRow !== null && this.placedRow >= totalRows) return true;
    const cols = bridge.getCols?.();
    if (this.placedCol !== null && cols !== undefined && this.placedCol >= cols)
      return true;
    if (
      contentBottom !== undefined &&
      this.placedTop > 0 &&
      (this.placedRowHeight > 0
        ? this.placedTop + this.placedRowHeight > contentBottom + 1e-6
        : this.placedTop >= contentBottom)
    )
      return true;
    const rowHeight = this.getCellSize()?.rowHeight ?? 0;
    if (
      this.placedRowHeight > 0 &&
      rowHeight > 0 &&
      rowHeight < this.placedRowHeight
    )
      return true;
    return false;
  }

  destroy(): void {
    this.dropPlaceholderDelete();
    this.pendingTouchEnter = null;
    this.accessibility.destroy();
    this.textarea.removeEventListener("keydown", this._onKeyDown);
    this.textarea.removeEventListener("keyup", this._onKeyUp);
    this.textarea.removeEventListener("paste", this._onPaste as EventListener);
    this.textarea.removeEventListener(
      "compositionstart",
      this._onCompositionStart,
    );
    this.textarea.removeEventListener(
      "compositionend",
      this._onCompositionEnd as EventListener,
    );
    this.textarea.removeEventListener("input", this._onInput);
    this.textarea.removeEventListener("focus", this._onFocus);
    this.textarea.removeEventListener("blur", this._onBlur);
    this.element.removeEventListener("mousedown", this._onMouseDown);
    this.element.removeEventListener("mousemove", this._onHoverMove);
    this.element.removeEventListener("mouseleave", this._onMouseLeave);
    this.stopMouseCapture();
    this.element.removeEventListener("wheel", this._onWheel);
    this.element.classList.remove("focused");
    this.textarea.remove();
  }

  private handleKeyDown(e: KeyboardEvent): void {
    const keyId = e.code || e.key;
    // A key press replaces whatever the browser was inserting on its own.
    this.pendingNativePaste = false;
    if (e.key !== "Backspace") this.suppressNextTouchDeleteInput = false;
    if (e.key === "Enter") this.dropPlaceholderDelete();
    else this.flushPlaceholderDelete();
    this.flushTouchEnter();
    const physicalModifier = /^(Shift|Control|Alt|Meta)(Left|Right)$/.test(
      e.code,
    );
    if (physicalModifier) {
      this.pressedModifiers.add(e.code);
    }
    if (this.composing || e.isComposing || e.keyCode === 229) {
      this.tabExitArmed = false;
      this.positionTextarea();
      this.suppressedKeyUps.add(keyId);
      return;
    }
    this.recentCompositionCommit = null;

    const bridge = this.getBridge();
    const kittyFlags = bridge?.kittyKeyboardFlags?.() ?? 0;
    const kittyOwnsModifier =
      physicalModifier && Boolean(kittyFlags & KITTY_REPORT_ALL);
    const delivered = this.deliveredKeys.has(keyId);

    // Leave focus traversal to the browser so host tab order, shadow roots,
    // and the browser chrome keep their native behavior. Never steal a repeat
    // from a key whose press was already delivered to a Kitty application.
    if (
      this.tabExitArmed &&
      e.key === "Tab" &&
      !e.altKey &&
      !e.ctrlKey &&
      !e.metaKey &&
      !e.repeat &&
      !delivered
    ) {
      this.tabExitArmed = false;
      this.suppressedKeyUps.add(keyId);
      return;
    }
    // Shift may be pressed between Escape and Tab for backward traversal.
    // There is deliberately no timeout for this two-key sequence.
    if (e.key !== "Shift" || e.altKey || e.ctrlKey || e.metaKey) {
      this.tabExitArmed =
        e.key === "Escape" &&
        !e.altKey &&
        !e.ctrlKey &&
        !e.metaKey &&
        !e.shiftKey;
    }

    // AltGr can appear as Control+Alt even though it inserts text. Let the
    // browser commit that text, including dead-key and layout-specific input.
    if (isAltGraphTextInput(e, this.pressedModifiers)) {
      if (!delivered) this.suppressedKeyUps.add(keyId);
      return;
    }

    if (
      !delivered &&
      this.selectionActions &&
      !e.altKey &&
      ((e.metaKey && !e.ctrlKey && !e.shiftKey) ||
        (e.ctrlKey && e.shiftKey && !e.metaKey)) &&
      e.key.toLowerCase() === "a"
    ) {
      e.preventDefault();
      e.stopPropagation();
      this.suppressedKeyUps.add(keyId);
      this.selectionActions.selectAll();
      return;
    }
    if (
      !delivered &&
      e.key === "Escape" &&
      !e.ctrlKey &&
      !e.metaKey &&
      !e.altKey &&
      !e.shiftKey &&
      this.selectionActions?.hasSelection()
    ) {
      e.preventDefault();
      e.stopPropagation();
      this.suppressedKeyUps.add(keyId);
      this.selectionActions.clearSelection();
      return;
    }
    if (
      !delivered &&
      (e.metaKey || e.ctrlKey) &&
      !e.altKey &&
      e.key.toLowerCase() === "c"
    ) {
      const sel = window.getSelection();
      if (
        this.selectionActions?.hasSelection() ||
        (sel && sel.toString().length > 0)
      ) {
        this.suppressedKeyUps.add(keyId);
        if (e.ctrlKey && e.shiftKey && !e.metaKey) {
          e.preventDefault();
          e.stopPropagation();
          this.element.ownerDocument.execCommand("copy");
        }
        return;
      }
    }
    if (!delivered && (e.metaKey || e.ctrlKey) && e.key === "v") {
      // macOS pastes with Cmd+V, so Control+V must reach the application.
      // Other platforms paste with Control+V and keep the browser shortcut.
      if (e.metaKey || !isMacPlatform(this.element.ownerDocument.defaultView)) {
        this.suppressedKeyUps.add(keyId);
        this.textarea.focus();
        return;
      }
    }
    if (!delivered && !kittyOwnsModifier && e.metaKey && !e.ctrlKey) {
      this.suppressedKeyUps.add(keyId);
      if (e.key === "Backspace") {
        e.preventDefault();
        this.selectionActions?.clearSelection();
        this.onData("\x15");
      } else if (e.key === "a") {
        e.preventDefault();
        const doc = this.element.ownerDocument;
        const sel = doc.getSelection();
        if (sel) {
          const range = doc.createRange();
          range.selectNodeContents(this.element);
          markSelectionChanged(doc);
          sel.removeAllRanges();
          sel.addRange(range);
        }
      }
      return;
    }

    this.suppressedKeyUps.delete(keyId);
    const nativeTouchDelete =
      this.touchPrimary &&
      e.key === "Backspace" &&
      !e.altKey &&
      !e.ctrlKey &&
      !e.metaKey;
    // A soft keyboard's Enter also inserts a line break into the input target.
    // Leave that native edit alone and send the press with the line break.
    const nativeTouchEnter =
      this.touchPrimary &&
      e.key === "Enter" &&
      !e.altKey &&
      !e.ctrlKey &&
      !e.metaKey &&
      !e.shiftKey;
    if (kittyFlags !== 0) {
      const seq = encodeKittyKey(
        e,
        kittyFlags,
        e.repeat ? "repeat" : "press",
        this.pressedModifiers,
        bridge?.cursorKeysApp?.() ?? false,
      );
      if (seq) {
        if (!physicalModifier) this.selectionActions?.clearSelection();
        if (nativeTouchDelete) this.suppressNextTouchDeleteInput = true;
        else if (!nativeTouchEnter) {
          e.preventDefault();
          this.resetTouchInput();
        }
        e.stopPropagation();
        this.deliveredKeys.add(keyId);
        if (nativeTouchEnter) this.pendingTouchEnter = seq;
        else this.onData(seq, physicalModifier);
      }
      return;
    }
    const seq = this.keyToSequence(e);
    if (seq) {
      this.selectionActions?.clearSelection();
      if (nativeTouchDelete) this.suppressNextTouchDeleteInput = true;
      else if (!nativeTouchEnter) {
        e.preventDefault();
        this.resetTouchInput();
      }
      e.stopPropagation();
      if (nativeTouchEnter) this.pendingTouchEnter = seq;
      else this.onData(seq);
    }
  }

  private handleKeyUp(e: KeyboardEvent): void {
    if (e.key === "Enter") this.flushTouchEnter();
    const keyId = e.code || e.key;
    this.pressedModifiers.delete(e.code);
    const delivered = this.deliveredKeys.delete(keyId);
    if (this.suppressedKeyUps.delete(keyId)) return;
    // Focus can move here between a browser-owned press and its release.
    if (!delivered) return;
    if (this.composing) return;
    const bridge = this.getBridge();
    const kittyFlags = bridge?.kittyKeyboardFlags?.() ?? 0;
    if (!(kittyFlags & KITTY_REPORT_EVENTS)) return;
    const seq = encodeKittyKey(
      e,
      kittyFlags,
      "release",
      this.pressedModifiers,
      bridge?.cursorKeysApp?.() ?? false,
    );
    if (!seq) return;
    e.preventDefault();
    // Releasing an application key must not undo host history navigation.
    this.onData(seq, true);
  }

  private handlePaste(e: ClipboardEvent): void {
    this.tabExitArmed = false;
    this.recentCompositionCommit = null;
    this.suppressNextTouchDeleteInput = false;
    this.flushPlaceholderDelete();
    const text = e.clipboardData?.getData("text");
    // Some mobile browsers leave clipboardData empty but insert the paste
    // into the textarea. Let that input event carry the text instead.
    if (!text) {
      this.pendingNativePaste = true;
      return;
    }
    this.pendingNativePaste = false;
    e.preventDefault();
    this.sendPaste(text);
    this.resetTouchInput();
  }

  /** Encode a key press with the rules a physical keydown would use. */
  encodeKey(key: SyntheticKey): string | null {
    const bridge = this.getBridge();
    const kittyFlags = bridge?.kittyKeyboardFlags?.() ?? 0;
    if (kittyFlags === 0) return this.keyToSequence(key);
    const event = { ...key, code: "", getModifierState: () => false };
    const cursorKeysApp = bridge?.cursorKeysApp?.() ?? false;
    const press = encodeKittyKey(
      event,
      kittyFlags,
      "press",
      undefined,
      cursorKeysApp,
    );
    if (press === null) {
      // Kitty leaves unmodified text to the input event.
      return key.key.length === 1 && !key.ctrlKey && !key.altKey && !key.metaKey
        ? key.key
        : null;
    }
    const release = encodeKittyKey(
      event,
      kittyFlags,
      "release",
      undefined,
      cursorKeysApp,
    );
    return press + (release ?? "");
  }

  /** Send text the way a clipboard paste would. */
  sendPaste(text: string): void {
    this.selectionActions?.clearSelection();
    const bridge = this.getBridge();
    if (bridge && bridge.bracketedPaste()) {
      // Strip ESC bytes so clipboard payloads cannot inject \x1b[201~ to
      // break out of bracketed paste mode and smuggle commands to the PTY.
      const safe = text.replace(/\x1b/g, "");
      this.onData("\x1b[200~" + safe + "\x1b[201~");
    } else {
      this.onData(text);
    }
  }

  private handleCompositionStart(): void {
    this.tabExitArmed = false;
    this.prepareComposition();
    this.composing = true;
    this.recentCompositionCommit = null;
    // A touch keyboard's preedit is sent as it changes, and its input target
    // keeps the placeholder, so leave it in place.
    if (this.touchPrimary) return;
    this.suppressNextTouchDeleteInput = false;
    this.positionTextarea();
    const s = this.textarea.style;
    s.opacity = "1";
    s.color = "var(--term-fg, currentColor)";
    s.background = "var(--term-bg, transparent)";
    s.caretColor = "var(--term-fg, currentColor)";
  }

  private handleCompositionEnd(e: CompositionEvent): void {
    this.composing = false;
    this.hideComposition();
    // A paste the browser is inserting itself arrives as the next input event,
    // and only that event may consume the pending native paste.
    if (this.pendingNativePaste) return;
    if (this.touchPrimary) {
      this.syncTouchInput(null);
      return;
    }
    this.resetInputValue();
    if (e.data) {
      this.recentCompositionCommit = { text: e.data, at: performance.now() };
      this.onData(e.data);
    }
  }

  private hideComposition(): void {
    this.compositionWidth = 0;
    const s = this.textarea.style;
    s.opacity = this.touchPrimary ? "1" : "0";
    s.width = this.touchPrimary ? "var(--term-cell-width, 1ch)" : "1px";
    s.height = this.touchPrimary ? "var(--term-row-height)" : "1px";
    s.color = "transparent";
    s.background = "transparent";
    s.caretColor = "transparent";
  }

  private positionTextarea(): void {
    this.needsPosition = false;
    const bridge = this.getBridge();
    const cellSize = this.getCellSize();
    const firstRow = this.element.querySelector<HTMLElement>(
      ".term-row:not(.term-scrollback-row)",
    );
    if (
      !bridge ||
      !cellSize ||
      cellSize.charWidth <= 0 ||
      cellSize.rowHeight <= 0 ||
      !firstRow ||
      !bridge.getCursor
    ) {
      this.placedRow = null;
      this.placedCol = null;
      this.placedTop = 0;
      this.placedRowHeight = 0;
      this.textarea.style.left = "0px";
      this.textarea.style.top = "0px";
      if (this.composing) {
        this.textarea.style.width = `${Math.max(1, this.compositionWidth)}px`;
        this.textarea.style.height = `${cellSize?.rowHeight || 17}px`;
      }
      return;
    }

    const { charWidth, rowHeight } = cellSize;
    const cursor = bridge.getCursor();
    const col = Math.max(0, Math.min(cursor.col, bridge.getCols() - 1));
    const row = Math.max(0, Math.min(cursor.row, bridge.getRows() - 1));
    const hostRect = this.element.getBoundingClientRect();
    const rowRect = firstRow.getBoundingClientRect();
    const left =
      rowRect.left -
      hostRect.left -
      this.element.clientLeft +
      this.element.scrollLeft +
      col * charWidth;
    const top =
      rowRect.top -
      hostRect.top -
      this.element.clientTop +
      this.element.scrollTop +
      row * rowHeight;
    this.placedRow = (bridge.getScrollbackCount?.() ?? 0) + row;
    this.placedCol = col;
    this.placedTop = Number.isFinite(top) ? top : 0;
    this.placedRowHeight = rowHeight;
    const s = this.textarea.style;
    s.left = `${left}px`;
    s.top = `${top}px`;
    if (this.composing) {
      s.width = `${Math.min(
        (bridge.getCols() - col) * charWidth,
        Math.max(charWidth, this.compositionWidth),
      )}px`;
      s.height = `${rowHeight}px`;
    }
  }

  private sizeComposition(): void {
    const charWidth = this.getCellSize()?.charWidth;
    if (!charWidth || charWidth <= 0) return;
    // With wrapping disabled, scrollWidth measures the full preedit even when
    // it is longer than the field. Leave a cell for the IME caret.
    this.textarea.style.width = "1px";
    this.compositionWidth = this.textarea.value
      ? Math.max(charWidth, this.textarea.scrollWidth + charWidth)
      : charWidth;
    this.positionTextarea();
  }

  private resetInputValue(): void {
    this.pendingNativePaste = false;
    this.textarea.value = this.touchPrimary ? TOUCH_INPUT_PLACEHOLDER : "";
    if (this.touchPrimary) this.textarea.setSelectionRange(1, 1);
    this.touchValue = this.textarea.value;
  }

  /** Forget what the touch input target typed, after input the terminal sent. */
  resetTouchInput(): void {
    this.pendingNativePaste = false;
    this.flushPlaceholderDelete();
    if (this.touchPrimary && !this.composing) this.resetInputValue();
  }

  private deferPlaceholderDelete(): void {
    this.flushPlaceholderDelete();
    this.pendingPlaceholderDelete = setTimeout(
      () => this.flushPlaceholderDelete(),
      TOUCH_DELETE_DELAY,
    );
  }

  private flushPlaceholderDelete(): void {
    if (this.pendingPlaceholderDelete === null) return;
    this.dropPlaceholderDelete();
    this.sendTouchDeletes(1);
  }

  private dropPlaceholderDelete(): void {
    if (this.pendingPlaceholderDelete === null) return;
    clearTimeout(this.pendingPlaceholderDelete);
    this.pendingPlaceholderDelete = null;
  }

  private flushTouchEnter(): void {
    const seq = this.pendingTouchEnter;
    if (!seq) return;
    this.pendingTouchEnter = null;
    this.onData(seq);
    this.resetTouchInput();
  }

  /**
   * Send what a soft keyboard changed in the input target since the last
   * event. Keyboards compose ordinary words and rewrite them before a space or
   * Enter, so the whole value cannot be sent again; only the edited tail can.
   */
  private syncTouchInput(inputType: string | null): void {
    // A paste whose clipboardData was unavailable reaches this handler as the
    // browser's own edit of the input target. Everything it added is paste
    // data, whatever inputType claims.
    const nativePaste = this.pendingNativePaste;
    this.pendingNativePaste = false;
    const value = this.textarea.value;
    // A keyboard can insert characters before the placeholder, leaving it at
    // the end of the value (Enter at offset 0 turns "\u200b" into "\n\u200b"),
    // so the single sentinel is stripped from either edge. Pasted zero-width
    // spaces sit inside the value and are part of the text.
    const placeholderLeading = value.startsWith(TOUCH_INPUT_PLACEHOLDER);
    const placeholderPresent = value.includes(TOUCH_INPUT_PLACEHOLDER);
    const hadPlaceholder = this.touchValue.includes(TOUCH_INPUT_PLACEHOLDER);
    const before = stripTouchSentinel(this.touchValue, hadPlaceholder);
    const after = stripTouchSentinel(value, hadPlaceholder);
    let common = 0;
    while (
      common < before.length &&
      common < after.length &&
      before[common] === after[common]
    )
      common++;
    // Never split a surrogate pair: its halves must stay one edit.
    const lastCommon = before.charCodeAt(common - 1);
    if (lastCommon >= 0xd800 && lastCommon <= 0xdbff) common--;
    const removed = before.slice(common);
    const placeholderDeleted = hadPlaceholder && !placeholderPresent;
    let deletes = countCodePoints(removed);
    // Deleting the placeholder is the keyboard's way to delete one character
    // of an otherwise empty line. Replacing it with text is an insertion:
    // counting it as a Backspace would delete real input before that text.
    if (deletes === 0 && placeholderDeleted && !after) deletes = 1;
    let text = after.slice(common);
    this.touchValue = value;
    // The keydown already reported this deletion; the input event mirrors it.
    if (deletes > 0 && this.suppressNextTouchDeleteInput) {
      deletes--;
      this.suppressNextTouchDeleteInput = false;
    }
    // Enter splits the line at the caret, so the input event carries the line
    // break followed by text moved after it. The break is the pending Enter,
    // not part of the text.
    const lineBreak = text.indexOf("\n");
    const displaced = text.slice(lineBreak + 1);
    const keyboardLineBreak =
      !nativePaste &&
      lineBreak !== -1 &&
      removed.endsWith(displaced) &&
      (this.pendingTouchEnter !== null ||
        inputType === "insertLineBreak" ||
        inputType === "insertParagraph" ||
        inputType === "insertCompositionText");
    const pasted =
      nativePaste ||
      (!keyboardLineBreak &&
        (lineBreak !== -1 ||
          inputType === "insertFromPaste" ||
          inputType === "insertFromDrop"));
    let enter: string | null = null;
    if (keyboardLineBreak) {
      deletes = Math.max(0, deletes - countCodePoints(displaced));
      text = text.slice(0, lineBreak);
      enter = this.pendingTouchEnter ?? "\r";
      this.pendingTouchEnter = null;
    }
    // A queued placeholder deletion is a Backspace the keyboard already made,
    // but an input-only Enter supersedes that edit: sending the Backspace
    // first would put "\x7f" in front of the Enter the user asked for.
    if (enter !== null && !text && deletes === 0) this.dropPlaceholderDelete();
    else this.flushPlaceholderDelete();
    // Some keyboards delete the placeholder as their own trailing-space edit.
    // Wait for the next event before reporting it as a Backspace.
    if (deletes === 1 && placeholderDeleted && !removed && !text)
      this.deferPlaceholderDelete();
    else if (deletes > 0) this.sendTouchDeletes(deletes);
    let deliveredPaste = false;
    if (text) {
      if (pasted) {
        this.sendPaste(text);
        deliveredPaste = true;
      } else {
        this.selectionActions?.clearSelection();
        this.onData(text);
      }
    }
    if (enter) this.onData(enter);
    // A paste carries its own framing, so it never becomes the base for the
    // next diff: keeping it there would send the pasted text again as ordinary
    // input when a later edit lands before it. The input target starts over
    // even when the paste interrupts a composition or reports no bytes, so raw
    // pasted content can never be diffed into a later edit.
    if (nativePaste || deliveredPaste) {
      this.finishInterruptedComposition();
      this.suppressNextTouchDeleteInput = false;
      this.resetInputValue();
      return;
    }
    if (this.composing) return;
    this.suppressNextTouchDeleteInput = false;
    // Keep the typed text as the base for the next diff, but start over once
    // the line is submitted, the placeholder is no longer leading, or the word
    // has grown long.
    if (
      value.includes("\n") ||
      (placeholderPresent && !placeholderLeading) ||
      (value.length > TOUCH_INPUT_LIMIT && /\s$/.test(value))
    )
      this.resetInputValue();
    else if (!placeholderLeading) {
      const caret = this.textarea.selectionStart;
      this.textarea.value = TOUCH_INPUT_PLACEHOLDER + value;
      this.textarea.setSelectionRange(caret + 1, caret + 1);
      this.touchValue = this.textarea.value;
    }
  }

  /** End a composition the browser replaced with a paste. */
  private finishInterruptedComposition(): void {
    if (!this.composing) return;
    this.composing = false;
    this.hideComposition();
  }

  private sendTouchDeletes(count: number): void {
    this.selectionActions?.clearSelection();
    const bridge = this.getBridge();
    const flags = bridge?.kittyKeyboardFlags?.() ?? 0;
    const seq = flags
      ? encodeKittyKey(
          new KeyboardEvent("keydown", {
            key: "Backspace",
            code: "Backspace",
          }),
          flags,
          "press",
          undefined,
          bridge?.cursorKeysApp?.() ?? false,
        )
      : "\x7f";
    if (seq) this.onData(seq.repeat(count));
  }

  private handleInput(event: Event): void {
    this.tabExitArmed = false;
    const inputType = (event as InputEvent).inputType ?? null;
    if (this.touchPrimary) {
      this.syncTouchInput(inputType);
      return;
    }
    if (this.pendingNativePaste) {
      // clipboardData was unavailable, so the browser inserted the paste
      // itself. Send it as a paste and start the input target over.
      const pastedText = this.textarea.value;
      this.pendingNativePaste = false;
      this.finishInterruptedComposition();
      this.resetInputValue();
      if (pastedText) this.sendPaste(pastedText);
      return;
    }
    if (this.composing) {
      this.sizeComposition();
      return;
    }
    const value = this.textarea.value;
    this.resetInputValue();
    const recent = this.recentCompositionCommit;
    this.recentCompositionCommit = null;
    if (!value) return;
    // Some browsers emit the committed text again as an ordinary input
    // event immediately after compositionend, with varying inputType values.
    if (
      recent &&
      value === recent.text &&
      performance.now() - recent.at < COMPOSITION_INPUT_DEDUP_MS
    )
      return;
    if (inputType === "insertFromPaste") this.sendPaste(value);
    else {
      this.selectionActions?.clearSelection();
      this.onData(value);
    }
  }

  private handleMouse(
    event: MouseEvent | WheelEvent,
    kind: "press" | "move" | "release" | "wheel",
  ): void {
    const bridge = this.getBridge();
    const tracking = bridge?.mouseTracking?.() ?? 0;
    const encoding =
      bridge?.mouseEncoding?.() ?? (bridge?.mouseSgr?.() ? "sgr" : null);
    if (
      !bridge ||
      tracking === 0 ||
      (encoding !== "sgr" &&
        encoding !== "sgr-pixels" &&
        encoding !== "x10" &&
        encoding !== "utf8" &&
        encoding !== "urxvt")
    ) {
      this.lastMouseMotion = null;
      this.resetWheelTravel();
      return;
    }
    // A session observed at event time ends the previous gesture too, for
    // hosts that do not sync after core output.
    this.observeMouseSession(
      tracking,
      encoding,
      bridge.usingAltScreen?.() ?? false,
    );
    // A sub-step remainder belongs to the SGR gesture that produced it. Every
    // other encoding reports whole steps, so a gesture that returns to SGR
    // must start from zero instead of finishing the abandoned step.
    if (encoding !== "sgr") this.resetWheelTravel();
    if (kind === "wheel") {
      const wheel = event as WheelEvent;
      const maxScrollTop =
        this.element.scrollHeight - this.element.clientHeight;
      if (
        maxScrollTop > 0 &&
        (wheel.shiftKey ||
          maxScrollTop - this.element.scrollTop > SCROLLBACK_BOTTOM_TOLERANCE)
      ) {
        this.lastMouseMotion = null;
        this.resetWheelTravel();
        if (wheel.shiftKey) {
          const delta =
            Math.abs(wheel.deltaX) > Math.abs(wheel.deltaY)
              ? wheel.deltaX
              : wheel.deltaY;
          const scale =
            wheel.deltaMode === 1
              ? (this.getCellSize()?.rowHeight ?? 16)
              : wheel.deltaMode === 2
                ? this.element.clientHeight
                : 1;
          if (delta !== 0) {
            this.element.scrollTop += delta * scale;
            wheel.preventDefault();
          }
        }
        return;
      }
    }
    if (
      kind === "press" &&
      isLinkActivationModifier(
        event,
        this.element.ownerDocument.defaultView?.navigator ?? navigator,
      ) &&
      event.target instanceof Element &&
      event.target.closest(".term-link")
    ) {
      return;
    }
    if (kind === "press" && (event.shiftKey || event.button > 2)) return;
    if (kind === "release" && event.button > 2) return;
    const supportedButtons = event.buttons & 7;
    const reportMotion =
      tracking === 1003 || (tracking === 1002 && supportedButtons !== 0);
    if (kind === "move" && !reportMotion) {
      this.lastMouseMotion = null;
      return;
    }

    const view = this.element.ownerDocument.defaultView;
    if (!view) return;
    const viewportRow = this.element.querySelector<HTMLElement>(
      ".term-row:not(.term-scrollback-row)",
    );
    const hostRect = this.element.getBoundingClientRect();
    const rowRect = viewportRow?.getBoundingClientRect();
    const cellSize = this.getCellSize();
    let left: number;
    let top: number;
    let charWidth: number;
    let rowHeight: number;
    if (rowRect && cellSize) {
      left = rowRect.left;
      top = rowRect.top;
      charWidth = cellSize.charWidth;
      rowHeight = cellSize.rowHeight;
    } else {
      const style = view.getComputedStyle(this.element);
      const borderLeft = parseFloat(style.borderLeftWidth) || 0;
      const borderRight = parseFloat(style.borderRightWidth) || 0;
      const borderTop = parseFloat(style.borderTopWidth) || 0;
      const borderBottom = parseFloat(style.borderBottomWidth) || 0;
      const paddingLeft = parseFloat(style.paddingLeft) || 0;
      const paddingRight = parseFloat(style.paddingRight) || 0;
      const paddingTop = parseFloat(style.paddingTop) || 0;
      const paddingBottom = parseFloat(style.paddingBottom) || 0;
      left = rowRect?.left ?? hostRect.left + borderLeft + paddingLeft;
      top = rowRect?.top ?? hostRect.top + borderTop + paddingTop;
      charWidth =
        (hostRect.width -
          borderLeft -
          borderRight -
          paddingLeft -
          paddingRight) /
        bridge.getCols();
      rowHeight =
        (hostRect.height -
          borderTop -
          borderBottom -
          paddingTop -
          paddingBottom) /
        bridge.getRows();
    }
    const cols = bridge.getCols();
    const rows = bridge.getRows();
    const gridWidth = charWidth * cols;
    const gridHeight = rowHeight * rows;
    if (
      !Number.isFinite(gridWidth) ||
      !Number.isFinite(gridHeight) ||
      gridWidth <= 0 ||
      gridHeight <= 0
    )
      return;
    const outsideGrid =
      event.clientX < left ||
      event.clientX >= left + gridWidth ||
      event.clientY < top ||
      event.clientY >= top + gridHeight;
    if (
      outsideGrid &&
      (kind === "press" ||
        kind === "wheel" ||
        (kind === "move" && supportedButtons === 0))
    ) {
      this.lastMouseMotion = null;
      this.resetWheelTravel();
      return;
    }
    const pixels = encoding === "sgr-pixels";
    // Pointer positions and grid measurements use CSS pixels on every display.
    const x = Math.max(
      1,
      Math.min(
        pixels ? Math.ceil(gridWidth) : cols,
        Math.floor((event.clientX - left) / (pixels ? 1 : charWidth)) + 1,
      ),
    );
    const y = Math.max(
      1,
      Math.min(
        pixels ? Math.ceil(gridHeight) : rows,
        Math.floor((event.clientY - top) / (pixels ? 1 : rowHeight)) + 1,
      ),
    );
    const modifiers =
      (event.shiftKey ? 4 : 0) |
      (event.altKey ? 8 : 0) |
      (event.ctrlKey ? 16 : 0);
    let code: number;
    let final = "M";
    let repeats = 1;
    if (kind === "wheel") {
      const wheel = event as WheelEvent;
      if (encoding === "sgr") {
        const travel = this.takeWheelSteps(wheel, rowHeight);
        if (travel === null) {
          // Less than a whole step of travel: keep the remainder for the next
          // event without letting the browser scroll under the application.
          this.lastMouseMotion = null;
          event.preventDefault();
          return;
        }
        code =
          (travel.horizontal
            ? travel.steps < 0
              ? 66
              : 67
            : travel.steps < 0
              ? 64
              : 65) | modifiers;
        repeats = Math.abs(travel.steps);
      } else if (Math.abs(wheel.deltaX) > Math.abs(wheel.deltaY)) {
        if (wheel.deltaX === 0) return;
        code = (wheel.deltaX < 0 ? 66 : 67) | modifiers;
      } else {
        if (wheel.deltaY === 0) return;
        code = (wheel.deltaY < 0 ? 64 : 65) | modifiers;
      }
    } else {
      const button =
        kind === "release" && encoding !== "sgr" && !pixels
          ? 3
          : kind === "move"
            ? supportedButtons === 0
              ? 3
              : supportedButtons & 4
                ? 1
                : supportedButtons & 2
                  ? 2
                  : 0
            : event.button === 1
              ? 1
              : event.button === 2
                ? 2
                : 0;
      code = button | modifiers | (kind === "move" ? 32 : 0);
      if (kind === "release") final = "m";
    }
    const legacy =
      encoding === "x10"
        ? Uint8Array.of(0x1b, 0x5b, 0x4d, code + 32, x + 32, y + 32)
        : null;
    if (
      legacy &&
      (x > 223 ||
        y > 223 ||
        (!this.onBinary && (legacy[4] > 127 || legacy[5] > 127)))
    ) {
      this.lastMouseMotion = null;
      return;
    }
    if (encoding === "utf8" && (x > 2015 || y > 2015)) {
      this.lastMouseMotion = null;
      return;
    }
    if (kind === "move") {
      const previous = this.lastMouseMotion;
      if (
        previous?.mode === tracking &&
        previous.encoding === encoding &&
        previous.code === code &&
        previous.x === x &&
        previous.y === y
      ) {
        return;
      }
      this.lastMouseMotion = { mode: tracking, encoding, code, x, y };
    } else {
      this.lastMouseMotion = null;
    }
    if (kind === "press") {
      this.textarea.focus({ preventScroll: true });
      if (!this.focused) this._onFocus();
      this.mouseButtons =
        supportedButtons ||
        (event.button === 1 ? 4 : event.button === 2 ? 2 : 1);
      view.addEventListener("mousemove", this._onMouseMove);
      view.addEventListener("mouseup", this._onMouseUp);
    }
    event.preventDefault();
    for (let repeat = 0; repeat < repeats; repeat++) {
      if (legacy) {
        if (this.onBinary) this.onBinary(legacy);
        else this.onData(String.fromCharCode(...legacy));
      } else if (encoding === "utf8") {
        this.onData(`\x1b[M${String.fromCodePoint(code + 32, x + 32, y + 32)}`);
      } else if (encoding === "urxvt") {
        this.onData(`\x1b[${code + 32};${x};${y}M`);
      } else {
        this.onData(`\x1b[<${code};${x};${y}${final}`);
      }
    }
  }

  /**
   * Converts wheel travel into whole steps, keeping the sub-step remainder so
   * a gesture split into more events reports the same distance as fewer.
   */
  private takeWheelSteps(
    wheel: WheelEvent,
    rowHeight: number,
  ): { horizontal: boolean; steps: number } | null {
    const { deltaX, deltaY } = wheel;
    // A zero-delta event carries no travel, so it must not flush a remainder
    // left by an earlier gesture.
    if (deltaX === 0 && deltaY === 0) return null;
    // Decide the axis from this event alone; the accumulated remainders must
    // not steer a diagonal gesture onto the other axis.
    const horizontal = Math.abs(deltaX) > Math.abs(deltaY);
    const scale =
      wheel.deltaMode === 1
        ? rowHeight
        : wheel.deltaMode === 2
          ? this.element.clientHeight || rowHeight
          : 1;
    const step = rowHeight > 0 ? rowHeight : 1;
    if (horizontal) {
      // Travel along the suppressed axis never contributes to a report.
      this.wheelTravelY = 0;
      this.wheelTravelX += deltaX * scale;
      const travel = this.wheelTravelX;
      if (!Number.isFinite(travel)) {
        this.resetWheelTravel();
        return null;
      }
      const steps = Math.trunc(travel / step);
      if (steps === 0) return null;
      this.wheelTravelX -= steps * step;
      return { horizontal, steps };
    }
    this.wheelTravelX = 0;
    this.wheelTravelY += deltaY * scale;
    const travel = this.wheelTravelY;
    if (!Number.isFinite(travel)) {
      this.resetWheelTravel();
      return null;
    }
    const steps = Math.trunc(travel / step);
    if (steps === 0) return null;
    this.wheelTravelY -= steps * step;
    return { horizontal, steps };
  }

  private resetWheelTravel(): void {
    this.wheelTravelX = 0;
    this.wheelTravelY = 0;
  }

  /**
   * Ends the current mouse gesture when the tracking session changed since the
   * last event. Hosts call this after core output, where a program can turn
   * tracking off and on again without a pointer event arriving in between, so
   * the wheel remainder of the first session cannot finish a step of the next.
   */
  syncMouseSession(): void {
    const bridge = this.getBridge();
    if (!bridge) return;
    this.observeMouseSession(
      bridge.mouseTracking?.() ?? 0,
      bridge.mouseEncoding?.() ?? (bridge.mouseSgr?.() ? "sgr" : null),
      bridge.usingAltScreen?.() ?? false,
    );
  }

  private observeMouseSession(
    tracking: number,
    encoding: string | null,
    alternate: boolean,
  ): void {
    const previous = this.mouseSession;
    if (
      previous !== null &&
      previous.tracking === tracking &&
      previous.encoding === encoding &&
      previous.alternate === alternate
    )
      return;
    this.mouseSession = { tracking, encoding, alternate };
    this.lastMouseMotion = null;
    this.resetWheelTravel();
  }

  private stopMouseCapture(): void {
    this.mouseButtons = 0;
    const view = this.element.ownerDocument.defaultView;
    view?.removeEventListener("mousemove", this._onMouseMove);
    view?.removeEventListener("mouseup", this._onMouseUp);
  }

  private keyToSequence(e: KeyLike): string | null {
    if (this.getBridge()?.modifyOtherKeys?.() === 2) {
      const other = modifyOtherKeysSequence(e);
      if (other !== null) return other;
    }

    if (e.ctrlKey && !e.altKey && !e.metaKey) {
      const control = legacyControlByte(e.key);
      if (control !== null) return control;
      if (e.key === "Backspace") return "\x08";
    }

    if (e.key === "Enter" && e.shiftKey) return "\x1b[13;2u";
    if (e.key === "Tab" && e.shiftKey) return "\x1b[Z";

    if (!e.metaKey && (e.shiftKey || e.altKey || e.ctrlKey)) {
      const modifier =
        1 + Number(e.shiftKey) + 2 * Number(e.altKey) + 4 * Number(e.ctrlKey);
      const final = MODIFIED_CSI_KEYS[e.key];
      if (final) return `\x1b[1;${modifier}${final}`;
      const tilde = MODIFIED_TILDE_KEYS[e.key];
      if (tilde) return `\x1b[${tilde};${modifier}~`;
    }

    const fixed = FIXED_KEYS[e.key];
    if (fixed) return e.altKey ? "\x1b" + fixed : fixed;

    const bridge = this.getBridge();
    const appMode = bridge && bridge.cursorKeysApp();
    const navMap = appMode ? APP_KEYS : NORMAL_KEYS;
    const nav = navMap[e.key];
    if (nav) return e.altKey ? "\x1b" + nav : nav;

    if (e.key.length === 1 && !e.ctrlKey && !e.metaKey) {
      return e.altKey ? "\x1b" + e.key : e.key;
    }

    return null;
  }
}

/**
 * xterm modifyOtherKeys level 2: keys whose legacy encoding loses their
 * modifiers become `CSI 27 ; modifier ; code ~`. Like xterm, and unlike
 * Ghostty's encoder, Ctrl+letter is encoded too: applications that confirm
 * level 2 with XTQMODKEYS, such as Vim, then stop reading raw control bytes.
 * Keys with Meta stay with the browser.
 */
function modifyOtherKeysSequence(e: KeyLike): string | null {
  if (e.metaKey) return null;
  const modifier =
    1 + Number(e.shiftKey) + 2 * Number(e.altKey) + 4 * Number(e.ctrlKey);
  if (modifier === 1) return null;
  const only = (shift: boolean, alt: boolean, ctrl: boolean) =>
    e.shiftKey === shift && e.altKey === alt && e.ctrlKey === ctrl;
  switch (e.key) {
    case "Tab":
      return only(true, false, false) || only(false, true, false)
        ? `\x1b[27;${modifier};9~`
        : null;
    case "Enter":
      return only(false, true, false) ? "\x1b[27;3;13~" : null;
    case "Backspace":
      return only(false, false, true) ? null : `\x1b[27;${modifier};127~`;
  }
  const chars = Array.from(e.key);
  if (chars.length !== 1) return null;
  const code = chars[0].codePointAt(0)!;
  // xterm's ModifyOtherKeys: control-range characters, any modifier besides
  // Shift, or Shift+Space.
  const encode =
    (code >= 0x40 && code <= 0x7f) || e.altKey || e.ctrlKey || code === 0x20;
  return encode ? `\x1b[27;${modifier};${code}~` : null;
}
