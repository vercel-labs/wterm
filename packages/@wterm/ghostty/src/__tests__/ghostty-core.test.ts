import { describe, it, expect, vi, beforeEach } from "vitest";

/**
 * getScrollbackCell() reads a single scrollback cell out of a WASM-owned
 * buffer written by get_scrollback_line(). We fake that buffer here so we
 * can exercise GhosttyCore's parsing logic without needing a real
 * ghostty-vt.wasm build (which loadGhosttyWasm() fetches over the network).
 */
const state = vi.hoisted(() => {
  return {
    memory: new WebAssembly.Memory({ initial: 16 }),
    nextPtr: 1024,
    line: null as Uint8Array | null,
    lineLen: 0,
    grapheme: "",
    scrollbackCount: 0,
  };
});

vi.mock("../wasm-bindings.js", async () => {
  const actual = await vi.importActual<typeof import("../wasm-bindings.js")>(
    "../wasm-bindings.js",
  );
  const grapheme = (...a: [number, number, number, number, number]) => {
    const bytes = new TextEncoder().encode(state.grapheme);
    if (!bytes.length || bytes.length > a[4]) return bytes.length;
    new Uint8Array(state.memory.buffer, a[3], bytes.length).set(bytes);
    return bytes.length;
  };

  const exports = {
    memory: state.memory,
    init: () => 1,
    resize: () => {},
    update: () => {},
    get_viewport: (_ptr: number, bufPtr: number) => {
      if (state.line)
        new Uint8Array(state.memory.buffer, bufPtr, state.line.length).set(
          state.line,
        );
      return state.lineLen;
    },
    alloc_buffer: (len: number) => {
      const ptr = state.nextPtr;
      state.nextPtr = (ptr + len + 7) & ~7;
      return ptr;
    },
    free_buffer: () => {},
    get_viewport_grapheme: grapheme,
    get_scrollback_grapheme: grapheme,
    get_scrollback_count: () => state.scrollbackCount,
    get_scrollback_line: (
      _ptr: number,
      _offset: number,
      bufPtr: number,
      _maxCols: number,
    ) => {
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

describe("GhosttyCore.readRowText", () => {
  const family = "👨‍👩‍👧";
  const mixed = "97 20013,2 0,0 128640,2 0,0 128104,1,1 32 32";
  const plain = "104 101 108 108 111 32 32 32";
  const cell = (p: string) => {
    const [c, w, g] = p.split(",").map(Number);
    const b = buildCellBytes({ codepoint: c, colorFlags: 0 });
    if (w !== undefined) b[11] = w;
    if (g) b[13] = 1;
    return [...b];
  };
  const row = (s: string) => Uint8Array.from(s.split(" ").flatMap(cell));
  const oracle = (core: any, [h, i, s0, e0, trim]: any[]) => {
    const n = h ? core.getScrollbackLineLen(i) : core.getCols();
    const cl = (v: number) => Math.max(0, Math.min(n, Math.trunc(v) || 0));
    let out = "";
    for (let c = cl(s0); c < cl(e0); c++) {
      const v = h ? core.getScrollbackCell(i, c) : core.getCell(i, c);
      if (v.width !== 0) out += v.chars ?? String.fromCodePoint(v.char || 32);
    }
    return trim ? out.replace(/ +$/, "") : out;
  };
  const ranges = "0,8,0 0,8,1 -2,4,1 2,5,0 5,99,1 6,8,1 7,2,0 1.9,6.8,0"
    .split(" ")
    .map((r) => r.split(",").map(Number));

  it("matches live rows across geometry and clamped ranges", async () => {
    state.line = Uint8Array.from([...row(mixed), ...row(plain)]);
    state.grapheme = family;
    const core = await GhosttyCore.load();
    core.init(8, 2);
    for (const [s, e, t] of ranges)
      for (let r = 0; r < 2; r++)
        expect(core.readRowText(false, r, s, e, !!t)).toBe(
          oracle(core, [false, r, s, e, t]),
        );
    expect(core.readRowText(false, 0, 0, 8, true)).toBe(`a中🚀${family}`);
    expect(core.readRowText(false, 0, 0, 8, false)).toBe(`a中🚀${family}  `);
    expect(core.readRowText(false, 1, 0, 8, true)).toBe("hello");
    core.dispose();
  });

  it("matches scrollback rows and rejects invalid rows", async () => {
    const core = await GhosttyCore.load();
    state.line = row(mixed);
    state.lineLen = 8;
    state.grapheme = family;
    core.init(8, 2);
    for (const [s, e, t] of ranges)
      expect(core.readRowText(true, 0, s, e, !!t)).toBe(
        oracle(core, [true, 0, s, e, t]),
      );
    state.line = row(plain);
    core.init(8, 2);
    expect(core.readRowText(true, 0, 0, 8, true)).toBe("hello");
    state.line = null;
    state.lineLen = 0;
    core.init(8, 2);
    for (const i of [-1, 0.5, NaN, 2 ** 32])
      for (const h of [false, true])
        expect(core.readRowText(h, i, 0, 8, true)).toBeNull();
    expect(core.readRowText(false, 2, 0, 8, true)).toBeNull();
    expect(core.readRowText(true, 0, 0, 8, true)).toBeNull();
    state.scrollbackCount = 1;
    core.init(8, 2);
    expect(core.readRowText(true, 0, 0, 8, true)).toBe("");
    expect(core.readRowText(true, 1, 0, 8, true)).toBeNull();
    const fresh = await GhosttyCore.load();
    expect(fresh.readRowText(false, 0, 0, 8, true)).toBeNull();
    fresh.dispose();
    core.dispose();
  });
});
