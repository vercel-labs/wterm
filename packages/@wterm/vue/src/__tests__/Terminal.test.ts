import { describe, it, expect, vi, beforeEach } from "vitest";
import { mount, flushPromises } from "@vue/test-utils";
import { nextTick } from "vue";

let lastWTermInstance: any = null;

vi.mock("@wterm/dom", () => {
  const mockWTerm = vi.fn().mockImplementation(function (
    this: any,
    el: HTMLElement,
    options: any,
  ) {
    this.element = el;
    this.bridge = null;
    this.cols = options?.cols ?? 80;
    this.rows = options?.rows ?? 24;
    this.onData = options?.onData ?? null;
    this.onBinary = options?.onBinary ?? null;
    this.onTitle = options?.onTitle ?? null;
    this.onWorkingDirectory = options?.onWorkingDirectory ?? null;
    this.onBell = options?.onBell ?? null;
    this.onClipboardWrite = options?.onClipboardWrite ?? null;
    this.onShellIntegration = options?.onShellIntegration ?? null;
    this.onSearchChange = options?.onSearchChange ?? null;
    this.onResize = options?.onResize ?? null;
    this.autoResize = options?.autoResize !== false;
    this.write = vi.fn();
    this.resize = vi.fn((cols: number, rows: number) => {
      this.cols = cols;
      this.rows = rows;
    });
    this.focus = vi.fn();
    this.setOutputAnnouncements = vi.fn();
    this.setRenderingPaused = vi.fn();
    this.setWebMCP = vi.fn();
    this.destroy = vi.fn();
    this.init = vi.fn().mockImplementation(async () => {
      this.bridge = {};
      return this;
    });
    lastWTermInstance = this;
  });

  return {
    WTerm: mockWTerm,
    Renderer: vi.fn(),
    InputHandler: vi.fn(),
  };
});

async function mountTerminal(
  props: Record<string, any> = {},
  listeners: Record<string, any> = {},
) {
  const Terminal = (await import("../Terminal.js")).default;
  return mount(Terminal, { props, attrs: listeners });
}

describe("Terminal component", () => {
  beforeEach(() => {
    lastWTermInstance = null;
    vi.clearAllMocks();
  });

  it("renders a div with terminal role and a11y attrs", async () => {
    const wrapper = await mountTerminal();
    const el = wrapper.get("[role='group']");
    expect(el.attributes("aria-label")).toBe("Terminal");
    expect(el.attributes("aria-roledescription")).toBe("terminal");
    expect(el.attributes("aria-multiline")).toBeUndefined();
  });

  it("applies class from attribute fallthrough", async () => {
    const wrapper = await mountTerminal({}, { class: "custom" });
    expect(wrapper.classes()).toContain("custom");
    expect(wrapper.classes()).toContain("wterm");
  });

  it("toggles output announcements without replacing the terminal", async () => {
    const wrapper = await mountTerminal({ announceOutput: true });
    const instance = lastWTermInstance;
    const { WTerm } = await import("@wterm/dom");
    expect(vi.mocked(WTerm).mock.calls[0][1]?.announceOutput).toBe(true);
    await wrapper.setProps({ announceOutput: false });
    expect(instance.setOutputAnnouncements).toHaveBeenLastCalledWith(false);
    expect(lastWTermInstance).toBe(instance);
    expect(wrapper.attributes("announceoutput")).toBeUndefined();
    wrapper.unmount();
  });

  it("exposes the terminal to WebMCP without replacing it or leaking an attribute", async () => {
    const wrapper = await mountTerminal({ webmcp: { name: "shell" } });
    const instance = lastWTermInstance;
    const { WTerm } = await import("@wterm/dom");
    expect(vi.mocked(WTerm).mock.calls[0][1]?.webmcp).toEqual({
      name: "shell",
    });
    await wrapper.setProps({ webmcp: { name: "shell", readOnly: true } });
    expect(instance.setWebMCP).toHaveBeenLastCalledWith({
      name: "shell",
      readOnly: true,
    });
    await wrapper.setProps({ webmcp: false });
    expect(instance.setWebMCP).toHaveBeenLastCalledWith(false);
    expect(lastWTermInstance).toBe(instance);
    expect(instance.destroy).not.toHaveBeenCalled();
    expect(wrapper.attributes("webmcp")).toBeUndefined();
    wrapper.unmount();
  });

  it("pauses painting without replacing the terminal or leaking an attribute", async () => {
    const wrapper = await mountTerminal({ renderingPaused: true });
    const instance = lastWTermInstance;
    const { WTerm } = await import("@wterm/dom");
    expect(vi.mocked(WTerm).mock.calls[0][1]?.renderingPaused).toBe(true);
    await wrapper.setProps({ renderingPaused: false });
    expect(instance.setRenderingPaused).toHaveBeenLastCalledWith(false);
    expect(lastWTermInstance).toBe(instance);
    expect(instance.destroy).not.toHaveBeenCalled();
    expect(wrapper.attributes("renderingpaused")).toBeUndefined();
    wrapper.unmount();
  });

  it("updates host input labels and tab order without restarting the terminal", async () => {
    const wrapper = await mountTerminal(
      {},
      { "aria-label": "Build shell", "aria-describedby": "help", tabindex: 0 },
    );
    const instance = lastWTermInstance;
    await wrapper.setProps({
      "aria-label": "Test shell",
      "aria-labelledby": "heading",
      "aria-describedby": undefined,
      tabindex: -1,
    } as any);
    expect(wrapper.attributes("aria-label")).toBe("Test shell");
    expect(wrapper.attributes("aria-labelledby")).toBe("heading");
    expect(wrapper.attributes("aria-describedby")).toBeUndefined();
    expect(wrapper.attributes("tabindex")).toBe("-1");
    expect(lastWTermInstance).toBe(instance);
    expect(instance.destroy).not.toHaveBeenCalled();
  });

  it("applies theme class", async () => {
    const wrapper = await mountTerminal({ theme: "dark" });
    expect(wrapper.classes()).toContain("theme-dark");
  });

  it("creates WTerm instance on mount", async () => {
    const { WTerm } = await import("@wterm/dom");
    await mountTerminal();
    expect(WTerm).toHaveBeenCalled();
  });

  it("calls init on mount", async () => {
    await mountTerminal();
    await flushPromises();
    expect(lastWTermInstance).not.toBeNull();
    expect(lastWTermInstance.init).toHaveBeenCalled();
  });

  it("emits ready after init", async () => {
    const wrapper = await mountTerminal();
    await flushPromises();
    expect(wrapper.emitted("ready")).toBeTruthy();
    expect(wrapper.emitted("ready")![0][0]).toBe(lastWTermInstance);
  });

  it("emits raw X10 bytes through the binary event", async () => {
    const onBinary = vi.fn();
    const wrapper = await mountTerminal({}, { onBinary });
    const bytes = Uint8Array.of(27, 91, 77, 32, 132, 33);

    expect(lastWTermInstance.onBinary).toBeTypeOf("function");
    lastWTermInstance.onBinary(bytes);
    expect(onBinary).toHaveBeenCalledWith(bytes);
    expect(wrapper.emitted("binary")?.[0]).toEqual([bytes]);
  });

  it("emits error on init failure", async () => {
    const { WTerm } = await import("@wterm/dom");
    (WTerm as any).mockImplementationOnce(function (
      this: any,
      el: HTMLElement,
    ) {
      this.element = el;
      this.bridge = null;
      this.cols = 80;
      this.rows = 24;
      this.onData = null;
      this.onTitle = null;
      this.onResize = null;
      this.autoResize = true;
      this.write = vi.fn();
      this.resize = vi.fn();
      this.focus = vi.fn();
      this.destroy = vi.fn();
      this.init = vi.fn().mockRejectedValue(new Error("WASM failed"));
      lastWTermInstance = this;
    });

    const wrapper = await mountTerminal();
    await flushPromises();
    expect(wrapper.emitted("error")).toBeTruthy();
    expect(wrapper.emitted("error")![0][0]).toBeInstanceOf(Error);
  });

  it("calls destroy on unmount", async () => {
    const wrapper = await mountTerminal();
    await flushPromises();
    const instance = lastWTermInstance;
    wrapper.unmount();
    expect(instance.destroy).toHaveBeenCalled();
  });

  it("exposes imperative handle (write/resize/focus/instance)", async () => {
    const wrapper = await mountTerminal();
    await flushPromises();

    const vm: any = wrapper.vm;
    expect(typeof vm.write).toBe("function");
    expect(typeof vm.resize).toBe("function");
    expect(typeof vm.focus).toBe("function");
    expect(vm.instance).toBe(lastWTermInstance);
  });

  it("delegates write through imperative handle", async () => {
    const wrapper = await mountTerminal();
    await flushPromises();
    (wrapper.vm as any).write("test data");
    expect(lastWTermInstance.write).toHaveBeenCalledWith("test data");
  });

  it("delegates resize through imperative handle", async () => {
    const wrapper = await mountTerminal();
    await flushPromises();
    (wrapper.vm as any).resize(120, 40);
    expect(lastWTermInstance.resize).toHaveBeenCalledWith(120, 40);
  });

  it("delegates focus through imperative handle", async () => {
    const wrapper = await mountTerminal();
    await flushPromises();
    (wrapper.vm as any).focus();
    expect(lastWTermInstance.focus).toHaveBeenCalled();
  });

  it("syncs cols/rows on prop change", async () => {
    const wrapper = await mountTerminal({ cols: 80, rows: 24 });
    await flushPromises();
    await wrapper.setProps({ cols: 120, rows: 40 });
    await nextTick();
    expect(lastWTermInstance.resize).toHaveBeenCalledWith(120, 40);
  });

  it("toggles cursor-blink class on prop change", async () => {
    const wrapper = await mountTerminal({ cursorBlink: false });
    await flushPromises();
    lastWTermInstance.element.classList.add("focused", "has-scrollback");
    await wrapper.setProps({ cursorBlink: true });
    await nextTick();
    expect(lastWTermInstance.element.classList.contains("cursor-blink")).toBe(
      true,
    );
    await wrapper.setProps({ cursorBlink: false });
    await nextTick();
    expect(lastWTermInstance.element.classList.contains("cursor-blink")).toBe(
      false,
    );
    expect(lastWTermInstance.element.classList.contains("cursor-steady")).toBe(
      true,
    );
    await wrapper.setProps({ cursorBlink: undefined });
    await nextTick();
    expect(lastWTermInstance.element.classList.contains("cursor-blink")).toBe(
      false,
    );
    expect(lastWTermInstance.element.classList.contains("cursor-steady")).toBe(
      false,
    );
    expect(wrapper.classes()).toContain("focused");
    expect(wrapper.classes()).toContain("has-scrollback");
  });

  it("emits data when WTerm onData fires", async () => {
    const onData = vi.fn();
    const wrapper = await mountTerminal({}, { onData });
    await flushPromises();
    lastWTermInstance.onData("hello");
    expect(wrapper.emitted("data")).toBeTruthy();
    expect(wrapper.emitted("data")![0]).toEqual(["hello"]);
  });

  it("does not set onData on WTerm when no @data listener is provided", async () => {
    await mountTerminal();
    await flushPromises();
    expect(lastWTermInstance.onData).toBeNull();
  });

  it("sets onData on WTerm when @data listener is provided", async () => {
    const onData = vi.fn();
    await mountTerminal({}, { onData });
    await flushPromises();
    expect(lastWTermInstance.onData).toBeTypeOf("function");
  });

  it("passes debug option to WTerm", async () => {
    const { WTerm } = await import("@wterm/dom");
    await mountTerminal({ debug: true });
    await flushPromises();
    expect(WTerm).toHaveBeenCalledWith(
      expect.any(HTMLElement),
      expect.objectContaining({ debug: true }),
    );
  });

  it("emits title when WTerm onTitle fires", async () => {
    const wrapper = await mountTerminal();
    await flushPromises();
    lastWTermInstance.onTitle("my title");
    expect(wrapper.emitted("title")![0]).toEqual(["my title"]);
  });

  it("emits clipboard writes including empty clears", async () => {
    const wrapper = await mountTerminal();
    await flushPromises();
    lastWTermInstance.onClipboardWrite("copied");
    lastWTermInstance.onClipboardWrite("");
    expect(wrapper.emitted("clipboardWrite")).toEqual([["copied"], [""]]);
  });

  it("emits shell state including resets", async () => {
    const wrapper = await mountTerminal();
    await flushPromises();
    const running = { phase: "running", exitCode: null };
    const reset = { phase: "unknown", exitCode: null };
    lastWTermInstance.onShellIntegration(running);
    lastWTermInstance.onShellIntegration(reset);
    expect(wrapper.emitted("shellIntegration")).toEqual([[running], [reset]]);
  });

  it("emits working-directory reports including resets", async () => {
    const wrapper = await mountTerminal();
    await flushPromises();
    lastWTermInstance.onWorkingDirectory("file://remote/work");
    lastWTermInstance.onWorkingDirectory("");
    expect(wrapper.emitted("workingDirectory")).toEqual([
      ["file://remote/work"],
      [""],
    ]);
  });

  it("emits bell counts when WTerm onBell fires", async () => {
    const wrapper = await mountTerminal();
    await flushPromises();
    lastWTermInstance.onBell(3);
    expect(wrapper.emitted("bell")![0]).toEqual([3]);
  });

  it("emits search state when WTerm onSearchChange fires", async () => {
    const onSearchChange = vi.fn();
    const wrapper = await mountTerminal({}, { onSearchChange });
    await flushPromises();
    const state = {
      query: "needle",
      caseSensitive: false,
      count: 2,
      activeIndex: 1,
      searching: false,
      limited: false,
    };
    expect(lastWTermInstance.onSearchChange).toBeTypeOf("function");
    lastWTermInstance.onSearchChange(state);
    expect(onSearchChange).toHaveBeenCalledExactlyOnceWith(state);
    expect(wrapper.emitted("searchChange")).toEqual([[state]]);
  });

  it("skips manual resizes while autoResize is enabled and applies size when disabled", async () => {
    const wrapper = await mountTerminal({
      cols: 80,
      rows: 24,
      autoResize: true,
    });
    await flushPromises();
    const instance = lastWTermInstance;

    await wrapper.setProps({ cols: 120, rows: 40 });
    await nextTick();
    expect(instance.resize).not.toHaveBeenCalled();

    await wrapper.setProps({ autoResize: false });
    await nextTick();
    expect(instance.resize).toHaveBeenCalledExactlyOnceWith(120, 40);

    await wrapper.setProps({ autoResize: true, cols: 100, rows: 30 });
    await nextTick();
    expect(instance.resize).toHaveBeenCalledTimes(1);

    await wrapper.setProps({ autoResize: false });
    await nextTick();
    expect(instance.resize).toHaveBeenLastCalledWith(100, 30);
  });

  it("emits resize when WTerm onResize fires", async () => {
    const wrapper = await mountTerminal();
    await flushPromises();
    lastWTermInstance.onResize(100, 30);
    expect(wrapper.emitted("resize")![0]).toEqual([100, 30]);
  });
});
