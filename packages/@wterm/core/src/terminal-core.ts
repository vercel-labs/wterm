export type UnderlineStyle =
  "none" | "single" | "double" | "curly" | "dotted" | "dashed";

export interface CellData {
  char: number;
  /** Full grapheme cluster. Present when the cell contains more than one code point. */
  chars?: string;
  fg: number;
  bg: number;
  flags: number;
  /** Display width: 1 = narrow, 2 = wide leading cell, 0 = wide continuation cell. */
  width?: number;
  /** Empty right-edge filler left when a wide glyph wraps to the following row. */
  spacerHead?: boolean;
  /** Resolved 24-bit foreground color (0xRRGGBB). Present when the core provides true color. */
  fgRgb?: number;
  /** Resolved 24-bit background color (0xRRGGBB). Present when the core provides true color. */
  bgRgb?: number;
  /** Underline variant. When omitted, flags bit 0x08 selects a single underline. */
  underlineStyle?: UnderlineStyle;
  /** Resolved underline color (0xRRGGBB). Omitted to follow the displayed foreground. */
  underlineRgb?: number;
  /** Resolved OSC 8 URI for this cell. */
  linkUri?: string;
  /** Explicit OSC 8 `id=` parameter, when provided. */
  linkId?: string;
  /** Opaque semantic identity used to group cells from the same OSC 8 link. */
  linkKey?: string;
}

export type CursorShape = "block" | "underline" | "bar";

/** Words per cell in a borrowed row: char, fg | bg << 16, flags | width << 8 | link << 16. */
export const ROW_CELL_WORDS = 3;

/**
 * Borrowed view of one grid row for cores that expose their cell storage.
 * Renderers read it instead of allocating a `CellData` per cell. The view and
 * its `words` stay valid only until the next core call, so copy anything kept.
 */
export interface TerminalRowView {
  /** Packed cells: the row starts at `offset`, each cell takes `ROW_CELL_WORDS`. */
  readonly words: Uint32Array;
  /** Word offset of the row's first cell. */
  readonly offset: number;
  /** Columns readable from `offset`. */
  readonly cols: number;
  /** Full text of a cell whose packed char carries a cluster index, else undefined. */
  cluster?(packedChar: number): string | undefined;
  /** Resolved 24-bit color for a palette index above 256, else undefined. */
  rgb?(index: number): number | undefined;
}

/** Application overrides of host theme defaults, as 24-bit RGB (0xRRGGBB). */
export interface TerminalColorOverrides {
  /** Omitted after reset or when unset, allowing the host theme to supply it. */
  foreground?: number;
  background?: number;
  cursor?: number;
}

/** Latest shell-reported OSC 133 state, not a log of command executions. */
export interface ShellIntegrationState {
  phase: "unknown" | "prompt" | "input" | "running" | "complete";
  /** Last OSC 133 D status, cleared by the next C marker or terminal reset. */
  exitCode: number | null;
}

/** Soft-wrap relationships for one physical row of the active screen. */
export interface TerminalRowMetadata {
  /** The following row continues this row without an explicit newline. */
  wrapsToNext: boolean;
  /** This row continues the preceding row, which may have been discarded. */
  continuesPrevious: boolean;
}

/** Cell coordinates, with row zero at the oldest retained row. */
export interface TerminalPosition {
  row: number;
  col: number;
}

/** A cell location that follows scrolling and reflow. Release when no longer needed. */
export interface TrackedTerminalPosition {
  /** Null after disposal, pruning, reset, or a screen switch. Does not track cell contents. */
  resolve(): TerminalPosition | null;
  dispose(): void;
}

export type MouseEncoding = "x10" | "utf8" | "sgr" | "urxvt" | "sgr-pixels";

export interface CursorState {
  row: number;
  col: number;
  visible: boolean;
  /** Application-requested shape. Omitted by older/custom cores; defaults to block. */
  shape?: CursorShape;
  /** Application-requested blinking. Omitted by older/custom cores; defaults to false. */
  blinking?: boolean;
}

export interface UnhandledSequence {
  final: string;
  private: string;
  paramCount: number;
  params: number[];
}

export interface HyperlinkResourceState {
  capacity: number;
  used: number;
  rejected: number;
  saturated: boolean;
}

/** Metadata for one decoded terminal image. IDs are scoped to the active screen. */
export interface TerminalImageDescriptor {
  imageId: number;
  version: number;
  width: number;
  height: number;
}

/** A pinned, non-virtual image placement in the retained active screen. */
export interface TerminalImagePlacement {
  placementKey: string;
  imageId: number;
  imageVersion: number;
  /** Zero-based retained row, with row zero at the oldest retained row. */
  row: number;
  col: number;
  offsetX: number;
  offsetY: number;
  sourceX: number;
  sourceY: number;
  sourceWidth: number;
  sourceHeight: number;
  /** Requested cell dimensions. Zero means that dimension was not specified. */
  columns: number;
  rows: number;
  z: number;
}

export interface TerminalGraphicsState {
  generation: number;
  images: TerminalImageDescriptor[];
  placements: TerminalImagePlacement[];
}

export interface TerminalImageData {
  imageId: number;
  version: number;
  width: number;
  height: number;
  /** Tightly packed, row-major RGBA bytes. The returned buffer is a copy. */
  rgba: Uint8Array;
}

export interface GraphicsResourceState {
  capacity: number;
  used: number;
  imageCount: number;
  placementCount: number;
  rejected: number;
  evicted: number;
  saturated: boolean;
}

export interface TerminalResourceState {
  hyperlinks?: HyperlinkResourceState;
  graphics?: GraphicsResourceState;
}

/** Host theme defaults: opaque 24-bit RGB values and exactly 16 ANSI colors. */
export interface TerminalThemeColors {
  foreground: number;
  background: number;
  cursor: number;
  palette: readonly number[];
}

export interface ThemeColorsOptions {
  /**
   * Skip the CSI ? 997 report that mode 2031 sends when the background moves
   * between dark and light. Use it when a query reply already carries the change.
   */
  quiet?: boolean;
}

/**
 * Abstract terminal emulation core. Both the built-in Zig WASM core
 * (`WasmBridge`) and alternative backends (e.g. `@wterm/ghostty`) implement
 * this interface so that `@wterm/dom` can render any core interchangeably.
 */
export interface TerminalCore {
  // -- Lifecycle --
  init(cols: number, rows: number): void;
  resize(cols: number, rows: number): void;
  /** Update host defaults without parsing input or replacing application overrides. */
  setThemeColors?(
    colors: TerminalThemeColors,
    options?: ThemeColorsOptions,
  ): void;

  // -- I/O --
  writeString(str: string, afterChunk?: () => void): void;
  writeRaw(data: Uint8Array, afterChunk?: () => void): void;

  // -- Grid --
  getCell(row: number, col: number): CellData;
  /**
   * Borrowed packed row for cores that expose their cell storage, so a renderer
   * reads a row without allocating per cell. Null when unavailable or out of
   * range; callers fall back to `getCell`.
   */
  readRow?(row: number): TerminalRowView | null;
  /** Zero-based live row. Null means unavailable or out of range. */
  getRowMetadata?(row: number): TerminalRowMetadata | null;
  /**
   * Live row identity that follows content across scrolls; null when
   * unavailable. Ids must be unique among live rows: a renderer keeps one slot
   * per id, and an id shared by two rows cannot address either of them.
   */
  getRowId?(row: number): number | null;
  /** Whether a row's content changed since clearDirty(), ignoring movement. */
  isRowContentDirty?(row: number): boolean;
  isDirtyRow(row: number): boolean;
  clearDirty(): void;
  /** Applied grid dimensions after init() or resize(), which may differ from the request. */
  getCols(): number;
  getRows(): number;
  /** Optional tracked cell location. Null for invalid positions or exhausted capacity. */
  trackPosition?(position: TerminalPosition): TrackedTerminalPosition | null;

  // -- Cursor --
  getCursor(): CursorState;
  /** Caller-owned snapshot. Missing fields follow the host's current CSS theme. */
  getColorOverrides?(): TerminalColorOverrides;

  // -- Modes --
  cursorKeysApp(): boolean;
  bracketedPaste(): boolean;
  usingAltScreen(): boolean;
  mouseTracking?(): 0 | 1000 | 1002 | 1003;
  /** True only for cell-coordinate SGR mode 1006; use mouseEncoding() for pixel mode 1016. */
  mouseSgr?(): boolean;
  /** Active mouse wire format. Optional for cores that only expose SGR state. */
  mouseEncoding?(): MouseEncoding | null;
  focusEvents?(): boolean;
  synchronizedOutput?(): boolean;
  synchronizedOutputGeneration?(): number;
  kittyKeyboardFlags?(): number;
  /** 2 while xterm modifyOtherKeys level 2 is active, otherwise 0. */
  modifyOtherKeys?(): 0 | 2;

  // -- Side outputs --
  getTitle(): string | null;
  /** Consume the latest OSC 7 URI. Empty means reset; null means unchanged or unsupported. Treat as untrusted metadata. */
  getWorkingDirectory?(): string | null;
  /** Read and clear the number of pending BEL controls. Optional for custom cores. */
  getBellCount?(): number;
  /** Consume the latest application clipboard-write request. Empty text means clear; null means none. Hosts choose whether to accept it. */
  getClipboardWrite?(): string | null;
  /** Consume the latest shell-state change. Null means no change or unsupported. */
  getShellIntegrationState?(): ShellIntegrationState | null;
  getResponse(): string | null;
  getResourceState?(): TerminalResourceState;

  // -- Optional terminal graphics --
  /** Returns a caller-owned snapshot for the active screen, or no state. */
  getGraphicsState?(): TerminalGraphicsState | null;
  /** Returns caller-owned RGBA pixels, or null when unavailable/invalid. */
  getGraphicsImage?(imageId: number, version: number): TerminalImageData | null;

  // -- Scrollback --
  getScrollbackCount(): number;
  getScrollbackDiscardedCount?(): number;
  /** Lines of history to keep; extra lines are dropped from the oldest end. */
  setScrollbackLines?(lines: number): void;
  getScrollbackCell(offset: number, col: number): CellData;
  getScrollbackLineLen(offset: number): number;
  /** Offset zero is the newest history row. Null means unavailable or out of range. */
  getScrollbackRowMetadata?(offset: number): TerminalRowMetadata | null;
  /** Find the preceding/following prompt start from a retained row. Null if unavailable. */
  findPrompt?(row: number, direction: -1 | 1): number | null;

  // -- Debug --
  getUnhandledSequences(): UnhandledSequence[];
  /**
   * Cores that apply writes asynchronously, such as a worker-backed core,
   * call this listener whenever new state is available to read.
   */
  setUpdateListener?(listener: (() => void) | null): void;
}
