import { describe, expect, it } from "vitest";
import type { CellData, TerminalCore, TerminalRowView } from "@wterm/core";
import { GpuGrid, glyphKey } from "../gpu-renderer.js";

const STRIDE = 5;
const ROW_MAP_WORDS = 64;
const COLOR_GLYPH_SLOT = 0x80000000 | 7;
const DECO_COLOR_GLYPH = 4;
const DECO_UNDERLINE = 1;
const FLAG_UNDERLINE = 0x08;
const FLAG_INVISIBLE = 0x40;

interface Upload {
  offset: number;
  words: number;
  bytes: number;
}

/** Records instance uploads and uniform writes for one grid. */
function mockGl() {
  const uploads: Upload[] = [];
  const uniforms: Record<string, number[]> = {};
  let draws = 0;
  let rowMapUploads = 0;
  const gl = {
    ARRAY_BUFFER: 0x8892,
    TRIANGLE_STRIP: 5,
    UNSIGNED_INT: 0x1405,
    FLOAT: 0x1406,
    DYNAMIC_DRAW: 0x88e8,
    createVertexArray: () => ({}),
    createBuffer: () => ({}),
    bindVertexArray: () => {},
    bindBuffer: () => {},
    enableVertexAttribArray: () => {},
    vertexAttribPointer: () => {},
    vertexAttribIPointer: () => {},
    vertexAttribDivisor: () => {},
    bufferData: () => {},
    bufferSubData: (
      _target: number,
      offset: number,
      source: Uint32Array,
      srcOffset = 0,
      length = 0,
    ) => {
      const count = length || source.length;
      uploads.push({
        offset,
        words: count,
        bytes: length === 0 ? source.byteLength : count * 4,
      });
    },
    viewport: () => {},
    useProgram: () => {},
    activeTexture: () => {},
    bindTexture: () => {},
    texSubImage2D: () => {},
    uniform1i: (location: string, value: number) => {
      uniforms[location] = [value];
    },
    uniform1f: (location: string, value: number) => {
      uniforms[location] = [value];
    },
    uniform2f: (location: string, x: number, y: number) => {
      uniforms[location] = [x, y];
    },
    uniform4f: (location: string, ...values: number[]) => {
      uniforms[location] = values;
    },
    uniform1ui: (location: string, value: number) => {
      uniforms[location] = [value];
    },
    uniform2ui: (location: string, x: number, y: number) => {
      uniforms[location] = [x, y];
    },
    uniform4uiv: (location: string, values: Uint32Array) => {
      uniforms[location] = Array.from(values);
      if (location === "rowMap") rowMapUploads++;
    },
    drawArraysInstanced: () => {
      draws++;
    },
    isContextLost: () => false,
    deleteBuffer: () => {},
    deleteVertexArray: () => {},
  };
  return {
    gl,
    uploads,
    uniforms,
    get draws() {
      return draws;
    },
    get rowMapUploads() {
      return rowMapUploads;
    },
  };
}

function stubAtlas(generation = 0) {
  return {
    generation,
    slotW: 8,
    slotH: 16,
    slot: (cp: number) =>
      cp === 0x1f600 ? COLOR_GLYPH_SLOT : cp === 0x20 ? 0 : 9,
    bind: () => {},
  };
}

interface FakeCoreOptions {
  cols: number;
  rows: number;
  /** Cell content for a row, by row index; defaults to a single letter. */
  cell?: (row: number, col: number) => Partial<CellData>;
  /** Row identity, when the fake core supports it. */
  id?: (row: number) => number | null;
  /** Rows the core reports as dirty since clearDirty(). */
  dirty?: Set<number>;
  /** Serve rows through the borrowed typed-array view. */
  packed?: boolean;
  /** Packed char word, to model a cluster marker the view cannot resolve. */
  packedChar?: (row: number, col: number) => number;
  /** Cluster callback for the packed view; null leaves it off the view. */
  cluster?: ((packedChar: number) => string | undefined) | null;
}

function fakeCore(options: FakeCoreOptions) {
  const readsByRow = new Map<number, number>();
  const note = (row: number) => {
    readsByRow.set(row, (readsByRow.get(row) ?? 0) + 1);
  };
  const cellAt = (row: number, col: number): CellData =>
    ({
      char: 65,
      fg: 256,
      bg: 256,
      flags: 0,
      width: 1,
      ...options.cell?.(row, col),
    }) as CellData;
  const core = {
    getCols: () => options.cols,
    getRows: () => options.rows,
    getCell: (row: number, col: number): CellData => {
      if (col === 0) note(row);
      return cellAt(row, col);
    },
    isDirtyRow: (row: number) => options.dirty?.has(row) ?? false,
    clearDirty: () => {},
  } as unknown as TerminalCore & {
    readRow?: (row: number) => TerminalRowView | null;
    getRowId?: (row: number) => number | null;
  };
  if (options.dirty) core.isRowContentDirty = (row) => options.dirty.has(row);
  if (options.id) core.getRowId = (row: number) => options.id!(row);
  if (options.packed) {
    const words = new Uint32Array(options.cols * options.rows * 3);
    const view: TerminalRowView = {
      words,
      offset: 0,
      cols: options.cols,
      rgb: () => undefined,
    };
    if (options.cluster !== null)
      view.cluster = options.cluster ?? (() => undefined);
    core.readRow = (row: number) => {
      note(row);
      for (let col = 0; col < options.cols; col++) {
        const cell = cellAt(row, col);
        const o = (row * options.cols + col) * 3;
        words[o] = options.packedChar?.(row, col) ?? cell.char;
        words[o + 1] = (cell.fg & 0xffff) | ((cell.bg & 0xffff) << 16);
        words[o + 2] = (cell.flags & 0xff) | (((cell.width ?? 1) & 0xff) << 8);
      }
      view.offset = row * options.cols * 3;
      return view;
    };
  }
  return { core, readsByRow };
}

function setPrivate(grid: GpuGrid, values: Record<string, unknown>) {
  Object.assign(grid, values);
}

type Mock = ReturnType<typeof mockGl>;

/** The GL state one shared context holds for every grid that draws through it. */
interface FakeContext {
  mock: Mock;
  ctx: Record<string, unknown>;
}

/** A fresh rendering context, shared by grids that draw through one program. */
function createContext(): FakeContext {
  const mock = mockGl();
  const ctx = {
    gl: mock.gl,
    program: {},
    uniforms: {
      atlas: "atlas",
      cellSize: "cellSize",
      viewSize: "viewSize",
      slotSize: "slotSize",
      atlasSize: "atlasSize",
      cursorColor: "cursorColor",
      cols: "cols",
      "rowMap[0]": "rowMap",
      cursorCell: "cursorCell",
      cursorMode: "cursorMode",
    },
    tile: () => ({ x: 0, y: 0 }),
    present: () => {},
    contextLost: false,
    rowMapGrid: null,
    rowMapRevision: -1,
  };
  return { mock, ctx };
}

/** A grid with a mock context, atlas, and instance buffer. */
function createGrid(
  core: TerminalCore,
  cols: number,
  rows: number,
  shared: FakeContext = createContext(),
) {
  const { mock, ctx } = shared;
  const atlas = stubAtlas();
  const rowMapWords = new Uint32Array(ROW_MAP_WORDS);
  const rowMap = new Uint8Array(rowMapWords.buffer);
  for (let row = 0; row < rows; row++) rowMap[row] = row;
  const grid = Object.create(GpuGrid.prototype) as GpuGrid;
  setPrivate(grid, {
    ctx,
    canvas: document.createElement("canvas"),
    output: {},
    vao: {},
    instances: {},
    atlas,
    atlasGeneration: 0,
    data: new Uint32Array(cols * rows * STRIDE),
    cols,
    rows,
    dpr: 1,
    metrics: { charWidth: 8, rowHeight: 16, fontFamily: "mono", fontSize: 14 },
    palette: {
      fg: 0xffffff,
      bg: 0x000000,
      cursor: 0xffffff,
      ansi: new Array(16).fill(0x222222),
    },
    cursor: null,
    rowMapWords,
    rowMap,
    mapRevision: 0,
    slotIds: new Float64Array(rows).fill(-1),
    rowIds: new Float64Array(rows),
    seenIds: new Set<number>(),
    duplicateIds: new Set<number>(),
    displaySlots: Int32Array.from({ length: rows }, (_, i) => i),
    slotUsed: new Uint8Array(rows),
    slotDirty: new Uint8Array(rows),
    freeSlots: new Int32Array(rows),
    slotsById: new Map<number, number>(),
    uploadRanges: new Int32Array(16),
    fullUpload: true,
  });
  return {
    grid,
    atlas,
    mock,
    ctx,
    data: (grid as unknown as { data: Uint32Array }).data,
  };
}

describe("glyphKey", () => {
  it("keys single code points with an integer", () => {
    expect(glyphKey(65, undefined, false, false, false)).toBe(65 * 8);
    expect(typeof glyphKey(0x1f600, undefined, true, false, true)).toBe(
      "number",
    );
  });

  it("keys grapheme clusters with their text", () => {
    expect(glyphKey(101, "e\u0301", false, false, false)).toBe(
      glyphKey(101, "e\u0301", false, false, false),
    );
    expect(typeof glyphKey(101, "e\u0301", false, false, false)).toBe("string");
    expect(glyphKey(101, "e\u0301", false, false, false)).not.toBe(
      glyphKey(101, "e\u0327", false, false, false),
    );
  });

  it("separates bold, italic, and wide slots", () => {
    const base = glyphKey(65, undefined, false, false, false);
    expect(glyphKey(65, undefined, true, false, false)).not.toBe(base);
    expect(glyphKey(65, undefined, false, true, false)).not.toBe(base);
    expect(glyphKey(65, undefined, false, false, true)).not.toBe(base);
  });
});

describe("GpuGrid rows", () => {
  it("reads a row through the borrowed view without per-cell objects", () => {
    const { core, readsByRow } = fakeCore({
      cols: 4,
      rows: 2,
      packed: true,
      cell: () => ({ char: 66 }),
    });
    const { grid, data } = createGrid(core, 4, 2);
    grid.syncRows(core, true);
    expect(readsByRow.get(0)).toBe(1);
    expect(readsByRow.get(1)).toBe(1);
    expect(data[0]).toBe(((0x000000 << 8) | 0xff) >>> 0);
    expect(data[1]).toBe(((0xffffff << 8) | 0xff) >>> 0);
    expect(data[2]).toBe(9);
    expect(data[4]).toBe(1);
  });

  it("draws a visible color glyph from the atlas", () => {
    const { core } = fakeCore({
      cols: 2,
      rows: 1,
      cell: (_row, col) =>
        col === 0 ? { char: 0x1f600, width: 2 } : { char: 0, width: 0 },
    });
    const { grid, data } = createGrid(core, 2, 1);
    grid.syncRows(core, true);
    expect(data[2]).toBe(COLOR_GLYPH_SLOT & 0x7fffffff);
    expect((data[3] >>> 16) & DECO_COLOR_GLYPH).toBe(DECO_COLOR_GLYPH);
    // The wide glyph's continuation cell paints nothing.
    expect(data[STRIDE + 4]).toBe(0);
  });

  it("conceals color glyphs and decorations in invisible cells", () => {
    const { core } = fakeCore({
      cols: 2,
      rows: 1,
      cell: (_row, col) =>
        col === 0
          ? { flags: FLAG_INVISIBLE | FLAG_UNDERLINE, width: 2 }
          : { char: 0, width: 0 },
    });
    const { grid, data } = createGrid(core, 2, 1);
    grid.syncRows(core, true);
    expect(data[2]).toBe(0);
    expect(data[3]).toBe(0);
  });

  it("reads the cell when the packed view has no cluster callback", () => {
    const { core, readsByRow } = fakeCore({
      cols: 2,
      rows: 1,
      packed: true,
      cluster: null,
      packedChar: () => 0x80000005,
      cell: (_row, col) =>
        col === 0 ? { char: 0x1f600, width: 2 } : { char: 0, width: 0 },
    });
    const { grid, data } = createGrid(core, 2, 1);
    expect(() => grid.syncRows(core, true)).not.toThrow();
    expect(readsByRow.get(0)).toBe(2);
    expect(data[2]).toBe(COLOR_GLYPH_SLOT & 0x7fffffff);
    expect((data[3] >>> 16) & DECO_COLOR_GLYPH).toBe(DECO_COLOR_GLYPH);
  });

  it("reads the cell when the cluster callback returns undefined", () => {
    const { core, readsByRow } = fakeCore({
      cols: 1,
      rows: 1,
      packed: true,
      packedChar: () => 0x80000005,
      cell: () => ({ char: 66, chars: "e\u0301" }),
    });
    const { grid, data } = createGrid(core, 1, 1);
    expect(() => grid.syncRows(core, true)).not.toThrow();
    expect(readsByRow.get(0)).toBe(2);
    expect(data[2]).toBe(9);
    expect(data[4]).toBe(1);
  });

  it("uses a resolved cluster instead of reading the cell again", () => {
    const { core, readsByRow } = fakeCore({
      cols: 1,
      rows: 1,
      packed: true,
      packedChar: () => 0x80000001,
      cluster: (packed) => (packed === 0x80000001 ? "e\u0301" : undefined),
    });
    const { grid, data } = createGrid(core, 1, 1);
    grid.syncRows(core, true);
    expect(readsByRow.get(0)).toBe(1);
    expect(data[2]).toBe(9);
  });

  it("stops reading the borrowed view for the rest of the row after falling back to getCell", () => {
    const borrowed = new Uint32Array(6);
    borrowed[0] = 0x80000005;
    borrowed[1] = 256 | (256 << 16);
    borrowed[2] = 1 << 8;
    borrowed[3] = 66; // 'B' in borrowed buffer before invalidation
    borrowed[4] = 256 | (256 << 16);
    borrowed[5] = 1 << 8;
    const { core } = fakeCore({
      cols: 2,
      rows: 1,
      cell: (_row, col) =>
        col === 0 ? { char: 65, chars: "e\u0301" } : { char: 67 },
    });
    const origGetCell = core.getCell.bind(core);
    const getCellCols: number[] = [];
    core.readRow = () => ({
      words: borrowed,
      offset: 0,
      cols: 2,
      cluster: () => undefined,
      rgb: () => undefined,
    });
    core.getCell = (row, col) => {
      getCellCols.push(col);
      // Simulate getCell invalidating/clobbering the borrowed row buffer.
      borrowed.fill(0);
      return origGetCell(row, col);
    };
    const { grid, data } = createGrid(core, 2, 1);
    grid.syncRows(core, true);
    expect(getCellCols).toEqual([0, 1]);
    expect(data[2]).toBe(9);
    expect(data[4]).toBe(1);
    expect(data[5 + 2]).toBe(9);
    expect(data[5 + 4]).toBe(1);
  });
});

describe("GpuGrid uploads", () => {
  it("uploads the grid once on the first frame, then only changed rows", () => {
    const dirty = new Set<number>();
    const { core } = fakeCore({ cols: 4, rows: 4, dirty });
    const { grid, mock } = createGrid(core, 4, 4);
    grid.syncRows(core, true);
    grid.draw();
    expect(mock.uploads).toHaveLength(1);
    expect(mock.uploads[0].offset).toBe(0);
    expect(mock.uploads[0].words).toBe(4 * 4 * STRIDE);

    dirty.clear();
    dirty.add(2);
    grid.syncRows(core, false);
    grid.draw();
    expect(mock.uploads).toHaveLength(2);
    const row = mock.uploads[1];
    expect(row.offset).toBe(2 * 4 * STRIDE * 4);
    expect(row.words).toBe(4 * STRIDE);
    expect(row.bytes).toBe(4 * STRIDE * 4);
  });

  it("coalesces adjacent dirty rows", () => {
    const dirty = new Set<number>();
    const { core } = fakeCore({ cols: 2, rows: 8, dirty });
    const { grid, mock } = createGrid(core, 2, 8);
    grid.syncRows(core, true);
    grid.draw();
    dirty.clear();
    for (const row of [1, 2, 3, 6]) dirty.add(row);
    grid.syncRows(core, false);
    grid.draw();
    const ranges = mock.uploads.slice(1);
    expect(ranges.map((upload) => upload.offset)).toEqual([
      1 * 2 * STRIDE * 4,
      6 * 2 * STRIDE * 4,
    ]);
    expect(ranges.map((upload) => upload.words)).toEqual([
      3 * 2 * STRIDE,
      2 * STRIDE,
    ]);
  });

  it("falls back to one full upload when dirty rows fragment", () => {
    const dirty = new Set<number>();
    const { core } = fakeCore({ cols: 2, rows: 20, dirty });
    const { grid, mock } = createGrid(core, 2, 20);
    grid.syncRows(core, true);
    grid.draw();
    dirty.clear();
    for (let row = 0; row < 20; row += 2) dirty.add(row);
    grid.syncRows(core, false);
    const before = mock.uploads.length;
    grid.draw();
    expect(mock.uploads.length - before).toBe(1);
    expect(mock.uploads.at(-1)!.offset).toBe(0);
    expect(mock.uploads.at(-1)!.words).toBe(20 * 2 * STRIDE);
  });

  it("does not upload when nothing changed", () => {
    const { core } = fakeCore({ cols: 3, rows: 2 });
    const { grid, mock } = createGrid(core, 3, 2);
    grid.syncRows(core, true);
    grid.draw();
    const before = mock.uploads.length;
    grid.syncRows(core, false);
    grid.draw();
    expect(mock.uploads.length).toBe(before);
    expect(mock.draws).toBe(2);
  });
});

describe("GpuGrid cursor", () => {
  it("paints the cursor from uniforms without touching the cells", () => {
    const { core } = fakeCore({ cols: 4, rows: 2 });
    const { grid, mock, data } = createGrid(core, 4, 2);
    grid.syncRows(core, true);
    const snapshot = data.slice();
    grid.setCursor({
      row: 1,
      col: 2,
      shape: "bar",
      visible: true,
      focused: true,
    });
    grid.draw();
    expect(Array.from(data)).toEqual(Array.from(snapshot));
    expect(mock.uniforms.cursorCell).toEqual([2, 1]);
    expect(mock.uniforms.cursorMode).toEqual([2]);
    const before = mock.uploads.length;

    // A blink flips visibility only: no instance data is re-uploaded.
    for (const visible of [false, true]) {
      grid.setCursor({ row: 1, col: 2, shape: "bar", visible, focused: true });
      grid.draw();
    }
    expect(mock.uploads.length).toBe(before);
    expect(mock.uniforms.cursorMode).toEqual([2]);
  });

  it("uses the hollow cursor when the terminal is not focused", () => {
    const { core } = fakeCore({ cols: 4, rows: 2 });
    const { grid, mock } = createGrid(core, 4, 2);
    grid.syncRows(core, true);
    grid.setCursor({
      row: 0,
      col: 1,
      shape: "block",
      visible: true,
      focused: false,
    });
    grid.draw();
    expect(mock.uniforms.cursorMode).toEqual([4]);
  });
});

describe("GpuGrid row map", () => {
  it("rotates the display row map instead of rewriting scrolled rows", () => {
    let base = 10;
    const id = (row: number) => base + row;
    const { core, readsByRow } = fakeCore({
      cols: 2,
      rows: 3,
      id,
      cell: (row) => ({ char: 65 }),
    });
    const { grid, mock } = createGrid(core, 2, 3);
    grid.syncRows(core, true);
    expect(readsByRow.get(0)).toBe(1);
    expect(readsByRow.get(2)).toBe(1);
    grid.draw();
    expect(mock.uniforms.rowMap.slice(0, 8)).toEqual([
      0 | (1 << 8) | (2 << 16),
      0,
      0,
      0,
      0,
      0,
      0,
      0,
    ]);

    // One line scrolls in: identities shift up and a new row appears.
    base = 11;
    const rewritten = grid.syncRows(core, false);
    expect(rewritten).toBe(1);
    expect(readsByRow.get(0)).toBe(1);
    expect(readsByRow.get(1)).toBe(1);
    expect(readsByRow.get(2)).toBe(2);
    grid.draw();
    // Slot 1 paints display row 0, slot 2 row 1, and slot 0 row 2.
    expect(mock.uniforms.rowMap[0]).toBe(2 | (0 << 8) | (1 << 16));
    // Only the newly exposed row is uploaded, into the recycled slot.
    const upload = mock.uploads.at(-1)!;
    expect(upload.offset).toBe(0);
    expect(upload.words).toBe(2 * STRIDE);
  });

  it("keeps the identity map when the core has no row ids", () => {
    const { core } = fakeCore({ cols: 2, rows: 3 });
    const { grid, mock } = createGrid(core, 2, 3);
    grid.syncRows(core, true);
    grid.draw();
    expect(mock.uniforms.rowMap[0]).toBe(0 | (1 << 8) | (2 << 16));
  });

  it("keeps two rows that report the same id in separate slots", () => {
    const { core } = fakeCore({
      cols: 2,
      rows: 2,
      id: () => 7,
      cell: (row) => ({ char: 66, flags: row === 0 ? FLAG_UNDERLINE : 0 }),
    });
    const { grid, data } = createGrid(core, 2, 2);
    const slots = (grid as unknown as { displaySlots: Int32Array })
      .displaySlots;
    const underline = (row: number) =>
      (data[slots[row] * 2 * STRIDE + 3] >>> 16) & DECO_UNDERLINE;
    grid.syncRows(core, true);
    expect(slots[0]).not.toBe(slots[1]);
    expect(underline(0)).toBe(DECO_UNDERLINE);
    expect(underline(1)).toBe(0);
    // Neither row may claim the other's slot, so both are read again.
    expect(grid.syncRows(core, false)).toBe(2);
    expect(slots[0]).not.toBe(slots[1]);
    expect(underline(0)).toBe(DECO_UNDERLINE);
    expect(underline(1)).toBe(0);
  });

  it("re-uploads a pane's row map after another pane drew", () => {
    const paneA = fakeCore({ cols: 2, rows: 4, id: (row) => row + 100 });
    const paneB = fakeCore({ cols: 2, rows: 2, id: (row) => row + 200 });
    const shared = createContext();
    const a = createGrid(paneA.core, 2, 4, shared);
    const b = createGrid(paneB.core, 2, 2, shared);
    const rowMapA = [0 | (1 << 8) | (2 << 16) | (3 << 24), 0, 0, 0];

    a.grid.syncRows(paneA.core, true);
    a.grid.draw();
    expect(shared.mock.uniforms.rowMap.slice(0, 4)).toEqual(rowMapA);

    b.grid.syncRows(paneB.core, true);
    b.grid.draw();
    expect(shared.mock.uniforms.rowMap[0]).toBe(0 | (1 << 8));

    // A redraws only its cursor, but the program holds B's row map.
    const before = a.data.slice();
    const uploads = shared.mock.uploads.length;
    const rowMapUploads = shared.mock.rowMapUploads;
    a.grid.setCursor({
      row: 3,
      col: 1,
      shape: "bar",
      visible: true,
      focused: true,
    });
    a.grid.draw();
    expect(shared.mock.rowMapUploads).toBe(rowMapUploads + 1);
    expect(shared.mock.uniforms.rowMap.slice(0, 4)).toEqual(rowMapA);
    expect(shared.mock.uniforms.cursorCell).toEqual([1, 3]);
    expect(shared.mock.uploads.length).toBe(uploads);
    expect(Array.from(a.data)).toEqual(Array.from(before));

    // The next draw finds its own map already in the program.
    a.grid.draw();
    expect(shared.mock.rowMapUploads).toBe(rowMapUploads + 1);
  });

  it("rebuilds every row into its slot after an atlas reset", () => {
    const { core, readsByRow } = fakeCore({
      cols: 2,
      rows: 3,
      id: (row) => row + 1,
    });
    const { grid, atlas, mock } = createGrid(core, 2, 3);
    grid.syncRows(core, true);
    grid.draw();
    atlas.generation = 1;
    expect(grid.atlasStale).toBe(true);
    grid.acknowledgeAtlas();
    grid.rebuildRows(core);
    expect(grid.atlasStale).toBe(false);
    expect(readsByRow.get(0)).toBe(2);
    expect(readsByRow.get(1)).toBe(2);
    expect(readsByRow.get(2)).toBe(2);
    const start = mock.uploads.length;
    grid.draw();
    expect(mock.uploads.length - start).toBe(1);
    expect(mock.uploads.at(-1)!.words).toBe(3 * 2 * STRIDE);
  });
});
