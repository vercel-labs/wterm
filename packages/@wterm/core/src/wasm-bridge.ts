import type {
  TerminalThemeColors,
  ThemeColorsOptions,
  CellData,
  CursorState,
  MouseEncoding,
  TerminalResourceState,
  UnhandledSequence,
  TerminalCore,
} from "./terminal-core.js";
import { loadWasmModule } from "./wasm-loading.js";

/** Set in a cell char when the low bits index the core's grapheme cluster table. */
const CLUSTER_BIT = 0x80000000;
const DEFAULT_COLOR = 256;
const BLANK = { char: 32, fg: 256, bg: 256, width: 1, flags: 0 };
let rowScratch = new Uint16Array(0);
const ROW = { cols: 1, rows: 2, stride: 3, mask: 4, top: 5 } as const;
const PTR = { cells: 6, dirty: 7, ids: 8 } as const;
const COL = { colors: 9, count: 10, write: 11 } as const;
const CUR = { row: 12, col: 13, flags: 14 } as const;

interface WasmExports {
  memory: WebAssembly.Memory;
  init(cols: number, rows: number): void;
  resizeTerminal(cols: number, rows: number): void;
  getWriteBuffer(): number;
  writeBytes(len: number): void;
  getDescriptorPtr?(): number;
  getGridPtr(): number;
  getDirtyPtr(): number;
  getRowId?(row: number): number;
  clearDirty(): void;
  getCursorRow(): number;
  getCursorCol(): number;
  getCursorVisible(): number;
  getCursorShape?(): number;
  getCursorBlinking?(): number;
  getCols(): number;
  getRows(): number;
  getCursorKeysApp(): number;
  getBracketedPaste(): number;
  getUsingAltScreen(): number;
  getMouseTracking(): number;
  getMouseSgr(): number;
  getMouseEncoding?(): number;
  getFocusEvents(): number;
  getSynchronizedOutput(): number;
  getSynchronizedOutputGeneration(): number;
  getKittyKeyboardFlags?(): number;
  getModifyOtherKeys?(): number;
  getTitlePtr(): number;
  getTitleLen(): number;
  getTitleChanged(): number;
  getBellCount?(): number;
  getLinkUriPtr(index: number): number;
  getLinkUriLen(index: number): number;
  getLinkIdPtr(index: number): number;
  getLinkIdLen(index: number): number;
  getClusterPtr?(index: number): number;
  getClusterLen?(index: number): number;
  getColorRgb?(index: number): number;
  getHyperlinkCapacity?(): number;
  getHyperlinkCount?(): number;
  getHyperlinkRejectedCount?(): number;
  getScrollbackCount(): number;
  getScrollbackDiscardedCount(): number;
  getScrollbackLine(offset: number): number;
  getScrollbackLineLen(offset: number): number;
  setThemeColors?(foreground: number, background: number, quiet: number): void;
  getScrollbackClearCount?(): number;
  setScrollbackLines?(lines: number): number;
  getResponsePtr(): number;
  getResponseLen(): number;
  clearResponse(): void;
  getCellSize(): number;
  getGridStride(): number;
  getDebugLogPtr(): number;
  getDebugLogCount(): number;
  getDebugLogEntrySize(): number;
  getDebugLogMax(): number;
}

export class WasmBridge implements TerminalCore {
  private exports: WasmExports;
  private memory: WebAssembly.Memory;
  private gridPtr = 0;
  private dirtyPtr = 0;
  private writeBufferPtr = 0;
  private cellSize = 12;
  private gridStride = 0;
  private encoder = new TextEncoder();
  private decoder = new TextDecoder();
  private descActive = false;
  private descPtr = 0;
  private nativeGetRowId: ((row: number) => number) | undefined;
  private rows = 0;
  private cols = 0;
  private _u32!: Uint32Array;
  private _u8!: Uint8Array;
  private _viewBuffer: ArrayBuffer | null = null;
  private _writeView: Uint8Array | null = null;
  private clusterCache = new Map<number, string>();
  private linkCache = new Map<
    number,
    { linkUri: string; linkId?: string; linkKey: string }
  >();

  private clearedRowIds = new Uint32Array(0);
  private _sbOffset = -1;
  private _sbPtr = 0;
  private _sbLen = 0;
  private _memBuf: ArrayBuffer | null = null;
  private _invalidateScrollback(): void {
    this._sbOffset = -1;
    this._sbPtr = 0;
    this._sbLen = 0;
    this._memBuf = null;
  }
  private _sbLine(offset: number): number {
    this._ensureViews();
    const buf = this.exports.memory.buffer;
    if (this._memBuf !== buf || this._sbOffset !== offset) {
      this._memBuf = buf;
      this._sbOffset = offset;
      this._sbLen = this.exports.getScrollbackLineLen(offset);
      this._sbPtr =
        this._sbLen > 0 ? this.exports.getScrollbackLine(offset) >>> 2 : 0;
    }
    return this._sbLen;
  }

  private _ensureViews(): void {
    if (this._viewBuffer !== this.memory.buffer) {
      this._viewBuffer = this.memory.buffer;
      this._u32 = new Uint32Array(this.memory.buffer);
      this._u8 = new Uint8Array(this.memory.buffer);
      this._writeView = null;
    }
  }
  private get u32(): Uint32Array {
    this._ensureViews();
    return this._u32;
  }
  private get u8(): Uint8Array {
    this._ensureViews();
    return this._u8;
  }
  private _desc(): number {
    return this.descActive ? this.descPtr >>> 2 : 0;
  }
  private _writePtr(): number {
    const d = this._desc();
    return d ? this.u32[d + COL.write] >>> 0 : this.writeBufferPtr;
  }
  private _writeViewFor(ptr: number): Uint8Array {
    const u8 = this.u8;
    if (this._writeView?.byteOffset !== ptr)
      this._writeView = u8.subarray(ptr, ptr + 8192);
    return this._writeView!;
  }

  constructor(instance: WebAssembly.Instance) {
    this.exports = instance.exports as unknown as WasmExports;
    this.memory = this.exports.memory;
    this.nativeGetRowId = this.exports.getRowId;
  }

  static async load(url?: string): Promise<WasmBridge> {
    const module = await loadWasmModule(url);
    const instance = await WebAssembly.instantiate(module);
    return new WasmBridge(instance);
  }

  init(cols: number, rows: number): void {
    this.exports.init(cols, rows);
    this._invalidateScrollback();
    this.linkCache.clear();
    this.clusterCache.clear();
    this.clearedRowIds = new Uint32Array(0);
    this._updatePointers();
  }

  private _updatePointers(): void {
    const getDescriptorPtr = this.exports.getDescriptorPtr;
    this.descPtr =
      typeof getDescriptorPtr === "function" ? getDescriptorPtr() >>> 0 : 0;
    this.descActive = this.descPtr !== 0;
    if (this.descActive) {
      const u32 = this.u32;
      const d = this.descPtr >>> 2;
      this.cols = u32[d + ROW.cols] >>> 0;
      this.rows = u32[d + ROW.rows] >>> 0;
      return;
    }
    this.gridPtr = this.exports.getGridPtr();
    this.dirtyPtr = this.exports.getDirtyPtr();
    this.writeBufferPtr = this.exports.getWriteBuffer();
    this.cellSize = this.exports.getCellSize();
    this.gridStride = this.exports.getGridStride();
    this.cols = this.exports.getCols();
    this.rows = this.exports.getRows();
  }

  writeString(str: string, afterChunk?: () => void): void {
    // Encode straight into the input buffer: no intermediate byte array.
    let index = 0;
    while (index < str.length) {
      // A window of 8192 units never fits a trailing lone surrogate (at least
      // 8191 bytes plus 3), so encodeInto stops before splitting a pair.
      const buf = this._writeViewFor(this._writePtr());
      const { read, written } = this.encoder.encodeInto(
        str.substring(index, index + 8192),
        buf,
      );
      this.exports.writeBytes(written);
      this._invalidateScrollback();
      // Escape sequences can swap the active screen and its backing storage.
      if (this._desc() === 0) this._updatePointers();
      index += read;
      afterChunk?.();
    }
  }

  writeRaw(data: Uint8Array, afterChunk?: () => void): void {
    let offset = 0;
    while (offset < data.length) {
      const chunk = Math.min(data.length - offset, 8192);
      const buf = this._writeViewFor(this._writePtr());
      buf.set(data.subarray(offset, offset + chunk));
      this.exports.writeBytes(chunk);
      this._invalidateScrollback();
      // Escape sequences can swap the active screen and its backing storage.
      if (this._desc() === 0) this._updatePointers();
      offset += chunk;
      afterChunk?.();
    }
  }

  getCell(row: number, col: number): CellData {
    if (row < 0 || col < 0 || row >= this.rows || col >= this.cols)
      return BLANK;
    const d = this._desc();
    const u32 = this.u32;
    const base = this._cellBase(row, col, d, u32);
    return this._cellFromWords(base, d, u32);
  }

  /** Reads one row range directly from cell memory; null means unsupported or out of range. */
  readRowText(
    history: boolean,
    index: number,
    startCol: number,
    endCol: number,
    trimTrailing: boolean,
  ): string | null {
    const d = this._desc();
    if (!d || !Number.isInteger(index) || index < 0 || index > 0xffffffff)
      return null;
    const u32 = this.u32;
    let rowBase: number;
    let lineLen: number;
    if (history) {
      lineLen = this._sbLine(index);
      if (lineLen === 0 && index >= this.exports.getScrollbackCount())
        return null;
      rowBase = this._sbPtr;
    } else {
      if (index >= u32[d + ROW.rows] >>> 0) return null;
      lineLen = u32[d + ROW.cols] >>> 0;
      const phys = (u32[d + ROW.top] + index) & u32[d + ROW.mask];
      rowBase = (u32[d + PTR.cells] >>> 2) + phys * u32[d + ROW.stride] * 3;
    }
    const start = Math.max(0, Math.min(lineLen, Math.trunc(startCol) || 0));
    let end = Math.max(0, Math.min(lineLen, Math.trunc(endCol) || 0));
    if (trimTrailing) {
      while (end > start) {
        const base = rowBase + (end - 1) * 3;
        const word = u32[base] >>> 0;
        const width = (u32[base + 2] >>> 8) & 0xff;
        if ((word === 0 || word === 32) && width !== 0) end--;
        else break;
      }
    }
    if (end <= start) return "";
    const len = end - start;
    if (rowScratch.length < len)
      rowScratch = new Uint16Array(Math.max(len, 256));
    let fast = true;
    for (let col = start; col < end; col++) {
      const base = rowBase + col * 3;
      const word = u32[base] >>> 0;
      const width = (u32[base + 2] >>> 8) & 0xff;
      if (word > 0xffff || width === 0) {
        fast = false;
        break;
      }
      rowScratch[col - start] = word || 32;
    }
    if (fast) {
      let out = "";
      for (let i = 0; i < len; i += 8192)
        out += String.fromCharCode.apply(
          null,
          rowScratch.subarray(
            i,
            Math.min(len, i + 8192),
          ) as unknown as number[],
        );
      return out;
    }
    let out = "";
    for (let col = start; col < end; col++) {
      const base = rowBase + col * 3;
      if (((u32[base + 2] >>> 8) & 0xff) === 0) continue;
      const word = u32[base] >>> 0;
      if (word >= CLUSTER_BIT) {
        const chars = this._decodeCluster(word - CLUSTER_BIT);
        const cp = chars.codePointAt(0) ?? 32;
        out +=
          chars.length > String.fromCodePoint(cp).length
            ? chars
            : String.fromCodePoint(cp);
      } else out += String.fromCodePoint(word || 32);
    }
    return out;
  }

  private _cellBase(
    row: number,
    col: number,
    d: number,
    u32: Uint32Array,
  ): number {
    if (!d) return (this.gridPtr >>> 2) + (row * this.gridStride + col) * 3;
    const phys = (u32[d + ROW.top] + row) & u32[d + ROW.mask];
    return (u32[d + PTR.cells] >>> 2) + (phys * u32[d + ROW.stride] + col) * 3;
  }
  private _cellFromWords(base: number, d: number, u32: Uint32Array): CellData {
    const result: CellData = {
      char: u32[base] >>> 0,
      fg: u32[base + 1] & 0xffff,
      bg: u32[base + 1] >>> 16,
      flags: u32[base + 2] & 0xff,
      width: (u32[base + 2] >>> 8) & 0xff,
    };
    this._resolveCluster(result);
    this._resolveRgb(result, d, u32);
    Object.assign(result, this._readLink(u32[base + 2] >>> 16));
    return result;
  }

  /** Theme defaults reported to OSC 10 and OSC 11 queries. */
  setThemeColors(
    colors: TerminalThemeColors,
    options?: ThemeColorsOptions,
  ): void {
    this.exports.setThemeColors?.(
      colors.foreground,
      colors.background,
      options?.quiet ? 1 : 0,
    );
  }

  /** Lines of history to keep; extra lines are dropped from the oldest end. */
  setScrollbackLines(lines: number): void {
    assertScrollbackLines(lines);
    const set = this.exports.setScrollbackLines;
    if (!set) throw new Error("This WASM build cannot change its scrollback");
    if (!set(lines)) throw new Error("Could not allocate the scrollback");
    this._invalidateScrollback();
  }

  /** Times the history was cleared, as by CSI 3 J or reinitialization. */
  getScrollbackClearCount(): number {
    return this.exports.getScrollbackClearCount?.() ?? 0;
  }

  /** Raw hyperlink table index of a grid cell; 0 when it has no link. */
  getCellLinkIndex(row: number, col: number): number {
    if (row < 0 || col < 0 || row >= this.rows || col >= this.cols) return 0;
    const d = this._desc();
    const u32 = this.u32;
    const base = this._cellBase(row, col, d, u32);
    return u32[base + 2] >>> 16;
  }

  /** Raw hyperlink table index of a scrollback cell; 0 when it has no link. */
  getScrollbackLinkIndex(offset: number, col: number): number {
    if (!Number.isInteger(offset) || offset < 0) return 0;
    const len = this._sbLine(offset);
    if (!Number.isInteger(col) || col < 0 || col >= len) return 0;
    return this.u32[this._sbPtr + col * 3 + 2] >>> 16;
  }

  isDirtyRow(row: number): boolean {
    if (this.isRowContentDirty(row)) return true;
    if (!Number.isInteger(row) || row < 0 || row >= this.rows) return false;
    const id = this.getRowId(row);
    return id === null
      ? this.exports.getRowId !== undefined
      : id !== this.clearedRowIds[row];
  }

  isRowContentDirty(row: number): boolean {
    if (!Number.isInteger(row) || row < 0 || row >= this.rows) return false;
    const d = this._desc();
    if (!d) return this.u8[this.dirtyPtr + row] !== 0;
    const u32 = this.u32;
    const phys = (u32[d + ROW.top] + row) & u32[d + ROW.mask];
    return this.u8[(u32[d + PTR.dirty] >>> 0) + phys] !== 0;
  }

  getRowId(row: number): number | null {
    if (!Number.isInteger(row) || row < 0 || row >= this.rows) return null;
    const native = this.exports.getRowId;
    if (native === undefined) return null;
    const d = this._desc();
    if (d && native === this.nativeGetRowId) {
      const u32 = this.u32;
      const phys = (u32[d + ROW.top] + row) & u32[d + ROW.mask];
      const id = u32[(u32[d + PTR.ids] >>> 2) + phys] >>> 0;
      return id === 0 ? null : id;
    }
    return native(row) >>> 0 || null;
  }

  clearDirty(): void {
    const d = this._desc();
    const rows = this.rows;
    if (this.clearedRowIds.length !== rows)
      this.clearedRowIds = new Uint32Array(rows);
    if (d) {
      const u32 = this.u32;
      const top = u32[d + ROW.top] >>> 0;
      const mask = u32[d + ROW.mask] >>> 0;
      const base = u32[d + PTR.ids] >>> 2;
      for (let row = 0; row < rows; row++)
        this.clearedRowIds[row] = u32[base + ((top + row) & mask)] >>> 0;
    } else if (this.exports.getRowId) {
      for (let row = 0; row < rows; row++)
        this.clearedRowIds[row] = this.exports.getRowId(row);
    }
    this.exports.clearDirty();
  }

  getCursor(): CursorState {
    const d = this._desc();
    if (d) {
      const u32 = this.u32;
      const flags = u32[d + CUR.flags] >>> 0;
      const shape = flags & 7;
      return {
        row: u32[d + CUR.row] >>> 0,
        col: u32[d + CUR.col] >>> 0,
        visible: (flags & 8) !== 0,
        shape: shape === 1 ? "underline" : shape === 2 ? "bar" : "block",
        blinking: (flags & 16) !== 0,
      };
    }
    const shape = this.exports.getCursorShape?.() ?? 0;
    return {
      row: this.exports.getCursorRow(),
      col: this.exports.getCursorCol(),
      visible: this.exports.getCursorVisible() !== 0,
      shape: shape === 1 ? "underline" : shape === 2 ? "bar" : "block",
      blinking: (this.exports.getCursorBlinking?.() ?? 0) !== 0,
    };
  }

  getCols(): number {
    return this.cols;
  }
  getRows(): number {
    return this.rows;
  }

  cursorKeysApp(): boolean {
    return this.exports.getCursorKeysApp() !== 0;
  }
  bracketedPaste(): boolean {
    return this.exports.getBracketedPaste() !== 0;
  }
  usingAltScreen(): boolean {
    return this.exports.getUsingAltScreen() !== 0;
  }
  mouseTracking(): 0 | 1000 | 1002 | 1003 {
    const mode = this.exports.getMouseTracking();
    return mode === 1000 || mode === 1002 || mode === 1003 ? mode : 0;
  }
  mouseSgr(): boolean {
    return this.exports.getMouseSgr() !== 0;
  }
  mouseEncoding(): MouseEncoding | null {
    const mode = this.exports.getMouseEncoding?.();
    switch (mode) {
      case 0:
        return "x10";
      case 1:
        return "utf8";
      case 2:
        return "sgr";
      case 3:
        return "urxvt";
      case 4:
        return "sgr-pixels";
      case undefined:
        return this.mouseSgr() ? "sgr" : "x10";
      default:
        return null;
    }
  }
  focusEvents(): boolean {
    return this.exports.getFocusEvents() !== 0;
  }
  synchronizedOutput(): boolean {
    return this.exports.getSynchronizedOutput() !== 0;
  }
  synchronizedOutputGeneration(): number {
    return this.exports.getSynchronizedOutputGeneration();
  }
  modifyOtherKeys(): 0 | 2 {
    return this.exports.getModifyOtherKeys?.() === 2 ? 2 : 0;
  }

  kittyKeyboardFlags(): number {
    return this.exports.getKittyKeyboardFlags?.() ?? 0;
  }

  getTitle(): string | null {
    if (this.exports.getTitleChanged() === 0) return null;
    const ptr = this.exports.getTitlePtr();
    const len = this.exports.getTitleLen();
    const bytes = this.u8.subarray(ptr, ptr + len);
    return this.decoder.decode(bytes);
  }

  getBellCount(): number {
    return this.exports.getBellCount?.() ?? 0;
  }

  getResponse(): string | null {
    const len = this.exports.getResponseLen();
    if (len === 0) return null;
    const ptr = this.exports.getResponsePtr();
    const bytes = this.u8.subarray(ptr, ptr + len);
    const str = this.decoder.decode(bytes);
    this.exports.clearResponse();
    return str;
  }

  getResourceState(): TerminalResourceState {
    const capacity = this.exports.getHyperlinkCapacity?.();
    const used = this.exports.getHyperlinkCount?.();
    const rejected = this.exports.getHyperlinkRejectedCount?.();
    if (
      capacity === undefined ||
      used === undefined ||
      rejected === undefined
    ) {
      return {};
    }
    return {
      hyperlinks: {
        capacity,
        used,
        rejected,
        saturated: used >= capacity,
      },
    };
  }

  getScrollbackCount(): number {
    return this.exports.getScrollbackCount();
  }

  getScrollbackDiscardedCount(): number {
    return this.exports.getScrollbackDiscardedCount();
  }

  getScrollbackCell(offset: number, col: number): CellData {
    if (!Number.isInteger(offset) || offset < 0) return BLANK;
    const len = this._sbLine(offset);
    if (!Number.isInteger(col) || col < 0 || col >= len) return BLANK;
    const d = this._desc();
    const u32 = this.u32;
    return this._cellFromWords(this._sbPtr + col * 3, d, u32);
  }

  getScrollbackLineLen(offset: number): number {
    return this.exports.getScrollbackLineLen(offset);
  }

  getUnhandledSequences(): UnhandledSequence[] {
    const count = this.exports.getDebugLogCount();
    if (count === 0) return [];
    const ptr = this.exports.getDebugLogPtr();
    const entrySize = this.exports.getDebugLogEntrySize();
    const maxEntries = this.exports.getDebugLogMax();
    const total = Math.min(count, maxEntries);
    const u8 = this.u8;
    const entries: UnhandledSequence[] = [];
    const startIdx = count >= maxEntries ? count % maxEntries : 0;
    for (let i = 0; i < total; i++) {
      const idx = (startIdx + i) % maxEntries;
      const off = ptr + idx * entrySize;
      const finalByte = u8[off];
      if (finalByte === 0) continue;
      const privateByte = u8[off + 1];
      const paramCount = u8[off + 2];
      const params: number[] = [];
      for (let p = 0; p < Math.min(paramCount, 4); p++) {
        params.push(u8[off + 4 + p * 2] | (u8[off + 5 + p * 2] << 8));
      }
      entries.push({
        final: String.fromCharCode(finalByte),
        private: privateByte ? String.fromCharCode(privateByte) : "",
        paramCount,
        params,
      });
    }
    return entries;
  }

  resize(cols: number, rows: number): void {
    this.exports.resizeTerminal(cols, rows);
    this._invalidateScrollback();
    this._updatePointers();
  }

  private _decodeCluster(index: number): string {
    let chars = this.clusterCache.get(index);
    if (chars === undefined) {
      const len = this.exports.getClusterLen?.(index) ?? 0;
      const ptr = this.exports.getClusterPtr!(index);
      chars =
        len === 0 ? "" : this.decoder.decode(this.u8.subarray(ptr, ptr + len));
      this.clusterCache.set(index, chars);
    }
    return chars;
  }

  private _resolveCluster(cell: CellData): void {
    if (cell.char < CLUSTER_BIT) return;
    const chars = this._decodeCluster(cell.char - CLUSTER_BIT);
    cell.char = chars.codePointAt(0) ?? 32;
    if (chars.length > String.fromCodePoint(cell.char).length)
      cell.chars = chars;
  }

  private _resolveRgb(cell: CellData, d: number, u32: Uint32Array): void {
    if (cell.fg > DEFAULT_COLOR) {
      const rgb = this._rgb(cell.fg, d, u32);
      if (rgb >= 0) cell.fgRgb = rgb;
    }
    if (cell.bg > DEFAULT_COLOR) {
      const rgb = this._rgb(cell.bg, d, u32);
      if (rgb >= 0) cell.bgRgb = rgb;
    }
  }

  private _rgb(index: number, d: number, u32: Uint32Array): number {
    if (!d) {
      const rgb = this.exports.getColorRgb?.(index);
      // WASM returns u32 as a signed i32; the 0xFFFFFFFF miss marker reads as -1.
      return rgb === undefined || rgb < 0 || rgb > 0xffffff ? -1 : rgb;
    }
    const slot = index - DEFAULT_COLOR - 1;
    if (slot < 0 || slot >= u32[d + COL.count]) return -1;
    const rgb = u32[(u32[d + COL.colors] >>> 2) + slot] >>> 0;
    return rgb > 0xffffff ? -1 : rgb;
  }

  private _readLink(
    index: number,
  ): { linkUri: string; linkId?: string; linkKey: string } | undefined {
    if (index === 0) return undefined;
    const cached = this.linkCache.get(index);
    if (cached) return cached;

    const uriLen = this.exports.getLinkUriLen(index);
    if (uriLen === 0) return undefined;
    const uriPtr = this.exports.getLinkUriPtr(index);
    const uri = this.decoder.decode(this.u8.subarray(uriPtr, uriPtr + uriLen));
    const idLen = this.exports.getLinkIdLen(index);
    const idPtr = idLen === 0 ? 0 : this.exports.getLinkIdPtr(index);
    const linkId =
      idLen === 0
        ? undefined
        : this.decoder.decode(this.u8.subarray(idPtr, idPtr + idLen));
    const value = {
      linkUri: uri,
      linkId,
      linkKey: linkId ? `e\0${linkId}\0${uri}` : `b\0${index}`,
    };
    this.linkCache.set(index, value);
    return value;
  }
}

/** Throws unless `lines` is a whole number of lines a core can count. */
function assertScrollbackLines(lines: number): void {
  if (!Number.isInteger(lines) || lines < 0 || lines > 0xffffffff)
    throw new RangeError(`Invalid scrollback line count: ${lines}`);
}
