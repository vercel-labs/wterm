import { describe, it, expect, beforeEach } from "vitest";
import { WasmBridge } from "../wasm-bridge.js";

describe("WasmBridge", () => {
  let bridge: WasmBridge;

  beforeEach(async () => {
    bridge = await WasmBridge.load();
    bridge.init(80, 24);
  });

  describe("load", () => {
    it("loads from inline base64", async () => {
      const b = await WasmBridge.load();
      expect(b).toBeInstanceOf(WasmBridge);
    });

    it("throws on invalid URL fetch", async () => {
      await expect(
        WasmBridge.load("http://localhost:99999/nonexistent.wasm"),
      ).rejects.toThrow();
    });
  });

  describe("init", () => {
    it("sets cols and rows", () => {
      expect(bridge.getCols()).toBe(80);
      expect(bridge.getRows()).toBe(24);
    });

    it("initializes a grid wider and taller than 256 cells", () => {
      bridge.init(320, 300);
      expect(bridge.getCols()).toBe(320);
      expect(bridge.getRows()).toBe(300);
      bridge.writeString("\x1b[300;320HZ");
      expect(bridge.getCell(299, 319).char).toBe(90);
    });
  });

  it("reflows soft-wrapped lines when the width shrinks and grows", () => {
    const row = (y: number, n: number) => {
      let s = "";
      for (let x = 0; x < n; x++) {
        const c = bridge.getCell(y, x);
        s += c.char ? String.fromCodePoint(c.char) : " ";
      }
      return s.trimEnd();
    };
    bridge.writeString("R".repeat(80) + "\r\nsecond\r\n");
    bridge.resize(40, 24);
    expect([row(0, 40), row(1, 40), row(2, 40)]).toEqual([
      "R".repeat(40),
      "R".repeat(40),
      "second",
    ]);
    bridge.resize(80, 24);
    expect([row(0, 80), row(1, 80)]).toEqual(["R".repeat(80), "second"]);
  });

  it("tracks automatic wraps across writes, scrollback, and the active screen", () => {
    bridge.init(4, 2);
    bridge.writeString("abcd");
    expect(bridge.getRowMetadata(0)?.wrapsToNext).toBe(false);
    bridge.clearDirty();
    bridge.writeString("e");
    expect(bridge.isRowContentDirty(0)).toBe(true);
    expect(bridge.getRowMetadata(0)?.wrapsToNext).toBe(true);
    bridge.writeString("fg界xyz");
    expect(bridge.getScrollbackRowMetadata(1)).toEqual({
      wrapsToNext: true,
      continuesPrevious: false,
    });
    expect(bridge.getScrollbackRowMetadata(0)).toEqual({
      wrapsToNext: true,
      continuesPrevious: true,
    });
    expect(bridge.getScrollbackCell(0, 3).spacerHead).toBe(true);
    expect(bridge.getRowMetadata(0)?.continuesPrevious).toBe(true);
    bridge.writeString("\x1b[?1049h");
    expect(bridge.getRowMetadata(0)?.continuesPrevious).toBe(false);
    bridge.writeString("\x1b[?1049l");
    expect(bridge.getRowMetadata(0)?.continuesPrevious).toBe(true);
    for (const index of [-1, 0.5, 2, NaN, Infinity, 2 ** 32]) {
      expect(bridge.getRowMetadata(index)).toBeNull();
      expect(bridge.getScrollbackRowMetadata(index)).toBeNull();
    }
  });

  it("drops stale wraps after a hard break, a screen clear, or a resize without reflow", () => {
    bridge.init(4, 2);
    bridge.writeString("abcde\x1b[H1234\r\nX");
    expect(bridge.getRowMetadata(0)?.wrapsToNext).toBe(false);

    bridge.init(4, 2);
    bridge.writeString("abcdx\r\x1b[2KNEW");
    expect(bridge.getRowMetadata(1)?.continuesPrevious).toBe(false);

    bridge.init(4, 2);
    bridge.writeString("abcdefghi\x1b[2J\x1b[HNEW");
    expect(bridge.getScrollbackRowMetadata(0)?.wrapsToNext).toBe(false);
    expect(bridge.getRowMetadata(0)?.continuesPrevious).toBe(false);

    bridge.init(4, 2);
    bridge.writeString("abc界\x1b[?1049h");
    bridge.resize(6, 2);
    bridge.writeString("\x1b[?1049l");
    expect(bridge.getRowMetadata(0)?.wrapsToNext).toBe(false);
    expect(bridge.getCell(0, 5).spacerHead).toBeUndefined();
  });

  it.each([
    ["IL", "\x1b[L", 2],
    ["DL", "\x1b[M", 1],
    ["SU", "\x1b[S", 1],
    ["SD", "\x1b[T", 2],
    ["RI", "\x1bM", 2],
    ["LF", "\x1b[4;1H\n", 1],
  ] as const)(
    "keeps only wraps that move together after %s in a scroll region",
    (_, edit, start) => {
      bridge.init(4, 5);
      bridge.writeString("abcdefghijklmnopq");
      bridge.writeString(`\x1b[2;4r\x1b[2;1H${edit}`);
      for (let row = 0; row < 5; row++) {
        expect(bridge.getRowMetadata(row)).toEqual({
          wrapsToNext: row === start,
          continuesPrevious: row === start + 1,
        });
      }
    },
  );

  it.each(["\x1b[L", "\x1b[M", "\x1b[T", "\x1bM"])(
    "detaches history when %j replaces the first live row",
    (edit) => {
      bridge.init(4, 2);
      bridge.writeString(`abcdefghi\x1b[H${edit}`);
      expect(bridge.getScrollbackRowMetadata(0)?.wrapsToNext).toBe(false);
      expect(bridge.getRowMetadata(0)?.continuesPrevious).toBe(false);
    },
  );

  it("does not scroll the region or wrap past the screen below the bottom margin", () => {
    bridge.init(4, 5);
    bridge.writeString("abcdefghi\x1b[2;3r\x1b[4;1H\n12345");
    expect(bridge.getCell(1, 0).char).toBe("e".codePointAt(0));
    expect(bridge.getCursor().row).toBe(4);
    expect(bridge.getRowMetadata(4)?.wrapsToNext).toBe(false);
  });

  it("preserves new wraps at the bottom margin and wraps into history", () => {
    bridge.init(4, 4);
    bridge.writeString("abcdefghijkl\x1b[2;4r\x1b[4;1H12345");
    expect(bridge.getRowMetadata(0)?.wrapsToNext).toBe(false);
    expect(bridge.getRowMetadata(2)?.wrapsToNext).toBe(true);
    expect(bridge.getRowMetadata(3)?.continuesPrevious).toBe(true);

    bridge.init(4, 3);
    bridge.writeString("abcdefghi\x1b[S");
    expect(bridge.getScrollbackRowMetadata(0)?.wrapsToNext).toBe(true);
    expect(bridge.getRowMetadata(0)?.continuesPrevious).toBe(true);
  });

  it.each([false, true])(
    "drops wraps into rows lost on height shrink (alternate: %s)",
    (alt) => {
      bridge.init(4, 3);
      bridge.writeString("abcdefghi\x1b[H");
      if (alt) bridge.writeString("\x1b[?1049h");
      bridge.resize(4, 2);
      bridge.resize(4, 3);
      if (alt) bridge.writeString("\x1b[?1049l");
      bridge.writeString("\x1b[3;1HZ");
      expect(bridge.getRowMetadata(0)?.wrapsToNext).toBe(true);
      expect(bridge.getRowMetadata(1)?.wrapsToNext).toBe(false);
      expect(bridge.getRowMetadata(2)?.continuesPrevious).toBe(false);
    },
  );

  it.each(["4X", "4P", "4@", "2K"])(
    "disconnects a row cleared by CSI %s",
    (edit) => {
      bridge.init(4, 2);
      bridge.writeString(`abcde\r\x1b[${edit}NEW`);
      expect(bridge.getRowMetadata(0)?.wrapsToNext).toBe(false);
      expect(bridge.getRowMetadata(1)?.continuesPrevious).toBe(false);
    },
  );

  it("disconnects a full erase expanded over a wide cell, but not a partial erase", () => {
    bridge.init(4, 2);
    bridge.writeString("abcd界ef\r\x1b[2X");
    expect(bridge.getRowMetadata(0)?.wrapsToNext).toBe(true);
    bridge.writeString("界\x1b[2;2H\x1b[K");
    expect(bridge.getRowMetadata(0)?.wrapsToNext).toBe(false);
  });

  it("keeps history attached after a partial erase of the first row", () => {
    bridge.init(4, 2);
    bridge.writeString("abcdefghi\x1b[H\x1b[1J");
    expect(bridge.getRowMetadata(0)?.continuesPrevious).toBe(true);
    bridge.writeString("\x1b[4X");
    expect(bridge.getRowMetadata(0)?.continuesPrevious).toBe(false);
  });

  it("reads grapheme clusters from visible and scrollback cells", () => {
    const family = "\u{1F468}\u200D\u{1F469}\u200D\u{1F467}";
    bridge.writeString(`${family}x e\u0301z`);
    expect(bridge.getCell(0, 0)).toMatchObject({
      char: 0x1f468,
      chars: family,
      width: 2,
    });
    expect(bridge.getCell(0, 2).char).toBe(0x78);
    expect(bridge.getCell(0, 4).chars).toBe("e\u0301");
    expect(bridge.getCell(0, 5).char).toBe(0x7a);

    bridge.writeString("\r\n".repeat(24));
    const offset = bridge.getScrollbackCount() - 1;
    expect(bridge.getScrollbackCell(offset, 0).chars).toBe(family);
  });

  it("lays out a text-presentation emoji (VS15) as one cell", () => {
    bridge.writeString("⚡︎A\r\n⚡A");
    expect(bridge.getCell(0, 0)).toMatchObject({
      char: 0x26a1,
      chars: "⚡︎",
      width: 1,
    });
    expect(bridge.getCell(0, 1).char).toBe(0x41);
    expect(bridge.getCell(1, 0)).toMatchObject({ char: 0x26a1, width: 2 });
    expect(bridge.getCell(1, 2).char).toBe(0x41);
  });

  it("wraps a ZWJ pictograph that VS15 left past the cursor", () => {
    bridge.init(5, 3);
    bridge.writeString("ab⚡\uFE0E\u200D⚡A");
    expect(bridge.getCell(0, 2)).toMatchObject({
      char: 0x26a1,
      chars: "⚡\uFE0E",
      width: 1,
    });
    expect(bridge.getCell(1, 0)).toMatchObject({ char: 0x26a1, width: 2 });
    expect(bridge.getCell(1, 2).char).toBe(0x41);
    expect(bridge.getCursor()).toMatchObject({ row: 1, col: 3 });
  });

  it("drops the combining marks VS15 left past the cursor", () => {
    bridge.init(5, 3);
    bridge.writeString("ab⚡\uFE0E\u0301\u0301A");
    expect(bridge.getCell(0, 2)).toMatchObject({
      char: 0x26a1,
      chars: "⚡\uFE0E",
      width: 1,
    });
    expect(bridge.getCell(0, 4).char).toBe(0x41);
    expect(bridge.getCursor()).toMatchObject({ row: 0, col: 4 });
  });

  it("leaves single code point cells without chars", () => {
    bridge.writeString("A\u4e2d");
    expect(bridge.getCell(0, 0).chars).toBeUndefined();
    expect(bridge.getCell(0, 1)).toMatchObject({ char: 0x4e2d, width: 2 });
  });

  it("keeps exact truecolor values in visible and scrollback cells", () => {
    bridge.writeString(
      "\x1b[38;2;255;100;0mA\x1b[0m \x1b[48;2;10;20;30mB\x1b[0m",
    );
    expect(bridge.getCell(0, 0).fgRgb).toBe(0xff6400);
    expect(bridge.getCell(0, 0).bgRgb).toBeUndefined();
    expect(bridge.getCell(0, 2).bgRgb).toBe(0x0a141e);
    expect(bridge.getCell(0, 2).fgRgb).toBeUndefined();

    bridge.writeString("\r\n".repeat(24));
    expect(bridge.getScrollbackCount()).toBeGreaterThan(0);
    const offset = bridge.getScrollbackCount() - 1;
    expect(bridge.getScrollbackCell(offset, 0).fgRgb).toBe(0xff6400);
  });

  it("tracks and reports modifyOtherKeys level 2", () => {
    expect(bridge.modifyOtherKeys()).toBe(0);
    bridge.writeString("\x1b[>4;2m\x1b[?4m");
    expect(bridge.modifyOtherKeys()).toBe(2);
    expect(bridge.getResponse()).toBe("\x1b[>4;2m");
    bridge.writeString("\x1b[>4m\x1b[?4m");
    expect(bridge.modifyOtherKeys()).toBe(0);
    expect(bridge.getResponse()).toBe("\x1b[>4;0m");
  });

  it("keeps a surrogate pair whole across write chunk boundaries", () => {
    // 8191 puts the pair across the edge of the first 8192-unit encode window.
    for (const pad of [8190, 8191, 8192]) {
      bridge.init(80, 24);
      bridge.writeString("a".repeat(pad) + "\u{1F600}");
      const row = bridge.getCursor().row;
      const col = pad % 80;
      expect(bridge.getCell(row, col).char, `offset ${pad}`).toBe(0x1f600);
    }
  });

  it("keeps 256-color cells on the palette", () => {
    bridge.writeString("\x1b[38;5;208mA");
    expect(bridge.getCell(0, 0).fg).toBe(208);
    expect(bridge.getCell(0, 0).fgRgb).toBeUndefined();
  });

  it("exposes any-motion mouse tracking from the committed WASM", () => {
    expect(bridge.mouseEncoding()).toBe("x10");
    bridge.writeString("\x1b[?1003h\x1b[?1006h");
    expect(bridge.mouseTracking()).toBe(1003);
    expect(bridge.mouseSgr()).toBe(true);
    expect(bridge.mouseEncoding()).toBe("sgr");

    bridge.writeString("\x1b[?1006l");
    expect(bridge.mouseEncoding()).toBe("x10");

    bridge.writeString("\x1b[?1003l");
    expect(bridge.mouseTracking()).toBe(0);
  });

  it("exposes active extended mouse encoding from the committed WASM", () => {
    bridge.writeString("\x1b[?1002h\x1b[?1005h");
    expect(bridge.mouseTracking()).toBe(1002);
    expect(bridge.mouseEncoding()).toBe("utf8");
    expect(bridge.mouseSgr()).toBe(false);

    bridge.writeString("\x1b[?1015h");
    expect(bridge.mouseEncoding()).toBe("urxvt");
    bridge.writeString("\x1b[?1016h");
    expect(bridge.mouseEncoding()).toBe("sgr-pixels");
    bridge.writeString("\x1b[?1016l");
    expect(bridge.mouseEncoding()).toBe("x10");
  });

  describe("writeString / getCell", () => {
    it("exposes OSC 8 metadata only on covered cells", () => {
      bridge.writeString(
        "\x1b]8;id=docs;https://example.com/docs\x07LINK\x1b]8;;\x1b\\ plain",
      );

      for (let col = 0; col < 4; col++) {
        expect(bridge.getCell(0, col)).toMatchObject({
          linkUri: "https://example.com/docs",
          linkId: "docs",
          linkKey: "e\u0000docs\u0000https://example.com/docs",
        });
      }
      expect(bridge.getCell(0, 4).linkUri).toBeUndefined();
    });

    it("keeps implicit OSC 8 identities distinct", () => {
      bridge.writeString(
        "\x1b]8;;https://example.com\x1b\\A\x1b]8;;\x1b\\" +
          "\x1b]8;;https://example.com\x1b\\B\x1b]8;;\x1b\\",
      );

      expect(bridge.getCell(0, 0).linkKey).toBeDefined();
      expect(bridge.getCell(0, 1).linkKey).toBeDefined();
      expect(bridge.getCell(0, 0).linkKey).not.toBe(
        bridge.getCell(0, 1).linkKey,
      );
    });

    it("clears OSC 8 metadata on overwrite and erase", () => {
      bridge.writeString("\x1b]8;;https://example.com\x1b\\LINK\x1b]8;;\x1b\\");
      bridge.writeString("\rX\x1b[K");

      expect(bridge.getCell(0, 0).linkUri).toBeUndefined();
      expect(bridge.getCell(0, 1).linkUri).toBeUndefined();
    });

    it("keeps erased cells unlinked while an OSC 8 link remains active", () => {
      bridge.writeString("\x1b]8;;https://example.com\x1b\\LINK");
      bridge.writeString("\r\x1b[K");

      expect(bridge.getCell(0, 0).linkUri).toBeUndefined();
      expect(bridge.getCell(0, 1).linkUri).toBeUndefined();
      bridge.writeString("Z");
      expect(bridge.getCell(0, 0).linkUri).toBe("https://example.com");
    });

    it("does not alias hyperlink destinations after RIS", () => {
      bridge.writeString("\x1b]8;;https://a.example\x1b\\A\x1b]8;;\x1b\\");
      expect(bridge.getCell(0, 0).linkUri).toBe("https://a.example");

      bridge.writeString("\x1bc");
      bridge.writeString("\x1b]8;;https://b.example\x1b\\B\x1b]8;;\x1b\\");

      expect(bridge.getCell(0, 0).linkUri).toBe("https://b.example");
    });

    it("reports hyperlink identity saturation to the host", () => {
      bridge.init(2, 2);
      for (let index = 0; index < 1025; index++) {
        bridge.writeString(
          `\x1b]8;;https://example.com/${index}\x1b\\X\x1b]8;;\x1b\\\r\n`,
        );
      }

      const state = (
        bridge as unknown as {
          getResourceState?: () => {
            hyperlinks: {
              capacity: number;
              used: number;
              rejected: number;
              saturated: boolean;
            };
          };
        }
      ).getResourceState?.();

      expect(state?.hyperlinks).toEqual({
        capacity: 1024,
        used: 1024,
        rejected: 1,
        saturated: true,
      });
    });

    it("preserves hyperlink saturation state across RIS and clears it on init", () => {
      bridge.init(2, 2);
      for (let index = 0; index < 1025; index++) {
        bridge.writeString(
          `\x1b]8;;https://example.com/${index}\x1b\\X\x1b]8;;\x1b\\\r\n`,
        );
      }

      bridge.writeString("\x1bc");
      expect(bridge.getResourceState().hyperlinks).toMatchObject({
        used: 1024,
        rejected: 1,
        saturated: true,
      });

      bridge.init(2, 2);
      expect(bridge.getResourceState().hyperlinks).toEqual({
        capacity: 1024,
        used: 0,
        rejected: 0,
        saturated: false,
      });
    });

    it("returns no resource state when an older WASM lacks the exports", () => {
      const internals = bridge as unknown as {
        exports: Record<string, WebAssembly.ExportValue>;
      };
      const exportsWithoutResourceState = { ...internals.exports };
      delete exportsWithoutResourceState.getHyperlinkCapacity;
      delete exportsWithoutResourceState.getHyperlinkCount;
      delete exportsWithoutResourceState.getHyperlinkRejectedCount;
      internals.exports = exportsWithoutResourceState;

      expect(bridge.getResourceState()).toEqual({});
    });

    it("writes a character to the grid", () => {
      bridge.writeString("A");
      const cell = bridge.getCell(0, 0);
      expect(cell.char).toBe(65); // 'A'
    });

    it("writes multiple characters sequentially", () => {
      bridge.writeString("Hi");
      expect(bridge.getCell(0, 0).char).toBe(72); // 'H'
      expect(bridge.getCell(0, 1).char).toBe(105); // 'i'
    });

    it("tracks wide cells and continuation cells", () => {
      bridge.writeString("📁a");
      expect(bridge.getCell(0, 0).char).toBe(0x1f4c1);
      expect(bridge.getCell(0, 0).width).toBe(2);
      expect(bridge.getCell(0, 1).width).toBe(0);
      expect(bridge.getCell(0, 2).char).toBe(97); // 'a'
      expect(bridge.getCursor().col).toBe(3);
    });

    it("keeps cursor-positioned redraws aligned after wide characters", () => {
      bridge.writeString("📁abcd");
      bridge.writeString("\x1b[1;4Hx");
      expect(bridge.getCell(0, 2).char).toBe(97); // 'a'
      expect(bridge.getCell(0, 3).char).toBe(120); // 'x'
      expect(bridge.getCell(0, 4).char).toBe(99); // 'c'
      expect(bridge.getCell(0, 5).char).toBe(100); // 'd'
    });

    it("writes to correct position after cursor movement", () => {
      bridge.writeString("AB\r\nCD");
      expect(bridge.getCell(0, 0).char).toBe(65); // 'A'
      expect(bridge.getCell(0, 1).char).toBe(66); // 'B'
      expect(bridge.getCell(1, 0).char).toBe(67); // 'C'
      expect(bridge.getCell(1, 1).char).toBe(68); // 'D'
    });
  });

  describe("writeRaw", () => {
    it("writes raw bytes to the terminal", () => {
      const data = new TextEncoder().encode("X");
      bridge.writeRaw(data);
      expect(bridge.getCell(0, 0).char).toBe(88); // 'X'
    });
  });

  describe("cursor", () => {
    it("returns initial cursor at 0,0", () => {
      const cursor = bridge.getCursor();
      expect(cursor.row).toBe(0);
      expect(cursor.col).toBe(0);
      expect(cursor.visible).toBe(true);
    });

    it("advances cursor after writing", () => {
      bridge.writeString("Hello");
      const cursor = bridge.getCursor();
      expect(cursor.col).toBe(5);
      expect(cursor.row).toBe(0);
    });

    it("moves to next row after newline", () => {
      bridge.writeString("A\r\nB");
      const cursor = bridge.getCursor();
      expect(cursor.row).toBe(1);
      expect(cursor.col).toBe(1);
    });
  });

  describe("setScrollbackLines", () => {
    const fill = (from: number, count: number) => {
      let text = "";
      for (let i = from; i < from + count; i++) text += `line ${i}\r\n`;
      bridge.writeString(text);
    };
    const line = (offset: number) => {
      let text = "";
      for (let col = 0; col < bridge.getScrollbackLineLen(offset); col++)
        text += String.fromCodePoint(
          bridge.getScrollbackCell(offset, col).char,
        );
      return text.trimEnd();
    };

    it("keeps 1000 lines by default", () => {
      fill(0, 3000);
      expect(bridge.getScrollbackCount()).toBe(1000);
    });

    it("keeps more lines when raised", () => {
      bridge.setScrollbackLines(5000);
      fill(0, 8000);
      expect(bridge.getScrollbackCount()).toBe(5000);
      expect(line(0)).toBe("line 7976");
      expect(line(4999)).toBe("line 2977");
    });

    it("keeps the newest lines when lowered", () => {
      fill(0, 500);
      bridge.setScrollbackLines(10);
      expect(bridge.getScrollbackCount()).toBe(10);
      expect(line(0)).toBe("line 476");
      expect(line(9)).toBe("line 467");
      expect(
        bridge.getScrollbackDiscardedCount() + bridge.getScrollbackCount(),
      ).toBe(477);
    });

    it("keeps no history at zero", () => {
      bridge.setScrollbackLines(0);
      fill(0, 100);
      expect(bridge.getScrollbackCount()).toBe(0);
    });

    it("rejects counts that are not whole non-negative numbers", () => {
      for (const lines of [-1, 1.5, Number.NaN, 2 ** 32])
        expect(() => bridge.setScrollbackLines(lines)).toThrow(RangeError);
    });
  });

  describe("dirty rows", () => {
    it("distinguishes moved rows from content changes without breaking position dirtiness", () => {
      bridge.init(4, 3);
      bridge.writeString("A\r\nB\r\nC");
      const ids = [0, 1, 2].map((row) => bridge.getRowId(row));
      expect(ids.every((id) => id !== null)).toBe(true);
      bridge.clearDirty();
      bridge.writeString("\r\nD");

      expect(bridge.getRowId(0)).toBe(ids[1]);
      expect(bridge.getRowId(1)).toBe(ids[2]);
      expect(ids).not.toContain(bridge.getRowId(2));
      expect([0, 1, 2].map((row) => bridge.isDirtyRow(row))).toEqual([
        true,
        true,
        true,
      ]);
      expect([0, 1, 2].map((row) => bridge.isRowContentDirty(row))).toEqual([
        false,
        false,
        true,
      ]);
      expect([0, 1, 2].map((row) => bridge.getCell(row, 0).char)).toEqual([
        66, 67, 68,
      ]);
      bridge.clearDirty();
      expect([0, 1, 2].map((row) => bridge.isDirtyRow(row))).toEqual([
        false,
        false,
        false,
      ]);
      bridge.writeString("\x1b[2;1HX\x1b[3;1H\r\nE");
      expect([0, 1, 2].map((row) => bridge.isRowContentDirty(row))).toEqual([
        true,
        false,
        true,
      ]);
    });

    it("returns null for older WASM and unavailable or invalid row identities", () => {
      const internals = bridge as unknown as {
        exports: Record<string, WebAssembly.ExportValue>;
      };
      const exportsWithoutRowIds = { ...internals.exports };
      delete exportsWithoutRowIds.getRowId;
      internals.exports = exportsWithoutRowIds;
      expect(bridge.getRowId(0)).toBeNull();
      bridge.clearDirty();
      expect(bridge.isDirtyRow(0)).toBe(false);
      bridge.writeString("A");
      expect(bridge.isDirtyRow(0)).toBe(true);

      internals.exports = { ...exportsWithoutRowIds, getRowId: () => 0 };
      expect(bridge.getRowId(0)).toBeNull();
      bridge.clearDirty();
      bridge.writeString("\x1b[24;1H\r\n");
      expect(bridge.isRowContentDirty(0)).toBe(false);
      expect(bridge.isDirtyRow(0)).toBe(true);
      internals.exports = { ...exportsWithoutRowIds, getRowId: () => -1 };
      expect(bridge.getRowId(0)).toBe(0xffffffff);
      for (const row of [-1, 24, 0.5, NaN, Infinity]) {
        expect(bridge.getRowId(row)).toBeNull();
      }
    });

    it("marks rows dirty after writing", () => {
      bridge.writeString("text");
      expect(bridge.isDirtyRow(0)).toBe(true);
    });

    it("clears dirty flags", () => {
      bridge.writeString("text");
      bridge.clearDirty();
      expect(bridge.isDirtyRow(0)).toBe(false);
    });
  });

  describe("resize", () => {
    it("changes cols and rows", () => {
      bridge.resize(40, 12);
      expect(bridge.getCols()).toBe(40);
      expect(bridge.getRows()).toBe(12);
    });

    it("resizes beyond the former grid capacity", () => {
      bridge.resize(320, 300);
      expect(bridge.getCols()).toBe(320);
      expect(bridge.getRows()).toBe(300);
      bridge.clearDirty();
      bridge.writeString("\x1b[300;320HZ");
      expect(bridge.getCell(299, 319).char).toBe(90);
      expect(bridge.isDirtyRow(299)).toBe(true);
    });

    it("reports the applied size when a request exceeds the new limit", () => {
      bridge.resize(1200, 600);
      expect(bridge.getCols()).toBe(1024);
      expect(bridge.getRows()).toBe(512);
    });

    it("preserves content after resize", () => {
      bridge.writeString("A");
      bridge.resize(40, 12);
      expect(bridge.getCell(0, 0).char).toBe(65);
    });
  });

  describe("SGR attributes", () => {
    it("tracks foreground color", () => {
      bridge.writeString("\x1b[31mR");
      const cell = bridge.getCell(0, 0);
      expect(cell.char).toBe(82); // 'R'
      expect(cell.fg).not.toBe(256); // not default
    });

    it("tracks bold flag", () => {
      bridge.writeString("\x1b[1mB");
      const cell = bridge.getCell(0, 0);
      expect(cell.flags & 0x01).toBe(0x01);
    });
  });

  describe("mode flags", () => {
    it("defaults cursorKeysApp to false", () => {
      expect(bridge.cursorKeysApp()).toBe(false);
    });

    it("enables cursor keys application mode", () => {
      bridge.writeString("\x1b[?1h");
      expect(bridge.cursorKeysApp()).toBe(true);
    });

    it("defaults bracketedPaste to false", () => {
      expect(bridge.bracketedPaste()).toBe(false);
    });

    it("enables bracketed paste mode", () => {
      bridge.writeString("\x1b[?2004h");
      expect(bridge.bracketedPaste()).toBe(true);
    });

    it("defaults usingAltScreen to false", () => {
      expect(bridge.usingAltScreen()).toBe(false);
    });

    it("enters alt screen buffer", () => {
      bridge.writeString("\x1b[?1049h");
      expect(bridge.usingAltScreen()).toBe(true);
    });

    it("exits alt screen buffer", () => {
      bridge.writeString("\x1b[?1049h");
      bridge.writeString("\x1b[?1049l");
      expect(bridge.usingAltScreen()).toBe(false);
    });

    it("reads the active grid across alternate-screen switches", () => {
      bridge.init(320, 3);
      bridge.writeString("\x1b[1;300HP\x1b[?1049h\x1b[1;300HA");
      expect(bridge.getCell(0, 299).char).toBe(65);

      bridge.resize(400, 4);
      bridge.writeString("\x1b[4;399HZ");
      expect(bridge.getCell(3, 398).char).toBe(90);

      bridge.writeString("\x1b[?1049l");
      expect(bridge.getCell(0, 299).char).toBe(80);
      expect(bridge.getCell(3, 398).char).toBe(32);
    });

    it("tracks synchronized output mode", () => {
      expect(bridge.synchronizedOutput()).toBe(false);
      bridge.writeString("\x1b[?2026h");
      expect(bridge.synchronizedOutput()).toBe(true);
      bridge.writeString("\x1b[?2026l");
      expect(bridge.synchronizedOutput()).toBe(false);
    });
  });

  describe("terminal responses", () => {
    it("returns operating status in order with other replies", () => {
      bridge.writeString("\x1b[5n\x1b[c\x1b[6n\x1b[5n\x1b[?5n\x1b[5;6n");
      expect(bridge.getResponse()).toBe("\x1b[0n");
      expect(bridge.getResponse()).toBe("\x1b[?1;2c");
      expect(bridge.getResponse()).toBe("\x1b[1;1R");
      expect(bridge.getResponse()).toBe("\x1b[0n");
      expect(bridge.getResponse()).toBeNull();
    });

    it("returns primary device attributes in order with other replies", () => {
      bridge.writeString("\x1b[c\x1b[6n\x1b[0c\x1b[?c\x1b[>c");
      expect(bridge.getResponse()).toBe("\x1b[?1;2c");
      expect(bridge.getResponse()).toBe("\x1b[1;1R");
      expect(bridge.getResponse()).toBe("\x1b[?1;2c");
      expect(bridge.getResponse()).toBeNull();
    });

    it("returns DEC private-mode reports through the committed WASM", () => {
      bridge.writeString("\x1b[?2026$p\x1b[?2026h\x1b[?2026$p");
      expect(bridge.getResponse()).toBe("\x1b[?2026;2$y");
      expect(bridge.getResponse()).toBe("\x1b[?2026;1$y");

      bridge.writeString("\x1b[?1000h\x1b[?1002h\x1b[?1000$p\x1b[?1002$p");
      expect(bridge.getResponse()).toBe("\x1b[?1000;1$y");
      expect(bridge.getResponse()).toBe("\x1b[?1002;1$y");

      bridge.writeString("\x1b[?7777$p");
      expect(bridge.getResponse()).toBe("\x1b[?7777;0$y");
      expect(bridge.getResponse()).toBeNull();
    });

    it("reports dark and light theme changes while mode 2031 is on", () => {
      const theme = (background: number) => ({
        foreground: 0x383a42,
        background,
        cursor: 0x526fff,
        palette: Array.from({ length: 16 }, () => 0),
      });
      bridge.writeString("\x1b[?996n");
      expect(bridge.getResponse()).toBe("\x1b[?997;1n");
      bridge.setThemeColors(theme(0xfafafa));
      expect(bridge.getResponse()).toBeNull();
      bridge.writeString("\x1b[?2031h");
      bridge.setThemeColors(theme(0x1e1e1e));
      expect(bridge.getResponse()).toBe("\x1b[?997;1n");
      bridge.setThemeColors(theme(0xfafafa));
      expect(bridge.getResponse()).toBe("\x1b[?997;2n");
      bridge.setThemeColors(theme(0xeeeeee));
      expect(bridge.getResponse()).toBeNull();
      bridge.setThemeColors(theme(0x1e1e1e), { quiet: true });
      expect(bridge.getResponse()).toBeNull();
      bridge.writeString("\x1b[?996n");
      expect(bridge.getResponse()).toBe("\x1b[?997;1n");
      expect(bridge.getResponse()).toBeNull();
    });

    it("tracks Kitty keyboard flags per screen with Ghostty-compatible resets", () => {
      expect(bridge.kittyKeyboardFlags()).toBe(0);
      bridge.writeString("\x1b[>6u\x1b[?u");
      expect(bridge.kittyKeyboardFlags()).toBe(6);
      expect(bridge.getResponse()).toBe("\x1b[?6u");

      bridge.writeString("\x1b[?1049h\x1b[>9u\x1b[!p");
      expect(bridge.kittyKeyboardFlags()).toBe(9);
      bridge.writeString("\x1b[?1049l");
      expect(bridge.kittyKeyboardFlags()).toBe(6);

      bridge.writeString("\x1b[=1;3u");
      expect(bridge.kittyKeyboardFlags()).toBe(6);
      bridge.writeString("\x1b[<u");
      expect(bridge.kittyKeyboardFlags()).toBe(0);
      bridge.writeString("\x1bc");
      expect(bridge.kittyKeyboardFlags()).toBe(0);
    });

    it("wraps the Kitty stack and bounds oversized pops", () => {
      bridge.writeString("\x1b[>1u".repeat(9));
      expect(bridge.kittyKeyboardFlags()).toBe(1);
      bridge.writeString("\x1b[<10u");
      expect(bridge.kittyKeyboardFlags()).toBe(0);
    });

    it("treats an older WASM without Kitty state as legacy", () => {
      const internals = bridge as unknown as {
        exports: Record<string, WebAssembly.ExportValue>;
      };
      const exportsWithoutKitty = { ...internals.exports };
      delete exportsWithoutKitty.getKittyKeyboardFlags;
      internals.exports = exportsWithoutKitty;

      expect(bridge.kittyKeyboardFlags()).toBe(0);
    });

    it("dequeues consecutive CPR responses in order", () => {
      bridge.writeString("\x1b[1G\x1b[6n\x1b[2G\x1b[6n");
      expect(bridge.getResponse()).toBe("\x1b[1;1R");
      expect(bridge.getResponse()).toBe("\x1b[1;2R");
      expect(bridge.getResponse()).toBeNull();
    });

    it("clears queued responses on init", () => {
      bridge.writeString("\x1b[6n\x1b[6n");
      bridge.init(80, 24);
      expect(bridge.getResponse()).toBeNull();
    });

    it("allows responses to drain between internal write chunks", () => {
      const responses: string[] = [];
      bridge.writeString("\x1b[6n".repeat(2049), () => {
        let response: string | null;
        while ((response = bridge.getResponse()) !== null) {
          responses.push(response);
        }
      });

      expect(responses).toHaveLength(2049);
    });
  });

  describe("title", () => {
    it("returns null when no title set", () => {
      expect(bridge.getTitle()).toBeNull();
    });

    it("captures OSC title sequence", () => {
      bridge.writeString("\x1b]0;My Title\x07");
      const title = bridge.getTitle();
      expect(title).toBe("My Title");
    });
  });

  describe("bell", () => {
    it("counts BEL controls and clears the count when read", () => {
      expect(bridge.getBellCount()).toBe(0);
      bridge.writeString("a\x07\x07b");
      expect(bridge.getBellCount()).toBe(2);
      expect(bridge.getBellCount()).toBe(0);
    });

    it("does not count BEL used to terminate OSC and clears pending bells on init", () => {
      bridge.writeString("\x1b]2;title\x07");
      expect(bridge.getBellCount()).toBe(0);
      bridge.writeString("\x07");
      bridge.init(80, 24);
      expect(bridge.getBellCount()).toBe(0);
    });
  });

  describe("scrollback", () => {
    it("starts with zero scrollback", () => {
      expect(bridge.getScrollbackCount()).toBe(0);
    });

    it("accumulates scrollback when content overflows", () => {
      for (let i = 0; i < 30; i++) {
        bridge.writeString(`line ${i}\r\n`);
      }
      expect(bridge.getScrollbackCount()).toBeGreaterThan(0);
    });

    it("reads scrollback cell data", () => {
      for (let i = 0; i < 30; i++) {
        bridge.writeString(`A\r\n`);
      }
      const count = bridge.getScrollbackCount();
      if (count > 0) {
        const cell = bridge.getScrollbackCell(0, 0);
        expect(cell.char).toBe(65); // 'A'
      }
    });

    it("retains history cells beyond column 256", () => {
      bridge.init(320, 2);
      bridge.writeString("\x1b[1;300HQ\x1b[2;1H\n");
      expect(bridge.getScrollbackCount()).toBe(1);
      expect(bridge.getScrollbackLineLen(0)).toBe(320);
      expect(bridge.getScrollbackCell(0, 299).char).toBe(81);
    });

    it("keeps OSC 8 metadata after a row enters scrollback", () => {
      bridge.writeString(
        "\x1b]8;;https://example.com/history\x1b\\LINK\x1b]8;;\x1b\\\r\n",
      );
      for (let i = 0; i < 30; i++) bridge.writeString(`line ${i}\r\n`);

      const offset = bridge.getScrollbackCount() - 1;
      expect(bridge.getScrollbackCell(offset, 0).linkUri).toBe(
        "https://example.com/history",
      );
      expect(bridge.getScrollbackCell(offset, 4).linkUri).toBeUndefined();
    });

    it("returns scrollback line length", () => {
      for (let i = 0; i < 30; i++) {
        bridge.writeString(`AB\r\n`);
      }
      const count = bridge.getScrollbackCount();
      if (count > 0) {
        const len = bridge.getScrollbackLineLen(0);
        expect(len).toBeGreaterThan(0);
      }
    });

    it("counts rows discarded after the scrollback ring fills", () => {
      bridge.init(2, 2);
      bridge.writeString(
        Array.from({ length: 1005 }, (_, index) => `${index}\r\n`).join(""),
      );

      expect(bridge.getScrollbackCount()).toBe(1000);
      expect(bridge.getScrollbackDiscardedCount()).toBeGreaterThan(0);
    });
  });
});
