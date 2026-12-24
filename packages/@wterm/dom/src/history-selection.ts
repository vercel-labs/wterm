import type { TerminalCore } from "@wterm/core";

import { runSliced } from "./buffer.js";
import { scanText } from "./text-capture.js";
import type { RectangleSelection } from "./rectangle-selection.js";
import { markSelectionChanged, selectionMayExist } from "./selection-state.js";

const owners = new WeakMap<Document, HistorySelection>();

/** A complete, immutable selection; no partial text is exposed while scanning. */
export class HistorySelection {
  private text: string | null = null;
  private scan: Generator<void, string> | null = null;
  private task: ReturnType<typeof runSliced> | null = null;
  private resolve: ((selected: boolean) => void) | null = null;
  private status: HTMLDivElement;
  private rectangle: RectangleSelection | null = null;
  private decorated = new Set<HTMLElement>();

  constructor(private element: HTMLElement) {
    this.status = element.ownerDocument.createElement("div");
    this.status.className = "term-selection-status";
    this.status.setAttribute("role", "status");
    element.appendChild(this.status);
    const doc = element.ownerDocument;
    doc.addEventListener("pointerdown", this.onPointerDown, true);
    doc.addEventListener("focusin", this.onFocus);
    doc.addEventListener("selectionchange", this.onSelectionChange);
  }

  get pending(): boolean {
    return this.resolve !== null;
  }

  get active(): boolean {
    return this.pending || this.text !== null;
  }

  /** Height the sticky status line adds to the terminal's scroll height. */
  get statusHeight(): number {
    return this.status.offsetHeight;
  }

  getText(): string | null {
    this.onSelectionChange();
    return this.text;
  }

  select(): Promise<boolean> {
    this.claim();
    this.status.textContent = "Selecting terminal text…";
    return new Promise((resolve) => {
      this.resolve = resolve;
    });
  }

  selectRectangle(rectangle: RectangleSelection): void {
    this.claim();
    this.rectangle = rectangle;
    this.text = rectangle.text;
  }

  paintRectangle(
    rows: Iterable<{ row: number; element: HTMLElement }>,
    charWidth: number,
  ): void {
    this.clearDecorations();
    if (!this.rectangle || charWidth <= 0) return;
    const first = this.rectangle.rows[0].row;
    for (const { row, element } of rows) {
      const range = this.rectangle.rows[row - first];
      if (!range) continue;
      element.classList.add("term-rectangle-row");
      element.style.setProperty(
        "--term-selection-left",
        `${range.left * charWidth}px`,
      );
      element.style.setProperty(
        "--term-selection-width",
        `${(range.right - range.left) * charWidth}px`,
      );
      this.decorated.add(element);
    }
  }

  private clearDecorations(): void {
    for (const element of this.decorated) {
      element.classList.remove("term-rectangle-row");
      element.style.removeProperty("--term-selection-left");
      element.style.removeProperty("--term-selection-width");
    }
    this.decorated.clear();
  }

  private claim(): void {
    const doc = this.element.ownerDocument;
    markSelectionChanged(doc);
    owners.get(doc)?.clear();
    this.clear();
    owners.set(doc, this);
    // Removing a collapsed textarea caret makes Chromium scroll it back into
    // view on the next key event, overriding the terminal's scroll position.
    if (selectionMayExist(doc)) {
      const native = doc.getSelection();
      if (native && !native.isCollapsed) {
        markSelectionChanged(doc);
        native.removeAllRanges();
      }
    }
  }

  /** WTerm calls this only once its current frame has painted. */
  resume(core: TerminalCore): void {
    if (!this.pending || this.scan) return;
    const scan = (this.scan = scanText(core));
    let text = "";
    this.task = runSliced(
      () => {
        try {
          const next = scan.next();
          if (next.done) text = next.value;
          return !!next.done;
        } catch {
          this.clear();
          this.status.textContent =
            "Unable to select all text. Select a smaller range to copy.";
          return true;
        }
      },
      () => {
        this.task = null;
        this.scan = null;
        this.text = text;
        this.element.classList.add("term-select-all");
        this.status.textContent = "";
        const resolve = this.resolve;
        this.resolve = null;
        resolve?.(true);
      },
    );
  }

  clear(message = ""): void {
    if (!this.active && !this.status.textContent && !message) return;
    this.task?.cancel();
    this.task = null;
    this.scan?.return("");
    this.scan = null;
    this.text = null;
    this.rectangle = null;
    this.clearDecorations();
    this.element.classList.remove("term-select-all");
    this.status.textContent = message;
    if (owners.get(this.element.ownerDocument) === this)
      owners.delete(this.element.ownerDocument);
    const resolve = this.resolve;
    this.resolve = null;
    resolve?.(false);
  }

  invalidate(): void {
    if (!this.active) return;
    this.clear(
      this.pending ? "Terminal changed. Select all again to copy." : "",
    );
  }

  private onPointerDown = (event: PointerEvent) => {
    // A secondary click should not discard a pending keyboard Copy.
    if (event.button === 2 && this.element.contains(event.target as Node))
      return;
    this.clear();
  };

  private onFocus = (event: FocusEvent) => {
    if (!this.element.contains(event.target as Node)) this.clear();
  };

  private onSelectionChange = () => {
    if (!this.active) return;
    const doc = this.element.ownerDocument;
    markSelectionChanged(doc);
    const active = doc.activeElement;
    if (
      active &&
      (active.tagName === "INPUT" || active.tagName === "TEXTAREA")
    ) {
      const input = active as HTMLInputElement | HTMLTextAreaElement;
      if (input.selectionStart !== input.selectionEnd) {
        this.clear();
        return;
      }
    }
    if (selectionMayExist(doc)) this.clear();
  };

  destroy(): void {
    this.clear();
    const doc = this.element.ownerDocument;
    doc.removeEventListener("pointerdown", this.onPointerDown, true);
    doc.removeEventListener("focusin", this.onFocus);
    doc.removeEventListener("selectionchange", this.onSelectionChange);
    this.status.remove();
  }
}
