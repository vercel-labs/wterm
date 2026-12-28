import {
  defineComponent,
  getCurrentInstance,
  h,
  ref,
  shallowRef,
  onMounted,
  onBeforeUnmount,
  watch,
  type PropType,
} from "vue";
import {
  WTerm,
  type TerminalCore,
  type SearchState,
  type ShellIntegrationState,
  type WebMCPOptions,
} from "@wterm/dom";

/**
 * Vue wrapper around {@link WTerm} from `@wterm/dom`. Creates a `WTerm` in
 * `onMounted`, forwards its callbacks as Vue events, and destroys the instance
 * on unmount.
 *
 * `@wterm/vue` re-exports everything from `@wterm/dom`, so a single import
 * covers both the component and the types.
 *
 * @example
 * ```vue
 * <script setup lang="ts">
 * import { useTemplateRef } from 'vue'
 * import { Terminal, type WTerm } from '@wterm/vue'
 *
 * const term = useTemplateRef('term')
 *
 * function onReady(wt: WTerm) {
 *   wt.write('hello\r\n')
 * }
 *
 * function onData(chunk: string) {
 *   // echo locally; in a real app, forward `chunk` to a PTY/backend
 *   term.value?.write(chunk)
 * }
 * </script>
 *
 * <template>
 *   <Terminal ref="term" :cols="120" :rows="30" @ready="onReady" @data="onData" />
 * </template>
 * ```
 */
const Terminal = defineComponent({
  name: "Terminal",

  // we want to allow passing down classes
  // true is the default
  // inheritAttrs: true,

  props: {
    /**
     * Column count.
     * @defaultValue 80
     */
    cols: { type: Number, default: 80 },
    /**
     * Row count.
     * @defaultValue 24
     */
    rows: { type: Number, default: 24 },
    /**
     * A pre-constructed terminal core. When provided, `wasmUrl` is ignored and
     * this core is used instead of loading the built-in Zig WASM binary.
     */
    core: { type: Object as PropType<TerminalCore>, default: undefined },
    /**
     * Optional override for the WASM binary URL used by the terminal core.
     */
    wasmUrl: String,
    /**
     * Theme name appended as a `theme-<name>` class on the root element.
     */
    theme: String,
    /**
     * When `true`, the terminal observes its container and reflows on size
     * changes. Note: `WTerm` itself defaults `autoResize` to `true`, but Vue
     * Boolean props default to `false` — opt in with `<Terminal auto-resize>`
     * (or `:auto-resize="true"`).
     * @defaultValue false
     */
    autoResize: Boolean,
    /** Maximum rendered Kitty image width in CSS pixels. */
    maxImageWidth: Number,
    /** Maximum rendered Kitty image height in CSS pixels. */
    maxImageHeight: Number,
    /** Paints live output with WebGL2; DOM text stays for selection, search and accessibility. Fixed at mount. */
    renderer: String as PropType<"dom" | "webgl">,
    /**
     * Force blinking on/off; omit to follow the terminal application's request.
     */
    cursorBlink: { type: Boolean, default: undefined },
    /** Politely announce terminal text changes while input has focus. */
    announceOutput: Boolean,
    /** Suspend painting for an inactive pane; parsing and terminal effects continue. */
    renderingPaused: Boolean,
    /** Lines of history the core keeps; omit for the core's default. */
    scrollbackLines: Number,
    /**
     * Let in-page agents read and type into this terminal through WebMCP.
     * Pass an object to name the terminal or make it read-only.
     * @defaultValue false
     */
    webmcp: {
      type: [Boolean, Object] as PropType<boolean | WebMCPOptions>,
      default: false,
    },
    /**
     * Enable debug mode (init-only — changing after mount has no effect).
     * Exposes a `DebugAdapter` on the underlying `WTerm` instance.
     * @defaultValue false
     */
    debug: Boolean,
  },

  // Object form: validator signatures carry emit payload types to
  // both internal `emit(...)` and external `@event="..."` handlers.
  emits: {
    /**
     * Forwards `WTerm`'s `onData` callback: a chunk of input from the
     * terminal (e.g. keystrokes or paste).
     */
    data: (_data: string) => true,
    /** Raw X10 mouse reports for transports that accept bytes. */
    binary: (_data: Uint8Array) => true,
    /**
     * Forwards `WTerm`'s `onTitle` callback.
     */
    title: (_title: string) => true,
    /** Shell-reported OSC 7 URI; empty resets it. */
    workingDirectory: (_uri: string) => true,
    /** Forwards `WTerm`'s `onBell` callback with the number of BEL controls. */
    bell: (_count: number) => true,
    /** Application clipboard request; the host decides whether to accept it. */
    clipboardWrite: (_text: string) => true,
    /** Latest shell-reported OSC 133 state. */
    shellIntegration: (_state: ShellIntegrationState) => true,
    /** Latest search state after query or match changes. */
    searchChange: (_state: SearchState) => true,
    /**
     * Forwards `WTerm`'s `onResize` callback with the new column and row
     * counts.
     */
    resize: (_cols: number, _rows: number) => true,
    /**
     * Emitted once after `WTerm.init()` resolves, carrying the `WTerm`
     * instance.
     */
    ready: (_wt: WTerm) => true,
    /**
     * Emitted if `WTerm.init()` rejects.
     */
    error: (_err: unknown) => true,
  },

  setup(props, { emit }) {
    const root = ref<HTMLDivElement | null>(null);
    const wterm = shallowRef<WTerm | null>(null);

    onMounted(() => {
      const el = root.value;
      if (!el) return;

      const hasDataListener = !!getCurrentInstance()?.vnode.props?.onData;
      const hasBinaryListener = !!getCurrentInstance()?.vnode.props?.onBinary;

      const wt = new WTerm(el, {
        cols: props.cols,
        rows: props.rows,
        core: props.core,
        wasmUrl: props.wasmUrl,
        autoResize: props.autoResize,
        maxImageWidth: props.maxImageWidth,
        maxImageHeight: props.maxImageHeight,
        renderer: props.renderer,
        cursorBlink: props.cursorBlink,
        announceOutput: props.announceOutput,
        renderingPaused: props.renderingPaused,
        scrollbackLines: props.scrollbackLines,
        webmcp: props.webmcp,
        debug: props.debug,
        onData: hasDataListener
          ? (data: string) => emit("data", data)
          : undefined,
        onBinary: hasBinaryListener
          ? (data: Uint8Array) => emit("binary", data)
          : undefined,
        onTitle: (title: string) => emit("title", title),
        onWorkingDirectory: (uri: string) => emit("workingDirectory", uri),
        onBell: (count: number) => emit("bell", count),
        onClipboardWrite: (text: string) => emit("clipboardWrite", text),
        onShellIntegration: (state: ShellIntegrationState) =>
          emit("shellIntegration", state),
        onSearchChange: (state: SearchState) => emit("searchChange", state),
        onResize: (c: number, r: number) => emit("resize", c, r),
      });

      wterm.value = wt;

      wt.init()
        .then(() => {
          emit("ready", wt);
        })
        .catch((err: unknown) => {
          emit("error", err);
        });
    });

    onBeforeUnmount(() => {
      wterm.value?.destroy();
      wterm.value = null;
    });

    watch(
      () => [props.cols, props.rows, props.autoResize] as const,
      ([c, r]) => {
        const wt = wterm.value;
        if (
          wt?.bridge &&
          !props.autoResize &&
          (wt.cols !== c || wt.rows !== r)
        ) {
          wt.resize(c, r);
        }
      },
    );

    watch(
      () => props.cursorBlink,
      (blink) => {
        const el = wterm.value?.element;
        el?.classList.toggle("cursor-blink", blink === true);
        el?.classList.toggle("cursor-steady", blink === false);
      },
      { flush: "post" },
    );

    watch(
      () => props.announceOutput,
      (enabled) => wterm.value?.setOutputAnnouncements(enabled),
      { flush: "post" },
    );

    watch(
      () => props.scrollbackLines,
      (lines) => {
        if (lines !== undefined) wterm.value?.setScrollbackLines(lines);
      },
      { flush: "post" },
    );

    watch(
      () => props.renderingPaused,
      (paused) => wterm.value?.setRenderingPaused(paused),
      { flush: "post" },
    );

    watch(
      () => props.webmcp,
      (options) => wterm.value?.setWebMCP(options),
      { deep: true, flush: "post" },
    );

    // Returning bindings from setup is the typed equivalent of defineExpose:
    // Vue auto-unwraps refs and merges these into InstanceType<typeof Terminal>,
    // so template refs see write/resize/focus/instance with correct types.
    return {
      /**
       * Ref to the host `<div>`. Bound by the string `ref: "root"` used in
       * `render`; consumers normally don't need it.
       */
      root,
      /**
       * Underlying {@link WTerm} instance, reachable through a template ref
       * (`useTemplateRef('…')`). `null` until the component has mounted, then
       * set to the instance; the WASM bridge only becomes available once the
       * `ready` event has fired.
       */
      instance: wterm,
      /**
       * Write bytes/text to the terminal. Safe to call after `ready`; calls
       * before the component has mounted are ignored.
       */
      write(data: string | Uint8Array) {
        wterm.value?.write(data);
      },
      /**
       * Imperatively resize the terminal. Calls before the component has
       * mounted are ignored.
       */
      resize(c: number, r: number) {
        wterm.value?.resize(c, r);
      },
      /**
       * Move keyboard focus to the terminal.
       */
      focus() {
        wterm.value?.focus();
      },
    };
  },
  render() {
    return h("div", {
      ref: "root",
      class: ["wterm", this.theme ? `theme-${this.theme}` : null],
      style: this.autoResize
        ? undefined
        : { height: `${this.rows * 17 + 24}px` },
      role: "group",
      "aria-label": "Terminal",
      "aria-roledescription": "terminal",
    });
  },
});

export default Terminal;
