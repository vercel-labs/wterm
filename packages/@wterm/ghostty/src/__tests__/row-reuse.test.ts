import { readFileSync } from "node:fs";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import type { CellData } from "@wterm/core";
import { GhosttyCore, type GhosttyOptions } from "../ghostty-core.js";

const WASM_URL = "https://wterm.test/ghostty-vt.wasm";
const wasmBytes = readFileSync(
  new URL("../../wasm/ghostty-vt.wasm", import.meta.url),
);

const realFetch = globalThis.fetch;
const createdCores: GhosttyCore[] = [];

beforeAll(() => {
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    if (String(input) === WASM_URL) {
      return new Response(wasmBytes, {
        headers: { "content-type": "application/wasm" },
      });
    }
    return realFetch(input as RequestInfo);
  }) as typeof fetch;
});

afterEach(() => {
  while (createdCores.length > 0) createdCores.pop()!.dispose();
});

afterAll(() => {
  globalThis.fetch = realFetch;
});

async function createCore(
  cols: number,
  rows: number,
  options: Omit<GhosttyOptions, "wasmPath"> = {},
): Promise<GhosttyCore> {
  const core = await GhosttyCore.load({ wasmPath: WASM_URL, ...options });
  createdCores.push(core);
  core.init(cols, rows);
  return core;
}

const rowIds = (core: GhosttyCore) =>
  Array.from({ length: core.getRows() }, (_, r) => core.getRowId(r));

const contentDirty = (core: GhosttyCore) =>
  Array.from({ length: core.getRows() }, (_, r) => core.isRowContentDirty(r));

const dirtyRows = (core: GhosttyCore) =>
  Array.from({ length: core.getRows() }, (_, r) => core.isDirtyRow(r));

function liveRowText(core: GhosttyCore, row: number): string {
  let text = "";
  for (let col = 0; col < core.getCols(); col++) {
    const cell = core.getCell(row, col);
    if (cell.width !== 0) text += cell.chars ?? String.fromCodePoint(cell.char || 32);
  }
  return text.trimEnd();
}

function expectDistinctIds(ids: (number | null)[], len: number): number[] {
  expect(ids).toHaveLength(len);
  for (const id of ids) {
    expect(Number.isInteger(id) && id! > 0).toBe(true);
  }
  expect(new Set(ids).size).toBe(len);
  return ids as number[];
}

function expectFreshIds(core: GhosttyCore, excluded: number[]): number[] {
  const ids = expectDistinctIds(rowIds(core), core.getRows());
  for (const id of ids) expect(excluded).not.toContain(id);
  expect(contentDirty(core)).toEqual(new Array<boolean>(core.getRows()).fill(true));
  return ids;
}

function expectShiftedUp(core: GhosttyCore, before: number[], shift = 1): number[] {
  const rows = core.getRows();
  const after = expectDistinctIds(rowIds(core), rows);
  expect(after.slice(0, rows - shift)).toEqual(before.slice(shift));
  for (const id of after.slice(rows - shift)) {
    expect(before).not.toContain(id);
  }
  expect(contentDirty(core)).toEqual(
    Array.from({ length: rows }, (_, r) => r >= rows - shift),
  );
  return after;
}

describe("GhosttyCore row identity and content dirtiness", () => {
  it("returns distinct positive integer IDs for live rows and null for invalid or inactive rows", async () => {
    const uninit = await GhosttyCore.load({ wasmPath: WASM_URL });
    createdCores.push(uninit);
    expect(uninit.getRowId(0)).toBeNull();
    expect(uninit.isRowContentDirty(0)).toBe(false);

    const core = await createCore(10, 4);
    expectDistinctIds(rowIds(core), 4);
    for (const invalid of [-1, 4, 100, 0.5, NaN, Infinity, -Infinity, 0xffffffff]) {
      expect(core.getRowId(invalid)).toBeNull();
      expect(core.isRowContentDirty(invalid)).toBe(false);
    }

    core.dispose();
    expect(core.getRowId(0)).toBeNull();
    expect(core.isRowContentDirty(0)).toBe(false);
    expect(core.isDirtyRow(0)).toBe(false);
  });

  it("preserves moved row IDs and separates content dirtiness from position dirtiness across scrolling", async () => {
    const core = await createCore(4, 3);
    core.writeString("A\r\nB\r\nC");
    const ids = expectDistinctIds(rowIds(core), 3);

    core.clearDirty();
    expect(dirtyRows(core)).toEqual([false, false, false]);
    expect(contentDirty(core)).toEqual([false, false, false]);

    core.writeString("\r\nD");
    expectShiftedUp(core, ids, 1);
    expect(dirtyRows(core)).toEqual([true, true, true]);
    expect([0, 1, 2].map((r) => core.getCell(r, 0).char)).toEqual([66, 67, 68]);

    core.clearDirty();
    expect(dirtyRows(core)).toEqual([false, false, false]);
    expect(contentDirty(core)).toEqual([false, false, false]);
  });

  it("marks mutated shifted and in-place rows content-dirty while keeping untouched rows clean", async () => {
    const core = await createCore(4, 3);
    core.writeString("B\r\nC\r\nD");
    core.clearDirty();
    const ids = expectDistinctIds(rowIds(core), 3);

    core.writeString("\x1b[2;1HX\x1b[3;1H\r\nE");
    expectDistinctIds(rowIds(core), 3);
    expect(core.getRowId(1)).toBe(ids[2]);
    expect(ids).not.toContain(core.getRowId(2));
    expect(contentDirty(core)).toEqual([true, false, true]);
    expect([0, 1, 2].map((r) => core.getCell(r, 0).char)).toEqual([88, 68, 69]);

    core.clearDirty();
    const before = expectDistinctIds(rowIds(core), 3);
    core.writeString("\x1b[1;1HZ");
    expect(rowIds(core).slice(1)).toEqual(before.slice(1));
    expect(contentDirty(core)).toEqual([true, false, false]);
  });

  it("does not let scrolled-in duplicate or blank rows steal evicted IDs", async () => {
    const core = await createCore(10, 4);
    core.writeString("same\r\nsame\r\nsame\r\nsame");
    core.clearDirty();
    const before = expectDistinctIds(rowIds(core), 4);

    core.writeString("\r\nsame");
    expectShiftedUp(core, before, 1);

    core.clearDirty();
    const beforeMulti = expectDistinctIds(rowIds(core), 4);
    core.writeString("\r\nsame\r\nsame");
    expectShiftedUp(core, beforeMulti, 2);

    const blankCore = await createCore(10, 4);
    blankCore.writeString("\r\n\r\n\r\n");
    blankCore.clearDirty();
    const blankBefore = expectDistinctIds(rowIds(blankCore), 4);
    blankCore.writeString("\r\n");
    expectShiftedUp(blankCore, blankBefore, 1);
  });

  it("preserves row reuse with scrollbackLines: 0 and after scrollback discards rows", async () => {
    const zero = await createCore(10, 4, { scrollbackLines: 0 });
    zero.writeString("L1\r\nL2\r\nL3\r\nL4");
    zero.clearDirty();
    const ids = expectDistinctIds(rowIds(zero), 4);
    zero.writeString("\r\nL5");
    expect(zero.getScrollbackCount()).toBe(0);
    expectShiftedUp(zero, ids, 1);

    zero.writeString("\x1b[2J\x1b[Hdup\r\ndup\r\ndup\r\ndup");
    zero.clearDirty();
    const dupIds = expectDistinctIds(rowIds(zero), 4);
    zero.writeString("\r\ndup");
    expect(zero.getScrollbackCount()).toBe(0);
    expectShiftedUp(zero, dupIds, 1);

    const limited = await createCore(12, 4, { scrollbackLines: 3 });
    for (let i = 1; i <= 10; i++) {
      limited.writeString(i === 1 ? `line-${i}` : `\r\nline-${i}`);
    }
    expect(limited.getScrollbackCount()).toBe(3);
    const discardedBefore = limited.getScrollbackDiscardedCount();
    expect(discardedBefore).toBeGreaterThan(0);

    limited.clearDirty();
    const limitedIds = expectDistinctIds(rowIds(limited), 4);
    limited.writeString("\r\nline-11");
    expect(limited.getScrollbackCount()).toBe(3);
    expect(limited.getScrollbackDiscardedCount()).toBeGreaterThan(discardedBefore);
    expectShiftedUp(limited, limitedIds, 1);
  });

  it("reuses rows inside DECSTBM scroll regions while leaving rows outside untouched", async () => {
    const core = await createCore(12, 5);
    core.writeString("HEADER\r\nR1\r\nR2\r\nR3\r\nFOOTER\x1b[2;4r\x1b[4;1H");
    core.clearDirty();
    const up = expectDistinctIds(rowIds(core), 5);

    core.writeString("\r\nR4");
    expect([0, 1, 2, 3, 4].map((r) => liveRowText(core, r))).toEqual([
      "HEADER", "R2", "R3", "R4", "FOOTER",
    ]);
    expect([core.getRowId(0), core.getRowId(1), core.getRowId(2), core.getRowId(4)])
      .toEqual([up[0], up[2], up[3], up[4]]);
    expect(up).not.toContain(core.getRowId(3));
    expect(contentDirty(core)).toEqual([false, false, false, true, false]);

    core.clearDirty();
    const down = expectDistinctIds(rowIds(core), 5);
    core.writeString("\x1b[2;1H\x1bMTOP");
    expect([0, 1, 2, 3, 4].map((r) => liveRowText(core, r))).toEqual([
      "HEADER", "TOP", "R2", "R3", "FOOTER",
    ]);
    expect([core.getRowId(0), core.getRowId(2), core.getRowId(3), core.getRowId(4)])
      .toEqual([down[0], down[1], down[2], down[4]]);
    expect(down).not.toContain(core.getRowId(1));
    expect(contentDirty(core)).toEqual([false, true, false, false, false]);
  });

  it("invalidates row reuse across alt-screen switches and reuses rows within alt screen", async () => {
    const core = await createCore(12, 4);
    core.writeString("P0\r\nP1");
    core.clearDirty();
    const primaryIds = expectDistinctIds(rowIds(core), 4);

    core.writeString("\x1b[?1049h");
    expect(core.usingAltScreen()).toBe(true);
    expectFreshIds(core, primaryIds);

    core.writeString("A0\r\nA1\r\nA2\r\nA3");
    core.clearDirty();
    const altIds = expectDistinctIds(rowIds(core), 4);
    core.writeString("\r\nA4");
    expectShiftedUp(core, altIds, 1);

    core.clearDirty();
    const altBeforeExit = expectDistinctIds(rowIds(core), 4);
    core.writeString("\x1b[?1049l");
    expect(core.usingAltScreen()).toBe(false);
    expectFreshIds(core, altBeforeExit);
  });

  it("tracks grapheme cluster rows and detects changes sharing the same base codepoint", async () => {
    const core = await createCore(12, 3);
    const thumbMed = "\u{1F44D}\u{1F3FD}";
    const thumbDark = "\u{1F44D}\u{1F3FF}";
    const fam4 = "\u{1F468}\u200D\u{1F469}\u200D\u{1F467}\u200D\u{1F466}";
    const fam3 = "\u{1F468}\u200D\u{1F469}\u200D\u{1F467}";

    core.writeString(`${thumbMed} ok\r\n${fam4} hi\r\nlast`);
    expect(core.getCell(0, 0).chars).toBe(thumbMed);
    expect(core.getCell(1, 0).chars).toBe(fam4);

    core.clearDirty();
    const ids = expectDistinctIds(rowIds(core), 3);
    core.writeString("\r\nnext");
    expectShiftedUp(core, ids, 1);
    expect(core.getCell(0, 0).chars).toBe(fam4);

    core.clearDirty();
    const beforeInPlace = expectDistinctIds(rowIds(core), 3);
    core.writeString(`\x1b[1;1H${fam3}`);
    expect(core.getCell(0, 0).chars).toBe(fam3);
    expect(rowIds(core).slice(1)).toEqual(beforeInPlace.slice(1));
    expect(contentDirty(core)).toEqual([true, false, false]);

    core.writeString(`\x1b[2J\x1b[H${thumbMed}\r\n${thumbMed}\r\nend`);
    core.clearDirty();
    const beforeScroll = expectDistinctIds(rowIds(core), 3);
    core.writeString(`\x1b[2;1H${thumbDark}\x1b[3;1H\r\nnew`);
    expect(core.getCell(0, 0).chars).toBe(thumbDark);
    expect(core.getRowId(1)).toBe(beforeScroll[2]);
    expect(beforeScroll).not.toContain(core.getRowId(2));
    expect(contentDirty(core)).toEqual([true, false, true]);
  });

  it("tracks OSC 8 hyperlink rows and detects URI-only changes", async () => {
    const core = await createCore(16, 3);
    const link = (uri: string, text: string, id = "") =>
      `\x1b]8;${id};${uri}\x07${text}\x1b]8;;\x07`;

    core.writeString(
      `${link("https://a.test", "link")}\r\n${link("https://b.test", "link", "id=1")}\r\nplain`,
    );
    expect(core.getCell(0, 0).linkUri).toBe("https://a.test");
    expect(core.getCell(1, 0).linkUri).toBe("https://b.test");

    core.clearDirty();
    const ids = expectDistinctIds(rowIds(core), 3);
    core.writeString("\r\nnext");
    expectShiftedUp(core, ids, 1);
    expect(core.getCell(0, 0).linkUri).toBe("https://b.test");

    core.clearDirty();
    const beforeInPlace = expectDistinctIds(rowIds(core), 3);
    core.writeString(`\x1b[1;1H${link("https://changed.test", "link", "id=1")}`);
    expect(core.getCell(0, 0).linkUri).toBe("https://changed.test");
    expect(rowIds(core).slice(1)).toEqual(beforeInPlace.slice(1));
    expect(contentDirty(core)).toEqual([true, false, false]);

    core.writeString(
      `\x1b[2J\x1b[H${link("https://one.test", "stay")}\r\n${link("https://two.test", "stay")}\r\nend`,
    );
    core.clearDirty();
    const beforeScroll = expectDistinctIds(rowIds(core), 3);
    core.writeString(
      `\x1b[2;1H${link("https://two-updated.test", "stay")}\x1b[3;1H\r\nbottom`,
    );
    expect(core.getCell(0, 0).linkUri).toBe("https://two-updated.test");
    expect(core.getRowId(1)).toBe(beforeScroll[2]);
    expect(beforeScroll).not.toContain(core.getRowId(2));
    expect(contentDirty(core)).toEqual([true, false, true]);
  });

  it("resets row tracking on resize, re-init, setThemeColors, and dispose", async () => {
    const core = await createCore(10, 3);
    core.writeString("A\r\nB\r\nC");
    core.clearDirty();
    const before = expectDistinctIds(rowIds(core), 3);

    core.resize(10, 5);
    expectFreshIds(core, before);
    expect(core.getRowId(5)).toBeNull();

    core.clearDirty();
    const at5 = expectDistinctIds(rowIds(core), 5);
    core.writeString("\x1b[5;1H\r\nZ");
    expectShiftedUp(core, at5, 1);

    core.resize(8, 2);
    expectDistinctIds(rowIds(core), 2);
    expect(core.getRowId(2)).toBeNull();
    expect(core.isRowContentDirty(2)).toBe(false);

    core.clearDirty();
    const beforeTheme = expectDistinctIds(rowIds(core), 2);
    core.setThemeColors(
      {
        foreground: 0xeeeeee,
        background: 0x111111,
        cursor: 0xffffff,
        palette: new Array<number>(16).fill(0x888888),
      },
      { quiet: true },
    );
    const beforeReinit = expectFreshIds(core, beforeTheme);

    core.init(8, 2);
    expectFreshIds(core, beforeReinit);

    core.dispose();
    expect(core.getRowId(0)).toBeNull();
    expect(core.isRowContentDirty(0)).toBe(false);
  });

  it("accumulates dirtiness across repeated writes before a single clearDirty", async () => {
    const reset = (core: GhosttyCore) => {
      core.init(8, 4);
      core.writeString("A\r\nB\r\nC\r\nD");
      core.clearDirty();
      return expectDistinctIds(rowIds(core), 4);
    };
    const core = await createCore(8, 4);

    const ids1 = reset(core);
    core.writeString("\x1b[3;1HX");
    core.writeString("\x1b[4;1H\r\nE");
    expect([core.getRowId(0), core.getRowId(2)]).toEqual([ids1[1], ids1[3]]);
    expect(ids1).not.toContain(core.getRowId(3));
    expect(contentDirty(core)).toEqual([false, true, false, true]);

    const ids2 = reset(core);
    core.writeString("\x1b[2;1HM");
    expect(core.getCell(1, 0).char).toBe(77);
    expect(core.isRowContentDirty(1)).toBe(true);
    void core.getRowId(1);
    core.writeString("\x1b[4;1H\r\nE");
    expect([core.getRowId(1), core.getRowId(2)]).toEqual([ids2[2], ids2[3]]);
    expect(ids2).not.toContain(core.getRowId(3));
    expect(contentDirty(core)).toEqual([true, false, false, true]);

    const ids3 = reset(core);
    core.writeString("\r\nE");
    expect(core.getRowId(0)).toBe(ids3[1]);
    core.writeString("\r\nF");
    expectShiftedUp(core, ids3, 2);
  });

  it("handles 80x160 full-screen redraws with shared prefixes without false shifts, then reuses on scroll", async () => {
    const cols = 160;
    const rows = 80;
    const core = await createCore(cols, rows);
    core.writeString("\x1b[?1049h");

    const prefix = "shared-prefix-".repeat(10);
    const frame = (n: number, links = false) =>
      "\x1b[H" +
      Array.from({ length: rows }, (_, r) =>
        links
          ? `${prefix}\x1b]8;;https://row-${r}.test/${n}\x07end\x1b]8;;\x07`
          : `${prefix}${String(r).padStart(3, "0")}-${String(n).padStart(3, "0")}`,
      ).join("\r\n");

    core.writeString(frame(1));
    core.clearDirty();
    const initialIds = expectDistinctIds(rowIds(core), rows);

    core.writeString(frame(2));
    expect(rowIds(core)).toEqual(initialIds);
    expect(contentDirty(core)).toEqual(new Array<boolean>(rows).fill(true));
    expect(liveRowText(core, 0)).toBe(`${prefix}000-002`);
    expect(liveRowText(core, rows - 1)).toBe(`${prefix}079-002`);

    core.clearDirty();
    const beforeScroll = expectDistinctIds(rowIds(core), rows);
    core.writeString(`\x1b[${rows};1H\r\n${prefix}NEW-003`);
    expectShiftedUp(core, beforeScroll, 1);
    expect(liveRowText(core, rows - 1)).toBe(`${prefix}NEW-003`);

    core.writeString(frame(1, true));
    core.clearDirty();
    const linkIds = expectDistinctIds(rowIds(core), rows);
    core.writeString(frame(2, true));
    expect(rowIds(core)).toEqual(linkIds);
    expect(contentDirty(core)).toEqual(new Array<boolean>(rows).fill(true));
    expect(core.getCell(0, prefix.length).linkUri).toBe("https://row-0.test/2");
  });
});

describe("GhosttyCore blank-cell fast path and cell decoding", () => {
  it("shares the blank cell reference for empty viewport, scrollback, and out-of-bounds cells", async () => {
    const core = await createCore(10, 3);
    core.writeString("A\r\nB\r\nC\r\nD");
    expect(core.getScrollbackCount()).toBe(1);

    const blank = core.getCell(0, 5);
    expect(core.getCell(2, 9)).toBe(blank);
    expect(core.getScrollbackCell(0, 5)).toBe(blank);
    expect(core.getScrollbackCell(0, 9)).toBe(blank);
    expect(core.getCell(99, 99)).toBe(blank);
    expect(core.getScrollbackCell(99, 0)).toBe(blank);
    expect(blank).toEqual({ char: 32, fg: 256, bg: 256, flags: 0, width: 1 });
  });

  it("does not collapse wide continuations, spacer heads, styled empty cells, or v2 underlines to BLANK_CELL", async () => {
    const core = await createCore(5, 3);
    core.writeString("abcd漢\r\n\x1b[48;2;10;20;30m\x1b[K\x1b[0m");
    const blank = core.getCell(1, 3);
    expect(core.getCell(1, 4)).toBe(blank);

    const assertRows = (get: (row: number, col: number) => CellData) => {
      const spacer = get(0, 4);
      expect(spacer).not.toBe(blank);
      expect(spacer).toMatchObject({ spacerHead: true, width: 1 });

      const wideCont = get(1, 1);
      expect(wideCont).not.toBe(blank);
      expect(wideCont.width).toBe(0);
      expect(get(1, 3)).toBe(blank);

      const bce = get(2, 0);
      expect(bce).not.toBe(blank);
      expect(bce).toMatchObject({ char: 32, bgRgb: 0x0a141e });
    };

    assertRows((r, c) => core.getCell(r, c));

    core.writeString("\r\n\x1b[4:3m \x1b[4:2;58:2::255:0:128m \x1b[7m \x1b[0m");
    const assertStyledSpaces = (get: (col: number) => CellData) => {
      const curly = get(0);
      expect(curly).not.toBe(blank);
      expect(curly.underlineStyle).toBe("curly");
      expect(curly.flags & 0x08).toBe(0x08);

      const dbl = get(1);
      expect(dbl).not.toBe(blank);
      expect(dbl).toMatchObject({ underlineStyle: "double", underlineRgb: 0xff0080 });

      const rev = get(2);
      expect(rev).not.toBe(blank);
      expect(rev.flags & 0x20).toBe(0x20);
      expect(get(4)).toBe(blank);
    };

    assertStyledSpaces((c) => core.getCell(2, c));

    core.writeString("\r\nx\r\ny\r\nz");
    const n = core.getScrollbackCount();
    expect(n).toBe(4);
    assertRows((r, c) => core.getScrollbackCell(n - 1 - r, c));
    assertStyledSpaces((c) => core.getScrollbackCell(n - 4, c));
  });

  it("returns independent CellData objects for non-blank viewport and scrollback cells", async () => {
    const core = await createCore(10, 3);
    core.writeString("AB\r\nCD\r\nEF\r\nGH");
    expect(core.getScrollbackCount()).toBe(1);

    for (const [get, a, b] of [
      [(col: number) => core.getCell(0, col), 67, 68],
      [(col: number) => core.getScrollbackCell(0, col), 65, 66],
    ] as const) {
      const first = get(0);
      const second = get(1);
      expect(first).not.toBe(second);
      expect([first.char, second.char]).toEqual([a, b]);
      first.char = 90;
      expect(second.char).toBe(b);
      expect(get(0).char).toBe(a);
    }
  });
});
