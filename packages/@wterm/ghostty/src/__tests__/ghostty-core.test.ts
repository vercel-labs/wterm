import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

/**
 * getScrollbackCell() reads a single scrollback cell out of a WASM-owned
 * buffer written by get_scrollback_line(). We fake that buffer here so we
 * can exercise GhosttyCore's parsing logic without needing a real
 * ghostty-vt.wasm build (which loadGhosttyWasm() fetches over the network).
 *
 * The fake allocator hands out distinct addresses and records every live
 * (ptr, size) pair, so a free with the wrong size, a read into a buffer that
 * is too small, or a write to a freed terminal is reported as an error.
 */
const state = vi.hoisted(() => {
  return {
    memory: new WebAssembly.Memory({ initial: 16 }),
    next: 8,
    live: new Map<number, number>(),
    errors: [] as string[],
    failAlloc: null as ((len: number) => boolean) | null,
    terms: new Set<number>(),
    nextTerm: 1,
    writes: [] as number[],
    line: null as Uint8Array | null,
    lineLen: 0,
    // Cell index the viewport copy of `line` lands on.
    lineAt: 0,
    grapheme: null as Uint8Array | null,
    cols: 0,
    rows: 0,
    calls: [] as string[],
    onWrite: null as (() => void) | null,
  };
});

/** Bytes a live allocation at ptr can hold, or 0 when there is none. */
function liveSize(ptr: number): number {
  return state.live.get(ptr) ?? 0;
}

vi.mock("../wasm-bindings.js", async () => {
  const actual = await vi.importActual<typeof import("../wasm-bindings.js")>(
    "../wasm-bindings.js",
  );
  const cellBytes = actual.CELL_BYTES;

  const exports = {
    memory: state.memory,
    init: (cols: number, rows: number) => {
      const term = state.nextTerm++;
      state.terms.add(term);
      state.cols = cols;
      state.rows = rows;
      return term;
    },
    deinit: (term: number) => {
      if (!state.terms.delete(term))
        state.errors.push(`deinit of unknown terminal ${term}`);
    },
    resize: (_ptr: number, cols: number, rows: number) => {
      state.cols = cols;
      state.rows = rows;
    },
    update: () => {},
    write: (term: number) => {
      if (!state.terms.has(term))
        state.errors.push(`write to freed terminal ${term}`);
      state.writes.push(term);
      state.onWrite?.();
    },
    clear_dirty: () => {},
    get_cols: () => state.cols,
    get_rows: () => state.rows,
    get_viewport: (_ptr: number, bufPtr: number) => {
      state.calls.push("read");
      const need = state.cols * state.rows * cellBytes;
      if (liveSize(bufPtr) < need)
        state.errors.push(
          `viewport of ${need} bytes into ${liveSize(bufPtr)} at ${bufPtr}`,
        );
      if (state.line)
        new Uint8Array(
          state.memory.buffer,
          bufPtr + state.lineAt * cellBytes,
          state.line.length,
        ).set(state.line);
      return state.lineLen;
    },
    get_viewport_grapheme: (
      _ptr: number,
      _row: number,
      _col: number,
      bufPtr: number,
      bufLen: number,
    ) => {
      const bytes = state.grapheme;
      if (!bytes) return 0;
      if (bytes.length > bufLen || bufPtr === 0) return bytes.length;
      if (liveSize(bufPtr) < bufLen)
        state.errors.push(
          `grapheme of ${bufLen} bytes into ${liveSize(bufPtr)} at ${bufPtr}`,
        );
      new Uint8Array(state.memory.buffer, bufPtr, bytes.length).set(bytes);
      return bytes.length;
    },
    set_theme_colors: (_ptr: number, colorsPtr: number) => {
      state.calls.push(`theme:${colorsPtr}`);
    },
    alloc_buffer: (len: number) => {
      state.calls.push(`alloc:${len}`);
      if (state.failAlloc?.(len)) return 0;
      const ptr = Math.ceil(state.next / 8) * 8;
      state.next = ptr + len;
      const missing = state.next - state.memory.buffer.byteLength;
      if (missing > 0) state.memory.grow(Math.ceil(missing / 65536));
      state.live.set(ptr, len);
      return ptr;
    },
    free_buffer: (ptr: number, len: number) => {
      if (liveSize(ptr) !== len)
        state.errors.push(
          `free of ${len} bytes at ${ptr}, allocated ${liveSize(ptr)}`,
        );
      state.live.delete(ptr);
    },
    get_scrollback_line: (
      _ptr: number,
      _offset: number,
      bufPtr: number,
      maxCols: number,
    ) => {
      if (liveSize(bufPtr) < maxCols * cellBytes)
        state.errors.push(
          `scrollback of ${maxCols} cells into ${liveSize(bufPtr)} bytes`,
        );
      if (!state.line) return 0;
      new Uint8Array(state.memory.buffer, bufPtr, state.line.length).set(
        state.line,
      );
      return state.lineLen;
    },
    mouse_tracking: () => 1002,
    mouse_sgr: () => 1,
    mouse_encoding: () => 2,
    focus_events: () => 1,
    kitty_keyboard_flags: () => 31,
  };

  return {
    ...actual,
    loadGhosttyWasm: vi.fn(async () => ({
      exports,
      instance: {} as WebAssembly.Instance,
    })),
  };
});

beforeEach(() => {
  new Uint8Array(state.memory.buffer).fill(0);
  state.next = 8;
  state.live.clear();
  state.errors = [];
  state.failAlloc = null;
  state.terms.clear();
  state.writes = [];
  state.line = null;
  state.lineLen = 0;
  state.lineAt = 0;
  state.grapheme = null;
  state.calls = [];
  state.onWrite = null;
});

afterEach(() => {
  expect(state.errors).toEqual([]);
});

const { GhosttyCore } = await import("../ghostty-core.js");
const { CELL_BYTES } = await import("../wasm-bindings.js");

it("reports unknown row metadata when an older WASM binary omits the exports", async () => {
  const core = await GhosttyCore.load();
  core.init(80, 24);
  expect(core.getColorOverrides()).toEqual({});
  expect(core.getShellIntegrationState()).toBeNull();
  expect(core.getWorkingDirectory()).toBeNull();
  expect(core.findPrompt(0, -1)).toBeNull();
  expect(core.getRowMetadata(0)).toBeNull();
  expect(core.getScrollbackRowMetadata(0)).toBeNull();
  core.dispose();
});

/** Build one raw scrollback cell matching the 16-byte wasm_api.zig layout. */
function buildCellBytes(opts: {
  codepoint: number;
  fgR?: number;
  fgG?: number;
  fgB?: number;
  bgR?: number;
  bgG?: number;
  bgB?: number;
  flags?: number;
  colorFlags: number;
}): Uint8Array {
  const buf = new ArrayBuffer(CELL_BYTES);
  const view = new DataView(buf);
  view.setUint32(0, opts.codepoint, true);
  view.setUint8(4, opts.fgR ?? 0);
  view.setUint8(5, opts.fgG ?? 0);
  view.setUint8(6, opts.fgB ?? 0);
  view.setUint8(7, opts.bgR ?? 0);
  view.setUint8(8, opts.bgG ?? 0);
  view.setUint8(9, opts.bgB ?? 0);
  view.setUint8(10, opts.flags ?? 0);
  view.setUint8(11, 1); // width
  view.setUint8(12, opts.colorFlags);
  return new Uint8Array(buf);
}

describe("GhosttyCore.getScrollbackCell", () => {
  beforeEach(() => {
    state.line = null;
    state.lineLen = 0;
  });

  it("retains legacy single underlines when older WASM omits v2 exports", async () => {
    state.line = buildCellBytes({ codepoint: 65, colorFlags: 0, flags: 8 });
    state.lineLen = 1;
    const core = await GhosttyCore.load();
    core.init(80, 24);
    const cell = core.getScrollbackCell(0, 0);
    expect(cell.flags & 8).toBe(8);
    expect(cell.underlineStyle).toBeUndefined();
    expect(cell.underlineRgb).toBeUndefined();
    expect(core.getCell(0, 0)).toEqual(cell);
    core.dispose();
  });

  it("does not set fgRgb/bgRgb when colorFlags === 0 (falls back to defaults)", async () => {
    state.line = buildCellBytes({ codepoint: 65, colorFlags: 0 });
    state.lineLen = 1;

    const core = await GhosttyCore.load();
    core.init(80, 24);
    const cell = core.getScrollbackCell(0, 0);

    expect(cell.char).toBe(65);
    expect(cell.fgRgb).toBeUndefined();
    expect(cell.bgRgb).toBeUndefined();
  });

  it("sets fgRgb/bgRgb from the explicit color bytes when colorFlags is set", async () => {
    state.line = buildCellBytes({
      codepoint: 66,
      fgR: 10,
      fgG: 20,
      fgB: 30,
      bgR: 40,
      bgG: 50,
      bgB: 60,
      colorFlags: 0b11,
    });
    state.lineLen = 1;

    const core = await GhosttyCore.load();
    core.init(80, 24);
    const cell = core.getScrollbackCell(0, 0);

    expect(cell.char).toBe(66);
    expect(cell.fgRgb).toBe((10 << 16) | (20 << 8) | 30);
    expect(cell.bgRgb).toBe((40 << 16) | (50 << 8) | 60);
  });
});

describe("GhosttyCore input modes", () => {
  it("exposes mouse and focus state", async () => {
    const core = await GhosttyCore.load();
    core.init(80, 24);

    expect(core.mouseTracking()).toBe(1002);
    expect(core.mouseSgr()).toBe(true);
    expect(core.mouseEncoding()).toBe("sgr");
    expect(core.focusEvents()).toBe(true);
    expect(core.kittyKeyboardFlags()).toBe(31);
  });

  it("treats an older WASM without Kitty state as legacy", async () => {
    const core = await GhosttyCore.load();
    core.init(80, 24);
    const internals = core as unknown as {
      wasm: {
        exports: Record<string, WebAssembly.ExportValue>;
      };
    };
    delete internals.wasm.exports.kitty_keyboard_flags;

    expect(core.kittyKeyboardFlags()).toBe(0);
  });

  it("does not infer X10 from an older WASM without mouse encoding state", async () => {
    const core = await GhosttyCore.load();
    core.init(80, 24);
    const internals = core as unknown as {
      wasm: { exports: Record<string, WebAssembly.ExportValue> };
    };
    const originalEncoding = internals.wasm.exports.mouse_encoding!;
    const originalSgr = internals.wasm.exports.mouse_sgr!;
    delete internals.wasm.exports.mouse_encoding;

    expect(core.mouseEncoding()).toBe("sgr");
    internals.wasm.exports.mouse_sgr = () => 0;
    expect(core.mouseEncoding()).toBeNull();
    internals.wasm.exports.mouse_encoding = originalEncoding;
    internals.wasm.exports.mouse_sgr = originalSgr;
  });
});

type Core = Awaited<ReturnType<typeof GhosttyCore.load>>;

const THEME = {
  foreground: 0xffffff,
  background: 0x000000,
  cursor: 0xffffff,
  palette: Array.from({ length: 16 }, (_, index) => index),
};

/** Three transfer chunks: writeBytes copies at most 8192 bytes at a time. */
const THREE_CHUNKS = new Uint8Array(8192 * 2 + 1).fill(0x41);

function cellAt(codepoint: number, contentFlags = 0): Uint8Array {
  const bytes = buildCellBytes({ codepoint, colorFlags: 0 });
  bytes[13] = contentFlags;
  return bytes;
}

async function cleanCore(cols = 24, rows = 7): Promise<Core> {
  const core = await GhosttyCore.load();
  core.init(cols, rows);
  core.getCell(0, 0);
  state.calls = [];
  return core;
}

describe("GhosttyCore grid size", () => {
  it("sizes the viewport buffer for a resize made inside WASM before reading it", async () => {
    const core = await cleanCore();
    state.onWrite = () => {
      state.cols = 132;
    };
    core.writeRaw(Uint8Array.of(0x41));
    state.calls = [];

    expect(core.getCols()).toBe(132);
    expect(core.getRows()).toBe(7);
    const read = state.calls.indexOf("read");
    expect(read).toBeGreaterThan(0);
    expect(state.calls.slice(0, read)).toContain(
      `alloc:${132 * 7 * CELL_BYTES}`,
    );
    expect(core.getCell(6, 131)).toMatchObject({ char: 32 });
    core.dispose();
  });

  it("retries the read after WASM reports an empty grid", async () => {
    state.line = cellAt(0x51);
    const core = await cleanCore();
    state.onWrite = () => {
      state.cols = 0;
      state.rows = 0;
    };
    core.writeRaw(Uint8Array.of(0x41));
    state.calls = [];

    expect(core.getCell(0, 0)).toMatchObject({ char: 32 });
    expect(core.getCols()).toBe(24);
    expect(core.getRows()).toBe(7);
    expect(state.calls).toEqual([]);

    state.cols = 132;
    state.rows = 7;
    expect(core.getCols()).toBe(132);
    expect(state.calls).toContain("read");
    expect(core.getCell(0, 0).char).toBe(0x51);
    core.dispose();
  });

  it("retries a viewport allocation that failed once", async () => {
    state.line = cellAt(0x51);
    const core = await cleanCore();
    const size = 132 * 7 * CELL_BYTES;
    let failures = 1;
    state.failAlloc = (len) => len === size && failures-- > 0;
    state.onWrite = () => {
      state.cols = 132;
    };
    core.writeRaw(Uint8Array.of(0x41));

    expect(core.getCell(0, 0)).toMatchObject({ char: 32 });
    expect(state.calls).not.toContain("read");
    expect(core.getCell(0, 0).char).toBe(0x51);
    expect(core.getCols()).toBe(132);
    core.dispose();
  });

  it("retries a scrollback allocation that failed once", async () => {
    let failures = 1;
    state.failAlloc = (len) => len === 24 * CELL_BYTES && failures-- > 0;
    const core = await cleanCore();
    state.line = cellAt(0x53);
    state.lineLen = 1;

    expect(core.getScrollbackCell(0, 0).char).toBe(0x53);
    expect(core.getScrollbackLineLen(0)).toBe(1);
    core.dispose();
  });

  it("skips the viewport read when its buffer cannot be allocated", async () => {
    state.failAlloc = () => true;
    const core = await GhosttyCore.load();
    core.init(24, 7);
    expect(core.getCell(0, 0)).toMatchObject({ char: 32 });
    expect(core.getCols()).toBe(24);
    expect(state.calls).not.toContain("read");
    core.dispose();
  });

  it("answers getCols() after clearDirty() without another viewport read", async () => {
    const core = await cleanCore();
    core.clearDirty();
    state.calls = [];

    expect(core.getCols()).toBe(24);
    expect(core.getRows()).toBe(7);
    expect(state.calls).toEqual([]);
    core.dispose();
  });
});

describe("GhosttyCore cell bounds", () => {
  it("returns a blank cell outside the grid instead of another row's cell", async () => {
    state.line = cellAt(0x5a);
    state.lineAt = 24;
    const core = await cleanCore();

    expect(core.getCell(1, 0).char).toBe(0x5a);
    for (const [row, col] of [
      [0, 24],
      [-1, 0],
      [0, -1],
      [7, 0],
      [0.5, 0],
      [Number.NaN, 0],
    ])
      expect(core.getCell(row, col)).toMatchObject({ char: 32, width: 1 });
    core.dispose();
  });

  it("does not answer offset -1 from the history row cache", async () => {
    state.line = cellAt(0x53);
    state.lineLen = 1;
    const core = await cleanCore();
    expect(core.getScrollbackCell(0, 0).char).toBe(0x53);
    core.writeRaw(Uint8Array.of(0x41));

    expect(core.getScrollbackLineLen(-1)).toBe(0);
    expect(core.getScrollbackCell(-1, 0)).toMatchObject({ char: 32 });
    expect(core.getScrollbackCell(0, -1)).toMatchObject({ char: 32 });
    core.dispose();
  });
});

describe("GhosttyCore chunked writes", () => {
  it("lets afterChunk see a resize made by the chunk just written", async () => {
    const core = await cleanCore();
    state.onWrite = () => {
      state.cols = 132;
    };
    const seen: number[] = [];
    core.writeRaw(THREE_CHUNKS, () => seen.push(core.getCols()));

    expect(seen).toEqual([132, 132, 132]);
    core.dispose();
  });

  it("invalidates the caches when a chunk write throws", async () => {
    const core = await cleanCore();
    state.onWrite = () => {
      state.cols = 132;
      throw new Error("write failed");
    };
    expect(() => core.writeRaw(THREE_CHUNKS)).toThrow("write failed");
    state.onWrite = null;

    expect(core.getCols()).toBe(132);
    core.dispose();
  });

  it("invalidates the caches when afterChunk throws", async () => {
    const core = await cleanCore();
    state.onWrite = () => {
      state.cols = 132;
    };
    expect(() =>
      core.writeRaw(THREE_CHUNKS, () => {
        throw new Error("callback failed");
      }),
    ).toThrow("callback failed");

    expect(state.writes).toHaveLength(1);
    expect(core.getCols()).toBe(132);
    core.dispose();
  });

  it.each([
    [
      "writeRaw",
      (core: Core, cb: () => void) => core.writeRaw(THREE_CHUNKS, cb),
    ],
    [
      "writeString",
      (core: Core, cb: () => void) =>
        core.writeString("A".repeat(THREE_CHUNKS.length), cb),
    ],
  ])(
    "%s stops writing after afterChunk disposes the core",
    async (_name, write) => {
      const core = await cleanCore();
      write(core, () => core.dispose());

      expect(state.writes).toHaveLength(1);
      expect(core.getCols()).toBe(0);
    },
  );

  it("stops writing to a terminal that afterChunk replaced with init()", async () => {
    const core = await cleanCore();
    let calls = 0;
    core.writeRaw(THREE_CHUNKS, () => {
      calls++;
      core.init(24, 7);
    });

    expect(calls).toBe(1);
    expect(state.writes).toHaveLength(1);
    expect(state.terms.size).toBe(1);
    core.writeRaw(Uint8Array.of(0x41));
    expect(state.writes).toHaveLength(2);
    expect(state.terms.has(state.writes[1])).toBe(true);
    core.dispose();
  });
});

describe("GhosttyCore side buffers", () => {
  it("frees the grapheme buffer with the size it was allocated at", async () => {
    state.line = cellAt(0x61, 1);
    state.grapheme = new TextEncoder().encode("a".repeat(600));
    const core = await GhosttyCore.load();
    core.init(24, 7);
    expect(core.getCell(0, 0).chars).toHaveLength(600);

    core.init(24, 7);
    state.grapheme = new TextEncoder().encode("b".repeat(300));
    expect(core.getCell(0, 0).chars).toHaveLength(300);
    core.dispose();
    expect(state.live.size).toBe(0);
  });

  it("skips the theme write when its buffer cannot be allocated", async () => {
    const core = await cleanCore();
    const bytes = (3 + 16) * 4;
    state.failAlloc = (len) => len === bytes;
    core.setThemeColors(THEME);

    expect(state.calls.some((call) => call.startsWith("theme:"))).toBe(false);
    expect(
      new Uint8Array(state.memory.buffer, 0, bytes).every((b) => b === 0),
    ).toBe(true);
    state.failAlloc = null;
    core.setThemeColors(THEME);
    expect(state.calls.some((call) => call.startsWith("theme:"))).toBe(true);
    core.dispose();
  });
});
