import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { GhosttyCore, type GhosttyOptions } from "../ghostty-core.js";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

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

async function newCore(options: GhosttyOptions = {}) {
  const core = await GhosttyCore.load({ wasmPath: WASM_URL, ...options });
  core.init(20, 4);
  return core;
}

function rgbImage(imageId: number, pixel: [number, number, number]): string {
  const data = Buffer.from(pixel).toString("base64");
  return `\x1b_Ga=T,f=24,s=1,v=1,i=${imageId},c=1,r=1;${data}\x1b\\`;
}

describe("GhosttyCore Kitty graphics", () => {
  it("decodes direct RGB data and exposes its pinned placement", async () => {
    const core = await newCore();
    core.writeString(rgbImage(7, [255, 0, 32]));

    const state = core.getGraphicsState();
    expect(state?.images).toEqual([
      expect.objectContaining({ imageId: 7, width: 1, height: 1 }),
    ]);
    const version = state?.images[0].version;
    expect(version).toBeTypeOf("number");
    expect(state?.placements).toHaveLength(1);
    expect(state?.placements[0]).toMatchObject({
      imageId: 7,
      imageVersion: version,
      row: 0,
      col: 0,
      columns: 1,
      rows: 1,
    });
    expect(core.getGraphicsImage(7, version!)).toMatchObject({
      imageId: 7,
      version,
      width: 1,
      height: 1,
      rgba: new Uint8Array([255, 0, 32, 255]),
    });
  });

  it("does not let callers mutate the graphics image lookup metadata", async () => {
    const core = await newCore();
    core.writeString(rgbImage(7, [255, 0, 32]));

    const state = core.getGraphicsState();
    const image = state?.images[0];
    expect(image).toBeDefined();

    image!.width = 2;
    state!.placements[0].sourceWidth = 2;

    expect(core.getGraphicsImage(7, image!.version)).toMatchObject({
      imageId: 7,
      version: image!.version,
      width: 1,
      height: 1,
      rgba: new Uint8Array([255, 0, 32, 255]),
    });
  });

  it("accepts an APC split at every raw write boundary", async () => {
    const core = await newCore();
    const bytes = new TextEncoder().encode(rgbImage(8, [12, 34, 56]));
    for (let i = 0; i < bytes.length; i++) {
      core.writeRaw(bytes.subarray(i, i + 1));
    }

    expect(core.getGraphicsImage(8, 1)?.rgba).toEqual(
      new Uint8Array([12, 34, 56, 255]),
    );
  });

  it("decodes a bulk payload split at any point", async () => {
    const pixels = Array.from({ length: 16 * 16 * 3 }, (_, i) => (i * 7) & 255);
    const data = Buffer.from(pixels).toString("base64");
    const bytes = new TextEncoder().encode(
      `\x1b_Ga=T,f=24,s=16,v=16,i=9,c=2,r=1;${data}\x1b\\`,
    );
    const whole = await newCore();
    whole.writeRaw(bytes);
    const expected = whole.getGraphicsImage(9, 1)?.rgba;
    expect(expected).toHaveLength(16 * 16 * 4);

    const cuts = [
      ...Array.from({ length: 40 }, (_, i) => i + 1),
      bytes.length >> 1,
      bytes.length - 3,
      bytes.length - 2,
      bytes.length - 1,
    ];
    for (const cut of cuts) {
      const core = await newCore();
      core.writeRaw(bytes.subarray(0, cut));
      core.writeRaw(bytes.subarray(cut));
      expect(core.getGraphicsImage(9, 1)?.rgba, `cut at ${cut}`).toEqual(
        expected,
      );
    }
  });

  it("aborts a payload at CAN the same way per byte and in bulk", async () => {
    const bytes = new TextEncoder().encode(
      `\x1b_Ga=T,f=24,s=1,v=1,i=3,c=1,r=1;AAA\x18AA\x1b\\` +
        rgbImage(4, [1, 2, 3]),
    );
    const bulk = await newCore();
    bulk.writeRaw(bytes);
    const stepped = await newCore();
    for (let i = 0; i < bytes.length; i++)
      stepped.writeRaw(bytes.subarray(i, i + 1));

    const ids = (core: Awaited<ReturnType<typeof newCore>>) =>
      core.getGraphicsState()?.images.map((image) => image.imageId);
    expect(ids(bulk)).toEqual(ids(stepped));
    expect(ids(bulk)).toEqual([4]);
  });

  it("refreshes graphics snapshots lazily after writes", async () => {
    const core = await newCore();
    const getGraphicsState = vi.spyOn(core, "getGraphicsState");

    core.writeString("ordinary text");
    expect(getGraphicsState).not.toHaveBeenCalled();

    core.getGraphicsState();
    expect(getGraphicsState).toHaveBeenCalledTimes(1);
  });

  it("does not advance graphics generation for ordinary text writes", async () => {
    const core = await newCore();
    core.writeString(rgbImage(12, [255, 0, 32]));
    const before = core.getGraphicsState();
    expect(before?.placements).toHaveLength(1);

    core.writeString("ordinary text");
    const after = core.getGraphicsState();

    expect(after?.generation).toBe(before?.generation);
    expect(after?.images).toEqual(before?.images);
    expect(after?.placements).toEqual(before?.placements);
  });

  it("refreshes replacement pixels and removes deleted images", async () => {
    const core = await newCore();
    core.writeString(rgbImage(9, [255, 0, 0]));
    const first = core.getGraphicsState();
    const firstVersion = first?.images[0].version;
    expect(firstVersion).toBeTypeOf("number");

    core.writeString(rgbImage(9, [0, 255, 0]));
    const replacement = core.getGraphicsState();
    const replacementVersion = replacement?.images[0].version;
    expect(replacementVersion).not.toBe(firstVersion);
    expect(core.getGraphicsImage(9, replacementVersion!)?.rgba).toEqual(
      new Uint8Array([0, 255, 0, 255]),
    );
    expect(core.getGraphicsImage(9, firstVersion!)).toBeNull();

    core.writeString("\x1b_Ga=d,d=I,i=9\x1b\\");
    expect(core.getGraphicsState()?.images).toEqual([]);
    expect(core.getGraphicsState()?.placements).toEqual([]);
  });

  it("admits an image after evicting an exact-limit resident image", async () => {
    const core = await newCore({ imageStorageLimit: 3 });

    core.writeString(rgbImage(10, [255, 0, 0]));
    core.writeString(rgbImage(11, [0, 255, 0]));

    expect(core.getGraphicsImage(10, 1)).toBeNull();
    const image = core
      .getGraphicsState()
      ?.images.find((value) => value.imageId === 11);
    expect(image).toBeDefined();
    expect(core.getGraphicsImage(11, image!.version)?.rgba).toEqual(
      new Uint8Array([0, 255, 0, 255]),
    );
    expect(core.getResourceState().graphics).toMatchObject({
      capacity: 3,
      used: 3,
      imageCount: 1,
      placementCount: 1,
      evicted: 1,
      rejected: 0,
    });
  });

  it("preserves the configured image limit across RIS", async () => {
    const disabled = await newCore({ imageStorageLimit: 0 });
    disabled.writeString("\x1bc");
    disabled.writeString(rgbImage(20, [255, 0, 0]));
    expect(disabled.getResourceState().graphics).toMatchObject({
      capacity: 0,
      used: 0,
      imageCount: 0,
      placementCount: 0,
    });

    const limited = await newCore({ imageStorageLimit: 3 });
    limited.writeString("\x1bc");
    limited.writeString(rgbImage(21, [0, 255, 0]));
    expect(limited.getResourceState().graphics).toMatchObject({
      capacity: 3,
      used: 3,
      imageCount: 1,
      placementCount: 1,
    });
  });

  it("keeps version tracking bounded to resident images after eviction", async () => {
    const log = console.log;
    console.log = () => {};
    try {
      const core = await newCore({ imageStorageLimit: 100 });
      const memory = (
        core as unknown as {
          wasm: { exports: { memory: WebAssembly.Memory } };
        }
      ).wasm.exports.memory;
      const initialBytes = memory.buffer.byteLength;

      // Keep this intentionally long: a leak that is invisible in a short
      // burst can still exhaust WASM linear memory over a terminal session.
      for (let id = 1; id <= 100_000; id++) {
        core.writeString(rgbImage(id, [id & 0xff, 0, 0]));
      }

      const resource = core.getResourceState().graphics;
      expect(resource).toMatchObject({
        capacity: 100,
        used: 99,
        imageCount: 33,
        placementCount: 33,
        evicted: 99_967,
      });
      // The image budget bounds pixel storage and the version bookkeeping
      // must not add one retained entry per evicted image.
      expect(memory.buffer.byteLength).toBeLessThan(
        initialBytes + 4 * 1024 * 1024,
      );
    } finally {
      console.log = log;
    }
  }, 30_000);

  it("bounds placement metadata when implicit placements are repeated", async () => {
    const log = console.log;
    console.log = () => {};
    try {
      const core = await newCore({ imageStorageLimit: 100 });
      core.writeString(rgbImage(10, [1, 2, 3]));
      const memory = (
        core as unknown as {
          wasm: { exports: { memory: WebAssembly.Memory } };
        }
      ).wasm.exports.memory;
      const initialBytes = memory.buffer.byteLength;

      for (let i = 0; i < 10_000; i++) {
        core.writeString("\x1b_Ga=p,i=10\x1b\\");
      }

      const resource = core.getResourceState().graphics;
      expect(resource?.placementCount).toBeLessThanOrEqual(4096);
      expect(memory.buffer.byteLength).toBeLessThan(
        initialBytes + 2 * 1024 * 1024,
      );
    } finally {
      console.log = log;
    }
  }, 30_000);

  it("bounds unique image metadata under the default decoded-byte budget", async () => {
    const log = console.log;
    console.log = () => {};
    try {
      const core = await newCore();
      core.writeString(rgbImage(1, [1, 2, 3]));
      const memory = (
        core as unknown as {
          wasm: { exports: { memory: WebAssembly.Memory } };
        }
      ).wasm.exports.memory;
      const initialBytes = memory.buffer.byteLength;

      // Unique 1x1 images use very little decoded storage but must not grow
      // the resident image map without bound.
      for (let id = 2; id <= 16_384; id++) {
        core.writeString(rgbImage(id, [id & 0xff, 0, 0]));
      }

      const resource = core.getResourceState().graphics;
      expect(resource).toMatchObject({
        capacity: 32 * 1024 * 1024,
        used: 4096 * 3,
        imageCount: 4096,
        placementCount: 4096,
        evicted: 0,
      });
      expect(memory.buffer.byteLength).toBeLessThan(
        initialBytes + 4 * 1024 * 1024,
      );
    } finally {
      console.log = log;
    }
  }, 30_000);
});

// The first row/column diacritics: the index is the value they encode.
const DIACRITICS = [..."\u0305\u030d\u030e\u0310\u0312\u033d\u033e\u033f"];

function virtualImage(imageId: number, columns: number, rows: number): string {
  return `\x1b_Ga=T,U=1,q=2,f=24,s=1,v=1,i=${imageId},c=${columns},r=${rows};/wAg\x1b\\`;
}

/** One row of placeholder cells, with the row and column spelled out. */
function placeholders(row: number, columns: number, from = 0): string {
  return Array.from(
    { length: columns },
    (_, i) => `\u{10eeee}${DIACRITICS[row]}${DIACRITICS[from + i]}`,
  ).join("");
}

describe("GhosttyCore Kitty Unicode placeholders", () => {
  const slices = (core: Awaited<ReturnType<typeof newCore>>) =>
    core
      .getGraphicsState()!
      .placements.map(({ imageId, row, col, columns, rows, grid }) => ({
        imageId,
        row,
        col,
        columns,
        rows,
        grid,
      }));

  it("shows nothing until placeholder cells are printed", async () => {
    const core = await newCore();
    core.writeString(virtualImage(42, 3, 2));
    expect(core.getGraphicsState()?.images).toHaveLength(1);
    expect(slices(core)).toEqual([]);
  });

  it("merges placeholder rows into one slice and blanks their cells", async () => {
    const core = await newCore();
    core.writeString(virtualImage(42, 3, 2));
    const before = core.getGraphicsState()!.generation;
    core.writeString(
      `ab\x1b[38;5;42m${placeholders(0, 3)}\x1b[39mc\r\n` +
        `ab\x1b[38;5;42m${placeholders(1, 3)}\x1b[39mc`,
    );
    const state = core.getGraphicsState()!;
    expect(state.generation).not.toBe(before);
    expect(state.placements).toEqual([
      {
        placementKey: "42:0:virtual:0:2",
        imageId: 42,
        imageVersion: state.images[0].version,
        row: 0,
        col: 2,
        offsetX: 0,
        offsetY: 0,
        sourceX: 0,
        sourceY: 0,
        sourceWidth: 0,
        sourceHeight: 0,
        columns: 3,
        rows: 2,
        z: -1,
        grid: { col: 0, row: 0, columns: 3, rows: 2 },
      },
    ]);
    expect(core.getCell(0, 1).char).toBe("b".charCodeAt(0));
    for (const col of [2, 3, 4]) {
      expect(core.getCell(1, col).char).toBe(32);
      expect(core.getCell(1, col).chars).toBeUndefined();
    }
    expect(core.getCell(1, 5).char).toBe("c".charCodeAt(0));
  });

  it("keeps the generation while placeholder cells stay in place", async () => {
    const core = await newCore();
    core.writeString(
      `${virtualImage(42, 3, 1)}\x1b[38;5;42m${placeholders(0, 3)}\x1b[39m`,
    );
    const before = core.getGraphicsState()!.generation;
    core.writeString("text");
    expect(core.getGraphicsState()!.generation).toBe(before);
  });

  it("infers missing diacritics from the cell to the left", async () => {
    const core = await newCore();
    core.writeString(
      `${virtualImage(42, 3, 2)}\x1b[38;5;42m\u{10eeee}${DIACRITICS[1]}\u{10eeee}\u{10eeee}`,
    );
    expect(slices(core)).toMatchObject([
      { columns: 3, rows: 1, grid: { col: 0, row: 1 } },
    ]);
  });

  it("reads 24-bit and 32-bit image IDs", async () => {
    const core = await newCore();
    const low = 0x010203;
    const high = low + 2 * 2 ** 24;
    core.writeString(virtualImage(low, 1, 1) + virtualImage(high, 1, 1));
    core.writeString(
      `\x1b[38;2;1;2;3m\u{10eeee}${DIACRITICS[0]}${DIACRITICS[0]}` +
        ` \u{10eeee}${DIACRITICS[0]}${DIACRITICS[0]}${DIACRITICS[2]}`,
    );
    expect(slices(core).map(({ imageId, col }) => [imageId, col])).toEqual([
      [low, 0],
      [high, 2],
    ]);
  });

  it("selects a placement ID from the underline color", async () => {
    const core = await newCore();
    core.writeString(
      "\x1b_Ga=t,q=2,f=24,s=1,v=1,i=42;/wAg\x1b\\" +
        "\x1b_Ga=p,U=1,q=2,i=42,p=5,c=2,r=1\x1b\\" +
        "\x1b_Ga=p,U=1,q=2,i=42,p=6,c=4,r=3\x1b\\" +
        `\x1b[38;5;42;58;5;5m${placeholders(0, 1)}` +
        `\x1b[58;5;6m${placeholders(0, 1)}` +
        // No such placement.
        `\x1b[58;5;7m${placeholders(0, 1)}`,
    );
    expect(slices(core)).toMatchObject([
      { col: 0, grid: { columns: 2, rows: 1 } },
      { col: 1, grid: { columns: 4, rows: 3 } },
    ]);
  });

  it("splits a slice where text overwrites it", async () => {
    const core = await newCore();
    core.writeString(
      `${virtualImage(42, 4, 1)}\x1b[38;5;42m${placeholders(0, 4)}\x1b[39m\x1b[1;2HX`,
    );
    expect(slices(core)).toMatchObject([
      { col: 0, columns: 1, grid: { col: 0 } },
      { col: 2, columns: 2, grid: { col: 2 } },
    ]);
    core.writeString("\x1b[2J");
    expect(slices(core)).toEqual([]);
  });

  it("keeps separate copies of an image apart", async () => {
    const core = await newCore();
    const row = (y: number) => `${placeholders(y, 2)} ${placeholders(y, 2)}`;
    core.writeString(
      `${virtualImage(42, 2, 2)}\x1b[38;5;42m${row(0)}\r\n${row(1)}\r\n${row(0)}\r\n${row(1)}`,
    );
    expect(slices(core).map(({ row, col, rows }) => [row, col, rows])).toEqual([
      [0, 0, 2],
      [0, 3, 2],
      [2, 0, 2],
      [2, 3, 2],
    ]);
  });

  it("follows cells through scrollback, the line limit, and resize", async () => {
    const core = await newCore({ scrollbackLines: 3 });
    core.writeString(
      `${virtualImage(42, 2, 2)}top\r\n\x1b[38;5;42m${placeholders(0, 2)}\r\n${placeholders(1, 2)}\x1b[39m`,
    );
    expect(slices(core)).toMatchObject([{ row: 1, rows: 2 }]);
    core.writeString("\r\n".repeat(4));
    expect(core.getScrollbackCount()).toBe(3);
    expect(slices(core)).toMatchObject([{ row: 1, rows: 2 }]);
    expect(core.getScrollbackCell(1, 0).char).toBe(32);
    expect(core.getScrollbackCell(1, 0).chars).toBeUndefined();
    // One more row than the limit cuts the top of the image off.
    core.writeString("\r\n\r\n");
    expect(slices(core)).toMatchObject([{ row: 0, rows: 1, grid: { row: 1 } }]);
    core.resize(30, 4);
    expect(slices(core)).toMatchObject([{ rows: 1, grid: { row: 1 } }]);
    core.writeString("\r\n");
    expect(slices(core)).toEqual([]);
  });

  it("isolates screens and drops slices with their image", async () => {
    const core = await newCore();
    core.writeString(
      `${virtualImage(42, 2, 1)}\x1b[38;5;42m${placeholders(0, 2)}`,
    );
    core.writeString("\x1b[?1049h");
    expect(slices(core)).toEqual([]);
    core.writeString("\x1b[?1049l");
    expect(slices(core)).toHaveLength(1);
    core.writeString("\x1b_Ga=d,d=I,i=42\x1b\\");
    expect(slices(core)).toEqual([]);
  });

  it("limits slices to the screen height", async () => {
    const core = await newCore();
    core.writeString(
      `${virtualImage(42, 1, 6)}\x1b[38;5;42m` +
        Array.from({ length: 6 }, (_, y) => placeholders(y, 1)).join("\r\n"),
    );
    expect(slices(core)).toMatchObject([
      { row: 0, rows: 4, grid: { row: 0 } },
      { row: 4, rows: 2, grid: { row: 4 } },
    ]);
  });

  it("bounds the slice list and keeps the newest rows", async () => {
    const core = await GhosttyCore.load({ wasmPath: WASM_URL });
    core.init(80, 24);
    core.writeString(virtualImage(42, 1, 1) + "\x1b[38;5;42m");
    // Repeating column 0 stops cells from joining, so each is a slice.
    core.writeString(
      `${`\u{10eeee}${DIACRITICS[0]}${DIACRITICS[0]}`.repeat(80)}\r\n`.repeat(
        200,
      ),
    );
    const state = core.getGraphicsState()!;
    expect(state.placements.length).toBeGreaterThan(2048);
    expect(state.placements.length).toBeLessThanOrEqual(4096);
    expect(state.placements.at(-1)).toMatchObject({ row: 199, col: 79 });
  });

  it("keeps only the background of placeholder cells", async () => {
    const core = await newCore();
    core.writeString(
      `\x1b[1;4;7;9;38;5;42;48;2;1;2;3;58;5;5m${placeholders(0, 1)}\r\n\n\n\n\n`,
    );
    const history = core.getScrollbackCell(core.getScrollbackCount() - 1, 0);
    core.writeString(`\x1b[H${placeholders(0, 1)}`);
    for (const cell of [history, core.getCell(0, 0)]) {
      expect(cell).toMatchObject({ char: 32, flags: 0, bgRgb: 0x010203 });
      expect(cell.underlineStyle).toBe("none");
      expect(cell.fgRgb).toBeUndefined();
      expect(cell.underlineRgb).toBeUndefined();
    }
  });

  it("ignores cells outside the grid and grids no screen can hold", async () => {
    const core = await newCore();
    core.writeString(
      virtualImage(42, 2, 1) +
        virtualImage(43, 2 ** 32 - 1, 2 ** 32 - 1) +
        `\x1b[38;5;42m${placeholders(0, 1, 2)} ${placeholders(1, 1)} ${placeholders(0, 1)}` +
        `\x1b[38;5;43m${placeholders(0, 1)}`,
    );
    expect(slices(core)).toMatchObject([{ imageId: 42, col: 4 }]);
  });

  it("ends a run at the last column of the grid", async () => {
    const core = await newCore();
    core.writeString(
      `${virtualImage(42, 3, 1)}\x1b[38;5;42m${placeholders(0, 5, 1)}`,
    );
    expect(slices(core)).toMatchObject([
      { col: 0, columns: 2, grid: { col: 1 } },
    ]);
  });

  it("searches only the requested rows", async () => {
    const core = await newCore();
    core.writeString(
      `${virtualImage(42, 1, 1)}\x1b[38;5;42m` +
        `${placeholders(0, 1)}\r\n`.repeat(10),
    );
    const rows = (range?: { start: number; end: number }) =>
      core.getGraphicsState(range)!.placements.map(({ row }) => row);
    expect(rows({ start: 3, end: 5 })).toEqual([3, 4]);
    expect(rows({ start: 8, end: 100 })).toEqual([8, 9]);
    expect(rows({ start: 5, end: 5 })).toEqual([]);
    expect(rows({ start: 2 ** 32, end: 2 ** 40 })).toEqual([]);
    expect(rows({ start: NaN, end: 1 })).toEqual([0]);
    expect(rows()).toHaveLength(10);
  });

  it("keeps the generation and keys while history is pruned above", async () => {
    const core = await newCore({ scrollbackLines: 6 });
    core.writeString("line\r\n".repeat(9));
    core.writeString(
      `${virtualImage(42, 2, 1)}\x1b[38;5;42m${placeholders(0, 2)}\x1b[39m\r\n`,
    );
    const before = core.getGraphicsState()!;
    core.writeString("line\r\n");
    const after = core.getGraphicsState()!;
    expect(after.placements[0].row).toBe(before.placements[0].row - 1);
    expect(after.placements[0].placementKey).toBe(
      before.placements[0].placementKey,
    );
    expect(after.generation).toBe(before.generation);
  });

  it("reads resources without searching or changing the graphics state", async () => {
    const core = await newCore();
    core.writeString(
      `${virtualImage(42, 2, 1)}\x1b[38;5;42m${placeholders(0, 2)}`,
    );
    const before = core.getGraphicsState()!;
    const { exports } = (
      core as unknown as {
        wasm: { exports: { graphics_generation(ptr: number): number } };
        termPtr: number;
      }
    ).wasm;
    const { termPtr } = core as unknown as { termPtr: number };
    core.writeString("\x1b[2J");
    expect(core.getResourceState().graphics).toMatchObject({
      imageCount: 1,
      placementCount: 0,
    });
    const { version } = before.images[0];
    expect(core.getGraphicsImage(42, version)).not.toBeNull();
    expect(exports.graphics_generation(termPtr)).toBe(before.generation);
    expect(core.getGraphicsState()!.generation).not.toBe(before.generation);
  });
});
