import { describe, expect, it } from "vitest";
import { WorkerCore } from "../worker-core.js";
import { CELL_WORDS } from "../worker-protocol.js";

/** Stands in for a Worker: records posts and lets the test dispatch events. */
class FakeWorker extends EventTarget {
  posted: unknown[] = [];
  postMessage(message: unknown): void {
    this.posted.push(message);
  }
  terminate(): void {}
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

  it("hands out a copy of the pinned colors so a caller cannot change the core", async () => {
    const worker = new FakeWorker();
    const loading = WorkerCore.load({ worker: worker as unknown as Worker });
    worker.dispatchEvent(new MessageEvent("message", { data: { t: "ready" } }));
    const core = await loading;
    worker.dispatchEvent(
      new MessageEvent("message", {
        data: {
          t: "update",
          cols: 1,
          rows: 1,
          cells: new Uint32Array(CELL_WORDS),
          dirtyRows: new Uint16Array([0]),
          cursor: { row: 0, col: 0, visible: true },
          modes: {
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
          },
          title: null,
          colors: { background: 0x262626 },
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
        },
      }),
    );
    const colors = core.getColorOverrides();
    expect(colors).toEqual({ background: 0x262626 });
    colors.background = 0xffffff;
    colors.cursor = 0x111111;
    expect(core.getColorOverrides()).toEqual({ background: 0x262626 });
    expect(colors).not.toBe(core.getColorOverrides());
  });
});
