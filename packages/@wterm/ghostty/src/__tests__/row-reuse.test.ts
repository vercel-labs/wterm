import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { GhosttyCore, type GhosttyOptions } from "../ghostty-core.js";
import { CELL_BYTES, CELL_BYTES_V2, parseCell } from "../wasm-bindings.js";

/**
 * Runs against the real committed ghostty-vt.wasm to verify row identity,
 * content-dirty tracking, and cell decoding end-to-end.
 */
const WASM_URL = "https://wterm.test/ghostty-vt.wasm";
const wasmBytes = readFileSync(
  fileURLToPath(new URL("../../wasm/ghostty-vt.wasm", import.meta.url)),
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
  while (createdCores.length > 0) {
    createdCores.pop()!.dispose();
  }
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

function rowIds(core: GhosttyCore): (number | null)[] {
  return Array.from({ length: core.getRows() }, (_, row) => core.getRowId(row));
}

function contentDirty(core: GhosttyCore): boolean[] {
  return Array.from({ length: core.getRows() }, (_, row) =>
    core.isRowContentDirty(row),
  );
}

function dirtyRows(core: GhosttyCore): boolean[] {
  return Array.from({ length: core.getRows() }, (_, row) =>
    core.isDirtyRow(row),
  );
}

function liveRowText(core: GhosttyCore, row: number): string {
  let text = "";
  for (let col = 0; col < core.getCols(); col++) {
    const cell = core.getCell(row, col);
    if (cell.width === 0) continue;
    text += cell.chars ?? String.fromCodePoint(cell.char || 32);
  }
  return text.trimEnd();
}

function expectDistinctPositiveIds(
  ids: (number | null)[],
  expectedLength: number,
): number[] {
  expect(ids).toHaveLength(expectedLength);
  for (const id of ids) {
    expect(id).not.toBeNull();
    expect(Number.isInteger(id)).toBe(true);
    expect(id!).toBeGreaterThan(0);
  }
  expect(new Set(ids).size).toBe(expectedLength);
  return ids as number[];
}

describe("GhosttyCore row identity and content dirtiness", () => {
  it("returns distinct positive integer IDs for live rows and null for invalid or inactive rows", async () => {
    const uninitialized = await GhosttyCore.load({ wasmPath: WASM_URL });
    createdCores.push(uninitialized);
    expect(uninitialized.getRowId(0)).toBeNull();
    expect(uninitialized.isRowContentDirty(0)).toBe(false);

    const core = await createCore(10, 4);
    expectDistinctPositiveIds(rowIds(core), 4);

    for (const invalid of [
      -1,
      4,
      100,
      0.5,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.NEGATIVE_INFINITY,
      0xffffffff,
    ]) {
      expect(core.getRowId(invalid)).toBeNull();
      expect(core.isRowContentDirty(invalid)).toBe(false);
    }

    core.dispose();
    expect(core.getRowId(0)).toBeNull();
    expect(core.isRowContentDirty(0)).toBe(false);
    expect(core.isDirtyRow(0)).toBe(false);
  });

  it("preserves moved row IDs and distinguishes content dirtiness from position dirtiness across normal scrolling", async () => {
    const core = await createCore(4, 3);
    core.writeString("A\r\nB\r\nC");
    const ids = expectDistinctPositiveIds(rowIds(core), 3);

    core.clearDirty();
    expect(dirtyRows(core)).toEqual([false, false, false]);
    expect(contentDirty(core)).toEqual([false, false, false]);

    core.writeString("\r\nD");

    expect(core.getRowId(0)).toBe(ids[1]);
    expect(core.getRowId(1)).toBe(ids[2]);
    const scrolledInId = core.getRowId(2);
    expect(scrolledInId).not.toBeNull();
    expect(Number.isInteger(scrolledInId)).toBe(true);
    expect(scrolledInId!).toBeGreaterThan(0);
    expect(ids).not.toContain(scrolledInId);

    expect(dirtyRows(core)).toEqual([true, true, true]);
    expect(contentDirty(core)).toEqual([false, false, true]);
    expect([0, 1, 2].map((row) => core.getCell(row, 0).char)).toEqual([
      66, 67, 68,
    ]);

    core.clearDirty();
    expect(dirtyRows(core)).toEqual([false, false, false]);
    expect(contentDirty(core)).toEqual([false, false, false]);
  });

  it("marks mutated shifted rows content-dirty while keeping unmodified shifted rows clean", async () => {
    const core = await createCore(4, 3);
    core.writeString("B\r\nC\r\nD");
    core.clearDirty();
    const ids = expectDistinctPositiveIds(rowIds(core), 3);

    core.writeString("\x1b[2;1HX\x1b[3;1H\r\nE");

    expectDistinctPositiveIds(rowIds(core), 3);
    expect(core.getRowId(1)).toBe(ids[2]);
    expect(ids).not.toContain(core.getRowId(2));
    expect(contentDirty(core)).toEqual([true, false, true]);
    expect([0, 1, 2].map((row) => core.getCell(row, 0).char)).toEqual([
      88, 68, 69,
    ]);

    core.clearDirty();
    const idsBeforeInPlace = expectDistinctPositiveIds(rowIds(core), 3);
    core.writeString("\x1b[1;1HZ");

    expect(core.getRowId(1)).toBe(idsBeforeInPlace[1]);
    expect(core.getRowId(2)).toBe(idsBeforeInPlace[2]);
    expect(contentDirty(core)).toEqual([true, false, false]);
  });

  it("does not let newly scrolled-in duplicate or blank rows steal an evicted row ID", async () => {
    const core = await createCore(10, 4);
    core.writeString("same\r\nsame\r\nsame\r\nsame");
    core.clearDirty();
    const before = expectDistinctPositiveIds(rowIds(core), 4);

    core.writeString("\r\nsame");
    expect(core.getRowId(0)).toBe(before[1]);
    expect(core.getRowId(1)).toBe(before[2]);
    expect(core.getRowId(2)).toBe(before[3]);
    expect(before).not.toContain(core.getRowId(3));
    expect(contentDirty(core)).toEqual([false, false, false, true]);

    core.clearDirty();
    const beforeMulti = expectDistinctPositiveIds(rowIds(core), 4);
    core.writeString("\r\nsame\r\nsame");
    expect(core.getRowId(0)).toBe(beforeMulti[2]);
    expect(core.getRowId(1)).toBe(beforeMulti[3]);
    expect(beforeMulti).not.toContain(core.getRowId(2));
    expect(beforeMulti).not.toContain(core.getRowId(3));
    expect(contentDirty(core)).toEqual([false, false, true, true]);

    const blankCore = await createCore(10, 4);
    blankCore.writeString("\r\n\r\n\r\n");
    blankCore.clearDirty();
    const blankBefore = expectDistinctPositiveIds(rowIds(blankCore), 4);

    blankCore.writeString("\r\n");
    expect(blankCore.getRowId(0)).toBe(blankBefore[1]);
    expect(blankCore.getRowId(1)).toBe(blankBefore[2]);
    expect(blankCore.getRowId(2)).toBe(blankBefore[3]);
    expect(blankBefore).not.toContain(blankCore.getRowId(3));
    expect(contentDirty(blankCore)).toEqual([false, false, false, true]);
  });

  it("preserves row reuse when scrollbackLines is zero", async () => {
    const core = await createCore(10, 4, { scrollbackLines: 0 });
    core.writeString("L1\r\nL2\r\nL3\r\nL4");
    core.clearDirty();
    const ids = expectDistinctPositiveIds(rowIds(core), 4);

    core.writeString("\r\nL5");
    expect(core.getScrollbackCount()).toBe(0);
    expect(core.getRowId(0)).toBe(ids[1]);
    expect(core.getRowId(1)).toBe(ids[2]);
    expect(core.getRowId(2)).toBe(ids[3]);
    expect(ids).not.toContain(core.getRowId(3));
    expect(contentDirty(core)).toEqual([false, false, false, true]);

    // Identical lines with zero scrollback still must not steal evicted IDs.
    core.writeString("\x1b[2J\x1b[Hdup\r\ndup\r\ndup\r\ndup");
    core.clearDirty();
    const dupIds = expectDistinctPositiveIds(rowIds(core), 4);

    core.writeString("\r\ndup");
    expect(core.getScrollbackCount()).toBe(0);
    expect(core.getRowId(0)).toBe(dupIds[1]);
    expect(core.getRowId(1)).toBe(dupIds[2]);
    expect(core.getRowId(2)).toBe(dupIds[3]);
    expect(dupIds).not.toContain(core.getRowId(3));
    expect(contentDirty(core)).toEqual([false, false, false, true]);
  });

  it("preserves row reuse after scrollback reaches its limit and discards rows", async () => {
    const core = await createCore(12, 4, { scrollbackLines: 3 });
    for (let i = 1; i <= 10; i++) {
      core.writeString(i === 1 ? `line-${i}` : `\r\nline-${i}`);
    }
    expect(core.getScrollbackCount()).toBe(3);
    const discardedBefore = core.getScrollbackDiscardedCount();
    expect(discardedBefore).toBeGreaterThan(0);

    core.clearDirty();
    const ids = expectDistinctPositiveIds(rowIds(core), 4);

    core.writeString("\r\nline-11");
    expect(core.getScrollbackCount()).toBe(3);
    expect(core.getScrollbackDiscardedCount()).toBeGreaterThan(discardedBefore);
    expect(core.getRowId(0)).toBe(ids[1]);
    expect(core.getRowId(1)).toBe(ids[2]);
    expect(core.getRowId(2)).toBe(ids[3]);
    expect(ids).not.toContain(core.getRowId(3));
    expect(contentDirty(core)).toEqual([false, false, false, true]);
  });

  it("reuses rows inside DECSTBM scroll regions while leaving rows outside untouched", async () => {
    const core = await createCore(12, 5);
    core.writeString("HEADER\r\nR1\r\nR2\r\nR3\r\nFOOTER");
    core.writeString("\x1b[2;4r\x1b[4;1H");
    core.clearDirty();
    const idsBeforeUp = expectDistinctPositiveIds(rowIds(core), 5);

    core.writeString("\r\nR4");
    expect([0, 1, 2, 3, 4].map((r) => liveRowText(core, r))).toEqual([
      "HEADER",
      "R2",
      "R3",
      "R4",
      "FOOTER",
    ]);
    expect(core.getRowId(0)).toBe(idsBeforeUp[0]);
    expect(core.getRowId(1)).toBe(idsBeforeUp[2]);
    expect(core.getRowId(2)).toBe(idsBeforeUp[3]);
    expect(idsBeforeUp).not.toContain(core.getRowId(3));
    expect(core.getRowId(4)).toBe(idsBeforeUp[4]);
    expect(contentDirty(core)).toEqual([false, false, false, true, false]);

    core.clearDirty();
    const idsBeforeDown = expectDistinctPositiveIds(rowIds(core), 5);

    core.writeString("\x1b[2;1H\x1bMTOP");
    expect([0, 1, 2, 3, 4].map((r) => liveRowText(core, r))).toEqual([
      "HEADER",
      "TOP",
      "R2",
      "R3",
      "FOOTER",
    ]);
    expect(core.getRowId(0)).toBe(idsBeforeDown[0]);
    expect(idsBeforeDown).not.toContain(core.getRowId(1));
    expect(core.getRowId(2)).toBe(idsBeforeDown[1]);
    expect(core.getRowId(3)).toBe(idsBeforeDown[2]);
    expect(core.getRowId(4)).toBe(idsBeforeDown[4]);
    expect(contentDirty(core)).toEqual([false, true, false, false, false]);
  });

  it("invalidates row reuse across alternate screen switches and reuses rows within alt screen", async () => {
    const core = await createCore(12, 4);
    core.writeString("P0\r\nP1");
    core.clearDirty();
    const primaryIds = expectDistinctPositiveIds(rowIds(core), 4);

    core.writeString("\x1b[?1049h");
    expect(core.usingAltScreen()).toBe(true);
    const altEnterIds = expectDistinctPositiveIds(rowIds(core), 4);
    for (const id of altEnterIds) {
      expect(primaryIds).not.toContain(id);
    }
    expect(contentDirty(core)).toEqual([true, true, true, true]);

    core.writeString("A0\r\nA1\r\nA2\r\nA3");
    core.clearDirty();
    const altIds = expectDistinctPositiveIds(rowIds(core), 4);

    core.writeString("\r\nA4");
    expect(core.getRowId(0)).toBe(altIds[1]);
    expect(core.getRowId(1)).toBe(altIds[2]);
    expect(core.getRowId(2)).toBe(altIds[3]);
    expect(altIds).not.toContain(core.getRowId(3));
    expect(contentDirty(core)).toEqual([false, false, false, true]);

    core.clearDirty();
    const altBeforeExit = expectDistinctPositiveIds(rowIds(core), 4);
    core.writeString("\x1b[?1049l");
    expect(core.usingAltScreen()).toBe(false);
    const returnedIds = expectDistinctPositiveIds(rowIds(core), 4);
    for (const id of returnedIds) {
      expect(altBeforeExit).not.toContain(id);
    }
    expect(contentDirty(core)).toEqual([true, true, true, true]);
  });

  it("preserves identity for unchanged grapheme rows and detects changes on the same base codepoint", async () => {
    const core = await createCore(12, 3);
    const thumbMedium = "\u{1F44D}\u{1F3FD}";
    const thumbDark = "\u{1F44D}\u{1F3FF}";
    const familyFour = "\u{1F468}\u200D\u{1F469}\u200D\u{1F467}\u200D\u{1F466}";
    const familyThree = "\u{1F468}\u200D\u{1F469}\u200D\u{1F467}";

    core.writeString(`${thumbMedium} ok\r\n${familyFour} hi\r\nlast`);
    expect(core.getCell(0, 0).chars).toBe(thumbMedium);
    expect(core.getCell(1, 0).chars).toBe(familyFour);

    core.clearDirty();
    const ids = expectDistinctPositiveIds(rowIds(core), 3);

    core.writeString("\r\nnext");
    expect(core.getRowId(0)).toBe(ids[1]);
    expect(core.getRowId(1)).toBe(ids[2]);
    expect(ids).not.toContain(core.getRowId(2));
    expect(contentDirty(core)).toEqual([false, false, true]);
    expect(core.getCell(0, 0).chars).toBe(familyFour);

    // Replace only the ZWJ sequence while keeping the base codepoint U+1F468.
    core.clearDirty();
    const idsBeforeInPlace = expectDistinctPositiveIds(rowIds(core), 3);
    core.writeString(`\x1b[1;1H${familyThree}`);
    expect(core.getCell(0, 0).chars).toBe(familyThree);
    expect(core.getRowId(1)).toBe(idsBeforeInPlace[1]);
    expect(core.getRowId(2)).toBe(idsBeforeInPlace[2]);
    expect(contentDirty(core)).toEqual([true, false, false]);

    // Replace only the skin tone modifier on the same base codepoint U+1F44D, then scroll.
    core.writeString(`\x1b[2J\x1b[H${thumbMedium}\r\n${thumbMedium}\r\nend`);
    core.clearDirty();
    const idsBeforeScroll = expectDistinctPositiveIds(rowIds(core), 3);

    core.writeString(`\x1b[2;1H${thumbDark}\x1b[3;1H\r\nnew`);
    expect(core.getCell(0, 0).chars).toBe(thumbDark);
    expect(core.getRowId(1)).toBe(idsBeforeScroll[2]);
    expect(idsBeforeScroll).not.toContain(core.getRowId(2));
    expect(contentDirty(core)).toEqual([true, false, true]);
  });

  it("preserves identity for unchanged OSC 8 hyperlink rows and detects URI-only changes", async () => {
    const core = await createCore(16, 3);
    core.writeString(
      "\x1b]8;;https://a.test\x07link\x1b]8;;\x07\r\n" +
        "\x1b]8;id=1;https://b.test\x07link\x1b]8;;\x07\r\n" +
        "plain",
    );
    expect(core.getCell(0, 0).linkUri).toBe("https://a.test");
    expect(core.getCell(1, 0).linkUri).toBe("https://b.test");

    core.clearDirty();
    const ids = expectDistinctPositiveIds(rowIds(core), 3);

    core.writeString("\r\nnext");
    expect(core.getRowId(0)).toBe(ids[1]);
    expect(core.getRowId(1)).toBe(ids[2]);
    expect(ids).not.toContain(core.getRowId(2));
    expect(contentDirty(core)).toEqual([false, false, true]);
    expect(core.getCell(0, 0).linkUri).toBe("https://b.test");

    // In-place change of URI only, keeping identical visible text and link id.
    core.clearDirty();
    const idsBeforeInPlace = expectDistinctPositiveIds(rowIds(core), 3);
    core.writeString(
      "\x1b[1;1H\x1b]8;id=1;https://changed-inplace.test\x07link\x1b]8;;\x07",
    );
    expect(core.getCell(0, 0).linkUri).toBe("https://changed-inplace.test");
    expect(core.getRowId(1)).toBe(idsBeforeInPlace[1]);
    expect(core.getRowId(2)).toBe(idsBeforeInPlace[2]);
    expect(contentDirty(core)).toEqual([true, false, false]);

    // URI-only change before scrolling must not be falsely treated as clean reuse.
    core.writeString(
      "\x1b[2J\x1b[H\x1b]8;;https://one.test\x07stay\x1b]8;;\x07\r\n" +
        "\x1b]8;;https://two.test\x07stay\x1b]8;;\x07\r\n" +
        "end",
    );
    core.clearDirty();
    const idsBeforeScroll = expectDistinctPositiveIds(rowIds(core), 3);

    core.writeString(
      "\x1b[2;1H\x1b]8;;https://two-updated.test\x07stay\x1b]8;;\x07\x1b[3;1H\r\nbottom",
    );
    expect(core.getCell(0, 0).linkUri).toBe("https://two-updated.test");
    expect(core.getRowId(1)).toBe(idsBeforeScroll[2]);
    expect(idsBeforeScroll).not.toContain(core.getRowId(2));
    expect(contentDirty(core)).toEqual([true, false, true]);
  });

  it("resets row tracking cleanly on resize, re-init, and dispose", async () => {
    const core = await createCore(10, 3);
    core.writeString("A\r\nB\r\nC");
    core.clearDirty();
    const idsBefore = expectDistinctPositiveIds(rowIds(core), 3);

    core.resize(10, 5);
    const idsGrown = expectDistinctPositiveIds(rowIds(core), 5);
    for (const id of idsGrown) {
      expect(idsBefore).not.toContain(id);
    }
    expect(contentDirty(core)).toEqual([true, true, true, true, true]);
    expect(core.getRowId(5)).toBeNull();

    // Row reuse continues working after resize.
    core.clearDirty();
    const idsAt5 = expectDistinctPositiveIds(rowIds(core), 5);
    core.writeString("\x1b[5;1H\r\nZ");
    expect(core.getRowId(0)).toBe(idsAt5[1]);
    expect(core.getRowId(1)).toBe(idsAt5[2]);
    expect(core.getRowId(2)).toBe(idsAt5[3]);
    expect(core.getRowId(3)).toBe(idsAt5[4]);
    expect(idsAt5).not.toContain(core.getRowId(4));
    expect(contentDirty(core)).toEqual([false, false, false, false, true]);

    core.resize(8, 2);
    expectDistinctPositiveIds(rowIds(core), 2);
    expect(core.getRowId(2)).toBeNull();
    expect(core.isRowContentDirty(2)).toBe(false);

    const idsBeforeReinit = expectDistinctPositiveIds(rowIds(core), 2);
    core.init(8, 2);
    const idsAfterReinit = expectDistinctPositiveIds(rowIds(core), 2);
    for (const id of idsAfterReinit) {
      expect(idsBeforeReinit).not.toContain(id);
    }
    expect(contentDirty(core)).toEqual([true, true]);

    core.dispose();
    expect(core.getRowId(0)).toBeNull();
    expect(core.isRowContentDirty(0)).toBe(false);
  });

  it("accumulates dirtiness across repeated writeString calls before a single clearDirty", async () => {
    // Multiple writes without any intermediate reads.
    const core1 = await createCore(8, 4);
    core1.writeString("A\r\nB\r\nC\r\nD");
    core1.clearDirty();
    const ids1 = expectDistinctPositiveIds(rowIds(core1), 4);

    core1.writeString("\x1b[3;1HX");
    core1.writeString("\x1b[4;1H\r\nE");

    expect(core1.getRowId(0)).toBe(ids1[1]);
    expect(core1.getRowId(2)).toBe(ids1[3]);
    expect(ids1).not.toContain(core1.getRowId(3));
    expect(contentDirty(core1)).toEqual([false, true, false, true]);

    // Multiple writes WITH intermediate reads but NO clearDirty between them.
    const core2 = await createCore(8, 4);
    core2.writeString("A\r\nB\r\nC\r\nD");
    core2.clearDirty();
    const ids2 = expectDistinctPositiveIds(rowIds(core2), 4);

    core2.writeString("\x1b[2;1HM");
    expect(core2.getCell(1, 0).char).toBe(77);
    expect(core2.isRowContentDirty(1)).toBe(true);
    void core2.getRowId(1);

    core2.writeString("\x1b[4;1H\r\nE");
    expect(core2.getRowId(1)).toBe(ids2[2]);
    expect(core2.getRowId(2)).toBe(ids2[3]);
    expect(ids2).not.toContain(core2.getRowId(3));
    expect(contentDirty(core2)).toEqual([true, false, false, true]);

    // Two consecutive scrolls before clearDirty with an intermediate getRowId read.
    const core3 = await createCore(8, 4);
    core3.writeString("A\r\nB\r\nC\r\nD");
    core3.clearDirty();
    const ids3 = expectDistinctPositiveIds(rowIds(core3), 4);

    core3.writeString("\r\nE");
    expect(core3.getRowId(0)).toBe(ids3[1]);

    core3.writeString("\r\nF");
    expect(core3.getRowId(0)).toBe(ids3[2]);
    expect(core3.getRowId(1)).toBe(ids3[3]);
    expect(ids3).not.toContain(core3.getRowId(2));
    expect(ids3).not.toContain(core3.getRowId(3));
    expect(contentDirty(core3)).toEqual([false, false, true, true]);
  });

  it("handles full-screen redraws with shared row prefixes and changed trailing cells without false shifts, then reuses rows on real scrolls", async () => {
    const cols = 160;
    const rows = 80;
    const core = await createCore(cols, rows);
    core.writeString("\x1b[?1049h");

    const sharedPrefix = "shared-prefix-".repeat(10); // 140 identical columns
    const renderFrame = (frame: number): string => {
      let out = "\x1b[H";
      for (let r = 0; r < rows; r++) {
        out += `${sharedPrefix}${String(r).padStart(3, "0")}-${String(frame).padStart(3, "0")}`;
        if (r < rows - 1) out += "\r\n";
      }
      return out;
    };

    core.writeString(renderFrame(1));
    core.clearDirty();
    const initialIds = expectDistinctPositiveIds(rowIds(core), rows);

    // Redraw every row in place, mutating only the trailing cells near the end.
    core.writeString(renderFrame(2));
    expect(rowIds(core)).toEqual(initialIds);
    expect(contentDirty(core)).toEqual(new Array<boolean>(rows).fill(true));
    expect(liveRowText(core, 0)).toBe(`${sharedPrefix}000-002`);
    expect(liveRowText(core, rows - 1)).toBe(
      `${sharedPrefix}${String(rows - 1).padStart(3, "0")}-002`,
    );

    // A subsequent real alt-screen scroll of those shared-prefix rows still reuses shifted IDs.
    core.clearDirty();
    const idsBeforeScroll = expectDistinctPositiveIds(rowIds(core), rows);
    core.writeString(`\x1b[${rows};1H\r\n${sharedPrefix}NEW-003`);

    for (let r = 0; r < rows - 1; r++) {
      expect(core.getRowId(r)).toBe(idsBeforeScroll[r + 1]);
      expect(core.isRowContentDirty(r)).toBe(false);
    }
    expect(idsBeforeScroll).not.toContain(core.getRowId(rows - 1));
    expect(core.isRowContentDirty(rows - 1)).toBe(true);
    expect(liveRowText(core, rows - 1)).toBe(`${sharedPrefix}NEW-003`);

    // Trailing-only aux (OSC 8 URI) full-screen redraw with identical visible text also stays in place.
    const renderLinkFrame = (frame: number): string => {
      let out = "\x1b[H";
      for (let r = 0; r < rows; r++) {
        out += `${sharedPrefix}\x1b]8;;https://row-${r}.test/${frame}\x07end\x1b]8;;\x07`;
        if (r < rows - 1) out += "\r\n";
      }
      return out;
    };

    core.writeString(renderLinkFrame(1));
    core.clearDirty();
    const linkIds = expectDistinctPositiveIds(rowIds(core), rows);

    core.writeString(renderLinkFrame(2));
    expect(rowIds(core)).toEqual(linkIds);
    expect(contentDirty(core)).toEqual(new Array<boolean>(rows).fill(true));
    expect(core.getCell(0, sharedPrefix.length).linkUri).toBe(
      "https://row-0.test/2",
    );
  });
});

describe("GhosttyCore blank-cell fast path and cell parsing consistency", () => {
  it("returns the exact same shared blank cell reference for empty viewport and scrollback cells", async () => {
    const core = await createCore(10, 3);
    core.writeString("A\r\nB\r\nC\r\nD");
    expect(core.getScrollbackCount()).toBe(1);

    const vp1 = core.getCell(0, 5);
    const vp2 = core.getCell(2, 9);
    const sb1 = core.getScrollbackCell(0, 5);
    const sb2 = core.getScrollbackCell(0, 9);
    const vpOob = core.getCell(99, 99);
    const sbOob = core.getScrollbackCell(99, 0);

    expect(vp1).toBe(vp2);
    expect(sb1).toBe(sb2);
    expect(sb1).toBe(vp1);
    expect(vpOob).toBe(vp1);
    expect(sbOob).toBe(vp1);
    expect(vp1).toEqual({
      char: 32,
      fg: 256,
      bg: 256,
      flags: 0,
      width: 1,
    });
  });

  it("does not collapse wide continuations, spacer heads, styled empty cells, or v2 underlined cells to the blank cell", async () => {
    const core = await createCore(5, 3);
    // Width 5: "abcd" fills cols 0..3, leaving a spacer head at col 4 before
    // wide "漢" wraps to row 1 cols 0..1 (col 1 is the width-0 continuation).
    core.writeString("abcd漢\r\n");

    const blank = core.getCell(1, 3);
    expect(core.getCell(1, 4)).toBe(blank);

    const vpSpacer = core.getCell(0, 4);
    expect(vpSpacer).not.toBe(blank);
    expect(vpSpacer.spacerHead).toBe(true);
    expect(vpSpacer.width).toBe(1);

    const vpWideLead = core.getCell(1, 0);
    const vpWideCont = core.getCell(1, 1);
    expect(vpWideLead.width).toBe(2);
    expect(vpWideCont).not.toBe(blank);
    expect(vpWideCont.width).toBe(0);

    // BCE background-colored empty cells on row 2.
    core.writeString("\x1b[48;2;10;20;30m\x1b[K\x1b[0m");
    const vpBce = core.getCell(2, 0);
    expect(vpBce).not.toBe(blank);
    expect(vpBce.char).toBe(32);
    expect(vpBce.bgRgb).toBe(0x0a141e);

    // Scroll once, then write v2 underlined and styled space cells on row 2.
    core.writeString("\r\n\x1b[4:3m \x1b[4:2;58:2::255:0:128m \x1b[7m \x1b[0m");
    const vpCurly = core.getCell(2, 0);
    const vpDoubleColored = core.getCell(2, 1);
    const vpReverse = core.getCell(2, 2);
    expect(vpCurly).not.toBe(blank);
    expect(vpCurly.underlineStyle).toBe("curly");
    expect(vpCurly.flags & 0x08).toBe(0x08);
    expect(vpDoubleColored).not.toBe(blank);
    expect(vpDoubleColored.underlineStyle).toBe("double");
    expect(vpDoubleColored.underlineRgb).toBe(0xff0080);
    expect(vpReverse).not.toBe(blank);
    expect(vpReverse.flags & 0x20).toBe(0x20);
    expect(core.getCell(2, 4)).toBe(blank);

    // Push all four rows into scrollback and verify identical semantics there.
    core.writeString("\r\nx\r\ny\r\nz");
    const count = core.getScrollbackCount();
    expect(count).toBe(4);

    const sbSpacer = core.getScrollbackCell(count - 1, 4);
    expect(sbSpacer).not.toBe(blank);
    expect(sbSpacer.spacerHead).toBe(true);
    expect(sbSpacer.width).toBe(1);

    const sbWideCont = core.getScrollbackCell(count - 2, 1);
    expect(sbWideCont).not.toBe(blank);
    expect(sbWideCont.width).toBe(0);
    expect(core.getScrollbackCell(count - 2, 3)).toBe(blank);

    const sbBce = core.getScrollbackCell(count - 3, 0);
    expect(sbBce).not.toBe(blank);
    expect(sbBce.char).toBe(32);
    expect(sbBce.bgRgb).toBe(0x0a141e);

    const sbCurly = core.getScrollbackCell(count - 4, 0);
    const sbDoubleColored = core.getScrollbackCell(count - 4, 1);
    const sbReverse = core.getScrollbackCell(count - 4, 2);
    expect(sbCurly).not.toBe(blank);
    expect(sbCurly.underlineStyle).toBe("curly");
    expect(sbCurly.flags & 0x08).toBe(0x08);
    expect(sbDoubleColored).not.toBe(blank);
    expect(sbDoubleColored.underlineStyle).toBe("double");
    expect(sbDoubleColored.underlineRgb).toBe(0xff0080);
    expect(sbReverse).not.toBe(blank);
    expect(sbReverse.flags & 0x20).toBe(0x20);
    expect(core.getScrollbackCell(count - 4, 4)).toBe(blank);
  });

  it("returns independent CellData objects for non-blank viewport and scrollback cells", async () => {
    const core = await createCore(10, 3);
    core.writeString("AB\r\nCD\r\nEF\r\nGH");
    expect(core.getScrollbackCount()).toBe(1);

    const vpFirst = core.getCell(0, 0);
    const vpSecond = core.getCell(0, 1);
    expect(vpFirst).not.toBe(vpSecond);
    expect(vpFirst.char).toBe(67);
    expect(vpSecond.char).toBe(68);
    vpFirst.char = 90;
    expect(vpSecond.char).toBe(68);
    expect(core.getCell(0, 0).char).toBe(67);

    const sbFirst = core.getScrollbackCell(0, 0);
    const sbSecond = core.getScrollbackCell(0, 1);
    expect(sbFirst).not.toBe(sbSecond);
    expect(sbFirst.char).toBe(65);
    expect(sbSecond.char).toBe(66);
    sbFirst.char = 90;
    expect(sbSecond.char).toBe(66);
    expect(core.getScrollbackCell(0, 0).char).toBe(65);
  });

  it("keeps parseCell returning independent WasmCellData objects across v1 and v2 layouts", () => {
    // v2 (20-byte) cells
    const v2Buf = new ArrayBuffer(CELL_BYTES_V2 * 2);
    const v2View = new DataView(v2Buf);
    v2View.setUint32(0, 65, true);
    v2View.setUint8(4, 10);
    v2View.setUint8(5, 20);
    v2View.setUint8(6, 30);
    v2View.setUint8(7, 40);
    v2View.setUint8(8, 50);
    v2View.setUint8(9, 60);
    v2View.setUint8(10, 0x09);
    v2View.setUint8(11, 1);
    v2View.setUint8(12, 0b111);
    v2View.setUint8(13, 0b011);
    v2View.setUint8(16, 3); // curly
    v2View.setUint8(17, 70);
    v2View.setUint8(18, 80);
    v2View.setUint8(19, 90);

    v2View.setUint32(CELL_BYTES_V2 + 0, 66, true);
    v2View.setUint8(CELL_BYTES_V2 + 4, 1);
    v2View.setUint8(CELL_BYTES_V2 + 5, 2);
    v2View.setUint8(CELL_BYTES_V2 + 6, 3);
    v2View.setUint8(CELL_BYTES_V2 + 10, 0x01);
    v2View.setUint8(CELL_BYTES_V2 + 11, 2);
    v2View.setUint8(CELL_BYTES_V2 + 12, 0b001);
    v2View.setUint8(CELL_BYTES_V2 + 13, 0b100);
    v2View.setUint8(CELL_BYTES_V2 + 16, 0); // none

    const firstV2 = parseCell(v2View, 0, CELL_BYTES_V2);
    const secondV2 = parseCell(v2View, CELL_BYTES_V2, CELL_BYTES_V2);
    const repeatV2 = parseCell(v2View, 0, CELL_BYTES_V2);

    expect(firstV2).not.toBe(secondV2);
    expect(firstV2).not.toBe(repeatV2);
    expect(firstV2).toEqual({
      codepoint: 65,
      fgR: 10,
      fgG: 20,
      fgB: 30,
      bgR: 40,
      bgG: 50,
      bgB: 60,
      flags: 0x09,
      width: 1,
      colorFlags: 0b111,
      underlineStyle: "curly",
      underlineRgb: (70 << 16) | (80 << 8) | 90,
      hasGrapheme: true,
      hasHyperlink: true,
      spacerHead: false,
    });
    expect(secondV2).toEqual({
      codepoint: 66,
      fgR: 1,
      fgG: 2,
      fgB: 3,
      bgR: 0,
      bgG: 0,
      bgB: 0,
      flags: 0x01,
      width: 2,
      colorFlags: 0b001,
      underlineStyle: "none",
      underlineRgb: undefined,
      hasGrapheme: false,
      hasHyperlink: false,
      spacerHead: true,
    });
    firstV2.codepoint = 999;
    expect(repeatV2.codepoint).toBe(65);
    expect(secondV2.codepoint).toBe(66);

    // v1 (16-byte) cells
    const v1Buf = new ArrayBuffer(CELL_BYTES * 2);
    const v1View = new DataView(v1Buf);
    v1View.setUint32(0, 67, true);
    v1View.setUint8(11, 1);
    v1View.setUint32(CELL_BYTES, 68, true);
    v1View.setUint8(CELL_BYTES + 11, 1);

    const firstV1 = parseCell(v1View, 0, CELL_BYTES);
    const secondV1 = parseCell(v1View, CELL_BYTES, CELL_BYTES);
    expect(firstV1).not.toBe(secondV1);
    expect(firstV1.codepoint).toBe(67);
    expect(secondV1.codepoint).toBe(68);
    expect(firstV1.underlineStyle).toBeUndefined();
    expect(firstV1.underlineRgb).toBeUndefined();
  });
});
