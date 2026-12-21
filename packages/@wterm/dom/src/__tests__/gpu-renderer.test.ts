import { afterEach, describe, expect, it, vi } from "vitest";
import { WasmBridge, type CellData, type TerminalCore } from "@wterm/core";
import {
  GpuGrid,
  lineMetrics,
  type GpuMetrics,
  type GpuPalette,
} from "../gpu-renderer.js";
import { WTerm } from "../wterm.js";

const STRIDE = 7;
const COLOR_GLYPH_SLOT = 0x80000000 | 7;
const DECO_STRIKE = 8;
const DECO_COLOR_GLYPH = 16;
const DECO_CURSOR_HOLLOW = 128;
const FLAG_UNDERLINE = 0x08;
const FLAG_INVISIBLE = 0x40;

function cell(overrides: Partial<CellData>): CellData {
  return {
    char: 0x1f600,
    fg: 256,
    bg: 256,
    flags: 0,
    width: 2,
    ...overrides,
  } as CellData;
}

/** A grid with its instance buffer and a stub atlas, without a WebGL context. */
function gridFor(cells: CellData[]) {
  const grid = Object.create(GpuGrid.prototype) as GpuGrid;
  const data = new Uint32Array(cells.length * STRIDE);
  Object.assign(grid, {
    cols: cells.length,
    rows: 1,
    data,
    palette: { fg: 0xffffff, bg: 0x000000, cursor: 0xffffff, ansi: [] },
    atlas: { generation: 0, slot: () => COLOR_GLYPH_SLOT },
  });
  const core = {
    getCell: (_row: number, col: number) => cells[col],
  } as unknown as TerminalCore;
  grid.updateRow(core, 0);
  return data;
}

describe("GpuGrid", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    document.body.innerHTML = "";
  });

  it("draws a visible color glyph from the atlas", () => {
    const data = gridFor([cell({}), cell({ char: 0, width: 0 })]);
    expect(data[3]).toBe(COLOR_GLYPH_SLOT & 0x7fffffff);
    expect((data[4] >>> 16) & DECO_COLOR_GLYPH).toBe(DECO_COLOR_GLYPH);
  });

  it("places lines where DOM rows decorate text", () => {
    // 14px: one CSS pixel thick, one below the baseline; strike a third of the ascent up.
    expect(lineMetrics(14, 13, 26, 2)).toMatchObject({
      underlineTop: 28,
      thickness: 2,
      strikeCenter: 26 - 26 / 3,
    });
    // 20px rounds the auto thickness to two CSS pixels, still one below.
    expect(lineMetrics(20, 19, 40, 2)).toMatchObject({
      underlineTop: 42,
      thickness: 4,
    });
    // 19px floors 1.9 to one pixel.
    expect(lineMetrics(19, 18, 20, 1)).toMatchObject({
      underlineTop: 21,
      thickness: 1,
    });
    // Styled lines: 14px keeps 1.4px dots on a 2px pitch and a 7px wave; 15px
    // rounds the dot unit up and doubles 3px apart.
    expect(lineMetrics(14, 13, 13, 1)).toMatchObject({
      dotUnit: 1,
      styledThickness: 1.4,
      doubleOffset: 2,
      waveStep: 3.5,
      waveDepth: 5.5,
    });
    expect(lineMetrics(15, 14, 14, 2)).toMatchObject({
      dotUnit: 4,
      styledThickness: 3,
      doubleOffset: 6,
      waveStep: 9,
    });
  });

  it("conceals color glyphs and decorations in invisible cells", () => {
    const data = gridFor([
      cell({ flags: FLAG_INVISIBLE | FLAG_UNDERLINE }),
      cell({ char: 0, width: 0 }),
    ]);
    expect(data[3]).toBe(0);
    expect(data[4]).toBe(0);
    expect(data[6]).toBe(0);
  });

  it("carries underline styles and colors the way DOM rows style them", () => {
    const FLAG_DIM = 0x02;
    const FLAG_STRIKETHROUGH = 0x80;
    const text = { char: 0x61, width: 1 };
    const data = gridFor([
      cell({ ...text, flags: FLAG_UNDERLINE }),
      cell({ ...text, flags: FLAG_UNDERLINE, underlineStyle: "double" }),
      cell({
        ...text,
        flags: FLAG_UNDERLINE,
        underlineStyle: "curly",
        underlineRgb: 0xff5050,
      }),
      cell({ ...text, flags: FLAG_UNDERLINE, underlineStyle: "dotted" }),
      cell({
        ...text,
        flags: FLAG_UNDERLINE | FLAG_STRIKETHROUGH,
        underlineStyle: "dashed",
      }),
      cell({ ...text, flags: FLAG_UNDERLINE, underlineStyle: "none" }),
      cell({
        ...text,
        flags: FLAG_UNDERLINE | FLAG_DIM,
        underlineRgb: 0xff0000,
      }),
      cell({ ...text, underlineRgb: 0xff0000 }),
    ]);
    const deco = (col: number) => data[col * STRIDE + 4] >>> 16;
    const ul = (col: number) => data[col * STRIDE + 6];
    expect([0, 1, 2, 3, 4, 5].map((c) => deco(c) & 7)).toEqual([
      1, 2, 3, 4, 5, 0,
    ]);
    expect(deco(4) & DECO_STRIKE).toBe(DECO_STRIKE);
    expect(ul(0)).toBe(0);
    expect(ul(2)).toBe(((0xff5050 << 8) | 0xff) >>> 0);
    // Dim blends the underline color toward the background like the text.
    expect(ul(6)).toBe(((0x800000 << 8) | 0xff) >>> 0);
    // A color without an underline is not drawn.
    expect(ul(7)).toBe(0);
  });

  it("spans wide cells across two columns and keeps stray width-0 cells as blanks", () => {
    const data = gridFor([
      cell({ char: 0xbaa8, width: 2 }), // '모'
      cell({ char: 0, width: 0 }),
      cell({ char: 0x31, width: 1 }), // '1'
      cell({ char: 0, width: 0 }), // stray width-0 (spacer head)
      cell({ char: 0xbaa8, width: 2 }), // clipped wide cell at last column
    ]);
    // Wide lead covers two columns, continuation is skipped.
    expect(data[0 * STRIDE + 5]).toBe(2);
    expect(data[1 * STRIDE + 5]).toBe(0);
    // Normal narrow cell.
    expect(data[2 * STRIDE + 5]).toBe(1);
    // Stray width-0 cell without a preceding wide lead paints a 1-col blank.
    expect(data[3 * STRIDE + 3]).toBe(0);
    expect(data[3 * STRIDE + 5]).toBe(1);
    // Wide cell at the right edge cannot span two columns; paint a 1-col blank.
    expect(data[4 * STRIDE + 3]).toBe(0);
    expect(data[4 * STRIDE + 5]).toBe(1);
  });

  it("maps wide glyph UVs 1:1 with cellSize, sizes canvas on whole device pixels, and covers both columns with cursor", async () => {
    vi.resetModules();

    const shaderSources: Record<number, string> = {};
    const rects: [number, number, number, number][] = [];
    const fillTexts: { text: string; x: number; y: number; font: string }[] =
      [];
    const uniformCalls: Record<string, number[]> = {};
    let lastUploaded: Uint32Array | null = null;
    const clearCalls: number[][] = [];
    const scissorCalls: number[][] = [];

    const mock2d = {
      font: "",
      textBaseline: "",
      fillStyle: "",
      save: vi.fn(),
      restore: vi.fn(),
      beginPath: vi.fn(),
      rect: vi.fn((x: number, y: number, w: number, h: number) => {
        rects.push([x, y, w, h]);
      }),
      clip: vi.fn(),
      clearRect: vi.fn(),
      measureText: vi.fn(() => ({
        fontBoundingBoxAscent: 12,
        fontBoundingBoxDescent: 3,
      })),
      fillText: vi.fn((text: string, x: number, y: number) => {
        fillTexts.push({ text, x, y, font: mock2d.font });
      }),
      drawImage: vi.fn(),
    };

    const VERTEX_SHADER = 0x8b31;
    const FRAGMENT_SHADER = 0x8b30;
    let nextShaderId = 1;
    const shaderTypes = new Map<number, number>();
    const mockGl = {
      VERTEX_SHADER,
      FRAGMENT_SHADER,
      COMPILE_STATUS: 0x8b81,
      LINK_STATUS: 0x8b82,
      ARRAY_BUFFER: 0x8892,
      STATIC_DRAW: 0x88e4,
      DYNAMIC_DRAW: 0x88e8,
      TEXTURE_2D: 0x0de1,
      TEXTURE0: 0x84c0,
      RGBA: 0x1908,
      UNSIGNED_BYTE: 0x1401,
      UNSIGNED_INT: 0x1405,
      FLOAT: 0x1406,
      TEXTURE_MIN_FILTER: 0x2801,
      TEXTURE_MAG_FILTER: 0x2800,
      TEXTURE_WRAP_S: 0x2802,
      TEXTURE_WRAP_T: 0x2803,
      NEAREST: 0x2600,
      CLAMP_TO_EDGE: 0x812f,
      TRIANGLE_STRIP: 0x0005,
      SCISSOR_TEST: 0x0c11,
      COLOR_BUFFER_BIT: 0x4000,
      isContextLost: () => false,
      createShader: (type: number) => {
        const id = nextShaderId++;
        shaderTypes.set(id, type);
        return id;
      },
      shaderSource: (shader: number, src: string) => {
        shaderSources[shaderTypes.get(shader)!] = src;
      },
      compileShader: vi.fn(),
      getShaderParameter: () => true,
      createProgram: () => ({}),
      attachShader: vi.fn(),
      linkProgram: vi.fn(),
      getProgramParameter: () => true,
      getUniformLocation: (_p: unknown, name: string) => name,
      createBuffer: () => ({}),
      bindBuffer: vi.fn(),
      bufferData: vi.fn(),
      bufferSubData: (_target: number, _offset: number, buf: Uint32Array) => {
        lastUploaded = buf.slice();
      },
      createVertexArray: () => ({}),
      bindVertexArray: vi.fn(),
      enableVertexAttribArray: vi.fn(),
      vertexAttribPointer: vi.fn(),
      vertexAttribIPointer: vi.fn(),
      vertexAttribDivisor: vi.fn(),
      createTexture: () => ({}),
      activeTexture: vi.fn(),
      bindTexture: vi.fn(),
      texImage2D: vi.fn(),
      texSubImage2D: vi.fn(),
      texParameteri: vi.fn(),
      viewport: vi.fn(),
      enable: vi.fn(),
      disable: vi.fn(),
      scissor: vi.fn((x: number, y: number, w: number, h: number) => {
        scissorCalls.push([x, y, w, h]);
      }),
      clearColor: vi.fn((r: number, g: number, b: number, a: number) => {
        clearCalls.push([r, g, b, a]);
      }),
      clear: vi.fn(),
      useProgram: vi.fn(),
      uniform1i: vi.fn(),
      uniform1f: vi.fn((loc: string, a: number) => {
        uniformCalls[loc] = [a];
      }),
      uniform2f: vi.fn((loc: string, a: number, b: number) => {
        uniformCalls[loc] = [a, b];
      }),
      uniform3f: vi.fn((loc: string, a: number, b: number, c: number) => {
        uniformCalls[loc] = [a, b, c];
      }),
      uniform4f: vi.fn(
        (loc: string, a: number, b: number, c: number, d: number) => {
          uniformCalls[loc] = [a, b, c, d];
        },
      ),
      drawArraysInstanced: vi.fn(),
      deleteBuffer: vi.fn(),
      deleteVertexArray: vi.fn(),
    };

    class MockOffscreenCanvas {
      width: number;
      height: number;
      constructor(width: number, height: number) {
        this.width = width;
        this.height = height;
      }
      addEventListener() {}
      transferToImageBitmap() {
        return {};
      }
      getContext(kind: string) {
        if (kind === "webgl2") return mockGl;
        if (kind === "2d") return mock2d;
        return null;
      }
    }

    const prevOffscreenCanvas = globalThis.OffscreenCanvas;
    (globalThis as Record<string, unknown>).OffscreenCanvas =
      MockOffscreenCanvas;
    const origGetContext = HTMLCanvasElement.prototype.getContext;
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockImplementation(
      function (this: HTMLCanvasElement, kind: string) {
        if (kind === "2d") return mock2d as unknown as CanvasRenderingContext2D;
        return origGetContext.call(this, kind as never);
      },
    );
    Object.defineProperty(window, "devicePixelRatio", {
      value: 1,
      configurable: true,
    });

    try {
      const { GpuGrid: FreshGpuGrid } = await import("../gpu-renderer.js");
      const grid = FreshGpuGrid.create();
      expect(grid).not.toBeNull();

      // Vertex shader must sample UVs by cellSize (1:1 texel-to-pixel), not slotSize
      // (ceil(cellSize)), so fractional charWidth never squashes wide glyphs.
      expect(shaderSources[VERTEX_SHADER]).toContain(
        "vUv = (slotOrigin + corner * vec2(cellSize.x * w, cellSize.y)) / atlasSize;",
      );
      expect(shaderSources[FRAGMENT_SHADER]).toContain(
        "cellSize.x * vSpan - px.x",
      );

      const charWidth = 8.40625;
      const rowHeight = 17;
      const metrics: GpuMetrics = {
        charWidth,
        rowHeight,
        fontFamily: "monospace",
        fontSize: 14,
        fontWeight: "300",
      };
      const palette: GpuPalette = {
        fg: 0xd4d4d4,
        bg: 0x1e1e1e,
        cursor: 0xaeafad,
        ansi: Array(16).fill(0),
      };
      grid!.configure(6, 1, metrics, palette);

      // Canvas CSS size matches its whole-pixel backing store 1:1 (ceil(6 * 8.40625) = 51).
      expect(grid!.canvas.style.width).toBe("51px");
      expect(grid!.canvas.style.height).toBe("17px");

      const row: CellData[] = [
        cell({ char: 0xbaa8, width: 2 }), // '모'
        cell({ char: 0, width: 0 }),
        cell({ char: 0xb378, width: 2 }), // '델'
        cell({ char: 0, width: 0 }),
        cell({ char: 0x61, width: 1 }), // 'a'
        cell({ char: 0x62, width: 1 }), // 'b'
      ];
      const core = {
        getCell: (_r: number, c: number) => row[c],
      } as unknown as TerminalCore;
      grid!.updateRow(core, 0);

      // Wide glyphs allocate two adjacent slots (slotW = ceil(8.40625) = 9) and clip
      // to ceil(2 * 8.40625) = 17px (two full cell widths, never 1 slot width).
      expect(fillTexts.map((f) => f.text)).toEqual(["모", "델", "a", "b"]);
      expect(fillTexts[0].x).toBe(2 * 9); // slot 2
      expect(fillTexts[1].x).toBe(4 * 9); // slot 4 (advanced by 2)
      expect(fillTexts[2].x).toBe(6 * 9); // slot 6 (advanced by 2)
      expect(fillTexts[0].font).toBe("300 14px monospace");
      // Baseline as DOM rows place it: floor((17 - (12 + 3)) / 2) + 12.
      expect(fillTexts.map((f) => f.y)).toEqual([13, 13, 13, 13]);
      expect(rects[0]).toEqual([18, 0, Math.ceil(charWidth * 2), 17]);
      expect(rects[1]).toEqual([36, 0, Math.ceil(charWidth * 2), 17]);
      expect(rects[2]).toEqual([54, 0, Math.ceil(charWidth), 17]);

      // Cursor on the continuation cell (col 1) of '모' applies to the wide lead (col 0).
      grid!.setCursor({
        row: 0,
        col: 1,
        shape: "block",
        visible: true,
        focused: false,
      });
      grid!.draw();

      expect(uniformCalls.cellSize).toEqual([charWidth, rowHeight]);
      expect(uniformCalls.slotSize).toEqual([9, 17]);
      expect(uniformCalls.lines).toEqual([14, 1, 9]);
      expect(scissorCalls.length).toBe(1);
      expect(clearCalls[0][0]).toBeCloseTo(0x1e / 255, 5);
      expect(lastUploaded).not.toBeNull();
      // Hollow cursor bit set on the lead cell (col 0, span 2), not dropped on col 1.
      expect((lastUploaded![0 * STRIDE + 4] >>> 16) & DECO_CURSOR_HOLLOW).toBe(
        DECO_CURSOR_HOLLOW,
      );
      expect(lastUploaded![0 * STRIDE + 5]).toBe(2);
      expect(lastUploaded![1 * STRIDE + 5]).toBe(0);

      grid!.destroy();
    } finally {
      if (prevOffscreenCanvas === undefined) {
        delete (globalThis as Record<string, unknown>).OffscreenCanvas;
      } else {
        globalThis.OffscreenCanvas = prevOffscreenCanvas;
      }
    }
  });
});

/**
 * Wires jsdom scroll geometry on a WTerm element from its rendered spacers and
 * rows so browser scroll clamping and scroll events behave like a real viewport.
 */
function attachScrollGeometry(
  element: HTMLElement,
  clientHeight: number,
  rowHeight: number,
) {
  let scrollTopValue = 0;

  const computeScrollHeight = () => {
    const grid = element.querySelector(".term-grid");
    if (!grid) return clientHeight;
    let contentHeight = 0;
    for (const child of Array.from(grid.children)) {
      if (!(child instanceof HTMLElement)) continue;
      if (child.classList.contains("term-scrollback-spacer")) {
        contentHeight += parseFloat(child.style.height) || 0;
      } else if (child.classList.contains("term-row")) {
        contentHeight += rowHeight;
      }
    }
    return Math.max(clientHeight, contentHeight + 24);
  };

  const clampAndMaybeNotify = (next: number, dispatch: boolean) => {
    const max = Math.max(0, computeScrollHeight() - clientHeight);
    const clamped = Math.max(0, Math.min(next, max));
    const changed = clamped !== scrollTopValue;
    scrollTopValue = clamped;
    if (changed && dispatch) {
      element.dispatchEvent(new Event("scroll"));
    }
  };

  Object.defineProperty(element, "clientHeight", {
    get: () => clientHeight,
    configurable: true,
  });
  Object.defineProperty(element, "scrollHeight", {
    get: computeScrollHeight,
    configurable: true,
  });
  Object.defineProperty(element, "scrollTop", {
    get: () => {
      const max = Math.max(0, computeScrollHeight() - clientHeight);
      if (scrollTopValue > max) scrollTopValue = max;
      return scrollTopValue;
    },
    set: (v: number) => clampAndMaybeNotify(v, true),
    configurable: true,
  });

  // Expose realistic offsetTop for live rows based on preceding spacers/rows.
  const origOffsetTop = Object.getOwnPropertyDescriptor(
    HTMLElement.prototype,
    "offsetTop",
  );
  vi.spyOn(HTMLElement.prototype, "offsetTop", "get").mockImplementation(
    function (this: HTMLElement) {
      if (this.classList.contains("term-row") && this.parentElement) {
        let top = 0;
        for (const sibling of Array.from(this.parentElement.children)) {
          if (sibling === this) return top;
          if (!(sibling instanceof HTMLElement)) continue;
          if (sibling.classList.contains("term-scrollback-spacer")) {
            top += parseFloat(sibling.style.height) || 0;
          } else if (sibling.classList.contains("term-row")) {
            top += rowHeight;
          }
        }
      }
      return origOffsetTop?.get?.call(this) ?? 0;
    },
  );
}

describe("WebGL synchronized full redraw scroll sync", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    document.body.innerHTML = "";
  });

  function stubGpuGrid() {
    vi.spyOn(GpuGrid, "fits").mockReturnValue(true);
    vi.spyOn(GpuGrid, "create").mockImplementation(() => {
      const canvas = document.createElement("canvas");
      canvas.className = "term-gpu-canvas";
      return {
        canvas,
        contextLost: false,
        atlasStale: false,
        configure: () => false,
        updateRow: () => {},
        acknowledgeAtlas: () => {},
        setCursor: () => {},
        draw: () => {},
        destroy: () => canvas.remove(),
      } as unknown as GpuGrid;
    });
  }

  it("keeps the viewport pinned to the bottom and aligned with the GPU canvas across synchronized full redraws", async () => {
    vi.useFakeTimers();
    vi.spyOn(globalThis, "requestAnimationFrame").mockImplementation((cb) => {
      cb(performance.now());
      return 1;
    });
    stubGpuGrid();

    const rowHeight = 17;
    const charWidth = 8.40625;
    const baseGetComputedStyle = globalThis.getComputedStyle;
    vi.spyOn(globalThis, "getComputedStyle").mockImplementation(
      (el: Element) =>
        ({
          ...baseGetComputedStyle(el),
          color: "rgb(212, 212, 212)",
          fontFamily: "monospace",
          fontSize: "14px",
          fontWeight: "400",
        }) as CSSStyleDeclaration,
    );
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(
      function (this: HTMLElement) {
        if (this.tagName === "SPAN") {
          return {
            width: charWidth,
            height: rowHeight,
            top: 0,
            left: 0,
            right: charWidth,
            bottom: rowHeight,
            x: 0,
            y: 0,
            toJSON: () => ({}),
          };
        }
        return {
          width: 400,
          height: rowHeight,
          top: 0,
          left: 0,
          right: 400,
          bottom: rowHeight,
          x: 0,
          y: 0,
          toJSON: () => ({}),
        };
      },
    );

    const bridge = await WasmBridge.load();
    const element = document.createElement("div");
    document.body.appendChild(element);
    // 10 rows * 17px + 24px padding = 194px viewport.
    attachScrollGeometry(element, 194, rowHeight);

    const term = new WTerm(element, {
      cols: 40,
      rows: 10,
      autoResize: false,
      renderer: "webgl",
      core: bridge,
    });
    await term.init();

    // 1. Write 250 lines -> pinned at bottom, GPU active.
    term.write(
      Array.from({ length: 250 }, (_, i) => `initial-${i}`).join("\r\n") +
        "\r\n",
    );
    const grid = element.querySelector(".term-grid") as HTMLElement;
    const canvas = element.querySelector(
      ".term-gpu-canvas",
    ) as HTMLCanvasElement;
    expect(grid.classList.contains("term-gpu-active")).toBe(true);
    expect(
      element.scrollHeight - element.scrollTop - element.clientHeight,
    ).toBe(0);
    expect(canvas.style.transform).toBe(
      `translate(0px, ${bridge.getScrollbackCount() * rowHeight}px)`,
    );

    // Let idle text sync mount DOM scrollback rows.
    await vi.advanceTimersByTimeAsync(200);
    expect(
      element.scrollHeight - element.scrollTop - element.clientHeight,
    ).toBe(0);

    // 2. Synchronized full redraw shrinking scrollback (ESC[?2026h ESC[3J ESC[H ESC[2J + 80 lines + ESC[?2026l).
    const redraw80 =
      "\x1b[?2026h\x1b[3J\x1b[H\x1b[2J" +
      Array.from({ length: 80 }, (_, i) => `redrawn-${i}`).join("\r\n") +
      "\x1b[?2026l";
    term.write(redraw80);

    const sb80 = bridge.getScrollbackCount();
    expect(sb80).toBeGreaterThan(0);
    expect(sb80).toBeLessThan(100);
    // Immediately on the WebGL frame (before idle text sync): pinned to bottom,
    // scrollHeight updated, and GPU canvas sits over the live rows (no blank flash).
    expect(grid.classList.contains("term-gpu-active")).toBe(true);
    expect(canvas.hidden).toBe(false);
    expect(
      element.scrollHeight - element.scrollTop - element.clientHeight,
    ).toBe(0);
    expect(canvas.style.transform).toBe(
      `translate(0px, ${sb80 * rowHeight}px)`,
    );

    // 3. Follow-up output before idle sync must stay pinned at the bottom and keep WebGL active.
    await vi.advanceTimersByTimeAsync(30);
    term.write("\r\nfollow-1\r\nfollow-2\r\nfollow-3\r\n");
    expect(
      element.scrollHeight - element.scrollTop - element.clientHeight,
    ).toBe(0);
    expect(grid.classList.contains("term-gpu-active")).toBe(true);

    // After idle text sync settles, still pinned at the exact bottom in WebGL mode.
    await vi.advanceTimersByTimeAsync(200);
    expect(
      element.scrollHeight - element.scrollTop - element.clientHeight,
    ).toBe(0);
    expect(grid.classList.contains("term-gpu-active")).toBe(true);

    // 4. Synchronized full redraw clearing all scrollback to 0 rows.
    const redraw5 =
      "\x1b[?2026h\x1b[3J\x1b[H\x1b[2J" +
      Array.from({ length: 5 }, (_, i) => `short-${i}`).join("\r\n") +
      "\x1b[?2026l";
    term.write(redraw5);
    expect(bridge.getScrollbackCount()).toBe(0);
    expect(element.scrollTop).toBe(0);
    expect(
      element.scrollHeight - element.scrollTop - element.clientHeight,
    ).toBe(0);
    expect(canvas.style.transform).toBe("translate(0px, 0px)");

    // 5. Same-count synchronized redraw replaces retained scrollback rows on wheel.
    term.write(
      "\x1b[?2026h\x1b[3J\x1b[H\x1b[2J" +
        Array.from({ length: 60 }, (_, i) => `old-line-${i}`).join("\r\n") +
        "\r\n\x1b[?2026l",
    );
    await vi.advanceTimersByTimeAsync(200);
    term.write(
      "\x1b[?2026h\x1b[3J\x1b[H\x1b[2J" +
        Array.from({ length: 60 }, (_, i) => `new-line-${i}`).join("\r\n") +
        "\r\n\x1b[?2026l",
    );
    element.dispatchEvent(new WheelEvent("wheel", { deltaY: -40 }));
    const sbTexts = Array.from(
      element.querySelectorAll(".term-scrollback-row"),
    ).map((el) => el.textContent?.trim() ?? "");
    expect(sbTexts.length).toBeGreaterThan(0);
    expect(sbTexts.some((t) => t.startsWith("new-line-"))).toBe(true);
    expect(sbTexts.some((t) => t.startsWith("old-line-"))).toBe(false);

    term.destroy();
  });
});
