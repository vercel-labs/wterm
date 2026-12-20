import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { GhosttyCore } from "../ghostty-core.js";

/**
 * A terminal-initiated resize (DECCOLM through CSI ? 3 h/l, or XTRESTORE of
 * mode 3) changes the grid inside WASM without a resize() call. These run
 * against the real committed ghostty-vt.wasm, which is what applies it.
 *
 * loadGhosttyWasm() fetches its binary, and node's fetch has no file://
 * support, so the wasm is served to it from disk through a fetch stub.
 */
const WASM_URL = "https://wterm.test/ghostty-vt.wasm";
const wasmBytes = readFileSync(
  fileURLToPath(new URL("../../wasm/ghostty-vt.wasm", import.meta.url)),
);

const realFetch = globalThis.fetch;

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

afterAll(() => {
  globalThis.fetch = realFetch;
});

const E = "\x1b";
const encoder = new TextEncoder();

async function newCore(cols = 24, rows = 7) {
  const core = await GhosttyCore.load({ wasmPath: WASM_URL });
  core.init(cols, rows);
  return core;
}

function rowText(core: GhosttyCore, row: number): string {
  let text = "";
  for (let col = 0; col < core.getCols(); col++) {
    const cell = core.getCell(row, col);
    text += cell.chars ?? String.fromCodePoint(cell.char);
  }
  return text.trimEnd();
}

function screen(core: GhosttyCore): string[] {
  return Array.from({ length: core.getRows() }, (_, row) => rowText(core, row));
}

/** Feed one byte at a time and read the screen after each, as a replayer does. */
function writeBytewise(core: GhosttyCore, data: string): void {
  const bytes = encoder.encode(data);
  for (let i = 0; i < bytes.length; i++) {
    core.writeRaw(bytes.subarray(i, i + 1));
    screen(core);
  }
}

describe("terminal-initiated resize", () => {
  it("adopts 132 columns after DECCOLM set and reads rows at that width", async () => {
    const core = await newCore();
    core.writeString(`${E}[?40h${E}[?3h`);
    expect(core.getCols()).toBe(132);
    expect(core.getRows()).toBe(7);

    const row1 = `ROW1-${"a".repeat(100)}-END`;
    core.writeString(`${E}[2;1H${row1}${E}[5;1HROW4-tail${E}[5;120Hedge`);
    const rows = screen(core);
    expect(rows[0]).toBe("");
    expect(rows[1]).toBe(row1);
    expect(rows[2]).toBe("");
    expect(rows[4]).toBe(`ROW4-tail${" ".repeat(110)}edge`);
    expect(core.getRowMetadata(1)?.wrapsToNext).toBe(false);
    expect(core.getCell(4, 131).char).toBe(32);
    core.dispose();
  });

  it("reports the new size before any cell is read", async () => {
    const core = await newCore();
    core.writeString(`${E}[?40h${E}[?3h`);
    expect(core.getCols()).toBe(132);
    core.writeString(`${E}[?3l`);
    expect(core.getCols()).toBe(80);
    expect(core.getRows()).toBe(7);
    core.dispose();
  });

  it.each([
    ["DECCOLM reset", `${E}[?40h${E}[?3l`],
    ["XTRESTORE of mode 3", `${E}[?40h${E}[?3r`],
  ])("adopts 80 columns after %s", async (_name, sequence) => {
    const core = await newCore();
    core.writeString(sequence);
    expect(core.getCols()).toBe(80);
    expect(core.getRows()).toBe(7);

    const row4 = `ROW4-${"b".repeat(70)}-END`;
    core.writeString(`${E}[2;1HROW1${E}[5;1H${row4}`);
    expect(screen(core)).toEqual(["", "ROW1", "", "", row4, "", ""]);
    core.dispose();
  });

  it("follows XTSAVE and XTRESTORE of a set mode 3", async () => {
    const core = await newCore();
    core.writeString(`${E}[?40h${E}[?3h${E}[?3s${E}[?3l`);
    expect(core.getCols()).toBe(80);
    core.writeString(`${E}[?3r`);
    expect(core.getCols()).toBe(132);
    expect(core.getRows()).toBe(7);

    const row1 = `ROW1-${"d".repeat(110)}-END`;
    core.writeString(`${E}[2;1H${row1}`);
    expect(screen(core)).toEqual(["", row1, "", "", "", "", ""]);
    core.dispose();
  });

  it("keeps the DECCOLM width across RIS and reads it cleanly", async () => {
    const core = await newCore();
    core.writeString(`${E}[?40h${E}[?3h${E}c`);
    expect(core.getCols()).toBe(132);

    // RIS clears mode 40, so DECCOLM is ignored until it is set again.
    core.writeString(`${E}[?3l`);
    expect(core.getCols()).toBe(132);
    const row4 = `ROW4-${"e".repeat(110)}-END`;
    core.writeString(`${E}[5;1H${row4}`);
    expect(screen(core)).toEqual(["", "", "", "", row4, "", ""]);

    core.writeString(`${E}[?40h${E}[?3l${E}[2;1Hrow1`);
    expect(core.getCols()).toBe(80);
    expect(screen(core)).toEqual(["", "row1", "", "", "", "", ""]);
    core.dispose();
  });

  it("keeps the host size when mode 40 does not allow DECCOLM", async () => {
    const core = await newCore();
    core.writeString(`${E}[?3h${E}[2;1Hstill-24`);
    expect(core.getCols()).toBe(24);
    expect(rowText(core, 1)).toBe("still-24");
    core.dispose();
  });

  it("returns to the host size on resize() after DECCOLM", async () => {
    const core = await newCore();
    core.writeString(`${E}[?40h${E}[?3h`);
    expect(core.getCols()).toBe(132);
    core.resize(24, 7);
    expect(core.getCols()).toBe(24);
    core.writeString(`${E}[2;1Hback`);
    expect(rowText(core, 1)).toBe("back");
    core.dispose();
  });

  it("reads scrollback at the new width before the viewport is read", async () => {
    const core = await newCore();
    core.writeString(`${E}[?40h${E}[?3h`);
    const line = `HIST-${"c".repeat(110)}-END`;
    core.writeString(`${line}\r\n`);
    for (let i = 0; i < 7; i++) core.writeString(`line-${i}\r\n`);
    expect(core.getScrollbackCount()).toBeGreaterThan(0);

    let offset = -1;
    for (let i = 0; i < core.getScrollbackCount(); i++) {
      if (core.getScrollbackCell(i, 0).char === "H".codePointAt(0)) offset = i;
    }
    expect(offset).toBeGreaterThanOrEqual(0);
    expect(core.getScrollbackLineLen(offset)).toBe(132);
    let text = "";
    for (let col = 0; col < line.length; col++)
      text += String.fromCodePoint(core.getScrollbackCell(offset, col).char);
    expect(text).toBe(line);
    core.dispose();
  });

  it("reuses one core across init() calls after terminal-initiated resizes", async () => {
    const core = await GhosttyCore.load({ wasmPath: WASM_URL });
    const streams: [string, number][] = [
      [`${E}[?40h${E}[?3r`, 80],
      [`${E}[?40h${E}[?3r`, 80],
      [`${E}[?40h${E}[?3h`, 132],
      [`${E}[?40h${E}[?3r`, 80],
    ];
    for (const [sequence, cols] of streams) {
      core.init(24, 7);
      expect(core.getCols()).toBe(24);
      writeBytewise(core, sequence);
      expect(core.getCols()).toBe(cols);
      expect(core.getRows()).toBe(7);
      writeBytewise(core, `${E}[3;1Hcheck-${cols}`);
      expect(screen(core)).toEqual(["", "", `check-${cols}`, "", "", "", ""]);
    }
    core.dispose();
  });
});
