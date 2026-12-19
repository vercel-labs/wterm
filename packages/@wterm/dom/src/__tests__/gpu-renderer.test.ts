import { afterEach, describe, expect, it, vi } from "vitest";
import type { CellData, TerminalCore } from "@wterm/core";
import { GpuGrid } from "../gpu-renderer.js";
import { mockWebGL } from "./webgl-context-stub.js";

const STRIDE = 6;
const COLOR_GLYPH_SLOT = 0x80000000 | 7;
const DECO_COLOR_GLYPH = 4;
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
  it("draws a visible color glyph from the atlas", () => {
    const data = gridFor([cell({}), cell({ char: 0, width: 0 })]);
    expect(data[3]).toBe(COLOR_GLYPH_SLOT & 0x7fffffff);
    expect((data[4] >>> 16) & DECO_COLOR_GLYPH).toBe(DECO_COLOR_GLYPH);
  });

  it("conceals color glyphs and decorations in invisible cells", () => {
    const data = gridFor([
      cell({ flags: FLAG_INVISIBLE | FLAG_UNDERLINE }),
      cell({ char: 0, width: 0 }),
    ]);
    expect(data[3]).toBe(0);
    expect(data[4]).toBe(0);
  });
});

describe("GpuGrid WebGL canvas", () => {
  const metrics = {
    charWidth: 7.5,
    rowHeight: 17,
    fontFamily: "monospace",
    fontSize: 14,
  };
  const palette = { fg: 0xffffff, bg: 0, cursor: 0xffffff, ansi: [] };

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("draws directly to its canvas with a DPR-scaled backing buffer on resize", () => {
    const { contexts, getContext, getOffscreenContext } = mockWebGL();
    vi.stubGlobal("devicePixelRatio", 1.5);
    const grid = GpuGrid.create(vi.fn())!;
    try {
      const { canvas, gl } = contexts[0];
      expect(canvas).toBe(grid.canvas);

      grid.configure(20, 3, metrics, palette);
      expect([canvas.style.width, canvas.style.height]).toEqual([
        "150px",
        "51px",
      ]);
      expect([canvas.width, canvas.height]).toEqual([225, 77]);
      grid.draw();
      expect(gl.viewport).toHaveBeenLastCalledWith(0, 0, 225, 77);
      expect(gl.drawArraysInstanced).toHaveBeenLastCalledWith(
        expect.any(Number),
        0,
        4,
        60,
      );

      grid.configure(21, 4, metrics, palette);
      expect([canvas.style.width, canvas.style.height]).toEqual([
        "157.5px",
        "68px",
      ]);
      expect([canvas.width, canvas.height]).toEqual([236, 102]);
      grid.draw();
      expect(gl.viewport).toHaveBeenLastCalledWith(0, 0, 236, 102);
      expect(gl.drawArraysInstanced).toHaveBeenLastCalledWith(
        expect.any(Number),
        0,
        4,
        84,
      );
      expect(getContext.mock.calls.map(([type]) => type)).toEqual(["webgl2"]);
      expect(getOffscreenContext).toHaveBeenCalledExactlyOnceWith("2d");
    } finally {
      grid?.destroy();
    }
  });

  it("releases only the destroyed grid's resources without reporting context loss", () => {
    const { contexts } = mockWebGL();
    const onLoss = vi.fn();
    const first = GpuGrid.create(onLoss)!;
    const second = GpuGrid.create(vi.fn())!;
    let destroyed = false;
    try {
      expect(contexts).toHaveLength(2);
      const [a, b] = contexts;
      expect(a.canvas).toBe(first.canvas);
      expect(b.canvas).toBe(second.canvas);
      document.body.append(first.canvas, second.canvas);
      first.configure(4, 2, metrics, palette);
      second.configure(3, 1, metrics, palette);
      first.draw();
      second.draw();
      expect(a.gl.drawArraysInstanced).toHaveBeenCalledOnce();
      expect(b.gl.drawArraysInstanced).toHaveBeenCalledOnce();

      first.destroy();
      destroyed = true;
      expect(first.canvas.isConnected).toBe(false);
      expect(a.gl.deleteBuffer).toHaveBeenCalledTimes(2);
      expect(a.gl.deleteVertexArray).toHaveBeenCalledOnce();
      expect(a.gl.deleteProgram).toHaveBeenCalledOnce();
      expect(a.gl.deleteTexture).toHaveBeenCalledOnce();
      expect(a.loseContext).toHaveBeenCalledOnce();
      expect(onLoss).not.toHaveBeenCalled();

      expect(second.canvas.isConnected).toBe(true);
      expect(b.loseContext).not.toHaveBeenCalled();
      expect(b.gl.deleteProgram).not.toHaveBeenCalled();
      second.draw();
      expect(b.gl.drawArraysInstanced).toHaveBeenCalledTimes(2);
    } finally {
      if (!destroyed) first?.destroy();
      second?.destroy();
    }
  });
});
