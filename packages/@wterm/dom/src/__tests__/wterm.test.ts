import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import type {
  WasmBridge,
  TerminalCore,
  TerminalThemeColors,
} from "@wterm/core";

function createMockBridge(): WasmBridge {
  let cols = 80;
  let rows = 24;
  return {
    init: vi.fn((nextCols: number, nextRows: number) => {
      cols = nextCols;
      rows = nextRows;
    }),
    writeString: vi.fn(),
    writeRaw: vi.fn(),
    resize: vi.fn((nextCols: number, nextRows: number) => {
      cols = nextCols;
      rows = nextRows;
    }),
    getRows: vi.fn(() => rows),
    getCols: vi.fn(() => cols),
    getCell: vi.fn(() => ({ char: 0, fg: 256, bg: 256, flags: 0 })),
    isDirtyRow: vi.fn(() => true),
    clearDirty: vi.fn(),
    getCursor: vi.fn(() => ({ row: 0, col: 0, visible: true })),
    getScrollbackCount: vi.fn(() => 0),
    getScrollbackCell: vi.fn(() => ({ char: 0, fg: 256, bg: 256, flags: 0 })),
    getScrollbackLineLen: vi.fn(() => 0),
    getTitle: vi.fn(() => null),
    getBellCount: vi.fn(() => 0),
    getResponse: vi.fn(() => null),
    cursorKeysApp: vi.fn(() => false),
    bracketedPaste: vi.fn(() => false),
    usingAltScreen: vi.fn(() => false),
    mouseTracking: vi.fn(() => 0),
    mouseSgr: vi.fn(() => false),
    synchronizedOutput: vi.fn(() => false),
    getScrollbackDiscardedCount: vi.fn(() => 0),
  } as unknown as WasmBridge;
}

let mockBridge: WasmBridge;

vi.mock("@wterm/core", () => ({
  WasmBridge: {
    load: vi.fn(),
  },
}));

import { WasmBridge as MockedWasmBridge } from "@wterm/core";
import { WTerm } from "../wterm.js";
import { Renderer } from "../renderer.js";

describe("WTerm", () => {
  let element: HTMLDivElement;
  let initializedTerminals: Set<WTerm>;

  beforeEach(() => {
    initializedTerminals = new Set();
    const originalInit = WTerm.prototype.init;
    vi.spyOn(WTerm.prototype, "init").mockImplementation(function (
      this: WTerm,
    ) {
      initializedTerminals.add(this);
      return originalInit.call(this);
    });
    mockBridge = createMockBridge();
    vi.mocked(MockedWasmBridge.load).mockResolvedValue(mockBridge);

    element = document.createElement("div");
    document.body.appendChild(element);
  });

  afterEach(() => {
    for (const term of initializedTerminals) term.destroy();
    element.remove();
    vi.restoreAllMocks();
  });

  describe("scrollback lines", () => {
    it("hands the option to the core after init and skips repeat values", async () => {
      const apply = vi.fn();
      (mockBridge as TerminalCore).setScrollbackLines = apply;
      const term = new WTerm(element, {
        autoResize: false,
        scrollbackLines: 5000,
      });
      await term.init();
      expect(apply).toHaveBeenCalledWith(5000);
      expect(
        vi.mocked(mockBridge.init).mock.invocationCallOrder[0],
      ).toBeLessThan(apply.mock.invocationCallOrder[0]);
      term.setScrollbackLines(5000);
      expect(apply).toHaveBeenCalledTimes(1);
      term.setScrollbackLines(200);
      expect(apply).toHaveBeenLastCalledWith(200);
      term.destroy();
    });

    it("leaves the core's default alone when the option is omitted", async () => {
      const apply = vi.fn();
      (mockBridge as TerminalCore).setScrollbackLines = apply;
      const term = new WTerm(element, { autoResize: false });
      await term.init();
      expect(apply).not.toHaveBeenCalled();
      term.destroy();
    });

    it("rejects invalid counts and cores that cannot change their scrollback", async () => {
      for (const scrollbackLines of [-1, 1.5, Number.NaN])
        expect(
          () => new WTerm(element, { autoResize: false, scrollbackLines }),
        ).toThrow(RangeError);
      const term = new WTerm(element, {
        autoResize: false,
        scrollbackLines: 10,
      });
      await expect(term.init()).rejects.toThrow(/cannot change its scrollback/);
      term.destroy();
    });
  });

  describe("host theme colors", () => {
    const theme = (): TerminalThemeColors => ({
      foreground: 0x112233,
      background: 0xfafafa,
      cursor: 0x345678,
      palette: Array.from({ length: 16 }, (_, i) => i),
    });

    it("copies pre-init defaults and updates CSS without writing input or rebuilding the grid", async () => {
      const apply = vi.fn();
      (mockBridge as TerminalCore).setThemeColors = apply;
      const term = new WTerm(element, { autoResize: false });
      const colors = theme();
      term.setThemeColors(colors);
      (colors.palette as number[])[0] = 0xffffff;
      await term.init();
      expect(apply).toHaveBeenLastCalledWith(theme());
      const grid = element.querySelector(".term-grid");
      term.setThemeColors({ ...theme(), background: 0 });
      expect(element.style.getPropertyValue("--term-bg")).toBe("#000000");
      expect(element.style.getPropertyValue("--term-color-15")).toBe("#00000f");
      expect(element.querySelector(".term-grid")).toBe(grid);
      expect(mockBridge.writeString).not.toHaveBeenCalled();
      expect(mockBridge.writeRaw).not.toHaveBeenCalled();
      expect(mockBridge.resize).not.toHaveBeenCalled();
      term.destroy();
    });

    it("sends the core's color scheme report as soon as the theme changes", async () => {
      const replies = ["\x1b[?997;2n"];
      (mockBridge as TerminalCore).setThemeColors = vi.fn();
      mockBridge.getResponse = vi.fn(() => replies.shift() ?? null);
      const onData = vi.fn();
      const term = new WTerm(element, { autoResize: false, onData });
      await term.init();
      onData.mockClear();
      replies.push("\x1b[?997;2n");
      term.setThemeColors(theme());
      expect(onData).toHaveBeenCalledExactlyOnceWith("\x1b[?997;2n");
      replies.push("\x1b[?997;1n");
      term.setThemeColors(null);
      expect(onData).toHaveBeenLastCalledWith("\x1b[?997;1n");
      term.destroy();
    });

    it("supports cores without theme hooks and rejects invalid values before changing CSS", async () => {
      const term = new WTerm(element, { autoResize: false });
      await term.init();
      term.setThemeColors(theme());
      expect(element.style.getPropertyValue("--term-fg")).toBe("#112233");
      for (const colors of [
        { ...theme(), foreground: -1 },
        { ...theme(), background: NaN },
        { ...theme(), palette: [0] },
      ])
        expect(() => term.setThemeColors(colors)).toThrow(RangeError);
      expect(element.style.getPropertyValue("--term-fg")).toBe("#112233");
      term.destroy();
    });

    it("defers a theme repaint while a pane is paused", async () => {
      const term = new WTerm(element, {
        autoResize: false,
        renderingPaused: true,
      });
      await term.init();
      const render = vi.spyOn(Renderer.prototype, "render");
      term.setThemeColors(theme());
      await new Promise((resolve) => setTimeout(resolve, 40));
      expect(render).not.toHaveBeenCalled();
      term.setRenderingPaused(false);
      await new Promise((resolve) => setTimeout(resolve, 40));
      expect(render).toHaveBeenCalled();
      term.destroy();
    });
  });

  describe("constructor", () => {
    it("creates a term-grid container inside the element", () => {
      new WTerm(element);
      expect(element.querySelector(".term-grid")).not.toBeNull();
    });

    it("adds the wterm class to the element", () => {
      new WTerm(element);
      expect(element.classList.contains("wterm")).toBe(true);
    });

    it("adds cursor-blink class when option is set", () => {
      new WTerm(element, { cursorBlink: true });
      expect(element.classList.contains("cursor-blink")).toBe(true);
    });

    it("does not add cursor-blink class by default", () => {
      new WTerm(element);
      expect(element.classList.contains("cursor-blink")).toBe(false);
      expect(element.classList.contains("cursor-steady")).toBe(false);
    });

    it("forces a steady cursor when cursorBlink is explicitly false", () => {
      new WTerm(element, { cursorBlink: false });
      expect(element.classList.contains("cursor-blink")).toBe(false);
      expect(element.classList.contains("cursor-steady")).toBe(true);
    });

    it("defaults to 80 cols and 24 rows", () => {
      const term = new WTerm(element);
      expect(term.cols).toBe(80);
      expect(term.rows).toBe(24);
    });

    it("accepts custom cols and rows", () => {
      const term = new WTerm(element, { cols: 120, rows: 40 });
      expect(term.cols).toBe(120);
      expect(term.rows).toBe(40);
    });
  });

  describe("hyperlink activation", () => {
    it.each([
      ["MacIntel", "Meta", { key: "Meta", metaKey: true }],
      ["Win32", "Control", { key: "Control", ctrlKey: true }],
    ])("shows link affordance on %s while %s is held", (platform, _, init) => {
      vi.spyOn(window.navigator, "platform", "get").mockReturnValue(platform);
      const term = new WTerm(element, { autoResize: false });

      document.dispatchEvent(
        new KeyboardEvent("keydown", { bubbles: true, ...init }),
      );
      expect(element.classList.contains("link-modifier-active")).toBe(true);

      document.dispatchEvent(
        new KeyboardEvent("keyup", { bubbles: true, key: init.key }),
      );
      expect(element.classList.contains("link-modifier-active")).toBe(false);

      term.destroy();
    });

    it("clears link affordance on window blur and destroy", () => {
      vi.spyOn(window.navigator, "platform", "get").mockReturnValue("MacIntel");
      const term = new WTerm(element, { autoResize: false });

      document.dispatchEvent(
        new KeyboardEvent("keydown", {
          bubbles: true,
          key: "Meta",
          metaKey: true,
        }),
      );
      window.dispatchEvent(new Event("blur"));
      expect(element.classList.contains("link-modifier-active")).toBe(false);

      document.dispatchEvent(
        new KeyboardEvent("keydown", {
          bubbles: true,
          key: "Meta",
          metaKey: true,
        }),
      );
      term.destroy();
      expect(element.classList.contains("link-modifier-active")).toBe(false);

      document.dispatchEvent(
        new KeyboardEvent("keydown", {
          bubbles: true,
          key: "Control",
          ctrlKey: true,
        }),
      );
      expect(element.classList.contains("link-modifier-active")).toBe(false);
    });

    it("blocks plain link activation", async () => {
      const term = new WTerm(element, { autoResize: false });
      await term.init();
      const link = document.createElement("a");
      link.className = "term-link";
      element.querySelector(".term-grid")!.appendChild(link);

      const event = new MouseEvent("click", {
        bubbles: true,
        cancelable: true,
        detail: 1,
      });
      expect(link.dispatchEvent(event)).toBe(false);
      expect(event.defaultPrevented).toBe(true);
    });

    it.each([
      ["MacIntel", "Meta", { metaKey: true }],
      ["Win32", "Control", { ctrlKey: true }],
    ])(
      "keeps %s-click available on %s while mouse tracking is active",
      async (platform, _, init) => {
        vi.spyOn(window.navigator, "platform", "get").mockReturnValue(platform);
        vi.mocked(mockBridge.mouseTracking!).mockReturnValue(1002);
        vi.mocked(mockBridge.mouseSgr!).mockReturnValue(true);
        const term = new WTerm(element, { autoResize: false });
        await term.init();
        const link = document.createElement("a");
        link.className = "term-link";
        element.querySelector(".term-grid")!.appendChild(link);

        const event = new MouseEvent("click", {
          bubbles: true,
          cancelable: true,
          ...init,
        });
        expect(link.dispatchEvent(event)).toBe(true);
        expect(event.defaultPrevented).toBe(false);
      },
    );

    it.each([
      ["MacIntel", { ctrlKey: true }],
      ["Win32", { metaKey: true }],
    ])("blocks the non-native modifier on %s", async (platform, init) => {
      vi.spyOn(window.navigator, "platform", "get").mockReturnValue(platform);
      const term = new WTerm(element, { autoResize: false });
      await term.init();
      const link = document.createElement("a");
      link.className = "term-link";
      element.querySelector(".term-grid")!.appendChild(link);

      const event = new MouseEvent("click", {
        bubbles: true,
        cancelable: true,
        detail: 1,
        ...init,
      });
      expect(link.dispatchEvent(event)).toBe(false);
      expect(event.defaultPrevented).toBe(true);
    });

    it("keeps keyboard activation available", async () => {
      const term = new WTerm(element, { autoResize: false });
      await term.init();
      const link = document.createElement("a");
      link.className = "term-link";
      element.querySelector(".term-grid")!.appendChild(link);

      const event = new MouseEvent("click", {
        bubbles: true,
        cancelable: true,
        detail: 0,
      });
      expect(link.dispatchEvent(event)).toBe(true);
      expect(event.defaultPrevented).toBe(false);
    });
  });

  describe("init", () => {
    it.each([
      [{}, 100, 28],
      [{ cols: 60 }, 60, 28],
      [{ rows: 12 }, 100, 12],
      [{ cols: 60, rows: 12 }, 60, 12],
      [{ autoResize: false }, 80, 24],
    ])(
      "measures unspecified initial dimensions with %j",
      async (options, cols, rows) => {
        vi.spyOn(
          HTMLElement.prototype,
          "getBoundingClientRect",
        ).mockImplementation(function (this: HTMLElement) {
          return {
            width: this === element ? 800 : 8,
            height: this === element ? 600 : 20,
          } as DOMRect;
        });
        const onResize = vi.fn();
        const term = new WTerm(element, { ...options, onResize });
        await term.init();
        expect(mockBridge.init).toHaveBeenCalledExactlyOnceWith(cols, rows);
        expect(mockBridge.resize).not.toHaveBeenCalled();
        expect([term.cols, term.rows]).toEqual([cols, rows]);
        if (options.autoResize === false || (options.cols && options.rows))
          expect(onResize).not.toHaveBeenCalled();
        else expect(onResize).toHaveBeenCalledExactlyOnceWith(cols, rows);
        term.destroy();
      },
    );

    it("keeps fallback dimensions while hidden and fits after becoming visible", async () => {
      let visible = false;
      vi.spyOn(
        HTMLElement.prototype,
        "getBoundingClientRect",
      ).mockImplementation(function (this: HTMLElement) {
        return {
          width: visible ? (this === element ? 800 : 8) : 0,
          height: visible ? (this === element ? 600 : 20) : 0,
        } as DOMRect;
      });
      const term = new WTerm(element);
      await term.init();
      expect(mockBridge.init).toHaveBeenCalledExactlyOnceWith(80, 24);
      visible = true;
      term.fit();
      expect(mockBridge.resize).toHaveBeenCalledExactlyOnceWith(100, 28);
      term.destroy();
    });

    it("loads the WASM bridge and initializes it", async () => {
      const term = new WTerm(element);
      await term.init();

      expect(MockedWasmBridge.load).toHaveBeenCalledWith(undefined);
      expect(mockBridge.init).toHaveBeenCalledWith(80, 24);
    });

    it("passes wasmUrl to WasmBridge.load", async () => {
      const term = new WTerm(element, { wasmUrl: "/custom.wasm" });
      await term.init();

      expect(MockedWasmBridge.load).toHaveBeenCalledWith("/custom.wasm");
    });

    it("sets the bridge on the instance", async () => {
      const term = new WTerm(element);
      expect(term.bridge).toBeNull();
      await term.init();
      expect(term.bridge).toBe(mockBridge);
    });

    it("returns this for chaining", async () => {
      const term = new WTerm(element);
      const result = await term.init();
      expect(result).toBe(term);
    });

    it("creates row elements in the container", async () => {
      const term = new WTerm(element);
      await term.init();
      const rows = element.querySelectorAll(".term-row");
      expect(rows.length).toBe(24);
    });

    it("creates a hidden textarea for input", async () => {
      const term = new WTerm(element);
      await term.init();
      const textarea = element.querySelector("textarea");
      expect(textarea).not.toBeNull();
    });

    it("calls destroy and throws on WASM load failure", async () => {
      vi.mocked(MockedWasmBridge.load).mockRejectedValue(
        new Error("fetch failed"),
      );
      const term = new WTerm(element);

      await expect(term.init()).rejects.toThrow(
        "wterm: failed to initialize: fetch failed",
      );
      expect(element.innerHTML).toBe("");
    });

    it("skips setup if destroyed before load resolves", async () => {
      let resolveLoad: (bridge: WasmBridge) => void;
      vi.mocked(MockedWasmBridge.load).mockReturnValue(
        new Promise((resolve) => {
          resolveLoad = resolve;
        }),
      );

      const term = new WTerm(element);
      const initPromise = term.init();
      term.destroy();
      resolveLoad!(mockBridge);
      await initPromise;

      expect(mockBridge.init).not.toHaveBeenCalled();
    });
  });

  describe("write", () => {
    it("calls bridge.writeString for string data", async () => {
      const term = new WTerm(element, { autoResize: false });
      await term.init();
      term.write("hello");
      expect(mockBridge.writeString).toHaveBeenCalledWith(
        "hello",
        expect.any(Function),
      );
    });

    it("calls bridge.writeRaw for Uint8Array data", async () => {
      const term = new WTerm(element, { autoResize: false });
      await term.init();
      const bytes = new Uint8Array([0x1b, 0x5b, 0x41]);
      term.write(bytes);
      expect(mockBridge.writeRaw).toHaveBeenCalledWith(
        bytes,
        expect.any(Function),
      );
    });

    it("is a no-op before init", () => {
      const term = new WTerm(element);
      term.write("hello");
      expect(mockBridge.writeString).not.toHaveBeenCalled();
    });

    it("requests a frame immediately and coalesces writes until it paints", async () => {
      const callbacks: FrameRequestCallback[] = [];
      const requestAnimationFrame = vi
        .spyOn(globalThis, "requestAnimationFrame")
        .mockImplementation((callback) => {
          callbacks.push(callback);
          return callbacks.length;
        });
      const term = new WTerm(element, { autoResize: false });
      await term.init();
      requestAnimationFrame.mockClear();
      callbacks.length = 0;

      term.write("a");
      term.write("b");

      expect(requestAnimationFrame).toHaveBeenCalledTimes(1);
      callbacks[0](performance.now());
      expect(mockBridge.clearDirty).toHaveBeenCalledTimes(2);
    });

    it("answers Kitty pixel geometry queries from the terminal element", async () => {
      Object.defineProperty(element, "clientWidth", {
        configurable: true,
        value: 824,
      });
      Object.defineProperty(element, "clientHeight", {
        configurable: true,
        value: 432,
      });
      const onData = vi.fn();
      const term = new WTerm(element, { autoResize: false, onData });
      await term.init();
      onData.mockClear();
      (term as unknown as { _charWidth: number })._charWidth = 8;
      (term as unknown as { _rowHeight: number })._rowHeight = 17;

      term.write("\x1b[14t\x1b[16t");

      expect(onData.mock.calls).toEqual([
        ["\x1b[4;408;824t"],
        ["\x1b[6;17;8t"],
      ]);
    });

    it("answers a pixel query split across writes", async () => {
      Object.defineProperty(element, "clientWidth", {
        configurable: true,
        value: 800,
      });
      Object.defineProperty(element, "clientHeight", {
        configurable: true,
        value: 400,
      });
      const onData = vi.fn();
      const term = new WTerm(element, { autoResize: false, onData });
      await term.init();
      onData.mockClear();

      term.write("\x1b[");
      expect(onData).not.toHaveBeenCalled();

      term.write("14t");
      expect(onData).toHaveBeenCalledWith("\x1b[4;376;800t");

      term.write("x");
      expect(onData).toHaveBeenCalledTimes(1);
    });

    it.each(["text", "bytes", "mixed"] as const)(
      "preserves pixel query order at every pair of %s chunk boundaries",
      async (kind) => {
        const onData = vi.fn();
        const term = new WTerm(element, { autoResize: false, onData });
        await term.init();
        const encoder = new TextEncoder();
        // Restart at a second ESC, reject near matches, and recognize repeated
        // queries. Every pair includes empty writes and splits inside queries.
        const input = "\x1b\x1b[14t\x1b[16m\x1b[16t\x1b[14t";
        const expected = [14, 16, 14];
        const responses: number[] = [];
        onData.mockImplementation((data: string) => {
          responses.push(data.startsWith("\x1b[4;") ? 14 : 16);
        });
        try {
          for (let first = 0; first <= input.length; first++) {
            for (let second = first; second <= input.length; second++) {
              responses.length = 0;
              const chunks = [
                input.slice(0, first),
                input.slice(first, second),
                input.slice(second),
              ];
              chunks.forEach((chunk, i) =>
                term.write(
                  kind === "bytes" || (kind === "mixed" && i % 2 === 0)
                    ? encoder.encode(chunk)
                    : chunk,
                ),
              );
              expect(responses, `${first}, ${second}`).toEqual(expected);
            }
          }
        } finally {
          term.destroy();
        }
      },
    );

    it("keeps raw byte views intact without decoding ordinary output", async () => {
      const onData = vi.fn();
      const term = new WTerm(element, { autoResize: false, onData });
      await term.init();
      const storage = new TextEncoder().encode(
        "\x1b[14t" + "🙂色".repeat(8192) + "\x1b[16t",
      );
      const view = storage.subarray(5, storage.length - 5);
      const original = storage.slice();
      const decode = vi.spyOn(TextDecoder.prototype, "decode");
      try {
        term.write(view);
        expect(onData).not.toHaveBeenCalled();
        expect(mockBridge.writeRaw).toHaveBeenCalledWith(
          view,
          expect.any(Function),
        );
        expect(storage).toEqual(original);
        expect(decode).not.toHaveBeenCalled();

        // UTF-8 fragments must neither erase a later query nor join a stale
        // prefix to ASCII after an intervening byte.
        term.write("\x1b[");
        term.write(new Uint8Array([0xf0, 0x9f]));
        term.write(new Uint8Array([0x99, 0x82, 0x31, 0x34, 0x74]));
        expect(onData).not.toHaveBeenCalled();
        term.write(new TextEncoder().encode("色\x1b[1"));
        term.write("6t");
        expect(onData).toHaveBeenCalledTimes(1);
        expect(onData.mock.calls[0][0]).toMatch(/^\x1b\[6;/);
      } finally {
        term.destroy();
      }
    });
  });

  describe("shared frame scheduling", () => {
    let frames: Map<number, FrameRequestCallback>;
    let terminals: WTerm[];
    let hosts: HTMLDivElement[];

    function flushFrame() {
      const callbacks = Array.from(frames.values());
      frames.clear();
      for (const callback of callbacks) callback(performance.now());
    }

    async function createTerminal() {
      const host = document.createElement("div");
      document.body.appendChild(host);
      hosts.push(host);
      Object.defineProperties(host, {
        clientHeight: { configurable: true, value: 170 },
        scrollHeight: { configurable: true, get: () => 17432 },
      });
      host.scrollTop = 17262;
      const bridge = createMockBridge();
      vi.mocked(bridge.getScrollbackCount).mockReturnValue(1000);
      vi.mocked(MockedWasmBridge.load).mockResolvedValueOnce(bridge);
      const term = new WTerm(host, { autoResize: false });
      terminals.push(term);
      await term.init();
      return { term, host, bridge };
    }

    beforeEach(() => {
      frames = new Map();
      terminals = [];
      hosts = [];
      let nextFrame = 0;
      vi.spyOn(globalThis, "requestAnimationFrame").mockImplementation(
        (callback) => {
          const id = ++nextFrame;
          frames.set(id, callback);
          return id;
        },
      );
      vi.spyOn(globalThis, "cancelAnimationFrame").mockImplementation((id) => {
        frames.delete(id);
      });
      vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue({
        width: 8,
        height: 17,
      } as DOMRect);
    });

    afterEach(() => {
      for (const term of terminals) term.destroy();
      for (const host of hosts) host.remove();
    });

    it("shares a frame and reads every viewport before rendering, then applies scroll positions", async () => {
      const first = await createTerminal();
      const second = await createTerminal();
      flushFrame();
      const events: string[] = [];
      const panes = [first, second];
      let scrollHeight = 17432;
      for (const [index, { host }] of panes.entries()) {
        let scrollTop = 17262;
        Object.defineProperties(host, {
          scrollTop: {
            configurable: true,
            get: () => {
              events.push(`read:${index}:scrollTop`);
              return scrollTop;
            },
            set: (value: number) => {
              events.push(`scroll:${index}`);
              scrollTop = Math.min(value, scrollHeight - 170);
            },
          },
          clientHeight: {
            configurable: true,
            get: () => {
              events.push(`read:${index}:clientHeight`);
              return 170;
            },
          },
          scrollHeight: {
            configurable: true,
            get: () => {
              events.push(`read:${index}:scrollHeight`);
              return scrollHeight;
            },
          },
        });
      }
      const originalRender = Renderer.prototype.render;
      const render = vi
        .spyOn(Renderer.prototype, "render")
        .mockImplementation(function (this: Renderer, bridge, viewport) {
          events.push(
            `render:${panes.findIndex((pane) => pane.bridge === bridge)}`,
          );
          return originalRender.call(this, bridge, viewport);
        });
      vi.mocked(globalThis.requestAnimationFrame).mockClear();

      scrollHeight = 17449;
      vi.mocked(first.bridge.getScrollbackCount).mockReturnValue(1001);
      vi.mocked(second.bridge.getScrollbackCount).mockReturnValue(1001);
      first.term.write("first");
      second.term.write("second");
      first.term.write("more");

      expect(globalThis.requestAnimationFrame).toHaveBeenCalledTimes(1);
      expect(frames.size).toBe(1);
      expect(events).toEqual([]);
      events.length = 0;
      flushFrame();

      expect(render).toHaveBeenCalledTimes(2);
      const firstRender = events.indexOf("render:0");
      const lastRender = events.indexOf("render:1");
      expect(events.slice(0, firstRender)).toEqual(
        expect.arrayContaining([
          "read:0:scrollTop",
          "read:0:clientHeight",
          "read:1:scrollTop",
          "read:1:clientHeight",
        ]),
      );
      expect(events.slice(firstRender, lastRender + 1)).toEqual([
        "render:0",
        "render:1",
      ]);
      expect(events.filter((event) => event.startsWith("scroll:"))).toEqual([
        "scroll:0",
        "scroll:1",
      ]);
      expect(
        events.findIndex((event) => event.startsWith("scroll:")),
      ).toBeGreaterThan(lastRender);
      expect(first.host.scrollTop).toBe(17279);
      expect(second.host.scrollTop).toBe(17279);
      expect(frames.size).toBe(0);

      scrollHeight = 17466;
      vi.mocked(first.bridge.getScrollbackCount).mockReturnValue(1002);
      vi.mocked(second.bridge.getScrollbackCount).mockReturnValue(1002);
      first.term.write("grow again");
      second.term.write("grow again");
      flushFrame();

      expect(render).toHaveBeenCalledTimes(4);
      expect(first.host.scrollTop).toBe(17296);
      expect(second.host.scrollTop).toBe(17296);
      expect(frames.size).toBe(0);
    });

    it("renders a write that another terminal's callback makes mid-frame", async () => {
      const first = await createTerminal();
      const second = await createTerminal();
      flushFrame();
      first.term.write("first");
      second.term.write("second");
      vi.mocked(first.bridge.getResponse).mockReturnValueOnce("reply");
      first.term.onData = () => second.term.write("late");
      flushFrame();

      const render = vi.spyOn(Renderer.prototype, "render");
      flushFrame();
      expect(render).toHaveBeenCalledTimes(1);
      expect(render.mock.calls[0][0]).toBe(second.bridge);
    });

    it.each(["destroyed", "paused", "held"] as const)(
      "removes a %s terminal without dropping another terminal's queued render",
      async (state) => {
        const first = await createTerminal();
        const second = await createTerminal();
        flushFrame();
        const render = vi.spyOn(Renderer.prototype, "render");
        first.term.write("cancel me");
        second.term.write("keep me");

        if (state === "destroyed") first.term.destroy();
        else if (state === "paused") first.term.setRenderingPaused(true);
        else {
          vi.mocked(first.bridge.synchronizedOutput).mockReturnValue(true);
          first.term.write("hold");
        }
        flushFrame();

        expect(render).toHaveBeenCalledTimes(1);
        expect(render.mock.calls[0][0]).toBe(second.bridge);
        if (state !== "destroyed") {
          if (state === "paused") first.term.setRenderingPaused(false);
          else {
            vi.mocked(first.bridge.synchronizedOutput).mockReturnValue(false);
            first.term.write("release");
          }
          flushFrame();
          expect(render).toHaveBeenCalledTimes(2);
          expect(render.mock.calls[1][0]).toBe(first.bridge);
        }
        expect(frames.size).toBe(0);
      },
    );

    it.each([
      [0, 340],
      [3, 289],
      [30, 0],
    ])(
      "uses cached user scroll state during writes and anchors history after %i discarded rows",
      async (discarded, expectedScrollTop) => {
        const { term, host, bridge } = await createTerminal();
        flushFrame();
        host.scrollTop = 340;
        host.dispatchEvent(new Event("scroll"));
        flushFrame();
        const scrollHeight = vi.spyOn(host, "scrollHeight", "get");
        const render = vi.spyOn(Renderer.prototype, "render");
        vi.mocked(bridge.getScrollbackDiscardedCount!).mockReturnValue(
          discarded,
        );

        term.write("output");
        term.write(new Uint8Array([65]));

        expect(scrollHeight).not.toHaveBeenCalled();
        expect(host.scrollTop).toBe(340);
        flushFrame();

        expect(render).toHaveBeenCalledTimes(1);
        expect(render.mock.calls[0][1]?.scrollTop).toBe(expectedScrollTop);
        expect(host.scrollTop).toBe(expectedScrollTop);
        term.write("next frame");
        flushFrame();
        expect(host.scrollTop).toBe(expectedScrollTop);
        expect(frames.size).toBe(0);
      },
    );
  });

  describe("resize", () => {
    it("keeps fractional CSS row heights during initialization", async () => {
      vi.spyOn(
        HTMLElement.prototype,
        "getBoundingClientRect",
      ).mockImplementation(function (this: HTMLElement) {
        return {
          width: this.tagName === "SPAN" ? 8.5 : 850,
          height: this === element ? 390 : 19.5,
        } as DOMRect;
      });
      const term = new WTerm(element, { autoResize: false, rows: 20 });
      await term.init();
      expect(element.style.getPropertyValue("--term-row-height")).toBe(
        "19.5px",
      );
      expect(term.rows).toBe(20);
      term.destroy();
    });

    it("fits the content box using current fractional font metrics and ignores hidden or destroyed elements", async () => {
      const term = new WTerm(element, { autoResize: false });
      const resize = vi.spyOn(term, "resize");
      term.fit();
      expect(resize).not.toHaveBeenCalled();
      await term.init();
      const style = getComputedStyle(element);
      vi.spyOn(globalThis, "getComputedStyle").mockReturnValue({
        ...style,
        paddingTop: "5px",
        paddingBottom: "5px",
        paddingLeft: "10px",
        paddingRight: "10px",
        borderTopWidth: "2px",
        borderBottomWidth: "2px",
        borderLeftWidth: "2px",
        borderRightWidth: "2px",
      } as CSSStyleDeclaration);
      element.style.padding = "5px 10px";
      element.style.border = "2px solid";
      const bounds = vi
        .spyOn(element, "getBoundingClientRect")
        .mockReturnValue({ width: 824, height: 414 } as DOMRect);
      vi.spyOn(
        HTMLElement.prototype,
        "getBoundingClientRect",
      ).mockImplementation(function (this: HTMLElement) {
        return {
          width: this.tagName === "SPAN" ? 8.25 : 0,
          height: 17.5,
        } as DOMRect;
      });
      term.fit();
      expect(resize).toHaveBeenLastCalledWith(96, 22);
      term.fit();
      expect(resize).toHaveBeenCalledTimes(1);
      Object.defineProperty(element, "offsetWidth", { value: 824 });
      Object.defineProperty(element, "clientWidth", { value: 805 });
      term.fit();
      expect(resize).toHaveBeenLastCalledWith(95, 22);
      bounds.mockReturnValue({ width: 0, height: 0 } as DOMRect);
      term.fit();
      expect(resize).toHaveBeenCalledTimes(2);
      bounds.mockReturnValue({ width: 924, height: 514 } as DOMRect);
      term.destroy();
      term.fit();
      expect(resize).toHaveBeenCalledTimes(2);
    });

    it("uses the core's applied dimensions after initialization", async () => {
      const onResize = vi.fn();
      vi.mocked(mockBridge.init).mockImplementation(() => {
        vi.mocked(mockBridge.getCols).mockReturnValue(256);
        vi.mocked(mockBridge.getRows).mockReturnValue(120);
      });
      const term = new WTerm(element, {
        cols: 320,
        rows: 120,
        autoResize: false,
        onResize,
      });
      await term.init();

      expect(mockBridge.init).toHaveBeenCalledWith(320, 120);
      expect(term.cols).toBe(256);
      expect(term.rows).toBe(120);
      expect(onResize).toHaveBeenCalledExactlyOnceWith(256, 120);
      expect(element.querySelectorAll(".term-row")).toHaveLength(120);
    });

    it("renders and reports the dimensions applied by the core", async () => {
      const onResize = vi.fn();
      const term = new WTerm(element, { autoResize: false, onResize });
      await term.init();
      vi.mocked(mockBridge.resize).mockImplementation(() => {
        vi.mocked(mockBridge.getCols).mockReturnValue(256);
        vi.mocked(mockBridge.getRows).mockReturnValue(40);
      });

      term.resize(320, 40);

      expect(mockBridge.resize).toHaveBeenCalledWith(320, 40);
      expect(term.cols).toBe(256);
      expect(term.rows).toBe(40);
      expect(onResize).toHaveBeenCalledWith(256, 40);
      await new Promise(requestAnimationFrame);
      expect(element.querySelectorAll(".term-row")).toHaveLength(40);
    });

    it("falls back to DOM rows when WebGL2 is unavailable", async () => {
      const term = new WTerm(element, { autoResize: false, renderer: "webgl" });
      await term.init();
      term.write("hello");
      await new Promise(requestAnimationFrame);
      expect(element.querySelectorAll(".term-row").length).toBeGreaterThan(0);
      expect(element.querySelector(".term-gpu-canvas")).toBeNull();
      term.destroy();
    });

    it("updates cols and rows", async () => {
      const term = new WTerm(element, { autoResize: false });
      await term.init();
      term.resize(120, 40);
      expect(term.cols).toBe(120);
      expect(term.rows).toBe(40);
    });

    it("calls bridge.resize", async () => {
      const term = new WTerm(element, { autoResize: false });
      await term.init();
      term.resize(120, 40);
      expect(mockBridge.resize).toHaveBeenCalledWith(120, 40);
    });

    it("fires the onResize callback", async () => {
      const onResize = vi.fn();
      const term = new WTerm(element, { autoResize: false, onResize });
      await term.init();
      term.resize(100, 30);
      expect(onResize).toHaveBeenCalledWith(100, 30);
    });

    it("preserves the scroll offset while rebuilding virtualized rows", async () => {
      vi.mocked(mockBridge.getScrollbackCount).mockReturnValue(100);
      vi.mocked(mockBridge.getCols).mockReturnValue(100);
      vi.mocked(mockBridge.getRows).mockReturnValue(30);
      vi.spyOn(globalThis, "requestAnimationFrame").mockImplementation((cb) => {
        cb(performance.now());
        return 1;
      });
      const originalSetup = Renderer.prototype.setup;
      vi.spyOn(Renderer.prototype, "setup").mockImplementation(
        function (cols, rows) {
          originalSetup.call(this, cols, rows);
          element.scrollTop = 0;
        },
      );
      const render = vi.spyOn(Renderer.prototype, "render");
      Object.defineProperty(element, "clientHeight", {
        configurable: true,
        value: 170,
      });
      Object.defineProperty(element, "scrollHeight", {
        configurable: true,
        value: 2210,
      });

      const term = new WTerm(element, { autoResize: false });
      await term.init();
      (term as unknown as { _rowHeight: number })._rowHeight = 17;
      element.scrollTop = 600;
      render.mockClear();

      term.resize(100, 30);

      expect(render.mock.calls[0][1]?.scrollTop).toBe(600);
      expect(element.scrollTop).toBe(600);
    });

    it("keeps the original scroll offset across coalesced resizes", async () => {
      vi.mocked(mockBridge.getScrollbackCount).mockReturnValue(100);
      vi.mocked(mockBridge.getCols).mockReturnValue(120);
      vi.mocked(mockBridge.getRows).mockReturnValue(40);
      let renderFrame: FrameRequestCallback | undefined;
      vi.spyOn(globalThis, "requestAnimationFrame").mockImplementation((cb) => {
        renderFrame = cb;
        return 1;
      });
      const originalSetup = Renderer.prototype.setup;
      vi.spyOn(Renderer.prototype, "setup").mockImplementation(
        function (cols, rows) {
          originalSetup.call(this, cols, rows);
          element.scrollTop = 0;
        },
      );
      const render = vi.spyOn(Renderer.prototype, "render");
      Object.defineProperty(element, "clientHeight", {
        configurable: true,
        value: 170,
      });
      Object.defineProperty(element, "scrollHeight", {
        configurable: true,
        value: 2210,
      });

      const term = new WTerm(element, { autoResize: false });
      await term.init();
      (term as unknown as { _rowHeight: number })._rowHeight = 17;
      element.scrollTop = 600;
      render.mockClear();

      term.resize(100, 30);
      term.resize(120, 40);
      renderFrame?.(performance.now());

      expect(render.mock.calls[0][1]?.scrollTop).toBe(600);
      expect(element.scrollTop).toBe(600);
    });

    it("is a no-op before init", () => {
      const term = new WTerm(element);
      term.resize(120, 40);
      expect(mockBridge.resize).not.toHaveBeenCalled();
    });
  });

  describe("focus", () => {
    it("focuses the internal textarea after init", async () => {
      const term = new WTerm(element, { autoResize: false });
      await term.init();
      const textarea = element.querySelector("textarea")!;
      const focusSpy = vi.spyOn(textarea, "focus");
      term.focus();
      expect(focusSpy).toHaveBeenCalled();
    });

    it("focuses the element itself before init", () => {
      const term = new WTerm(element);
      const focusSpy = vi.spyOn(element, "focus");
      term.focus();
      expect(focusSpy).toHaveBeenCalled();
    });

    it("keeps the scroll position when focus reporting is enabled", async () => {
      const onData = vi.fn();
      (mockBridge as TerminalCore).focusEvents = () => true;
      Object.defineProperty(element, "clientHeight", {
        configurable: true,
        value: 200,
      });
      Object.defineProperty(element, "scrollHeight", {
        configurable: true,
        value: 2023,
      });
      let scrollTop = 60;
      Object.defineProperty(element, "scrollTop", {
        configurable: true,
        get: () => scrollTop,
        set: (value: number) => {
          scrollTop = Math.min(value, 1823);
        },
      });
      const term = new WTerm(element, { autoResize: false, onData });
      await term.init();
      onData.mockClear();
      scrollTop = 60;
      const textarea = element.querySelector("textarea")!;

      textarea.blur();
      expect(onData).toHaveBeenLastCalledWith("\x1b[O");
      expect(scrollTop).toBe(60);

      term.focus();
      expect(onData).toHaveBeenLastCalledWith("\x1b[I");
      expect(scrollTop).toBe(60);
    });
  });

  describe("onData echo fallback", () => {
    it("echoes input back via write when onData is null", async () => {
      const term = new WTerm(element, { autoResize: false });
      await term.init();

      const textarea = element.querySelector("textarea")!;
      textarea.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "a",
          bubbles: true,
          cancelable: true,
        }),
      );

      expect(mockBridge.writeString).toHaveBeenCalledWith(
        "a",
        expect.any(Function),
      );
    });

    it("calls onData instead of write when provided", async () => {
      const onData = vi.fn();
      const term = new WTerm(element, { autoResize: false, onData });
      await term.init();

      const textarea = element.querySelector("textarea")!;
      textarea.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "a",
          bubbles: true,
          cancelable: true,
        }),
      );

      expect(onData).toHaveBeenCalledWith("a");
      expect(mockBridge.writeString).not.toHaveBeenCalled();
    });
  });

  describe("onTitle callback", () => {
    it("fires when the bridge reports a title change", async () => {
      const onTitle = vi.fn();
      vi.mocked(mockBridge.getTitle).mockReturnValue("my title");

      const term = new WTerm(element, { autoResize: false, onTitle });
      await term.init();

      expect(onTitle).toHaveBeenCalledWith("my title");
    });

    it("does not fire when title is null", async () => {
      const onTitle = vi.fn();
      vi.mocked(mockBridge.getTitle).mockReturnValue(null);

      const term = new WTerm(element, { autoResize: false, onTitle });
      await term.init();

      expect(onTitle).not.toHaveBeenCalled();
    });
  });

  describe("paused rendering", () => {
    beforeEach(() => {
      vi.useFakeTimers();
    });
    afterEach(() => {
      vi.useRealTimers();
    });

    it("cancels queued paint, parses all writes, and paints the latest state once on resume", async () => {
      const term = new WTerm(element, { autoResize: false });
      await term.init();
      const render = vi.spyOn(
        (term as unknown as { renderer: Renderer }).renderer,
        "render",
      );
      term.write("queued");
      term.setRenderingPaused(true);
      for (let i = 0; i < 100; i++) term.write(String(i));
      await vi.runAllTimersAsync();
      expect(mockBridge.writeString).toHaveBeenCalledTimes(101);
      expect(render).not.toHaveBeenCalled();
      term.setRenderingPaused(false);
      term.setRenderingPaused(false);
      await vi.runAllTimersAsync();
      expect(render).toHaveBeenCalledTimes(1);
      term.destroy();
    });

    it("can initialize paused and still deliver replies, titles, bells, and resize", async () => {
      const onData = vi.fn(),
        onTitle = vi.fn(),
        onBell = vi.fn(),
        onResize = vi.fn();
      const term = new WTerm(element, {
        autoResize: false,
        renderingPaused: true,
        onData,
        onTitle,
        onBell,
        onResize,
      });
      await term.init();
      expect(mockBridge.clearDirty).not.toHaveBeenCalled();
      const render = vi.spyOn(
        (term as unknown as { renderer: Renderer }).renderer,
        "render",
      );
      vi.mocked(mockBridge.getResponse).mockReturnValueOnce("reply");
      vi.mocked(mockBridge.getTitle).mockReturnValueOnce("background title");
      vi.mocked(mockBridge.getBellCount).mockReturnValueOnce(2);
      term.write(new Uint8Array([65]));
      term.resize(100, 30);
      await vi.runAllTimersAsync();
      expect(mockBridge.writeRaw).toHaveBeenCalledWith(
        new Uint8Array([65]),
        expect.any(Function),
      );
      expect(onData).toHaveBeenCalledWith("reply");
      expect(onTitle).toHaveBeenCalledExactlyOnceWith("background title");
      expect(onBell).toHaveBeenCalledExactlyOnceWith(2);
      expect(onResize).toHaveBeenCalledWith(100, 30);
      expect(render).not.toHaveBeenCalled();
      expect(element.querySelectorAll(".term-row")).toHaveLength(24);
      term.setRenderingPaused(false);
      await vi.runAllTimersAsync();
      expect(render).toHaveBeenCalledTimes(1);
      expect(element.querySelectorAll(".term-row")).toHaveLength(30);
      term.destroy();
    });

    it("pauses hidden documents and does not override an explicitly paused pane", async () => {
      const visibility = vi
        .spyOn(document, "visibilityState", "get")
        .mockReturnValue("visible");
      const term = new WTerm(element, { autoResize: false });
      await term.init();
      const render = vi.spyOn(
        (term as unknown as { renderer: Renderer }).renderer,
        "render",
      );
      term.write("pending");
      visibility.mockReturnValue("hidden");
      document.dispatchEvent(new Event("visibilitychange"));
      term.write("background");
      await vi.runAllTimersAsync();
      expect(render).not.toHaveBeenCalled();
      term.setRenderingPaused(true);
      visibility.mockReturnValue("visible");
      document.dispatchEvent(new Event("visibilitychange"));
      await vi.runAllTimersAsync();
      expect(render).not.toHaveBeenCalled();
      term.setRenderingPaused(false);
      await vi.runAllTimersAsync();
      expect(render).toHaveBeenCalledTimes(1);
      term.destroy();
      document.dispatchEvent(new Event("visibilitychange"));
      await vi.runAllTimersAsync();
      expect(render).toHaveBeenCalledTimes(1);
    });

    it("does not let the synchronized-output fallback paint a paused pane", async () => {
      const term = new WTerm(element, { autoResize: false });
      await term.init();
      const render = vi.spyOn(
        (term as unknown as { renderer: Renderer }).renderer,
        "render",
      );
      term.setRenderingPaused(true);
      vi.mocked(mockBridge.synchronizedOutput).mockReturnValue(true);
      term.write("held");
      term.resize(90, 20);
      await vi.advanceTimersByTimeAsync(1001);
      expect(render).not.toHaveBeenCalled();
      term.setRenderingPaused(false);
      await vi.runAllTimersAsync();
      expect(render).toHaveBeenCalledTimes(1);
      expect(element.querySelectorAll(".term-row")).toHaveLength(20);
      term.destroy();
    });

    it("continues holding a synchronized update when a pane resumes before its deadline", async () => {
      const term = new WTerm(element, {
        autoResize: false,
        renderingPaused: true,
      });
      await term.init();
      const render = vi.spyOn(
        (term as unknown as { renderer: Renderer }).renderer,
        "render",
      );
      vi.mocked(mockBridge.synchronizedOutput).mockReturnValue(true);
      term.write("held");
      term.setRenderingPaused(false);
      await vi.advanceTimersByTimeAsync(100);
      expect(render).not.toHaveBeenCalled();
      vi.mocked(mockBridge.synchronizedOutput).mockReturnValue(false);
      term.write("end");
      await vi.runAllTimersAsync();
      expect(render).toHaveBeenCalledTimes(1);
      term.destroy();
    });

    it("waits for paint before readText and cancels pending captures on destroy", async () => {
      const term = new WTerm(element, {
        autoResize: false,
        renderingPaused: true,
      });
      await term.init();
      const captured = vi.fn();
      const text = term.readText().then(captured);
      await vi.runAllTimersAsync();
      expect(captured).not.toHaveBeenCalled();
      term.setRenderingPaused(false);
      await vi.runAllTimersAsync();
      await text;
      expect(captured).toHaveBeenCalledOnce();
      term.setRenderingPaused(true);
      const cancelled = expect(term.readText()).rejects.toMatchObject({
        name: "AbortError",
      });
      term.destroy();
      await cancelled;
      term.setRenderingPaused(false);
      await vi.runAllTimersAsync();
      expect(element.children).toHaveLength(0);
    });
  });

  describe("onBell callback", () => {
    it("delivers the pending count as output is written", async () => {
      const onBell = vi.fn();
      const term = new WTerm(element, { autoResize: false, onBell });
      await term.init();
      vi.mocked(mockBridge.getBellCount).mockReturnValueOnce(3);

      term.write("bells");

      expect(onBell).toHaveBeenCalledExactlyOnceWith(3);
      expect(mockBridge.getBellCount).toHaveBeenCalled();
    });

    it("delivers a bell even while synchronized output holds painting", async () => {
      const onBell = vi.fn();
      const term = new WTerm(element, { autoResize: false, onBell });
      await term.init();
      vi.mocked(mockBridge.synchronizedOutput).mockReturnValue(true);
      vi.mocked(mockBridge.getBellCount).mockReturnValueOnce(1);

      term.write("\x1b[?2026h\x07");

      expect(onBell).toHaveBeenCalledExactlyOnceWith(1);
    });

    it("continues draining and painting when the bell handler throws", async () => {
      const error = new Error("bell handler failed");
      const onBell = vi.fn(() => {
        throw error;
      });
      const term = new WTerm(element, { autoResize: false, onBell });
      await term.init();
      const scheduleRender = vi.spyOn(
        term as unknown as { _scheduleRender(): void },
        "_scheduleRender",
      );
      vi.mocked(mockBridge.getBellCount)
        .mockReturnValueOnce(1)
        .mockReturnValueOnce(2);
      vi.mocked(mockBridge.writeString).mockImplementation(
        (_data, afterChunk) => {
          afterChunk?.();
          afterChunk?.();
        },
      );

      expect(() => term.write("\x07")).toThrow(error);
      expect(scheduleRender).toHaveBeenCalled();
      expect(onBell.mock.calls).toEqual([[1], [2]]);
    });
  });

  describe("application clipboard requests", () => {
    it("consumes ignored requests and delivers only new writes to the current handler, even when paint is paused", async () => {
      const getClipboardWrite = vi
        .fn<() => string | null>()
        .mockReturnValue(null);
      Object.assign(mockBridge, { getClipboardWrite });
      const term = new WTerm(element, {
        autoResize: false,
        renderingPaused: true,
      });
      await term.init();
      getClipboardWrite.mockReturnValueOnce("ignored");
      term.write("output");
      const onClipboardWrite = vi.fn();
      term.onClipboardWrite = onClipboardWrite;
      term.write("more output");
      expect(onClipboardWrite).not.toHaveBeenCalled();
      getClipboardWrite.mockReturnValueOnce("");
      vi.mocked(mockBridge.synchronizedOutput).mockReturnValue(true);
      term.write("clear");
      expect(onClipboardWrite).toHaveBeenCalledExactlyOnceWith("");
      term.destroy();
      getClipboardWrite.mockReturnValueOnce("destroyed");
      term.write("late");
      expect(onClipboardWrite).toHaveBeenCalledTimes(1);
    });

    it("finishes processing output and replies before surfacing a host callback error", async () => {
      const error = new Error("host policy failed");
      const getClipboardWrite = vi
        .fn<() => string | null>()
        .mockReturnValue(null);
      Object.assign(mockBridge, { getClipboardWrite });
      const onData = vi.fn();
      const onClipboardWrite = vi.fn(() => {
        throw error;
      });
      const term = new WTerm(element, {
        autoResize: false,
        onData,
        onClipboardWrite,
      });
      await term.init();
      getClipboardWrite
        .mockReturnValueOnce("first")
        .mockReturnValueOnce("second");
      vi.mocked(mockBridge.writeString).mockImplementation(
        (_text, afterChunk) => {
          afterChunk?.();
          vi.mocked(mockBridge.getResponse).mockReturnValueOnce("reply");
          afterChunk?.();
        },
      );
      expect(() => term.write("output")).toThrow(error);
      expect(onClipboardWrite.mock.calls).toEqual([["first"], ["second"]]);
      expect(onData).toHaveBeenCalledExactlyOnceWith("reply");
      term.destroy();
    });
  });

  describe("prompt navigation", () => {
    it("keeps the viewport on Kitty modifier reports and key releases while delivering their bytes", async () => {
      Object.assign(mockBridge, { kittyKeyboardFlags: () => 11 });
      Object.defineProperty(element, "scrollHeight", {
        configurable: true,
        value: 10000,
      });
      Object.defineProperty(element, "clientHeight", {
        configurable: true,
        value: 300,
      });
      const received: string[] = [];
      const term = new WTerm(element, {
        autoResize: false,
        onData: (data) => received.push(data),
      });
      await term.init();
      const input = element.querySelector("textarea")!;
      element.scrollTop = 500;
      input.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "Control",
          code: "ControlLeft",
          ctrlKey: true,
          bubbles: true,
        }),
      );
      input.dispatchEvent(
        new KeyboardEvent("keyup", {
          key: "Control",
          code: "ControlLeft",
          bubbles: true,
        }),
      );
      expect(element.scrollTop).toBe(500);
      expect(received).toEqual(["\x1b[57442;5u", "\x1b[57442;1:3u"]);
      input.dispatchEvent(
        new KeyboardEvent("keydown", { key: "a", code: "KeyA", bubbles: true }),
      );
      expect(element.scrollTop).toBe(10000);
      element.scrollTop = 500;
      input.dispatchEvent(
        new KeyboardEvent("keyup", { key: "a", code: "KeyA", bubbles: true }),
      );
      expect(element.scrollTop).toBe(500);
      expect(received.slice(-2)).toEqual(["\x1b[97u", "\x1b[97;1:3u"]);
      term.destroy();
    });

    it("uses the visible retained row without sending input, changing focus, or clearing selection", async () => {
      Object.defineProperty(element, "scrollHeight", {
        configurable: true,
        value: 10000,
      });
      Object.defineProperty(element, "clientHeight", {
        configurable: true,
        value: 300,
      });
      element.scrollTop = 1000;
      const findPrompt = vi.fn().mockReturnValue(10);
      Object.assign(mockBridge, { findPrompt });
      vi.mocked(mockBridge.getScrollbackCount).mockReturnValue(100);
      const term = new WTerm(element, { autoResize: false, onData: vi.fn() });
      await term.init();
      vi.spyOn(Renderer.prototype, "dragPositionAt").mockReturnValue({
        row: 50,
        col: 0,
      });
      const selection = vi.spyOn(term, "clearSelection");
      const focused = document.activeElement;
      expect(term.scrollToPrompt(-1)).toBe(true);
      expect(findPrompt).toHaveBeenCalledExactlyOnceWith(50, -1);
      expect(document.activeElement).toBe(focused);
      expect(term.onData).not.toHaveBeenCalled();
      expect(mockBridge.writeString).not.toHaveBeenCalled();
      expect(selection).not.toHaveBeenCalled();
      term.destroy();
    });

    it("leaves unsupported, hidden, synchronized, alternate and destroyed terminals alone", async () => {
      const term = new WTerm(element, { autoResize: false });
      expect(term.scrollToPrompt(-1)).toBe(false);
      await term.init();
      expect(term.scrollToPrompt(-1)).toBe(false);
      const findPrompt = vi.fn().mockReturnValue(1);
      Object.assign(mockBridge, { findPrompt });
      term.setRenderingPaused(true);
      expect(term.scrollToPrompt(-1)).toBe(false);
      term.setRenderingPaused(false);
      vi.mocked(mockBridge.usingAltScreen).mockReturnValue(true);
      expect(term.scrollToPrompt(-1)).toBe(false);
      vi.mocked(mockBridge.usingAltScreen).mockReturnValue(false);
      vi.mocked(mockBridge.synchronizedOutput).mockReturnValue(true);
      term.write("held");
      expect(term.scrollToPrompt(-1)).toBe(false);
      expect(term.scrollToPrompt(0 as 1)).toBe(false);
      term.destroy();
      expect(term.scrollToPrompt(-1)).toBe(false);
      expect(findPrompt).not.toHaveBeenCalled();
    });
  });

  describe("scrollToRow", () => {
    let frames: Map<number, FrameRequestCallback>;

    function flushFrame(): void {
      const callbacks = Array.from(frames.values());
      frames.clear();
      for (const callback of callbacks) callback(performance.now());
    }

    function createHistoryHost(scrollbackCount: number, rows = 24) {
      const rowHeight = 17;
      const padding = 24;
      const clientHeight = 170;
      let currentScrollback = scrollbackCount;
      let currentRows = rows;
      let discarded = 0;
      let scrollTop =
        (currentScrollback + currentRows) * rowHeight + padding - clientHeight;
      const events: string[] = [];

      const maxScroll = () =>
        Math.max(
          0,
          (currentScrollback + currentRows) * rowHeight +
            padding -
            clientHeight,
        );

      Object.defineProperties(element, {
        clientHeight: { configurable: true, get: () => clientHeight },
        scrollHeight: {
          configurable: true,
          get: () => (currentScrollback + currentRows) * rowHeight + padding,
        },
        scrollTop: {
          configurable: true,
          get: () => scrollTop,
          set: (value: number) => {
            events.push(`scrollTop:${value}`);
            scrollTop = Math.max(0, Math.min(value, maxScroll()));
          },
        },
      });

      vi.mocked(mockBridge.getRows).mockImplementation(() => currentRows);
      vi.mocked(mockBridge.resize).mockImplementation((_cols, nextRows) => {
        currentRows = nextRows;
      });
      vi.mocked(mockBridge.getScrollbackCount).mockImplementation(
        () => currentScrollback,
      );
      vi.mocked(mockBridge.getScrollbackDiscardedCount!).mockImplementation(
        () => discarded,
      );
      vi.mocked(mockBridge.getScrollbackLineLen).mockImplementation(
        (offset) => {
          const rowIndex = currentScrollback - 1 - offset;
          return `row-${rowIndex}`.length;
        },
      );
      vi.mocked(mockBridge.getScrollbackCell).mockImplementation(
        (offset, col) => {
          const rowIndex = currentScrollback - 1 - offset;
          const label = `row-${rowIndex}`;
          return {
            char: col < label.length ? label.charCodeAt(col) : 0,
            fg: 256,
            bg: 256,
            flags: 0,
          };
        },
      );

      return {
        events,
        maxScroll,
        setScrollbackCount: (count: number) => {
          currentScrollback = count;
        },
        setDiscardedCount: (count: number) => {
          discarded = count;
        },
        setUserScrollTop: (value: number) => {
          scrollTop = Math.max(0, Math.min(value, maxScroll()));
          element.dispatchEvent(new Event("scroll"));
        },
      };
    }

    beforeEach(() => {
      frames = new Map();
      let nextFrame = 0;
      vi.spyOn(globalThis, "requestAnimationFrame").mockImplementation(
        (callback) => {
          const id = ++nextFrame;
          frames.set(id, callback);
          return id;
        },
      );
      vi.spyOn(globalThis, "cancelAnimationFrame").mockImplementation((id) => {
        frames.delete(id);
      });
      vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue({
        width: 8,
        height: 17,
      } as DOMRect);
    });

    it("mounts distant history rows in the same render frame before moving scrollTop", async () => {
      const host = createHistoryHost(500);
      const term = new WTerm(element, { autoResize: false });
      await term.init();
      flushFrame();

      const mountedBefore = Array.from(
        element.querySelectorAll(".term-scrollback-row"),
      ).map((row) => row.textContent?.trim());
      expect(mountedBefore).not.toContain("row-40");

      const originalRender = Renderer.prototype.render;
      const renderSpy = vi
        .spyOn(Renderer.prototype, "render")
        .mockImplementation(function (this: Renderer, core, viewport) {
          host.events.push(`render:${viewport?.scrollTop}`);
          return originalRender.call(this, core, viewport);
        });
      host.events.length = 0;

      term.scrollToRow(40);
      flushFrame();

      expect(renderSpy).toHaveBeenCalledTimes(1);
      expect(renderSpy.mock.calls[0][1]?.scrollTop).toBe(40 * 17);
      expect(renderSpy.mock.calls[0][1]?.live).toBe(false);
      expect(host.events).toEqual([
        `render:${40 * 17}`,
        `scrollTop:${40 * 17}`,
      ]);
      expect(element.scrollTop).toBe(40 * 17);

      const mountedAfter = Array.from(
        element.querySelectorAll(".term-scrollback-row"),
      ).map((row) => row.textContent?.trim());
      expect(mountedAfter).toContain("row-40");
      expect(frames.size).toBe(0);
    });

    it("applies default, positive, and negative offsetPx and clamps to [0, maxScrollTop]", async () => {
      const host = createHistoryHost(500);
      const term = new WTerm(element, { autoResize: false });
      await term.init();
      flushFrame();

      term.scrollToRow(40);
      flushFrame();
      expect(element.scrollTop).toBe(40 * 17);

      term.scrollToRow(40, 9);
      flushFrame();
      expect(element.scrollTop).toBe(40 * 17 + 9);

      term.scrollToRow(40, -5);
      flushFrame();
      expect(element.scrollTop).toBe(40 * 17 - 5);

      term.scrollToRow(-10);
      flushFrame();
      expect(element.scrollTop).toBe(0);

      term.scrollToRow(0, -10);
      flushFrame();
      expect(element.scrollTop).toBe(0);

      term.scrollToRow(9999);
      flushFrame();
      expect(element.scrollTop).toBe(host.maxScroll());

      term.scrollToRow(500, 1000);
      flushFrame();
      expect(element.scrollTop).toBe(host.maxScroll());
    });

    it("stops following output away from bottom and resumes following output at bottom", async () => {
      const host = createHistoryHost(500);
      const term = new WTerm(element, { autoResize: false });
      await term.init();
      flushFrame();

      term.scrollToRow(40);
      flushFrame();
      expect(element.scrollTop).toBe(40 * 17);

      host.setScrollbackCount(505);
      term.write("more output");
      flushFrame();
      expect(element.scrollTop).toBe(40 * 17);

      const renderSpy = vi.spyOn(Renderer.prototype, "render");
      term.scrollToRow(530);
      flushFrame();
      expect(renderSpy.mock.calls[0][1]?.live).toBe(true);
      expect(element.scrollTop).toBe(host.maxScroll());

      host.setScrollbackCount(510);
      term.write("even more output");
      flushFrame();
      expect(element.scrollTop).toBe(host.maxScroll());
    });

    it("shares the 5 px bottom-pinning threshold for following subsequent output", async () => {
      const host = createHistoryHost(500);
      const term = new WTerm(element, { autoResize: false });
      await term.init();
      flushFrame();

      // 5 px above maxScrollTop stays unpinned and preserves the exact offset.
      const atThreshold = host.maxScroll() - 5;
      term.scrollToRow(0, atThreshold);
      flushFrame();
      expect(element.scrollTop).toBe(atThreshold);

      host.setScrollbackCount(505);
      term.write("keeps offset at 5px from bottom");
      flushFrame();
      expect(element.scrollTop).toBe(atThreshold);

      // 4 px above maxScrollTop is within WTerm's < 5 px bottom threshold and follows output.
      const insideThreshold = host.maxScroll() - 4;
      term.scrollToRow(0, insideThreshold);
      flushFrame();
      expect(element.scrollTop).toBe(insideThreshold);

      host.setScrollbackCount(510);
      term.write("follows output within 5px of bottom");
      flushFrame();
      expect(element.scrollTop).toBe(host.maxScroll());
    });

    it("survives write() calls between scrollToRow() and render without snapping to bottom", async () => {
      const host = createHistoryHost(500);
      const term = new WTerm(element, { autoResize: false });
      await term.init();
      flushFrame();

      expect(element.scrollTop).toBe(host.maxScroll());

      term.scrollToRow(40);
      host.setScrollbackCount(505);
      term.write("output before paint");
      flushFrame();

      expect(element.scrollTop).toBe(40 * 17);
      const mounted = Array.from(
        element.querySelectorAll(".term-scrollback-row"),
      ).map((row) => row.textContent?.trim());
      expect(mounted).toContain("row-40");

      host.setScrollbackCount(510);
      term.write("output after paint");
      flushFrame();
      expect(element.scrollTop).toBe(40 * 17);
    });

    it("adjusts for scrollback rows discarded between scrollToRow() and render without double-subtracting earlier discards", async () => {
      const host = createHistoryHost(500);
      const term = new WTerm(element, { autoResize: false });
      await term.init();
      flushFrame();

      host.setDiscardedCount(20);
      term.write("earlier rendered discard");
      flushFrame();

      // 10 rows discarded before scrollToRow() is called (not yet rendered)
      host.setDiscardedCount(30);
      term.scrollToRow(100, 5);

      // 7 more rows discarded between scrollToRow() and render
      host.setDiscardedCount(37);
      term.write("discarded before render");
      flushFrame();

      expect(element.scrollTop).toBe((100 - 7) * 17 + 5);

      // Evicting past row 0 clamps cleanly to 0
      term.scrollToRow(3, 4);
      host.setDiscardedCount(47);
      term.write("evict target");
      flushFrame();
      expect(element.scrollTop).toBe(0);
    });

    it("withdraws the pending target on manual user scroll while ignoring in-flight programmatic scroll events", async () => {
      const host = createHistoryHost(500);
      const term = new WTerm(element, { autoResize: false });
      await term.init();
      flushFrame();

      // Trigger a programmatic scroll to bottom so _programmaticScrollTop is populated.
      host.setScrollbackCount(502);
      term.write("new line");
      flushFrame();
      const previousBottom = element.scrollTop;

      // In-flight programmatic scroll event matching previousBottom must not withdraw scrollToRow.
      term.scrollToRow(40);
      element.dispatchEvent(new Event("scroll"));
      expect(element.scrollTop).toBe(previousBottom);
      flushFrame();
      expect(element.scrollTop).toBe(40 * 17);

      // Manual user scroll before the pending render withdraws scrollToRow.
      term.scrollToRow(10);
      const renderSpy = vi.spyOn(Renderer.prototype, "render");
      host.setUserScrollTop(1200);
      flushFrame();
      expect(renderSpy.mock.calls[0][1]?.scrollTop).toBe(1200);
      expect(element.scrollTop).toBe(1200);
    });

    it("preserves a pending scrollToRow target across resize before render", async () => {
      createHistoryHost(500);
      const originalSetup = Renderer.prototype.setup;
      vi.spyOn(Renderer.prototype, "setup").mockImplementation(
        function (cols, rows) {
          originalSetup.call(this, cols, rows);
          element.scrollTop = 0;
        },
      );
      const term = new WTerm(element, { autoResize: false });
      await term.init();
      flushFrame();

      const renderSpy = vi.spyOn(Renderer.prototype, "render");
      term.scrollToRow(40, 6);
      term.resize(100, 30);
      flushFrame();

      expect(renderSpy.mock.calls[0][1]?.scrollTop).toBe(40 * 17 + 6);
      expect(element.scrollTop).toBe(40 * 17 + 6);
    });

    it("resolves against the render-time row height and image flow height", async () => {
      const host = createHistoryHost(500);
      const term = new WTerm(element, { autoResize: false });
      await term.init();
      flushFrame();

      term.scrollToRow(40, 3);
      (term as unknown as { _rowHeight: number })._rowHeight = 20.5;
      flushFrame();
      expect(element.scrollTop).toBe(40 * 20.5 + 3);

      // When inline image flow expands scrollHeight, clamping and bottom detection use the measured height.
      (term as unknown as { _rowHeight: number })._rowHeight = 17;
      const renderer = (term as unknown as { renderer: Renderer }).renderer;
      vi.spyOn(renderer, "hasImageFlow", "get").mockReturnValue(true);
      const imageMaxScroll = host.maxScroll() + 300;
      let scrollTop = element.scrollTop;
      Object.defineProperties(element, {
        scrollHeight: { configurable: true, get: () => imageMaxScroll + 170 },
        scrollTop: {
          configurable: true,
          get: () => scrollTop,
          set: (value: number) => {
            scrollTop = Math.max(0, Math.min(value, imageMaxScroll));
          },
        },
      });

      // Row 500 is now 300px+ above imageMaxScroll, so it must stop following output.
      term.scrollToRow(500);
      flushFrame();
      expect(element.scrollTop).toBe(500 * 17);
      host.setScrollbackCount(505);
      term.write("does not snap");
      flushFrame();
      expect(element.scrollTop).toBe(500 * 17);

      // Targeting past the image-expanded bottom clamps to imageMaxScroll and resumes following.
      term.scrollToRow(9999);
      flushFrame();
      expect(element.scrollTop).toBe(imageMaxScroll);
    });

    it("ignores uninitialized, destroyed, non-finite, and alt-screen calls and queues while paused or synchronized", async () => {
      const host = createHistoryHost(500);
      const term = new WTerm(element, { autoResize: false });

      // Before init
      term.scrollToRow(10);
      expect(frames.size).toBe(0);

      await term.init();
      flushFrame();
      const initialScrollTop = element.scrollTop;

      // Non-finite inputs
      for (const [row, offsetPx] of [
        [Number.NaN, 0],
        [Number.POSITIVE_INFINITY, 0],
        [Number.NEGATIVE_INFINITY, 0],
        [10, Number.NaN],
        [10, Number.POSITIVE_INFINITY],
        [10, Number.NEGATIVE_INFINITY],
      ] as const) {
        term.scrollToRow(row, offsetPx);
        expect(frames.size).toBe(0);
      }
      expect(element.scrollTop).toBe(initialScrollTop);

      // Alt screen guard
      vi.mocked(mockBridge.usingAltScreen).mockReturnValue(true);
      term.scrollToRow(10);
      expect(frames.size).toBe(0);
      vi.mocked(mockBridge.usingAltScreen).mockReturnValue(false);

      // Queued while rendering is paused
      term.setRenderingPaused(true);
      term.scrollToRow(40, 3);
      expect(frames.size).toBe(0);
      expect(element.scrollTop).toBe(initialScrollTop);
      term.setRenderingPaused(false);
      flushFrame();
      expect(element.scrollTop).toBe(40 * 17 + 3);

      // Dropped if terminal enters alt screen while queued
      term.setRenderingPaused(true);
      term.scrollToRow(10);
      vi.mocked(mockBridge.usingAltScreen).mockReturnValue(true);
      term.setRenderingPaused(false);
      flushFrame();
      expect(element.scrollTop).toBe(40 * 17 + 3);
      vi.mocked(mockBridge.usingAltScreen).mockReturnValue(false);

      // Queued while synchronized output is held
      vi.mocked(mockBridge.synchronizedOutput).mockReturnValue(true);
      term.write("hold");
      term.scrollToRow(80, 4);
      expect(frames.size).toBe(0);
      expect(element.scrollTop).toBe(40 * 17 + 3);
      vi.mocked(mockBridge.synchronizedOutput).mockReturnValue(false);
      term.write("release");
      flushFrame();
      expect(element.scrollTop).toBe(80 * 17 + 4);

      // After destroy
      term.destroy();
      const beforeDestroyScroll = element.scrollTop;
      term.scrollToRow(0);
      expect(frames.size).toBe(0);
      expect(element.scrollTop).toBe(beforeDestroyScroll);
      expect(host.maxScroll()).toBeGreaterThan(0);
    });
  });

  describe("shell integration", () => {
    it("consumes directory reports while hidden and synchronized, including resets and callback failures", async () => {
      const getWorkingDirectory = vi.fn().mockReturnValue(null);
      Object.assign(mockBridge, { getWorkingDirectory });
      const term = new WTerm(element, { renderingPaused: true });
      await term.init();
      getWorkingDirectory.mockReturnValueOnce("file:///unobserved");
      term.write("no listener");
      const callback = vi.fn();
      term.onWorkingDirectory = callback;
      term.write("ordinary output");
      expect(callback).not.toHaveBeenCalled();
      vi.mocked(mockBridge.synchronizedOutput).mockReturnValue(true);
      getWorkingDirectory.mockReturnValueOnce("file://remote/work");
      term.write("hidden update");
      expect(callback).toHaveBeenCalledExactlyOnceWith("file://remote/work");
      const failure = new Error("directory callback failed");
      callback.mockImplementationOnce(() => {
        throw failure;
      });
      const onData = vi.fn();
      term.onData = onData;
      getWorkingDirectory
        .mockReturnValueOnce("")
        .mockReturnValueOnce("file:///next");
      vi.mocked(mockBridge.writeRaw).mockImplementation(
        (_bytes, afterChunk) => {
          afterChunk?.();
          vi.mocked(mockBridge.getResponse).mockReturnValueOnce("reply");
          afterChunk?.();
        },
      );
      expect(() => term.write(new Uint8Array([1]))).toThrow(failure);
      expect(callback.mock.calls).toEqual([
        ["file://remote/work"],
        [""],
        ["file:///next"],
      ]);
      expect(onData).toHaveBeenCalledExactlyOnceWith("reply");
      term.destroy();
      term.write("late");
      expect(callback).toHaveBeenCalledTimes(3);
    });

    it("consumes state without a listener and delivers changes while painting is paused or synchronized", async () => {
      const getShellIntegrationState = vi.fn().mockReturnValue(null);
      Object.assign(mockBridge, { getShellIntegrationState });
      const term = new WTerm(element, { renderingPaused: true });
      await term.init();
      getShellIntegrationState.mockReturnValueOnce({
        phase: "prompt",
        exitCode: null,
      });
      term.write("ignored");
      const callback = vi.fn();
      term.onShellIntegration = callback;
      term.write("ordinary output");
      expect(callback).not.toHaveBeenCalled();
      const state = { phase: "input", exitCode: 7 };
      getShellIntegrationState.mockReturnValueOnce(state);
      vi.mocked(mockBridge.synchronizedOutput).mockReturnValue(true);
      term.write("finished command");
      expect(callback).toHaveBeenCalledExactlyOnceWith(state);
      term.destroy();
      getShellIntegrationState.mockReturnValueOnce({
        phase: "running",
        exitCode: null,
      });
      term.write("late");
      expect(callback).toHaveBeenCalledTimes(1);
    });

    it("continues parsing and delivering replies after a shell-state callback throws", async () => {
      const failure = new Error("host callback failed");
      const getShellIntegrationState = vi.fn().mockReturnValue(null);
      Object.assign(mockBridge, { getShellIntegrationState });
      const onShellIntegration = vi.fn(() => {
        throw failure;
      });
      const onData = vi.fn();
      const term = new WTerm(element, { onShellIntegration, onData });
      await term.init();
      getShellIntegrationState
        .mockReturnValueOnce({ phase: "running", exitCode: null })
        .mockReturnValueOnce({ phase: "complete", exitCode: 0 });
      vi.mocked(mockBridge.writeString).mockImplementation(
        (_text, afterChunk) => {
          afterChunk?.();
          vi.mocked(mockBridge.getResponse).mockReturnValueOnce("reply");
          afterChunk?.();
        },
      );
      expect(() => term.write("output")).toThrow(failure);
      expect(onShellIntegration).toHaveBeenCalledTimes(2);
      expect(onData).toHaveBeenCalledExactlyOnceWith("reply");
      term.destroy();
    });
  });

  describe("response forwarding", () => {
    it("forwards every queued bridge response to onData", async () => {
      const onData = vi.fn();
      vi.mocked(mockBridge.getResponse)
        .mockReturnValueOnce("response-a")
        .mockReturnValueOnce("response-b")
        .mockReturnValue(null);

      const term = new WTerm(element, { autoResize: false, onData });
      await term.init();

      onData.mockClear();
      vi.mocked(mockBridge.getResponse)
        .mockReturnValueOnce("response-a")
        .mockReturnValueOnce("response-b")
        .mockReturnValue(null);
      term.write("query");

      expect(onData.mock.calls).toEqual([["response-a"], ["response-b"]]);
    });

    it("finishes parsing and schedules rendering when onData throws", async () => {
      const error = new Error("consumer failed");
      const onData = vi
        .fn<(data: string) => void>()
        .mockImplementationOnce(() => {
          throw error;
        });
      const term = new WTerm(element, {
        autoResize: false,
        onData,
      });
      await term.init();
      const scheduleRender = vi.spyOn(
        term as unknown as { _scheduleRender(): void },
        "_scheduleRender",
      );
      vi.mocked(mockBridge.getResponse).mockClear();
      vi.mocked(mockBridge.writeString).mockImplementation(
        (_data, afterChunk) => {
          vi.mocked(mockBridge.getResponse)
            .mockReturnValueOnce("response-a")
            .mockReturnValueOnce(null);
          afterChunk?.();
          vi.mocked(mockBridge.getResponse)
            .mockReturnValueOnce("response-b")
            .mockReturnValueOnce(null);
          afterChunk?.();
        },
      );

      expect(() => term.write("data")).toThrow(error);
      expect(onData.mock.calls).toEqual([["response-a"], ["response-b"]]);
      expect(mockBridge.getResponse).toHaveBeenCalledTimes(5);
      expect(scheduleRender).toHaveBeenCalledTimes(1);
    });

    it("rethrows undefined from onData after scheduling rendering", async () => {
      const onData = vi.fn(() => {
        throw undefined;
      });
      const term = new WTerm(element, { autoResize: false, onData });
      await term.init();
      const scheduleRender = vi.spyOn(
        term as unknown as { _scheduleRender(): void },
        "_scheduleRender",
      );
      vi.mocked(mockBridge.getResponse)
        .mockReturnValueOnce("response")
        .mockReturnValue(null);

      let completed = false;
      try {
        term.write("query");
        completed = true;
      } catch (error) {
        expect(error).toBeUndefined();
      }

      expect(completed).toBe(false);
      expect(scheduleRender).toHaveBeenCalledTimes(1);
    });
  });

  describe("synchronized output", () => {
    it("holds rendering until synchronized output closes", async () => {
      vi.useFakeTimers();
      vi.spyOn(globalThis, "requestAnimationFrame").mockImplementation((cb) => {
        cb(performance.now());
        return 1;
      });
      let synchronized = false;
      vi.mocked(mockBridge.synchronizedOutput).mockImplementation(
        () => synchronized,
      );
      const term = new WTerm(element, { autoResize: false });
      await term.init();
      vi.mocked(mockBridge.clearDirty).mockClear();

      synchronized = true;
      term.write("partial");
      await vi.advanceTimersByTimeAsync(20);
      expect(mockBridge.clearDirty).not.toHaveBeenCalled();

      synchronized = false;
      term.write("complete");
      expect(mockBridge.synchronizedOutput).toHaveLastReturnedWith(false);
      expect(
        (term as unknown as { _rendererNeedsSetup: boolean })
          ._rendererNeedsSetup,
      ).toBe(false);
      await vi.runAllTimersAsync();
      expect(mockBridge.clearDirty).toHaveBeenCalledTimes(1);
      vi.useRealTimers();
    });

    it("forwards responses while rendering is held", async () => {
      const onData = vi.fn();
      vi.mocked(mockBridge.synchronizedOutput).mockReturnValue(true);
      const term = new WTerm(element, { autoResize: false, onData });
      await term.init();
      onData.mockClear();
      vi.mocked(mockBridge.getResponse)
        .mockReturnValueOnce("response")
        .mockReturnValue(null);

      term.write("query");

      expect(onData).toHaveBeenCalledWith("response");
      term.destroy();
    });

    it("flushes an unterminated synchronized block", async () => {
      vi.useFakeTimers();
      vi.spyOn(globalThis, "requestAnimationFrame").mockImplementation((cb) => {
        cb(performance.now());
        return 1;
      });
      vi.mocked(mockBridge.synchronizedOutput).mockReturnValue(true);
      const term = new WTerm(element, { autoResize: false });
      await term.init();
      vi.mocked(mockBridge.clearDirty).mockClear();

      term.write("partial");
      await vi.advanceTimersByTimeAsync(999);
      expect(mockBridge.clearDirty).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(2);
      expect(mockBridge.clearDirty).toHaveBeenCalledTimes(1);
      vi.useRealTimers();
    });

    it("keeps painting after an unterminated synchronized block", async () => {
      vi.useFakeTimers();
      vi.spyOn(globalThis, "requestAnimationFrame").mockImplementation((cb) => {
        setTimeout(() => cb(performance.now()), 0);
        return 1;
      });
      vi.mocked(mockBridge.synchronizedOutput).mockReturnValue(true);
      const term = new WTerm(element, { autoResize: false });
      await term.init();
      vi.mocked(mockBridge.clearDirty).mockClear();

      term.write("partial");
      await vi.advanceTimersByTimeAsync(1002);
      expect(mockBridge.clearDirty).toHaveBeenCalledTimes(1);

      term.write("more");
      await vi.advanceTimersByTimeAsync(2);
      expect(mockBridge.clearDirty).toHaveBeenCalledTimes(2);
      vi.useRealTimers();
    });

    it("does not extend the fallback deadline for ordinary payload", async () => {
      vi.useFakeTimers();
      vi.spyOn(globalThis, "requestAnimationFrame").mockImplementation((cb) => {
        cb(performance.now());
        return 1;
      });
      vi.mocked(mockBridge.synchronizedOutput).mockReturnValue(true);
      const term = new WTerm(element, { autoResize: false });
      await term.init();
      vi.mocked(mockBridge.clearDirty).mockClear();

      term.write("partial");
      await vi.advanceTimersByTimeAsync(900);
      term.write("continued");
      await vi.advanceTimersByTimeAsync(101);
      expect(mockBridge.clearDirty).toHaveBeenCalledTimes(1);
      vi.useRealTimers();
    });

    it("holds a fresh synchronized block after recovery", async () => {
      vi.useFakeTimers();
      const frameTimers = new Map<number, ReturnType<typeof setTimeout>>();
      let nextFrameId = 1;
      vi.spyOn(globalThis, "requestAnimationFrame").mockImplementation((cb) => {
        const id = nextFrameId++;
        frameTimers.set(
          id,
          setTimeout(() => {
            frameTimers.delete(id);
            cb(performance.now());
          }, 0),
        );
        return id;
      });
      vi.spyOn(globalThis, "cancelAnimationFrame").mockImplementation((id) => {
        const timer = frameTimers.get(id);
        if (timer !== undefined) clearTimeout(timer);
        frameTimers.delete(id);
      });
      let synchronized = true;
      vi.mocked(mockBridge.synchronizedOutput).mockImplementation(
        () => synchronized,
      );
      const term = new WTerm(element, { autoResize: false });
      await term.init();
      vi.mocked(mockBridge.clearDirty).mockClear();

      term.write("stalled");
      await vi.advanceTimersByTimeAsync(1001);
      expect(mockBridge.clearDirty).toHaveBeenCalledTimes(1);

      synchronized = false;
      term.write("old close");
      synchronized = true;
      term.write("fresh open");
      await vi.advanceTimersByTimeAsync(500);
      expect(mockBridge.clearDirty).toHaveBeenCalledTimes(1);
      synchronized = false;
      term.write("fresh close");
      await vi.runAllTimersAsync();
      expect(mockBridge.clearDirty).toHaveBeenCalledTimes(2);
      vi.useRealTimers();
    });

    it("holds a fresh block when close and reopen share one write", async () => {
      vi.useFakeTimers();
      vi.spyOn(globalThis, "requestAnimationFrame").mockImplementation((cb) => {
        cb(performance.now());
        return 1;
      });
      let generation = 1;
      vi.mocked(mockBridge.synchronizedOutput).mockReturnValue(true);
      mockBridge.synchronizedOutputGeneration = () => generation;
      const term = new WTerm(element, { autoResize: false });
      await term.init();
      vi.mocked(mockBridge.clearDirty).mockClear();

      term.write("stalled");
      await vi.advanceTimersByTimeAsync(1001);
      expect(mockBridge.clearDirty).toHaveBeenCalledTimes(1);

      generation = 2;
      term.write("close and reopen");
      await vi.advanceTimersByTimeAsync(500);
      expect(mockBridge.clearDirty).toHaveBeenCalledTimes(1);
      vi.useRealTimers();
    });

    it("gives each chained generation a fresh recovery deadline", async () => {
      vi.useFakeTimers();
      vi.spyOn(globalThis, "requestAnimationFrame").mockImplementation((cb) => {
        cb(performance.now());
        return 1;
      });
      let generation = 1;
      vi.mocked(mockBridge.synchronizedOutput).mockReturnValue(true);
      mockBridge.synchronizedOutputGeneration = () => generation;
      const term = new WTerm(element, { autoResize: false });
      await term.init();
      vi.mocked(mockBridge.clearDirty).mockClear();

      term.write("frame 1");
      await vi.advanceTimersByTimeAsync(600);
      generation++;
      term.write("frame 2");
      await vi.advanceTimersByTimeAsync(999);
      expect(mockBridge.clearDirty).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(2);
      expect(mockBridge.clearDirty).toHaveBeenCalledTimes(1);
      vi.useRealTimers();
    });

    it("commits recovery before a new block can cancel it", async () => {
      vi.useFakeTimers();
      const requestAnimationFrame = vi
        .spyOn(globalThis, "requestAnimationFrame")
        .mockReturnValue(42);
      let generation = 1;
      vi.mocked(mockBridge.synchronizedOutput).mockReturnValue(true);
      mockBridge.synchronizedOutputGeneration = () => generation;
      const term = new WTerm(element, { autoResize: false });
      await term.init();
      vi.mocked(mockBridge.clearDirty).mockClear();
      requestAnimationFrame.mockClear();

      term.write("frame 1");
      await vi.advanceTimersByTimeAsync(1000);
      expect(mockBridge.clearDirty).toHaveBeenCalledTimes(1);
      expect(requestAnimationFrame).not.toHaveBeenCalled();

      generation++;
      term.write("frame 2");
      expect(mockBridge.clearDirty).toHaveBeenCalledTimes(1);
      vi.useRealTimers();
    });

    it("arms recovery before response delivery", async () => {
      vi.useFakeTimers();
      vi.spyOn(globalThis, "requestAnimationFrame").mockImplementation((cb) => {
        cb(performance.now());
        return 1;
      });
      vi.mocked(mockBridge.synchronizedOutput).mockReturnValue(true);
      const error = new Error("consumer failed");
      const term = new WTerm(element, {
        autoResize: false,
        onData: () => {
          throw error;
        },
      });
      await term.init();
      vi.mocked(mockBridge.clearDirty).mockClear();
      vi.mocked(mockBridge.getResponse)
        .mockReturnValueOnce("response")
        .mockReturnValue(null);

      expect(() => term.write("open")).toThrow(error);
      await vi.advanceTimersByTimeAsync(1001);
      expect(mockBridge.clearDirty).toHaveBeenCalledTimes(1);
      vi.useRealTimers();
    });

    it("schedules a closing frame before response delivery", async () => {
      vi.useFakeTimers();
      vi.spyOn(globalThis, "requestAnimationFrame").mockImplementation((cb) => {
        setTimeout(() => cb(performance.now()), 0);
        return 1;
      });
      let synchronized = true;
      vi.mocked(mockBridge.synchronizedOutput).mockImplementation(
        () => synchronized,
      );
      const error = new Error("consumer failed");
      const term = new WTerm(element, {
        autoResize: false,
        onData: () => {
          throw error;
        },
      });
      await term.init();
      vi.mocked(mockBridge.clearDirty).mockClear();
      term.write("open");
      vi.mocked(mockBridge.getResponse)
        .mockReturnValueOnce("response")
        .mockReturnValue(null);
      synchronized = false;

      expect(() => term.write("close")).toThrow(error);
      await vi.runAllTimersAsync();
      expect(mockBridge.clearDirty).toHaveBeenCalledTimes(1);
      vi.useRealTimers();
    });

    it("cancels a queued animation frame when synchronized output starts", async () => {
      vi.useFakeTimers();
      const cancelAnimationFrame = vi.spyOn(globalThis, "cancelAnimationFrame");
      vi.spyOn(globalThis, "requestAnimationFrame").mockReturnValue(42);
      let synchronized = false;
      vi.mocked(mockBridge.synchronizedOutput).mockImplementation(
        () => synchronized,
      );
      const term = new WTerm(element, { autoResize: false });
      await term.init();

      term.write("normal");
      await vi.advanceTimersByTimeAsync(0);
      synchronized = true;
      term.write("partial");

      expect(cancelAnimationFrame).toHaveBeenCalledWith(42);
      term.destroy();
      vi.useRealTimers();
    });

    it("clears the synchronized output fallback when destroyed", async () => {
      vi.useFakeTimers();
      vi.mocked(mockBridge.synchronizedOutput).mockReturnValue(true);
      const term = new WTerm(element, { autoResize: false });
      await term.init();

      term.write("partial");
      expect(
        (term as unknown as { _synchronizedOutputTimer: unknown })
          ._synchronizedOutputTimer,
      ).not.toBeNull();
      term.destroy();
      expect(
        (term as unknown as { _synchronizedOutputTimer: unknown })
          ._synchronizedOutputTimer,
      ).toBeNull();
      vi.useRealTimers();
    });

    it("does not rebuild rows during a synchronized resize", async () => {
      vi.useFakeTimers();
      vi.spyOn(globalThis, "requestAnimationFrame").mockImplementation((cb) => {
        cb(performance.now());
        return 1;
      });
      let synchronized = true;
      vi.mocked(mockBridge.synchronizedOutput).mockImplementation(
        () => synchronized,
      );
      const term = new WTerm(element, { autoResize: false });
      await term.init();
      const setup = vi.spyOn(Renderer.prototype, "setup");
      setup.mockClear();

      term.resize(100, 30);
      expect(setup).not.toHaveBeenCalled();

      synchronized = false;
      term.write("complete");
      await vi.runAllTimersAsync();
      expect(setup).toHaveBeenCalledWith(100, 30);
      vi.useRealTimers();
    });
  });

  describe("search highlights", () => {
    function searchCells(text: () => string) {
      vi.mocked(mockBridge.getCell).mockImplementation((row, col) => ({
        char: row === 0 && col < text().length ? text().charCodeAt(col) : 32,
        fg: 256,
        bg: 256,
        flags: 0,
      }));
    }

    async function settled(term: WTerm) {
      for (let i = 0; i < 100 && term.getSearchState().searching; i++)
        await new Promise((resolve) => setTimeout(resolve, 10));
    }

    it("publishes nothing until a held synchronized frame is released", async () => {
      let synchronized = true;
      vi.mocked(mockBridge.synchronizedOutput).mockImplementation(
        () => synchronized,
      );
      let text = "target";
      searchCells(() => text);
      const onSearchChange = vi.fn();
      const term = new WTerm(element, { autoResize: false, onSearchChange });
      await term.init();
      term.search("target");
      onSearchChange.mockClear();

      text = "target target";
      term.write("more");
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(onSearchChange).not.toHaveBeenCalled();
      expect(term.getSearchState()).toMatchObject({
        count: 0,
        searching: true,
      });

      synchronized = false;
      term.write("release");
      await settled(term);
      expect(term.getSearchState()).toMatchObject({
        count: 2,
        searching: false,
      });
      term.destroy();
    });

    it("drops primary-screen matches when the alternate screen activates", async () => {
      let text = "target";
      searchCells(() => text);
      const term = new WTerm(element, { autoResize: false });
      await term.init();
      term.search("target");
      await settled(term);
      expect(term.getSearchState()).toMatchObject({
        count: 1,
        activeIndex: 0,
      });

      // The core switched screens during this write: the old coordinates
      // belong to rows the alternate screen does not show.
      vi.mocked(mockBridge.usingAltScreen).mockReturnValue(true);
      term.write("switch");
      expect(term.getSearchState()).toMatchObject({
        count: 0,
        activeIndex: -1,
      });

      text = "";
      await settled(term);
      expect(term.getSearchState()).toMatchObject({
        count: 0,
        activeIndex: -1,
        searching: false,
      });
      term.destroy();
    });
  });

  describe("scrollback class toggle", () => {
    function installScrollTop(
      initial: number,
      clamp: (value: number) => number,
    ) {
      let actual = initial;
      const requests: number[] = [];
      Object.defineProperty(element, "scrollTop", {
        configurable: true,
        get: () => actual,
        set: (value: number) => {
          requests.push(value);
          actual = clamp(value);
        },
      });
      return {
        requests,
        setActual(value: number) {
          actual = value;
        },
      };
    }

    it("adds has-scrollback when scrollback exists", async () => {
      vi.mocked(mockBridge.getScrollbackCount).mockReturnValue(5);

      const term = new WTerm(element, { autoResize: false });
      await term.init();

      expect(element.classList.contains("has-scrollback")).toBe(true);
    });

    it("does not add has-scrollback when scrollback is empty", async () => {
      vi.mocked(mockBridge.getScrollbackCount).mockReturnValue(0);

      const term = new WTerm(element, { autoResize: false });
      await term.init();

      expect(element.classList.contains("has-scrollback")).toBe(false);
    });

    it("skips the scrollTop write when a frame keeps the current position", async () => {
      vi.mocked(mockBridge.getScrollbackCount).mockReturnValue(95);
      vi.spyOn(globalThis, "requestAnimationFrame").mockImplementation((cb) => {
        cb(performance.now());
        return 1;
      });
      Object.defineProperty(element, "clientHeight", {
        configurable: true,
        value: 200,
      });
      Object.defineProperty(element, "scrollHeight", {
        configurable: true,
        value: 2023,
      });
      const scroll = installScrollTop(1820, (value) => value);
      const term = new WTerm(element, { autoResize: false });
      await term.init();

      term.write("first frame");
      expect(scroll.requests.length).toBeGreaterThan(0);
      const bottom = element.scrollTop;
      scroll.requests.length = 0;

      term.write("second frame");

      expect(scroll.requests).toEqual([]);
      expect(element.scrollTop).toBe(bottom);
    });

    it("scrolls to the exact bottom when output arrives", async () => {
      vi.mocked(mockBridge.getScrollbackCount).mockReturnValue(1);
      vi.spyOn(globalThis, "requestAnimationFrame").mockImplementation((cb) => {
        cb(performance.now());
        return 1;
      });
      Object.defineProperty(element, "clientHeight", {
        configurable: true,
        value: 20,
      });
      Object.defineProperty(element, "scrollHeight", {
        configurable: true,
        value: 449,
      });
      installScrollTop(0, (value) => Math.min(value, 429));

      const term = new WTerm(element, { autoResize: false });
      await term.init();
      element.scrollTop = 426;
      element.dispatchEvent(new Event("scroll"));

      term.write("next");

      expect(element.scrollTop).toBe(429);
    });

    it("attributes a scroll event after the browser reclamps by one pixel", async () => {
      const scroll = installScrollTop(100, (value) => Math.min(value, 900));
      const requestAnimationFrame = vi
        .spyOn(globalThis, "requestAnimationFrame")
        .mockReturnValue(42);
      const term = new WTerm(element, { autoResize: false });
      await term.init();
      requestAnimationFrame.mockClear();
      const internals = term as unknown as {
        _programmaticScrollTop: number | null;
        _setScrollTop(value: number): void;
        _shouldScrollToBottom: boolean;
      };
      internals._shouldScrollToBottom = true;

      internals._setScrollTop(1000);
      expect(internals._programmaticScrollTop).toBe(900);
      scroll.setActual(899);
      element.dispatchEvent(new Event("scroll"));

      expect(internals._programmaticScrollTop).toBeNull();
      expect(internals._shouldScrollToBottom).toBe(true);
      expect(requestAnimationFrame).not.toHaveBeenCalled();
    });

    it("keeps following when DOM shrink reclamps the scroll position to the new bottom", async () => {
      let scrollHeight = 568;
      Object.defineProperty(element, "clientHeight", {
        configurable: true,
        value: 414,
      });
      Object.defineProperty(element, "scrollHeight", {
        configurable: true,
        get: () => scrollHeight,
      });
      const scroll = installScrollTop(0, (value) =>
        Math.min(value, scrollHeight - 414),
      );
      const requestAnimationFrame = vi
        .spyOn(globalThis, "requestAnimationFrame")
        .mockReturnValue(42);
      const term = new WTerm(element, { autoResize: false });
      await term.init();
      requestAnimationFrame.mockClear();
      const internals = term as unknown as {
        _programmaticScrollTop: number | null;
        _setScrollTop(value: number): void;
        _shouldScrollToBottom: boolean;
      };
      internals._shouldScrollToBottom = true;

      internals._setScrollTop(568);
      expect(element.scrollTop).toBe(154);
      scrollHeight = 414;
      scroll.setActual(0);
      element.dispatchEvent(new Event("scroll"));

      expect(internals._programmaticScrollTop).toBeNull();
      expect(internals._shouldScrollToBottom).toBe(true);
      expect(requestAnimationFrame).not.toHaveBeenCalled();
    });

    it("consumes a matching programmatic scroll token once", async () => {
      Object.defineProperty(element, "clientHeight", {
        configurable: true,
        value: 100,
      });
      Object.defineProperty(element, "scrollHeight", {
        configurable: true,
        value: 1000,
      });
      const scroll = installScrollTop(100, (value) => Math.min(value, 900));
      const requestAnimationFrame = vi
        .spyOn(globalThis, "requestAnimationFrame")
        .mockReturnValue(42);
      const term = new WTerm(element, { autoResize: false });
      await term.init();
      requestAnimationFrame.mockClear();
      const internals = term as unknown as {
        _programmaticScrollTop: number | null;
        _setScrollTop(value: number): void;
        _shouldScrollToBottom: boolean;
      };
      internals._shouldScrollToBottom = true;

      internals._setScrollTop(1000);
      scroll.setActual(899);
      element.dispatchEvent(new Event("scroll"));
      scroll.setActual(800);
      element.dispatchEvent(new Event("scroll"));

      expect(internals._programmaticScrollTop).toBeNull();
      expect(internals._shouldScrollToBottom).toBe(false);
      expect(requestAnimationFrame).toHaveBeenCalledTimes(1);
    });

    it("treats a scroll more than one pixel from the accepted value as user input", async () => {
      Object.defineProperty(element, "clientHeight", {
        configurable: true,
        value: 100,
      });
      Object.defineProperty(element, "scrollHeight", {
        configurable: true,
        value: 1000,
      });
      const scroll = installScrollTop(100, (value) => Math.min(value, 900));
      const requestAnimationFrame = vi
        .spyOn(globalThis, "requestAnimationFrame")
        .mockReturnValue(42);
      const term = new WTerm(element, { autoResize: false });
      await term.init();
      requestAnimationFrame.mockClear();
      const internals = term as unknown as {
        _programmaticScrollTop: number | null;
        _setScrollTop(value: number): void;
        _shouldScrollToBottom: boolean;
      };
      internals._shouldScrollToBottom = true;

      internals._setScrollTop(1000);
      scroll.setActual(800);
      element.dispatchEvent(new Event("scroll"));

      expect(internals._programmaticScrollTop).toBeNull();
      expect(internals._shouldScrollToBottom).toBe(false);
      expect(requestAnimationFrame).toHaveBeenCalledTimes(1);
    });

    it("keeps the latest moving assignment when a later assignment is a no-op", async () => {
      installScrollTop(100, (value) => Math.min(value, 900));
      const term = new WTerm(element, { autoResize: false });
      await term.init();
      const internals = term as unknown as {
        _programmaticScrollTop: number | null;
        _setScrollTop(value: number): void;
      };

      internals._setScrollTop(800);
      internals._setScrollTop(800);

      expect(internals._programmaticScrollTop).toBe(800);
    });

    it("tracks the accepted position from the latest moving assignment", async () => {
      installScrollTop(100, (value) => Math.min(value, 900));
      const term = new WTerm(element, { autoResize: false });
      await term.init();
      const internals = term as unknown as {
        _programmaticScrollTop: number | null;
        _setScrollTop(value: number): void;
      };

      internals._setScrollTop(500);
      internals._setScrollTop(1000);

      expect(internals._programmaticScrollTop).toBe(900);
    });

    it("lets the browser clamp the bottom target", async () => {
      const scroll = installScrollTop(100, (value) => Math.min(value, 900));
      Object.defineProperty(element, "scrollHeight", {
        configurable: true,
        value: 1000,
      });
      const term = new WTerm(element, { autoResize: false });
      await term.init();
      const internals = term as unknown as {
        _programmaticScrollTop: number | null;
        _scrollToBottom(): void;
      };

      internals._scrollToBottom();

      expect(scroll.requests.at(-1)).toBe(1000);
      expect(element.scrollTop).toBe(900);
      expect(internals._programmaticScrollTop).toBe(900);
    });

    it("keeps Firefox's fractional bottom when the render target rounds", async () => {
      Object.defineProperty(element, "scrollHeight", {
        configurable: true,
        value: 449,
      });
      Object.defineProperty(element, "clientHeight", {
        configurable: true,
        value: 20,
      });
      const scroll = installScrollTop(0, (value) => Math.min(value, 429.4));
      const term = new WTerm(element, { autoResize: false });
      await term.init();
      const internals = term as unknown as {
        _setScrollTop(
          value: number,
          frame?: {
            maxScrollTop: number;
            viewportScrollTop: number;
            restoreScroll: boolean;
          },
        ): void;
      };

      internals._setScrollTop(449);
      expect(element.scrollTop).toBe(429.4);
      scroll.requests.length = 0;
      internals._setScrollTop(429, {
        maxScrollTop: 429,
        viewportScrollTop: 429.4,
        restoreScroll: false,
      });
      expect(scroll.requests).toEqual([]);
      expect(element.scrollTop).toBe(429.4);

      scroll.setActual(420);
      internals._setScrollTop(429, {
        maxScrollTop: 429,
        viewportScrollTop: 420,
        restoreScroll: false,
      });
      expect(element.scrollTop).toBe(429);
      term.destroy();
    });

    it("restores an explicit scroll position inside the fractional tolerance", async () => {
      Object.defineProperty(element, "scrollHeight", {
        configurable: true,
        value: 449,
      });
      Object.defineProperty(element, "clientHeight", {
        configurable: true,
        value: 20,
      });
      const scroll = installScrollTop(429.4, (value) => value);
      const term = new WTerm(element, { autoResize: false });
      await term.init();
      const internals = term as unknown as {
        _setScrollTop(
          value: number,
          frame?: {
            maxScrollTop: number;
            viewportScrollTop: number;
            restoreScroll: boolean;
          },
        ): void;
      };
      scroll.requests.length = 0;
      scroll.setActual(429.4);

      // The fractional-bottom slack belongs to follow-output only: an explicit
      // restore must land exactly, even a fraction of a pixel away.
      internals._setScrollTop(429, {
        maxScrollTop: 429,
        viewportScrollTop: 429.4,
        restoreScroll: true,
      });
      expect(scroll.requests).toEqual([429]);
      expect(element.scrollTop).toBe(429);
      term.destroy();
    });

    it("schedules a render when the scroll position changes", async () => {
      const requestAnimationFrame = vi
        .spyOn(globalThis, "requestAnimationFrame")
        .mockReturnValue(42);
      const term = new WTerm(element, { autoResize: false });
      await term.init();
      requestAnimationFrame.mockClear();

      element.dispatchEvent(new Event("scroll"));

      expect(requestAnimationFrame).toHaveBeenCalledTimes(1);
      term.destroy();
    });

    it("keeps the same retained row anchored after old history is discarded", async () => {
      let discarded = 0;
      vi.mocked(mockBridge.getScrollbackCount).mockReturnValue(1000);
      vi.mocked(mockBridge.getScrollbackDiscardedCount!).mockImplementation(
        () => discarded,
      );
      vi.spyOn(globalThis, "requestAnimationFrame").mockImplementation((cb) => {
        cb(performance.now());
        return 1;
      });
      Object.defineProperty(element, "clientHeight", {
        configurable: true,
        value: 170,
      });
      Object.defineProperty(element, "scrollHeight", {
        configurable: true,
        value: 17408,
      });

      const term = new WTerm(element, { autoResize: false });
      await term.init();
      (term as unknown as { _rowHeight: number })._rowHeight = 17;
      element.scrollTop = 340;
      element.dispatchEvent(new Event("scroll"));
      discarded = 3;

      term.write("rollover");

      expect(element.scrollTop).toBe(289);
    });
  });

  describe("wheel reports", () => {
    it("emits every step without rewriting scrollTop at the bottom", async () => {
      vi.mocked(mockBridge.mouseTracking).mockReturnValue(1000);
      vi.mocked(mockBridge.mouseSgr).mockReturnValue(true);
      Object.defineProperty(element, "clientHeight", {
        configurable: true,
        value: 200,
      });
      Object.defineProperty(element, "scrollHeight", {
        configurable: true,
        value: 2000,
      });
      Object.defineProperty(element, "getBoundingClientRect", {
        configurable: true,
        value: () => ({ left: 0, top: 0, width: 800, height: 264 }),
      });
      let actual = 1800;
      const requests: number[] = [];
      Object.defineProperty(element, "scrollTop", {
        configurable: true,
        get: () => actual,
        set: (value: number) => {
          requests.push(value);
          actual = Math.min(value, 1800);
        },
      });
      const received: string[] = [];
      const term = new WTerm(element, {
        autoResize: false,
        onData: (data) => received.push(data),
      });
      await term.init();
      actual = 1800;
      requests.length = 0;

      const wheel = new WheelEvent("wheel", {
        deltaY: 3,
        deltaMode: 1,
        clientX: 105,
        clientY: 22,
        cancelable: true,
      });
      element.dispatchEvent(wheel);

      // One report per step, and the viewport already shows the bottom, so
      // none of them may assign scrollTop.
      expect(received).toEqual(Array(3).fill("\x1b[<65;11;3M"));
      expect(requests).toEqual([]);
      expect(wheel.defaultPrevented).toBe(true);
    });

    it("starts a new wheel gesture when tracking is re-enabled", async () => {
      vi.mocked(mockBridge.mouseTracking).mockReturnValue(1000);
      vi.mocked(mockBridge.mouseSgr).mockReturnValue(true);
      Object.defineProperty(element, "clientHeight", {
        configurable: true,
        value: 264,
      });
      Object.defineProperty(element, "scrollHeight", {
        configurable: true,
        value: 264,
      });
      Object.defineProperty(element, "getBoundingClientRect", {
        configurable: true,
        value: () => ({ left: 0, top: 0, width: 800, height: 264 }),
      });
      const received: string[] = [];
      const term = new WTerm(element, {
        autoResize: false,
        onData: (data) => received.push(data),
      });
      await term.init();
      const wheel = (deltaY: number) =>
        new WheelEvent("wheel", {
          deltaY,
          clientX: 105,
          clientY: 22,
          cancelable: true,
        });

      // Half a row of travel, below the 10px row step of this fixture.
      element.dispatchEvent(wheel(5));
      expect(received).toEqual([]);

      // One program disables tracking and the next one enables it again, with
      // no pointer event in between. The remainder of the first session must
      // not finish the step of the second.
      vi.mocked(mockBridge.mouseTracking).mockReturnValue(0);
      term.write("\x1b[?1000l");
      vi.mocked(mockBridge.mouseTracking).mockReturnValue(1000);
      term.write("\x1b[?1000h");

      element.dispatchEvent(wheel(5));
      expect(received).toEqual([]);

      // The second session still accumulates its own travel.
      element.dispatchEvent(wheel(5));
      expect(received).toEqual(["\x1b[<65;11;3M"]);
      term.destroy();
    });

    it("starts a new wheel gesture when the alternate screen changes", async () => {
      vi.mocked(mockBridge.mouseTracking).mockReturnValue(1000);
      vi.mocked(mockBridge.mouseSgr).mockReturnValue(true);
      Object.defineProperty(element, "clientHeight", {
        configurable: true,
        value: 264,
      });
      Object.defineProperty(element, "scrollHeight", {
        configurable: true,
        value: 264,
      });
      Object.defineProperty(element, "getBoundingClientRect", {
        configurable: true,
        value: () => ({ left: 0, top: 0, width: 800, height: 264 }),
      });
      const received: string[] = [];
      const term = new WTerm(element, {
        autoResize: false,
        onData: (data) => received.push(data),
      });
      await term.init();

      element.dispatchEvent(
        new WheelEvent("wheel", {
          deltaY: 5,
          clientX: 105,
          clientY: 22,
          cancelable: true,
        }),
      );
      expect(received).toEqual([]);

      vi.mocked(mockBridge.usingAltScreen).mockReturnValue(true);
      term.write("\x1b[?1049h");
      element.dispatchEvent(
        new WheelEvent("wheel", {
          deltaY: 5,
          clientX: 105,
          clientY: 22,
          cancelable: true,
        }),
      );
      expect(received).toEqual([]);
      term.destroy();
    });
  });

  describe("destroy", () => {
    it("clears element innerHTML", async () => {
      const term = new WTerm(element, { autoResize: false });
      await term.init();
      expect(element.innerHTML).not.toBe("");
      term.destroy();
      expect(element.innerHTML).toBe("");
    });

    it("removes the input textarea", async () => {
      const term = new WTerm(element, { autoResize: false });
      await term.init();
      expect(element.querySelector("textarea")).not.toBeNull();
      term.destroy();
      expect(element.querySelector("textarea")).toBeNull();
    });

    it("is safe to call multiple times", async () => {
      const term = new WTerm(element, { autoResize: false });
      await term.init();
      term.destroy();
      term.destroy();
      expect(element.innerHTML).toBe("");
    });
  });
});

describe("visual viewport", () => {
  let element: HTMLDivElement;
  let observerCallback: ResizeObserverCallback | undefined;
  let viewport: EventTarget & {
    height: number;
    offsetTop: number;
    scale: number;
  };

  beforeEach(() => {
    vi.mocked(MockedWasmBridge.load).mockResolvedValue(createMockBridge());
    element = document.createElement("div");
    document.body.appendChild(element);
    vi.spyOn(element, "getBoundingClientRect").mockReturnValue({
      top: 0,
      left: 0,
      width: 400,
      height: 424,
      right: 400,
      bottom: 424,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    } as DOMRect);
    viewport = Object.assign(new EventTarget(), {
      height: 424,
      offsetTop: 0,
      scale: 1,
    });
    vi.stubGlobal("visualViewport", viewport);
    Object.defineProperty(window, "innerHeight", {
      value: 424,
      configurable: true,
    });
    Object.defineProperty(window, "visualViewport", {
      value: viewport,
      configurable: true,
    });
    vi.stubGlobal(
      "ResizeObserver",
      class {
        constructor(cb: ResizeObserverCallback) {
          observerCallback = cb;
        }
        observe() {}
        unobserve() {}
        disconnect() {}
      },
    );
  });

  afterEach(() => {
    element.remove();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  async function mount() {
    const term = new WTerm(element);
    vi.spyOn(
      term as unknown as { _measureCharSize(): unknown },
      "_measureCharSize",
    ).mockReturnValue({
      charWidth: 10,
      rowHeight: 20,
    });
    await term.init();
    observerCallback!(
      [
        {
          target: element,
          contentRect: { width: 400, height: 400 },
        } as unknown as ResizeObserverEntry,
      ],
      {} as ResizeObserver,
    );
    return term;
  }

  const frame = () =>
    new Promise<void>((r) => requestAnimationFrame(() => setTimeout(r, 0)));

  function mockCellCanvas() {
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue({
      width: 10,
      height: 20,
    } as DOMRect);
    const context = {
      createImageData: vi.fn((width: number, height: number) => ({
        width,
        height,
        data: new Uint8ClampedArray(width * height * 4),
      })),
      putImageData: vi.fn(),
    };
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(
      context as unknown as CanvasRenderingContext2D,
    );
    const bridge = createMockBridge();
    vi.mocked(bridge.getCursor).mockReturnValue({
      row: 0,
      col: 0,
      visible: false,
    });
    vi.mocked(bridge.getCell).mockImplementation((row, col) => ({
      char: row === 0 && col < 2 ? 0x2580 : 32,
      fg: 256,
      bg: 256,
      flags: 0,
      fgRgb: col === 0 ? 0xff0000 : 0x0000ff,
      bgRgb: 0x445566,
    }));
    vi.mocked(MockedWasmBridge.load).mockResolvedValue(bridge);
    return { bridge, context };
  }

  it("drops rows the keyboard covers and restores them when it closes", async () => {
    const term = await mount();
    expect(term.rows).toBe(20);
    // The element's content box starts below 12px of padding.
    viewport.height = 212;
    viewport.dispatchEvent(new Event("resize"));
    await frame();
    expect(term.rows).toBe(10);
    expect(
      element.querySelector<HTMLElement>(".term-keyboard-spacer")?.style.height,
    ).toBe("200px");
    viewport.height = 424;
    viewport.dispatchEvent(new Event("resize"));
    await frame();
    expect(term.rows).toBe(20);
    expect(element.querySelector(".term-keyboard-spacer")).toBeNull();
    term.destroy();
  });

  it("follows output past the keyboard spacer to the last row", async () => {
    const term = await mount();
    viewport.height = 212;
    viewport.dispatchEvent(new Event("resize"));
    await frame();
    expect(term.rows).toBe(10);
    const requests: number[] = [];
    Object.defineProperty(element, "scrollTop", {
      configurable: true,
      get: () => 0,
      set: (value: number) => requests.push(value),
    });
    Object.defineProperty(element, "clientHeight", {
      configurable: true,
      value: 212,
    });
    term.write("output\r\n");
    await frame();
    const style = getComputedStyle(element);
    const padding =
      (parseFloat(style.paddingTop) || 0) +
      (parseFloat(style.paddingBottom) || 0);
    const rowHeight =
      (term as unknown as { _rowHeight: number })._rowHeight || 17;
    const spacer = parseFloat(
      element.querySelector<HTMLElement>(".term-keyboard-spacer")!.style.height,
    );
    expect(spacer).toBeGreaterThan(0);
    expect(requests.at(-1)).toBe(10 * rowHeight + padding + spacer - 212);
    term.destroy();
  });

  it("keeps every row for a terminal below the fold when no keyboard is open", async () => {
    vi.mocked(element.getBoundingClientRect).mockReturnValue({
      top: 1000,
      left: 0,
      width: 400,
      height: 424,
      right: 400,
      bottom: 1424,
      x: 0,
      y: 1000,
      toJSON: () => ({}),
    } as DOMRect);
    const term = await mount();
    viewport.dispatchEvent(new Event("resize"));
    await frame();
    expect(term.rows).toBe(20);
    expect(element.querySelector(".term-keyboard-spacer")).toBeNull();
    term.destroy();
  });

  it("ignores pinch zoom", async () => {
    const term = await mount();
    viewport.height = 200;
    viewport.scale = 2;
    viewport.dispatchEvent(new Event("resize"));
    await frame();
    expect(term.rows).toBe(20);
    term.destroy();
  });

  it("stops listening after destroy", async () => {
    const term = await mount();
    const resize = vi.spyOn(term, "resize");
    const remove = vi.spyOn(viewport, "removeEventListener");
    term.destroy();
    expect(remove.mock.calls.map(([type]) => type).sort()).toEqual([
      "resize",
      "scroll",
    ]);
    viewport.height = 200;
    viewport.dispatchEvent(new Event("resize"));
    await frame();
    expect(resize).not.toHaveBeenCalled();
  });

  it("repaints the canvas when cell width changes without changing the grid or text", async () => {
    const { bridge } = mockCellCanvas();
    let cellWidth = 10;
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(
      function (this: HTMLElement) {
        const width = this.textContent === "W" ? cellWidth : 400;
        return { width, height: 20 } as DOMRect;
      },
    );
    const term = new WTerm(element, { autoResize: false });
    await term.init();
    await frame();
    const canvas =
      element.querySelector<HTMLCanvasElement>(".term-cell-canvas")!;
    const grid = element.querySelector(".term-grid");
    const rows = Array.from(element.querySelectorAll(".term-row"));
    const text = rows.map((row) => row.textContent);
    const dimensions = [term.cols, term.rows];
    expect(canvas.width).toBe(term.cols * 10);
    expect(canvas.hidden).toBe(false);
    vi.mocked(bridge.resize).mockClear();
    cellWidth = 12;
    observerCallback!([], {} as ResizeObserver);
    await frame();
    expect(canvas.width).toBe(term.cols * 12);
    expect(canvas.style.width).toBe(`${term.cols * 12}px`);
    expect(canvas.hidden).toBe(false);
    expect([term.cols, term.rows]).toEqual(dimensions);
    expect(bridge.resize).not.toHaveBeenCalled();
    expect(element.querySelector(".term-grid")).toBe(grid);
    const currentRows = Array.from(element.querySelectorAll(".term-row"));
    expect(currentRows.map((row) => row.textContent)).toEqual(text);
    term.destroy();
  });

  it("immediately prints colored DOM blocks and restores the canvas on the next frame", async () => {
    const { context } = mockCellCanvas();
    const term = new WTerm(element, { autoResize: false });
    await term.init();
    await frame();
    const canvas =
      element.querySelector<HTMLCanvasElement>(".term-cell-canvas")!;
    expect(canvas.hidden).toBe(false);
    expect(element.querySelector(".term-canvas-run")?.textContent).toContain(
      "▀▀",
    );
    window.dispatchEvent(new Event("beforeprint"));
    const blocks = element.querySelectorAll<HTMLElement>(".term-block");
    expect(blocks).toHaveLength(2);
    expect(blocks[0].textContent).toBe("▀");
    expect(blocks[1].textContent).toBe("▀");
    expect(blocks[0].style.color).toBe("rgb(255, 0, 0)");
    expect(blocks[1].style.color).toBe("rgb(0, 0, 255)");
    expect(blocks[0].getAttribute("style")).toContain("rgb(255,0,0)");
    expect(blocks[1].getAttribute("style")).toContain("rgb(0,0,255)");
    expect(blocks[0].getAttribute("style")).toContain("rgb(68,85,102)");
    expect(blocks[1].getAttribute("style")).toContain("rgb(68,85,102)");
    expect(element.querySelector(".term-canvas-run")).toBeNull();
    expect(canvas.hidden).toBe(true);
    expect(element.classList.contains("term-print-canvas")).toBe(false);
    context.putImageData.mockClear();
    window.dispatchEvent(new Event("afterprint"));
    await frame();
    expect(canvas.hidden).toBe(false);
    expect(canvas.width).toBe(term.cols * 10);
    expect(context.putImageData).toHaveBeenCalled();
    expect(element.querySelector(".term-canvas-run")?.textContent).toContain(
      "▀▀",
    );
    expect(element.querySelector(".term-block")).toBeNull();
    term.destroy();
  });

  it("retains the painted canvas while printing a paused screen", async () => {
    const { bridge, context } = mockCellCanvas();
    const term = new WTerm(element, { autoResize: false });
    await term.init();
    await frame();
    const run = element.querySelector(".term-canvas-run")!;
    const image = context.createImageData.mock.results[0].value;
    term.setRenderingPaused(true);
    vi.mocked(bridge.getCell).mockReturnValue({
      char: 0x58,
      fg: 256,
      bg: 256,
      flags: 0,
      fgRgb: 0x00ff00,
      bgRgb: 0xffffff,
    });
    term.write("held output");
    window.dispatchEvent(new Event("beforeprint"));
    await frame();
    expect(element.classList.contains("term-print-canvas")).toBe(true);
    expect(element.querySelector(".term-canvas-run")).toBe(run);
    expect(run.textContent).toContain("▀▀");
    expect(Array.from(image.data.slice(0, 4))).toEqual([255, 0, 0, 255]);
    window.dispatchEvent(new Event("afterprint"));
    expect(element.classList.contains("term-print-canvas")).toBe(false);
    term.destroy();
  });
});
