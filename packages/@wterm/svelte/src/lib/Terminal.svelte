<script context="module" lang="ts">
  import type {
    WTerm as WTermType,
    WTermOptions,
    SearchState,
    ShellIntegrationState,
  } from "@wterm/dom";

  export interface TerminalProps
    extends Omit<WTermOptions, "onData" | "onBinary" | "onTitle" | "onBell" | "onClipboardWrite" | "onShellIntegration" | "onResize"> {
    theme?: string;
    className?: string;
    onData?: (data: string) => void;
    onBinary?: (data: Uint8Array) => void;
    onTitle?: (title: string) => void;
    onBell?: (count: number) => void;
    onClipboardWrite?: (text: string) => void;
    onShellIntegration?: (state: ShellIntegrationState) => void;
    onSearchChange?: (state: SearchState) => void;
    onResize?: (cols: number, rows: number) => void;
    onReady?: (wt: WTermType) => void;
    onError?: (error: unknown) => void;
    ondata?: (data: string) => void;
    onbinary?: (data: Uint8Array) => void;
    ontitle?: (title: string) => void;
    onbell?: (count: number) => void;
    onclipboardwrite?: (text: string) => void;
    onshellintegration?: (state: ShellIntegrationState) => void;
    onsearchchange?: (state: SearchState) => void;
    onresize?: (cols: number, rows: number) => void;
    onready?: (wt: WTermType) => void;
    onerror?: (error: unknown) => void;
    class?: string;
    style?: string;
    id?: string;
    instance?: WTermType | null;
    [key: string]: unknown;
  }

  export interface TerminalHandle {
    write(data: string | Uint8Array): void;
    resize(cols: number, rows: number): void;
    focus(): void;
  }
</script>

<script lang="ts">
  import { onMount } from "svelte";
  import { WTerm, type TerminalCore, type WebMCPOptions } from "@wterm/dom";

  export let cols = 80;
  export let rows = 24;
  export let core: TerminalCore | undefined = undefined;
  export let wasmUrl: string | undefined = undefined;
  export let theme: string | undefined = undefined;
  export let autoResize = false;
  export let maxImageWidth: number | undefined = undefined;
  export let maxImageHeight: number | undefined = undefined;
  /** Paints live output with WebGL2; DOM text stays for selection, search and accessibility. Fixed at mount. */
  export let renderer: "dom" | "webgl" | undefined = undefined;
  export let cursorBlink: boolean | undefined = undefined;
  export let announceOutput = false;
  /** Suspend painting for an inactive pane; parsing and terminal effects continue. */
  export let renderingPaused = false;
  /** Lines of history the core keeps; omit for the core's default. */
  export let scrollbackLines: number | undefined = undefined;
  /** Let in-page agents read and type into this terminal through WebMCP. */
  export let webmcp: boolean | WebMCPOptions = false;
  export let debug = false;
  export let className = "";
  export let onData: ((data: string) => void) | undefined = undefined;
  export let onBinary: ((data: Uint8Array) => void) | undefined = undefined;
  export let onTitle: ((title: string) => void) | undefined = undefined;
  export let onWorkingDirectory: ((uri: string) => void) | undefined = undefined;
  export let onBell: ((count: number) => void) | undefined = undefined;
  export let onClipboardWrite: ((text: string) => void) | undefined = undefined;
  export let onShellIntegration:
    | ((state: ShellIntegrationState) => void)
    | undefined = undefined;
  export let onSearchChange:
    | ((state: SearchState) => void)
    | undefined = undefined;
  export let onResize: ((cols: number, rows: number) => void) | undefined =
    undefined;
  export let onReady: ((wt: WTerm) => void) | undefined = undefined;
  export let onError: ((error: unknown) => void) | undefined = undefined;
  export let ondata: ((data: string) => void) | undefined = undefined;
  export let onbinary: ((data: Uint8Array) => void) | undefined = undefined;
  export let ontitle: ((title: string) => void) | undefined = undefined;
  export let onworkingdirectory: ((uri: string) => void) | undefined = undefined;
  export let onbell: ((count: number) => void) | undefined = undefined;
  export let onclipboardwrite: ((text: string) => void) | undefined = undefined;
  export let onshellintegration:
    | ((state: ShellIntegrationState) => void)
    | undefined = undefined;
  export let onsearchchange:
    | ((state: SearchState) => void)
    | undefined = undefined;
  export let onresize: ((cols: number, rows: number) => void) | undefined =
    undefined;
  export let onready: ((wt: WTerm) => void) | undefined = undefined;
  export let onerror: ((error: unknown) => void) | undefined = undefined;

  let element: HTMLDivElement;
  export let instance: WTerm | null = null;
  let initialized = false;

  $: classes = [
    "wterm",
    theme ? `theme-${theme}` : "",
    className,
    typeof $$restProps.class === "string" ? $$restProps.class : "",
  ]
    .filter(Boolean)
    .join(" ");

  $: heightStyle = autoResize ? "" : `height: ${rows * 17 + 24}px`;
  $: mergedStyle = [heightStyle, $$restProps.style]
    .filter(Boolean)
    .join("; ");

  function handleData(data: string): void {
    onData?.(data);
    ondata?.(data);
  }

  function handleBinary(data: Uint8Array): void {
    onBinary?.(data);
    onbinary?.(data);
  }

  function handleTitle(title: string): void {
    onTitle?.(title);
    ontitle?.(title);
  }

  function handleClipboardWrite(text: string): void {
    onClipboardWrite?.(text);
    onclipboardwrite?.(text);
  }

  function handleWorkingDirectory(uri: string): void {
    onWorkingDirectory?.(uri);
    onworkingdirectory?.(uri);
  }

  function handleShellIntegration(state: ShellIntegrationState): void {
    onShellIntegration?.(state);
    onshellintegration?.(state);
  }

  function handleSearchChange(state: SearchState): void {
    onSearchChange?.(state);
    onsearchchange?.(state);
  }

  function handleBell(count: number): void {
    onBell?.(count);
    onbell?.(count);
  }

  function handleResize(nextCols: number, nextRows: number): void {
    onResize?.(nextCols, nextRows);
    onresize?.(nextCols, nextRows);
  }

  function hasDataHandler(): boolean {
    return Boolean(onData || ondata);
  }

  function hasBinaryHandler(): boolean {
    return Boolean(onBinary || onbinary);
  }

  export function write(data: string | Uint8Array): void {
    instance?.write(data);
  }

  export function resize(nextCols: number, nextRows: number): void {
    instance?.resize(nextCols, nextRows);
  }

  export function focus(): void {
    instance?.focus();
  }

  onMount(() => {
    let disposed = false;
    const wt = new WTerm(element, {
      cols,
      rows,
      core,
      wasmUrl,
      autoResize,
      maxImageWidth,
      maxImageHeight,
      renderer,
      cursorBlink,
      announceOutput,
      renderingPaused,
      scrollbackLines,
      webmcp,
      debug,
      onData: hasDataHandler() ? handleData : undefined,
      onBinary: hasBinaryHandler() ? handleBinary : undefined,
      onTitle: handleTitle,
      onWorkingDirectory: handleWorkingDirectory,
      onBell: handleBell,
      onClipboardWrite: handleClipboardWrite,
      onShellIntegration: handleShellIntegration,
      onSearchChange: handleSearchChange,
      onResize: handleResize,
    });

    instance = wt;

    wt.init()
      .then(() => {
        if (disposed) return;
        initialized = true;
        onReady?.(wt);
        onready?.(wt);
      })
      .catch((error: unknown) => {
        if (disposed) return;
        onError?.(error);
        onerror?.(error);
        if (!onError && !onerror) console.error(error);
      });

    return () => {
      disposed = true;
      wt.destroy();
      if (instance === wt) instance = null;
    };
  });

  // Keep the small set of mutable options that WTerm supports in sync with
  // the component. Core, WASM source, and image sizing are init-time options.
  $: if (initialized && instance?.bridge) {
    instance.setOutputAnnouncements(announceOutput);
    const dataHandler = Boolean(onData || ondata);
    if (!autoResize && (instance.cols !== cols || instance.rows !== rows)) {
      instance.resize(cols, rows);
    }
    instance.onData = dataHandler ? handleData : null;
    instance.onBinary = hasBinaryHandler() ? handleBinary : null;
  }

  $: if (instance) {
    instance.setRenderingPaused(renderingPaused);
  }

  $: if (instance && scrollbackLines !== undefined) {
    instance.setScrollbackLines(scrollbackLines);
  }
  $: instance?.setWebMCP(webmcp);
</script>

<div
  bind:this={element}
  {...$$restProps}
  class={classes}
  class:cursor-blink={cursorBlink === true}
  class:cursor-steady={cursorBlink === false}
  style={mergedStyle || undefined}
  role={$$restProps.role ?? "group"}
  aria-label={$$restProps["aria-label"] ?? "Terminal"}
  aria-roledescription={$$restProps["aria-roledescription"] ?? "terminal"}
></div>
