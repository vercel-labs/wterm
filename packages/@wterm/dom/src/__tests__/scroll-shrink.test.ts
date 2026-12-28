import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import type { TerminalCore } from "@wterm/core";
import { WasmBridge } from "@wterm/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GhosttyCore } from "../../../ghostty/src/ghostty-core.js";
import { WTerm } from "../wterm.js";

const GHOSTTY_WASM_URL = "https://wterm.test/scroll-shrink-ghostty.wasm";
const ghosttyWasm = readFileSync(
  resolve(process.cwd(), "../ghostty/wasm/ghostty-vt.wasm"),
);

const CHAR_WIDTH = 8;
const ROW_HEIGHT = 17;
const PADDING = 12;

interface ScrollHost {
  element: HTMLDivElement;
  term: WTerm;
  core: TerminalCore;
  textarea: HTMLTextAreaElement;
  flushFrame: () => void;
  gridHeight: () => number;
  maxScrollTop: () => number;
  getFirstRowRectCalls: () => number;
  resetFirstRowRectCalls: () => void;
  cleanup: () => void;
}

async function createScrollHost(
  createCore: () => Promise<TerminalCore>,
  cols: number,
  rows: number,
): Promise<ScrollHost> {
  const frames = new Map<number, FrameRequestCallback>();
  let nextFrame = 1;
  vi.spyOn(globalThis, "requestAnimationFrame").mockImplementation((cb) => {
    const id = nextFrame++;
    frames.set(id, cb);
    return id;
  });
  vi.spyOn(globalThis, "cancelAnimationFrame").mockImplementation((id) => {
    frames.delete(id);
  });

  const element = document.createElement("div");
  element.style.padding = `${PADDING}px`;
  document.body.appendChild(element);

  let currentCols = cols;
  let currentRows = rows;
  let rawScrollTop = 0;
  let firstRowRectCalls = 0;

  const gridHeight = (): number => {
    const grid = element.querySelector(".term-grid");
    if (!grid) return 0;
    let total = 0;
    for (const child of Array.from(grid.children)) {
      const el = child as HTMLElement;
      if (el.classList.contains("term-scrollback-spacer")) {
        total += parseFloat(el.style.height) || 0;
      } else if (el.classList.contains("term-row")) {
        total += ROW_HEIGHT;
      }
    }
    return total;
  };

  const firstLiveRowTop = (): number => {
    const grid = element.querySelector(".term-grid");
    if (!grid) return PADDING;
    let top = PADDING;
    for (const child of Array.from(grid.children)) {
      const el = child as HTMLElement;
      if (el.classList.contains("term-scrollback-spacer")) {
        top += parseFloat(el.style.height) || 0;
      } else if (el.classList.contains("term-scrollback-row")) {
        top += ROW_HEIGHT;
      } else if (el.classList.contains("term-row")) {
        break;
      }
    }
    return top;
  };

  const clientHeight = () => PADDING * 2 + currentRows * ROW_HEIGHT;

  const scrollHeight = (): number => {
    const ta = element.querySelector("textarea");
    const taTop = ta ? parseFloat(ta.style.top) || 0 : 0;
    const taHeight = ta ? parseFloat(ta.style.height) || 1 : 0;
    return Math.max(PADDING * 2 + gridHeight(), taTop + taHeight);
  };

  const maxScrollTop = () => Math.max(0, scrollHeight() - clientHeight());

  Object.defineProperties(element, {
    clientHeight: { configurable: true, get: clientHeight },
    clientWidth: {
      configurable: true,
      get: () => PADDING * 2 + currentCols * CHAR_WIDTH,
    },
    scrollHeight: { configurable: true, get: scrollHeight },
    scrollTop: {
      configurable: true,
      get: () => Math.min(rawScrollTop, maxScrollTop()),
      set: (value: number) => {
        rawScrollTop = Math.max(0, Math.min(value, maxScrollTop()));
      },
    },
  });

  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(
    function (this: HTMLElement) {
      if (this === element) {
        return {
          left: 0,
          top: 0,
          right: PADDING * 2 + currentCols * CHAR_WIDTH,
          bottom: clientHeight(),
          width: PADDING * 2 + currentCols * CHAR_WIDTH,
          height: clientHeight(),
        } as DOMRect;
      }
      if (
        this.classList.contains("term-row") &&
        !this.classList.contains("term-scrollback-row") &&
        this.style.visibility !== "hidden"
      ) {
        firstRowRectCalls++;
        const top = firstLiveRowTop() - element.scrollTop;
        return {
          left: PADDING,
          top,
          right: PADDING + currentCols * CHAR_WIDTH,
          bottom: top + ROW_HEIGHT,
          width: currentCols * CHAR_WIDTH,
          height: ROW_HEIGHT,
        } as DOMRect;
      }
      return {
        left: 0,
        top: 0,
        right: CHAR_WIDTH,
        bottom: ROW_HEIGHT,
        width: CHAR_WIDTH,
        height: ROW_HEIGHT,
      } as DOMRect;
    },
  );

  const core = await createCore();
  const term = new WTerm(element, {
    core,
    cols,
    rows,
    autoResize: false,
    onResize: (nextCols, nextRows) => {
      currentCols = nextCols;
      currentRows = nextRows;
    },
  });
  await term.init();

  const flushFrame = () => {
    const callbacks = Array.from(frames.values());
    frames.clear();
    for (const cb of callbacks) cb(performance.now());
  };

  flushFrame();
  const textarea = element.querySelector("textarea")!;

  return {
    element,
    term,
    core,
    textarea,
    flushFrame,
    gridHeight,
    maxScrollTop,
    getFirstRowRectCalls: () => firstRowRectCalls,
    resetFirstRowRectCalls: () => {
      firstRowRectCalls = 0;
    },
    cleanup: () => {
      term.destroy();
      if ("dispose" in core && typeof core.dispose === "function")
        core.dispose();
      element.remove();
    },
  };
}

async function builtInCore(): Promise<TerminalCore> {
  return WasmBridge.load();
}

async function ghosttyCore(): Promise<TerminalCore> {
  return GhosttyCore.load({ wasmPath: GHOSTTY_WASM_URL });
}

describe("scrollHeight and textarea placement after buffer shrinks", () => {
  beforeEach(() => {
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response(ghosttyWasm, {
            headers: { "content-type": "application/wasm" },
          }),
      ),
    );
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  describe.each([
    ["built-in", builtInCore],
    ["Ghostty", ghosttyCore],
  ] as const)("%s core", (_name, createCore) => {
    it("unpins scrollHeight and scrollTop after ESC[3J ESC[H ESC[2J following focus()", async () => {
      const host = await createScrollHost(createCore, 40, 10);
      try {
        host.term.write(
          Array.from({ length: 400 }, (_, i) => `line ${i}\r\n`).join(""),
        );
        host.flushFrame();
        expect(host.core.getScrollbackCount()).toBeGreaterThan(300);

        host.term.focus();
        const deepTop = parseFloat(host.textarea.style.top);
        expect(deepTop).toBeGreaterThan(300 * ROW_HEIGHT);

        // Steady/growing writes do not trigger per-frame layout reads.
        host.resetFirstRowRectCalls();
        host.term.write("one more line\r\n");
        host.flushFrame();
        expect(host.getFirstRowRectCalls()).toBe(0);

        // Clear scrollback and active screen.
        host.term.write("\x1b[3J\x1b[H\x1b[2J");
        host.flushFrame();

        expect(host.core.getScrollbackCount()).toBe(0);
        expect(parseFloat(host.textarea.style.top)).toBe(PADDING);
        expect(host.element.scrollHeight).toBe(PADDING * 2 + 10 * ROW_HEIGHT);
        expect(host.element.scrollTop).toBe(0);
        expect(host.maxScrollTop()).toBe(0);

        // Typing triggers _scrollToBottom(); scrollTop must stay at 0.
        host.textarea.dispatchEvent(
          new KeyboardEvent("keydown", {
            key: "a",
            bubbles: true,
            cancelable: true,
          }),
        );
        expect(host.element.scrollTop).toBe(0);
      } finally {
        host.cleanup();
      }
    });

    it("unpins scrollHeight when focus() runs after ESC[3J before the frame paints", async () => {
      const host = await createScrollHost(createCore, 40, 10);
      try {
        host.term.write(
          Array.from({ length: 400 }, (_, i) => `line ${i}\r\n`).join(""),
        );
        host.flushFrame();
        expect(host.core.getScrollbackCount()).toBeGreaterThan(300);

        // Clear scrollback in the core, then focus() before rAF shrinks the DOM.
        host.term.write("\x1b[3J\x1b[H\x1b[2J");
        host.term.focus();
        expect(parseFloat(host.textarea.style.top)).toBeGreaterThan(
          300 * ROW_HEIGHT,
        );

        host.flushFrame();

        expect(parseFloat(host.textarea.style.top)).toBe(PADDING);
        expect(host.element.scrollHeight).toBe(PADDING * 2 + 10 * ROW_HEIGHT);
        expect(host.element.scrollTop).toBe(0);
        expect(host.maxScrollTop()).toBe(0);
      } finally {
        host.cleanup();
      }
    });

    it("unpins scrollHeight when reflow shrinks scrollback after focus()", async () => {
      const host = await createScrollHost(createCore, 20, 10);
      try {
        // 80-char lines wrap into 4 rows each at 20 cols -> ~400 scrollback rows.
        const longLine = "x".repeat(78);
        host.term.write(
          Array.from({ length: 120 }, () => `${longLine}\r\n`).join(""),
        );
        host.flushFrame();
        const beforeScrollback = host.core.getScrollbackCount();
        expect(beforeScrollback).toBeGreaterThan(300);

        host.term.focus();
        const deepTop = parseFloat(host.textarea.style.top);
        expect(deepTop).toBeGreaterThan(300 * ROW_HEIGHT);

        // Widening to 80 cols unwraps those lines and shrinks scrollback sharply.
        host.term.resize(80, 10);
        host.flushFrame();

        const afterScrollback = host.core.getScrollbackCount();
        expect(afterScrollback).toBeLessThan(beforeScrollback / 2);

        const expectedGridHeight = (afterScrollback + 10) * ROW_HEIGHT;
        const expectedScrollHeight = PADDING * 2 + expectedGridHeight;
        expect(parseFloat(host.textarea.style.top)).toBeLessThan(
          PADDING + expectedGridHeight,
        );
        expect(host.element.scrollHeight).toBe(expectedScrollHeight);
        expect(host.element.scrollTop).toBe(
          expectedScrollHeight - host.element.clientHeight,
        );

        // Typing must keep scrollTop at the real shrunk bottom, not blank space.
        host.textarea.dispatchEvent(
          new KeyboardEvent("keydown", {
            key: "a",
            bubbles: true,
            cancelable: true,
          }),
        );
        expect(host.element.scrollTop).toBe(
          expectedScrollHeight - host.element.clientHeight,
        );
      } finally {
        host.cleanup();
      }
    });

    it("unpins scrollHeight when focus() runs after reflow resize before the frame paints", async () => {
      const host = await createScrollHost(createCore, 20, 10);
      try {
        const longLine = "y".repeat(78);
        host.term.write(
          Array.from({ length: 120 }, () => `${longLine}\r\n`).join(""),
        );
        host.flushFrame();
        const beforeScrollback = host.core.getScrollbackCount();
        expect(beforeScrollback).toBeGreaterThan(300);

        host.term.resize(80, 10);
        host.term.focus();
        host.flushFrame();

        const afterScrollback = host.core.getScrollbackCount();
        expect(afterScrollback).toBeLessThan(beforeScrollback / 2);
        const expectedScrollHeight =
          PADDING * 2 + (afterScrollback + 10) * ROW_HEIGHT;
        expect(host.element.scrollHeight).toBe(expectedScrollHeight);
        expect(host.element.scrollTop).toBe(
          expectedScrollHeight - host.element.clientHeight,
        );
      } finally {
        host.cleanup();
      }
    });
  });

  describe("alternate screen entry from deep scrollback (Ghostty core)", () => {
    it("unpins scrollHeight and scrollTop on ESC[?1049h after focus()", async () => {
      const host = await createScrollHost(ghosttyCore, 40, 10);
      try {
        host.term.write(
          Array.from({ length: 400 }, (_, i) => `history ${i}\r\n`).join(""),
        );
        host.flushFrame();
        expect(host.core.getScrollbackCount()).toBeGreaterThan(300);

        host.term.focus();
        expect(parseFloat(host.textarea.style.top)).toBeGreaterThan(
          300 * ROW_HEIGHT,
        );

        host.term.write("\x1b[?1049h\x1b[Halt screen");
        host.flushFrame();

        expect(host.core.usingAltScreen()).toBe(true);
        expect(host.core.getScrollbackCount()).toBe(0);
        expect(parseFloat(host.textarea.style.top)).toBe(PADDING);
        expect(host.element.scrollHeight).toBe(PADDING * 2 + 10 * ROW_HEIGHT);
        expect(host.element.scrollTop).toBe(0);
        expect(host.maxScrollTop()).toBe(0);

        // Typing on the alternate screen must not scroll into empty space.
        host.textarea.dispatchEvent(
          new KeyboardEvent("keydown", {
            key: "j",
            bubbles: true,
            cancelable: true,
          }),
        );
        expect(host.element.scrollTop).toBe(0);

        // Leaving alternate screen restores deep scrollback cleanly without extra layout reads.
        host.term.write("\x1b[?1049l");
        host.flushFrame();
        expect(host.core.usingAltScreen()).toBe(false);
        expect(host.core.getScrollbackCount()).toBeGreaterThan(300);
        host.resetFirstRowRectCalls();
        host.term.write("after alt\r\n");
        host.flushFrame();
        expect(host.getFirstRowRectCalls()).toBe(0);
      } finally {
        host.cleanup();
      }
    });

    it("unpins scrollHeight when focus() runs after ESC[?1049h before the frame paints", async () => {
      const host = await createScrollHost(ghosttyCore, 40, 10);
      try {
        host.term.write(
          Array.from({ length: 400 }, (_, i) => `history ${i}\r\n`).join(""),
        );
        host.flushFrame();

        host.term.write("\x1b[?1049h\x1b[Halt screen");
        host.term.focus();
        host.flushFrame();

        expect(host.core.usingAltScreen()).toBe(true);
        expect(parseFloat(host.textarea.style.top)).toBe(PADDING);
        expect(host.element.scrollHeight).toBe(PADDING * 2 + 10 * ROW_HEIGHT);
        expect(host.element.scrollTop).toBe(0);
      } finally {
        host.cleanup();
      }
    });
  });
});
