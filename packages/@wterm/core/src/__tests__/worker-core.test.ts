import { describe, expect, it } from "vitest";
import { WorkerCore } from "../worker-core.js";
import {
  CELL_WORDS,
  CLUSTER_BIT,
  type CoreModes,
  type CoreUpdate,
} from "../worker-protocol.js";

/** Stands in for a Worker: records posts and lets the test dispatch events. */
class FakeWorker extends EventTarget {
  posted: unknown[] = [];
  postMessage(message: unknown): void {
    this.posted.push(message);
  }
  terminate(): void {}
}

function modes(modifyOtherKeys: 0 | 2 = 0): CoreModes {
  return {
    cursorKeysApp: false,
    bracketedPaste: false,
    usingAltScreen: false,
    mouseTracking: 0,
    mouseSgr: false,
    mouseEncoding: null,
    focusEvents: false,
    synchronizedOutput: false,
    synchronizedOutputGeneration: 0,
    kittyKeyboardFlags: 0,
    modifyOtherKeys,
  };
}

function makeUpdate(overrides: Partial<CoreUpdate> = {}): CoreUpdate {
  return {
    t: "update",
    cols: 2,
    rows: 1,
    cells: new Uint32Array(2 * CELL_WORDS),
    dirtyRows: new Uint16Array([0]),
    cursor: { row: 0, col: 0, visible: true },
    modes: modes(),
    title: null,
    bells: 0,
    responses: [],
    resources: {},
    scrollback: {
      count: 0,
      discarded: 0,
      reset: false,
      cells: new Uint32Array(0),
      lineLengths: new Uint16Array(0),
    },
    links: [],
    clusters: [],
    ...overrides,
  };
}

function packLines(lines: number[][]) {
  const cells = new Uint32Array(
    lines.reduce((total, line) => total + line.length, 0) * CELL_WORDS,
  );
  let o = 0;
  for (const line of lines)
    for (const char of line) {
      cells[o] = char;
      o += CELL_WORDS;
    }
  return { cells, lineLengths: Uint16Array.from(lines.map((l) => l.length)) };
}

async function loadCore() {
  const worker = new FakeWorker();
  const loading = WorkerCore.load({ worker: worker as unknown as Worker });
  worker.dispatchEvent(new MessageEvent("message", { data: { t: "ready" } }));
  const core = await loading;
  const send = (update: CoreUpdate) =>
    worker.dispatchEvent(new MessageEvent("message", { data: update }));
  return { core, send };
}

describe("WorkerCore", () => {
  it("rejects load when the worker fails before replying", async () => {
    const worker = new FakeWorker();
    const loading = WorkerCore.load({ worker: worker as unknown as Worker });
    const error = new Event("error") as Event & { message: string };
    error.message = "boom";
    worker.dispatchEvent(error);
    await expect(loading).rejects.toThrow("boom");
  });

  it("resolves load once the worker reports ready", async () => {
    const worker = new FakeWorker();
    const loading = WorkerCore.load({ worker: worker as unknown as Worker });
    expect(worker.posted).toEqual([{ t: "load", wasmUrl: undefined }]);
    worker.dispatchEvent(new MessageEvent("message", { data: { t: "ready" } }));
    await expect(loading).resolves.toBeInstanceOf(WorkerCore);
  });

  it("forwards a copy of the host theme colors to the worker", async () => {
    const worker = new FakeWorker();
    const loading = WorkerCore.load({ worker: worker as unknown as Worker });
    worker.dispatchEvent(new MessageEvent("message", { data: { t: "ready" } }));
    const core = await loading;
    const palette = Array.from({ length: 16 }, (_, i) => i);
    const colors = { foreground: 1, background: 2, cursor: 3, palette };
    core.setThemeColors(colors);
    palette[0] = 0xffffff;
    expect(worker.posted.at(-1)).toEqual({
      t: "theme",
      colors: {
        foreground: 1,
        background: 2,
        cursor: 3,
        palette: Array.from({ length: 16 }, (_, i) => i),
      },
    });
    core.setThemeColors(colors, { quiet: true });
    expect(worker.posted.at(-1)).toMatchObject({
      t: "theme",
      options: { quiet: true },
    });
  });

  it("forwards modifyOtherKeys from worker updates", async () => {
    const { core, send } = await loadCore();
    expect(core.modifyOtherKeys()).toBe(0);
    send(makeUpdate({ modes: modes(2) }));
    expect(core.modifyOtherKeys()).toBe(2);
    send(makeUpdate({ modes: modes(0) }));
    expect(core.modifyOtherKeys()).toBe(0);
  });

  it("keeps row clusters until overwritten and clears them with plain cells", async () => {
    const { core, send } = await loadCore();
    const clustered = packLines([[CLUSTER_BIT | 0, 66]]).cells;
    send(
      makeUpdate({
        cols: 2,
        rows: 2,
        cells: clustered,
        clusters: ["e\u0301"],
      }),
    );
    expect(core.getCell(0, 0)).toMatchObject({ char: 0x65, chars: "e\u0301" });
    const otherRow = packLines([[90]]).cells;
    send(
      makeUpdate({
        cols: 2,
        rows: 2,
        cells: otherRow,
        dirtyRows: new Uint16Array([1]),
      }),
    );
    expect(core.getCell(0, 0).chars).toBe("e\u0301");
    const plain = packLines([[67, 68]]).cells;
    send(
      makeUpdate({
        cols: 2,
        rows: 2,
        cells: plain,
        dirtyRows: new Uint16Array([0]),
      }),
    );
    expect(core.getCell(0, 0)).toMatchObject({ char: 67 });
    expect(core.getCell(0, 0).chars).toBeUndefined();
  });

  it("evicts old scrollback lines in a ring and keeps reads correct", async () => {
    const { core, send } = await loadCore();
    const initial = packLines([[CLUSTER_BIT | 0], [66]]);
    send(
      makeUpdate({
        cols: 1,
        rows: 1,
        clusters: ["e\u0301"],
        scrollback: { count: 2, discarded: 0, reset: true, ...initial },
      }),
    );
    expect(core.getScrollbackCount()).toBe(2);
    expect(core.getScrollbackCell(1, 0)).toMatchObject({
      char: 0x65,
      chars: "e\u0301",
    });
    let next = 67;
    for (let i = 0; i < 40; i++) {
      const packed = packLines([[next++]]);
      send(
        makeUpdate({
          cols: 1,
          rows: 1,
          scrollback: {
            count: 2,
            discarded: i + 1,
            reset: false,
            ...packed,
          },
        }),
      );
    }
    expect(core.getScrollbackCount()).toBe(2);
    expect(core.getScrollbackDiscardedCount()).toBe(40);
    expect(core.getScrollbackCell(0, 0).char).toBe(next - 1);
    expect(core.getScrollbackCell(1, 0).char).toBe(next - 2);
    expect(core.getScrollbackCell(1, 0).chars).toBeUndefined();
    expect(core.getScrollbackLineLen(2)).toBe(0);
  });
});
