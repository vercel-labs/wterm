import { describe, expect, it } from "vitest";
import { WasmBridge } from "../wasm-bridge.js";

const COLS = 20;
const ROWS = 6;

/** Loads a fresh grid and writes `input`. */
async function terminal(input: string): Promise<WasmBridge> {
  const bridge = await WasmBridge.load();
  bridge.init(COLS, ROWS);
  bridge.writeString(input);
  return bridge;
}

/** Text of the first `count` rows, trailing blanks trimmed. */
async function rowsAfter(input: string, count = 4): Promise<string[]> {
  const bridge = await terminal(input);
  return Array.from({ length: count }, (_, row) =>
    Array.from({ length: COLS }, (_, col) =>
      String.fromCodePoint(bridge.getCell(row, col).char || 32),
    )
      .join("")
      .trimEnd(),
  );
}

/** The printed text of one cell: its grapheme when it has one. */
function cellText(bridge: WasmBridge, row: number, col: number): string {
  const cell = bridge.getCell(row, col);
  return cell.chars ?? String.fromCodePoint(cell.char || 32);
}

/** Text of every row of `bridge`, trailing blanks trimmed. */
function textRows(bridge: WasmBridge): string[] {
  return Array.from({ length: ROWS }, (_, row) =>
    Array.from({ length: COLS }, (_, col) =>
      String.fromCodePoint(bridge.getCell(row, col).char || 32),
    )
      .join("")
      .trimEnd(),
  );
}

describe("built-in core repeat, insert, origin, and line editing", () => {
  it("repeats the preceding graphic character with REP", async () => {
    expect(await rowsAfter("a\x1b[3bq", 1)).toEqual(["aaaaq"]);
  });

  it("prints nothing for REP before a graphic or after another command", async () => {
    expect(await rowsAfter("\x1b[3bq", 1)).toEqual(["q"]);
    expect(await rowsAfter("a\x1b[3b\x1b[C\x1b[2b", 1)).toEqual(["aaaa"]);
    expect(await rowsAfter("a\x07\x1b[2b", 1)).toEqual(["a"]);
  });

  it("fills the screen and lands the cursor where the copies end", async () => {
    const bridge = await terminal("x\x1b[65535b");
    expect(textRows(bridge)).toEqual([
      "x".repeat(COLS),
      "x".repeat(COLS),
      "x".repeat(COLS),
      "x".repeat(COLS),
      "x".repeat(COLS),
      "x".repeat(16),
    ]);
    expect(bridge.getCursor()).toMatchObject({ row: ROWS - 1, col: 16 });
  });

  it("keeps an 8 KiB flood of full-length repeats flat", async () => {
    const bridge = await WasmBridge.load();
    bridge.init(COLS, ROWS);
    const input = "x" + "\x1b[65535b".repeat(1023);
    const start = performance.now();
    bridge.writeString(input);
    const elapsed = performance.now() - start;
    // The copies fill the screen once and then only scroll rows that already
    // hold them, so the write stays flat instead of printing 67M cells.
    expect(elapsed).toBeLessThan(250);
    expect(textRows(bridge)[ROWS - 1]).toBe("x".repeat(6));
    expect(bridge.getCursor()).toMatchObject({ row: ROWS - 1, col: 6 });
  });

  it("repeats the whole grapheme printed last", async () => {
    const bridge = await terminal("e\u0301\x1b[2b");
    expect(cellText(bridge, 0, 1)).toBe("e\u0301");
    expect(cellText(bridge, 0, 2)).toBe("e\u0301");
  });

  it("repeats the graphic a shifting character set selected", async () => {
    expect(await rowsAfter("\x1b*0\x1bNq\x1b[2b", 1)).toEqual(["───"]);
    expect(await rowsAfter("\x1b+A\x1bO#\x1b[2b", 1)).toEqual(["£££"]);
  });

  it("shifts the row in insert mode and stops once IRM resets", async () => {
    expect(await rowsAfter("\x1b[4hab\x1b[Dc", 1)).toEqual(["acb"]);
    expect(await rowsAfter("\x1b[4hab\x1b[4l\x1b[Dc", 1)).toEqual(["ac"]);
  });

  it("opens the column VS16 takes in insert mode and closes the one VS15 frees", async () => {
    const widened = await terminal("abc\x1b[2G\x1b[4h\u2764\uFE0F");
    expect(cellText(widened, 0, 1)).toBe("\u2764\uFE0F");
    expect(widened.getCell(0, 1).width).toBe(2);
    expect(widened.getCell(0, 2).width).toBe(0);
    expect(cellText(widened, 0, 3)).toBe("b");
    expect(cellText(widened, 0, 4)).toBe("c");

    const narrowed = await terminal("ABCD\x1b[1G\x1b[4h\u26A1\uFE0E");
    expect(cellText(narrowed, 0, 0)).toBe("\u26A1\uFE0E");
    expect(narrowed.getCell(0, 0).width).toBe(1);
    expect(cellText(narrowed, 0, 1)).toBe("A");
    expect(cellText(narrowed, 0, 4)).toBe("D");
  });

  it("offsets and clamps row addressing in origin mode", async () => {
    expect(await rowsAfter("\x1b[?6h\x1b[2;4r\x1b[Hq")).toEqual([
      "",
      "q",
      "",
      "",
    ]);
    expect(await rowsAfter("\x1b[?6h\x1b[2;4r\x1b[2dq")).toEqual([
      "",
      "",
      "q",
      "",
    ]);
    expect(await rowsAfter("\x1b[2;4r\x1b[?6h\x1b[9BZ")).toEqual([
      "",
      "",
      "",
      "Z",
    ]);
  });

  it("restores origin mode with the saved cursor", async () => {
    const reported = await terminal(
      "\x1b[2;4r\x1b[?6h\x1b[3;1H\x1b7\x1b[?6l\x1b8\x1b[6n",
    );
    expect(reported.getCursor()).toMatchObject({ row: 3, col: 0 });
    expect(reported.getResponse()).toBe("\x1b[3;1R");

    // A row saved below a region narrowed after the save clamps to its bottom
    // margin when restored.
    expect(await rowsAfter("\x1b[?6h\x1b[6;1H\x1b7\x1b[2;4r\x1b8X")).toEqual([
      "",
      "",
      "",
      "X",
    ]);
  });

  it("moves the cursor to column zero on insert and delete lines", async () => {
    expect(await rowsAfter("x\x1b[Ly", 2)).toEqual(["y", "x"]);
    expect(await rowsAfter("x\x1b[Mz", 2)).toEqual(["z", ""]);
  });
});
