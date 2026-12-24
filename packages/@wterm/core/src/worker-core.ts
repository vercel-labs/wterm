import type {
  CellData,
  CursorState,
  MouseEncoding,
  TerminalCore,
  TerminalResourceState,
  TerminalThemeColors,
  ThemeColorsOptions,
  UnhandledSequence,
} from "./terminal-core.js";
import {
  CELL_WORDS,
  CLUSTER_BIT,
  NO_RGB,
  type CoreModes,
  type CoreUpdate,
  type FromWorker,
  type ToWorker,
} from "./worker-protocol.js";

const MAX_COLS = 1024;
const MAX_ROWS = 512;
const BLANK: CellData = { char: 32, fg: 256, bg: 256, flags: 0, width: 1 };

interface Line {
  cells: Uint32Array;
  clusters: Map<number, string> | null;
}

type Link = { linkUri: string; linkId?: string; linkKey: string };

export interface WorkerCoreOptions {
  /** URL of the built-in core's WASM; the embedded binary is used when omitted. */
  wasmUrl?: string;
  /** A worker running `@wterm/core`'s core worker, for bundlers that need it built explicitly. */
  worker?: Worker;
}

/**
 * The built-in core running in a Web Worker. Parsing leaves the main thread,
 * so many busy terminals can use more than one CPU core. Reads come from a
 * mirror the worker refreshes after each batch of writes; effects of a write
 * (cells, replies, titles, bells) arrive asynchronously through the update
 * listener instead of before `writeString` returns.
 */
export class WorkerCore implements TerminalCore {
  private worker: Worker;
  private cols = 0;
  private rows = 0;
  private grid = new Uint32Array(0);
  private rowClusters: Array<Map<number, string> | null> = [];
  private dirty = new Uint8Array(0);
  private cursor: CursorState = { row: 0, col: 0, visible: true };
  private modes: CoreModes = {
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
    modifyOtherKeys: 0,
  };
  private title: string | null = null;
  private bells = 0;
  private responses: string[] = [];
  private responseHead = 0;
  private resources: TerminalResourceState = {};
  private sbLines: Line[] = [];
  private sbHead = 0;
  private sbCount = 0;
  private scrollbackDiscarded = 0;
  private links = new Map<number, Link>();
  private listener: (() => void) | null = null;

  static async load(options: WorkerCoreOptions = {}): Promise<WorkerCore> {
    const worker =
      options.worker ??
      new Worker(new URL("./core-worker.js", import.meta.url), {
        type: "module",
      });
    const core = new WorkerCore(worker);
    await new Promise<void>((resolve, reject) => {
      const onMessage = (event: MessageEvent<FromWorker>) => {
        if (event.data.t === "ready") resolve();
        else if (event.data.t === "error")
          reject(new Error(event.data.message));
        else return;
        worker.removeEventListener("message", onMessage);
      };
      worker.addEventListener("message", onMessage);
      // A worker that fails to load or throws before replying never posts.
      worker.addEventListener(
        "error",
        (event) => reject(new Error(event.message || "worker failed to start")),
        { once: true },
      );
      core.post({ t: "load", wasmUrl: options.wasmUrl });
    });
    worker.addEventListener("message", (event: MessageEvent<FromWorker>) => {
      if (event.data.t === "update") core.apply(event.data);
    });
    return core;
  }

  private constructor(worker: Worker) {
    this.worker = worker;
  }

  private post(message: ToWorker, transfer: Transferable[] = []): void {
    this.worker.postMessage(message, transfer);
  }

  /** Stops the worker; the core cannot be used afterwards. */
  dispose(): void {
    this.listener = null;
    this.worker.terminate();
  }

  setUpdateListener(listener: (() => void) | null): void {
    this.listener = listener;
  }

  private resizeMirror(cols: number, rows: number): void {
    if (cols === this.cols && rows === this.rows) return;
    this.cols = cols;
    this.rows = rows;
    this.grid = new Uint32Array(cols * rows * CELL_WORDS);
    this.rowClusters = new Array(rows).fill(null);
    this.dirty = new Uint8Array(rows).fill(1);
  }

  private pushScrollbackLine(line: Line): void {
    if (this.sbCount === this.sbLines.length) {
      const next: Line[] = new Array(Math.max(16, this.sbLines.length * 2));
      for (let i = 0; i < this.sbCount; i++)
        next[i] = this.sbLines[(this.sbHead + i) % this.sbLines.length];
      this.sbLines = next;
      this.sbHead = 0;
    }
    this.sbLines[(this.sbHead + this.sbCount) % this.sbLines.length] = line;
    this.sbCount++;
  }

  private trimScrollback(count: number): void {
    if (this.sbCount <= count) return;
    let drop = this.sbCount - count;
    while (drop-- > 0) {
      this.sbLines[this.sbHead] = undefined as unknown as Line;
      this.sbHead = (this.sbHead + 1) % this.sbLines.length;
    }
    this.sbCount = count;
  }

  private scrollbackLine(offset: number): Line | undefined {
    const index = this.sbCount - 1 - offset;
    if (index < 0 || index >= this.sbCount) return undefined;
    return this.sbLines[(this.sbHead + index) % this.sbLines.length];
  }

  private apply(update: CoreUpdate): void {
    this.resizeMirror(update.cols, update.rows);
    for (const [index, uri, id] of update.links)
      this.links.set(index, {
        linkUri: uri,
        linkId: id,
        linkKey: id ? `e\0${id}\0${uri}` : `b\0${index}`,
      });
    const rowWords = update.cols * CELL_WORDS;
    const clusterTable = update.clusters;
    for (let i = 0; i < update.dirtyRows.length; i++) {
      const row = update.dirtyRows[i];
      const src = update.cells.subarray(i * rowWords, (i + 1) * rowWords);
      this.grid.set(src, row * rowWords);
      let clusters: Map<number, string> | null = null;
      if (clusterTable.length) {
        for (let col = 0; col < update.cols; col++) {
          const char = src[col * CELL_WORDS];
          if (char & CLUSTER_BIT)
            (clusters ??= new Map()).set(
              col,
              clusterTable[char & ~CLUSTER_BIT],
            );
        }
      }
      this.rowClusters[row] = clusters;
      this.dirty[row] = 1;
    }

    const sb = update.scrollback;
    if (sb.reset) {
      this.sbLines = [];
      this.sbHead = 0;
      this.sbCount = 0;
    }
    let o = 0;
    const streamLines = sb.lineLengths.length <= 32;
    for (const len of sb.lineLengths) {
      const cells = streamLines
        ? sb.cells.subarray(o, o + len * CELL_WORDS)
        : sb.cells.slice(o, o + len * CELL_WORDS);
      let clusters: Map<number, string> | null = null;
      if (clusterTable.length) {
        for (let col = 0; col < len; col++) {
          const char = cells[col * CELL_WORDS];
          if (char & CLUSTER_BIT)
            (clusters ??= new Map()).set(
              col,
              clusterTable[char & ~CLUSTER_BIT],
            );
        }
      }
      this.pushScrollbackLine({ cells, clusters });
      o += len * CELL_WORDS;
    }
    this.trimScrollback(sb.count);
    this.scrollbackDiscarded = sb.discarded;

    this.cursor = update.cursor;
    this.modes = update.modes;
    if (update.title !== null) this.title = update.title;
    this.bells += update.bells;
    this.responses.push(...update.responses);
    this.resources = update.resources;
    this.listener?.();
  }

  private unpack(
    cells: Uint32Array,
    o: number,
    cluster: string | undefined,
  ): CellData {
    const char = cells[o];
    const w1 = cells[o + 1];
    const w2 = cells[o + 2];
    const cell: CellData = {
      char: char & CLUSTER_BIT ? (cluster?.codePointAt(0) ?? 32) : char,
      fg: w1 & 0xffff,
      bg: w1 >>> 16,
      flags: w2 & 0xff,
      width: (w2 >>> 8) & 0xff,
    };
    if (cluster !== undefined) cell.chars = cluster;
    if (cells[o + 3] !== NO_RGB) cell.fgRgb = cells[o + 3];
    if (cells[o + 4] !== NO_RGB) cell.bgRgb = cells[o + 4];
    const linkIndex = w2 >>> 16;
    if (linkIndex !== 0) {
      const link = this.links.get(linkIndex);
      if (link) Object.assign(cell, link);
    }
    return cell;
  }

  // -- TerminalCore --

  init(cols: number, rows: number): void {
    this.links.clear();
    this.sbLines = [];
    this.sbHead = 0;
    this.sbCount = 0;
    this.title = null;
    this.responses = [];
    this.responseHead = 0;
    this.bells = 0;
    this.resizeMirror(clamp(cols, MAX_COLS), clamp(rows, MAX_ROWS));
    this.post({ t: "init", cols, rows });
  }

  resize(cols: number, rows: number): void {
    this.resizeMirror(clamp(cols, MAX_COLS), clamp(rows, MAX_ROWS));
    this.post({ t: "resize", cols, rows });
  }

  /** Lines of history to keep; extra lines are dropped from the oldest end. */
  setScrollbackLines(lines: number): void {
    if (!Number.isInteger(lines) || lines < 0 || lines > 0xffffffff)
      throw new RangeError(`Invalid scrollback line count: ${lines}`);
    this.post({ t: "scrollbackLines", lines });
  }

  /** Host theme defaults for color queries, applied in order with writes. */
  setThemeColors(
    colors: TerminalThemeColors,
    options?: ThemeColorsOptions,
  ): void {
    this.post({
      t: "theme",
      colors: { ...colors, palette: [...colors.palette] },
      ...(options?.quiet ? { options: { quiet: true } } : {}),
    });
  }

  writeString(str: string): void {
    this.post({ t: "write", data: str });
  }

  writeRaw(data: Uint8Array): void {
    // Copy so the caller may reuse its buffer; the copy moves without cloning.
    const copy = data.slice();
    this.post({ t: "write", data: copy }, [copy.buffer]);
  }

  getCell(row: number, col: number): CellData {
    if (row >= this.rows || col >= this.cols) return BLANK;
    const key = row * this.cols + col;
    return this.unpack(
      this.grid,
      key * CELL_WORDS,
      this.rowClusters[row]?.get(col),
    );
  }

  isDirtyRow(row: number): boolean {
    return this.dirty[row] === 1;
  }

  clearDirty(): void {
    this.dirty.fill(0);
  }

  getCols(): number {
    return this.cols;
  }

  getRows(): number {
    return this.rows;
  }

  getCursor(): CursorState {
    return this.cursor;
  }

  cursorKeysApp(): boolean {
    return this.modes.cursorKeysApp;
  }

  bracketedPaste(): boolean {
    return this.modes.bracketedPaste;
  }

  usingAltScreen(): boolean {
    return this.modes.usingAltScreen;
  }

  mouseTracking(): 0 | 1000 | 1002 | 1003 {
    return this.modes.mouseTracking;
  }

  mouseSgr(): boolean {
    return this.modes.mouseSgr;
  }

  mouseEncoding(): MouseEncoding | null {
    return this.modes.mouseEncoding;
  }

  focusEvents(): boolean {
    return this.modes.focusEvents;
  }

  synchronizedOutput(): boolean {
    return this.modes.synchronizedOutput;
  }

  synchronizedOutputGeneration(): number {
    return this.modes.synchronizedOutputGeneration;
  }

  kittyKeyboardFlags(): number {
    return this.modes.kittyKeyboardFlags;
  }

  modifyOtherKeys(): 0 | 2 {
    return this.modes.modifyOtherKeys ?? 0;
  }

  getTitle(): string | null {
    const title = this.title;
    this.title = null;
    return title;
  }

  getBellCount(): number {
    const bells = this.bells;
    this.bells = 0;
    return bells;
  }

  getResponse(): string | null {
    if (this.responseHead >= this.responses.length) return null;
    const response = this.responses[this.responseHead++];
    if (this.responseHead >= this.responses.length) {
      this.responses = [];
      this.responseHead = 0;
    }
    return response;
  }

  getResourceState(): TerminalResourceState {
    return this.resources;
  }

  getScrollbackCount(): number {
    return this.sbCount;
  }

  getScrollbackDiscardedCount(): number {
    return this.scrollbackDiscarded;
  }

  getScrollbackCell(offset: number, col: number): CellData {
    const line = this.scrollbackLine(offset);
    if (!line || col * CELL_WORDS >= line.cells.length) return BLANK;
    return this.unpack(line.cells, col * CELL_WORDS, line.clusters?.get(col));
  }

  getScrollbackLineLen(offset: number): number {
    const line = this.scrollbackLine(offset);
    return line ? line.cells.length / CELL_WORDS : 0;
  }

  /** Unsupported off the main thread; debug tooling sees no entries. */
  getUnhandledSequences(): UnhandledSequence[] {
    return [];
  }
}

function clamp(value: number, max: number): number {
  return Math.max(1, Math.min(max, Math.floor(value) || 1));
}
