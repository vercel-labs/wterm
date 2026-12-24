import {
  useRef,
  useImperativeHandle,
  useLayoutEffect,
  forwardRef,
  type HTMLAttributes,
} from "react";
import {
  WTerm,
  type TerminalCore,
  type SearchState,
  type ShellIntegrationState,
  type WebMCPOptions,
} from "@wterm/dom";

// onResize and onError are omitted from HTMLAttributes because we redefine
// them with different signatures (terminal dimensions / WASM init errors).
export interface TerminalProps extends Omit<
  HTMLAttributes<HTMLDivElement>,
  "onResize" | "onError"
> {
  cols?: number;
  rows?: number;
  /**
   * A pre-constructed terminal core. When provided, `wasmUrl` is ignored and
   * this core is used instead of loading the built-in Zig WASM binary.
   */
  core?: TerminalCore;
  wasmUrl?: string;
  theme?: string;
  autoResize?: boolean;
  /** Maximum rendered Kitty image width in CSS pixels. */
  maxImageWidth?: number;
  /** Maximum rendered Kitty image height in CSS pixels. */
  maxImageHeight?: number;
  /** Paints live output with WebGL2; DOM text stays for selection, search and accessibility. Fixed at mount. */
  renderer?: "dom" | "webgl";
  /** Force blinking on/off; omit to follow the terminal application's request. */
  cursorBlink?: boolean;
  /** Politely announce terminal text changes while input has focus. */
  announceOutput?: boolean;
  /** Suspend painting for an inactive pane; parsing and terminal effects continue. */
  renderingPaused?: boolean;
  /** Lines of history the core keeps; omit for the core's default. */
  scrollbackLines?: number;
  /** Let in-page agents read and type into this terminal through WebMCP. */
  webmcp?: boolean | WebMCPOptions;
  /** Enable debug mode (init-only — changing after mount has no effect). */
  debug?: boolean;
  onData?: (data: string) => void;
  onBinary?: (data: Uint8Array) => void;
  onTitle?: (title: string) => void;
  onWorkingDirectory?: (uri: string) => void;
  onBell?: (count: number) => void;
  onClipboardWrite?: (text: string) => void;
  onShellIntegration?: (state: ShellIntegrationState) => void;
  onSearchChange?: (state: SearchState) => void;
  onResize?: (cols: number, rows: number) => void;
  onReady?: (wt: WTerm) => void;
  onError?: (error: unknown) => void;
}

export interface TerminalHandle {
  write(data: string | Uint8Array): void;
  resize(cols: number, rows: number): void;
  focus(): void;
  readonly instance: WTerm | null;
}

const Terminal = forwardRef<TerminalHandle, TerminalProps>(function Terminal(
  {
    cols = 80,
    rows = 24,
    core,
    wasmUrl,
    theme,
    autoResize = false,
    maxImageWidth,
    maxImageHeight,
    renderer,
    cursorBlink,
    announceOutput = false,
    renderingPaused = false,
    scrollbackLines,
    webmcp = false,
    debug = false,
    onData,
    onBinary,
    onTitle,
    onWorkingDirectory,
    onBell,
    onClipboardWrite,
    onShellIntegration,
    onSearchChange,
    onResize,
    onReady,
    onError,
    className,
    style,
    ...htmlProps
  }: TerminalProps,
  ref: React.ForwardedRef<TerminalHandle>,
) {
  const wtermRef = useRef<WTerm | null>(null);
  const callbacksRef = useRef({
    onData,
    onBinary,
    onTitle,
    onWorkingDirectory,
    onBell,
    onClipboardWrite,
    onShellIntegration,
    onSearchChange,
    onResize,
    onReady,
    onError,
  });
  const autoResizeRef = useRef(autoResize);
  const requestedSizeRef = useRef({ cols, rows });
  const latestSizeRef = useRef({ cols, rows });
  const previousAutoResizeRef = useRef(autoResize);

  useLayoutEffect(() => {
    callbacksRef.current = {
      onData,
      onBinary,
      onTitle,
      onWorkingDirectory,
      onBell,
      onClipboardWrite,
      onShellIntegration,
      onSearchChange,
      onResize,
      onReady,
      onError,
    };
    autoResizeRef.current = autoResize;
    latestSizeRef.current = { cols, rows };
  });

  // React 18 ignores cleanup functions returned by callback refs and calls the
  // ref with null, so the terminal lifecycle lives in a layout effect that both
  // React majors run on unmount. The ref only tracks the host element.
  const containerRef = useRef<HTMLDivElement | null>(null);

  // Re-run when the WASM source, image sizing or renderer change.
  //
  // This effect is declared before useImperativeHandle on purpose: React runs
  // layout effects in declaration order, and the host ref is attached before
  // any of them run. Creating the terminal first means a forwarded callback ref
  // (ref={(handle) => ...}) is attached to a handle whose instance is already
  // live, so it can write on attach instead of dropping the data.
  useLayoutEffect(() => {
    const el = containerRef.current;
    if (!el) return;

    const wt = new WTerm(el, {
      cols,
      rows,
      core,
      wasmUrl,
      autoResize: autoResizeRef.current,
      maxImageWidth,
      maxImageHeight,
      renderer,
      cursorBlink,
      announceOutput,
      renderingPaused,
      scrollbackLines,
      webmcp,
      debug,
      onData: callbacksRef.current.onData
        ? (data: string) => callbacksRef.current.onData?.(data)
        : undefined,
      onBinary: callbacksRef.current.onBinary
        ? (data: Uint8Array) => callbacksRef.current.onBinary?.(data)
        : undefined,
      onTitle: (title: string) => callbacksRef.current.onTitle?.(title),
      onWorkingDirectory: (uri: string) =>
        callbacksRef.current.onWorkingDirectory?.(uri),
      onBell: (count: number) => callbacksRef.current.onBell?.(count),
      onClipboardWrite: (text: string) =>
        callbacksRef.current.onClipboardWrite?.(text),
      onShellIntegration: (state: ShellIntegrationState) =>
        callbacksRef.current.onShellIntegration?.(state),
      onSearchChange: (state: SearchState) =>
        callbacksRef.current.onSearchChange?.(state),
      onResize: (c: number, r: number) => callbacksRef.current.onResize?.(c, r),
    });

    wtermRef.current = wt;
    requestedSizeRef.current = { cols, rows };
    let live = true;

    wt.init()
      .then(() => {
        if (!live) return;
        const requested = latestSizeRef.current;
        if (
          !autoResizeRef.current &&
          (requestedSizeRef.current.cols !== requested.cols ||
            requestedSizeRef.current.rows !== requested.rows)
        ) {
          wt.resize(requested.cols, requested.rows);
          requestedSizeRef.current = requested;
        }
        callbacksRef.current.onReady?.(wt);
      })
      .catch((err: unknown) => {
        if (!live) return;
        if (callbacksRef.current.onError) {
          callbacksRef.current.onError(err);
        } else {
          console.error(err);
        }
      });

    return () => {
      live = false;
      if (wtermRef.current === wt) wtermRef.current = null;
      wt.destroy();
    };
    // Only the constructor inputs matter; props are synced to the live instance.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [core, wasmUrl, maxImageWidth, maxImageHeight, renderer]);

  useImperativeHandle(ref, () => ({
    write(data: string | Uint8Array) {
      wtermRef.current?.write(data);
    },
    resize(c: number, r: number) {
      wtermRef.current?.resize(c, r);
    },
    focus() {
      wtermRef.current?.focus();
    },
    get instance() {
      return wtermRef.current;
    },
  }));

  useLayoutEffect(() => {
    const wt = wtermRef.current;
    if (wt) {
      if (
        wt.bridge &&
        !autoResize &&
        (previousAutoResizeRef.current ||
          requestedSizeRef.current.cols !== cols ||
          requestedSizeRef.current.rows !== rows)
      ) {
        wt.resize(cols, rows);
        requestedSizeRef.current = { cols, rows };
      }
      if (onData && !wt.onData) {
        wt.onData = (data: string) => callbacksRef.current.onData?.(data);
      } else if (!onData && wt.onData) {
        wt.onData = null;
      }
      if (onBinary && !wt.onBinary) {
        wt.onBinary = (data: Uint8Array) =>
          callbacksRef.current.onBinary?.(data);
      } else if (!onBinary && wt.onBinary) {
        wt.onBinary = null;
      }
    }
    previousAutoResizeRef.current = autoResize;
  });

  // Update individual classes after React commits so blink changes preserve
  // the focus and scrollback classes managed by WTerm.
  useLayoutEffect(() => {
    const el = wtermRef.current?.element;
    wtermRef.current?.setOutputAnnouncements(announceOutput);
    wtermRef.current?.setRenderingPaused(renderingPaused);
    if (scrollbackLines !== undefined)
      wtermRef.current?.setScrollbackLines(scrollbackLines);
    wtermRef.current?.setWebMCP(webmcp);
    el?.classList.toggle("cursor-blink", cursorBlink === true);
    el?.classList.toggle("cursor-steady", cursorBlink === false);
  });

  const themeClass = theme ? `theme-${theme}` : "";
  const classes = ["wterm", themeClass, className].filter(Boolean).join(" ");

  const mergedStyle: React.CSSProperties = {
    ...(autoResize ? undefined : { height: rows * 17 + 24 }),
    ...style,
  };

  return (
    <div
      ref={containerRef}
      className={classes || undefined}
      style={mergedStyle}
      role="group"
      aria-label="Terminal"
      aria-roledescription="terminal"
      {...htmlProps}
    />
  );
});

export default Terminal;
