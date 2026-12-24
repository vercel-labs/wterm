import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen, act } from "@testing-library/react";
import React, { createRef } from "react";
import type { WTerm } from "@wterm/dom";
import type { TerminalHandle } from "../Terminal.js";
import { useTerminal } from "../useTerminal.js";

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
    this.resize = vi.fn();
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

describe("Terminal component", () => {
  beforeEach(() => {
    lastWTermInstance = null;
    vi.clearAllMocks();
  });

  async function renderTerminal(props: Record<string, any> = {}) {
    const Terminal = (await import("../Terminal.js")).default;
    return render(<Terminal {...props} />);
  }

  it("renders a div with terminal role", async () => {
    await renderTerminal();
    const el = screen.getByRole("group");
    expect(el).toBeInTheDocument();
    expect(el).toHaveAttribute("aria-label", "Terminal");
    expect(el).toHaveAttribute("aria-roledescription", "terminal");
  });

  it("applies className prop", async () => {
    const { container } = await renderTerminal({ className: "custom" });
    const el = container.querySelector("[role='group']")!;
    expect(el.className).toContain("custom");
  });

  it("toggles output announcements without replacing the terminal", async () => {
    const Terminal = (await import("../Terminal.js")).default;
    const { rerender } = render(<Terminal announceOutput />);
    const instance = lastWTermInstance;
    expect(instance.setOutputAnnouncements).toHaveBeenLastCalledWith(true);
    rerender(<Terminal announceOutput={false} />);
    expect(instance.setOutputAnnouncements).toHaveBeenLastCalledWith(false);
    expect(lastWTermInstance).toBe(instance);
    expect(instance.destroy).not.toHaveBeenCalled();
    expect(instance.element.hasAttribute("announceOutput")).toBe(false);
  });

  it("exposes the terminal to WebMCP without replacing it or leaking a DOM attribute", async () => {
    const Terminal = (await import("../Terminal.js")).default;
    const { WTerm } = await import("@wterm/dom");
    const { rerender } = render(<Terminal webmcp={{ name: "shell" }} />);
    const instance = lastWTermInstance;
    expect(vi.mocked(WTerm).mock.calls.at(-1)?.[1]?.webmcp).toEqual({
      name: "shell",
    });
    expect(instance.setWebMCP).toHaveBeenLastCalledWith({ name: "shell" });
    rerender(<Terminal />);
    expect(instance.setWebMCP).toHaveBeenLastCalledWith(false);
    expect(lastWTermInstance).toBe(instance);
    expect(instance.destroy).not.toHaveBeenCalled();
    expect(instance.element.hasAttribute("webmcp")).toBe(false);
  });

  it("pauses painting without replacing the terminal or leaking a DOM attribute", async () => {
    const Terminal = (await import("../Terminal.js")).default;
    const { rerender } = render(<Terminal renderingPaused />);
    const instance = lastWTermInstance;
    expect(instance.setRenderingPaused).toHaveBeenLastCalledWith(true);
    rerender(<Terminal renderingPaused={false} />);
    expect(instance.setRenderingPaused).toHaveBeenLastCalledWith(false);
    expect(lastWTermInstance).toBe(instance);
    expect(instance.destroy).not.toHaveBeenCalled();
    expect(instance.element.hasAttribute("renderingPaused")).toBe(false);
  });

  it("updates host input labels and tab order without restarting the terminal", async () => {
    const Terminal = (await import("../Terminal.js")).default;
    const { rerender } = render(
      <Terminal
        aria-label="Build shell"
        aria-describedby="help"
        tabIndex={0}
      />,
    );
    const host = screen.getByRole("group", { name: "Build shell" });
    const instance = lastWTermInstance;
    expect(host).not.toHaveAttribute("aria-multiline");
    rerender(
      <Terminal
        aria-label="Test shell"
        aria-labelledby="heading"
        tabIndex={-1}
      />,
    );
    expect(host).toHaveAttribute("aria-label", "Test shell");
    expect(host).toHaveAttribute("aria-labelledby", "heading");
    expect(host).not.toHaveAttribute("aria-describedby");
    expect(host).toHaveAttribute("tabindex", "-1");
    expect(lastWTermInstance).toBe(instance);
    expect(instance.destroy).not.toHaveBeenCalled();
  });

  it("applies theme class", async () => {
    const { container } = await renderTerminal({ theme: "dark" });
    const el = container.querySelector("[role='group']")!;
    expect(el.className).toContain("theme-dark");
  });

  it("lets cursor blink props switch between forced and application-controlled behavior", async () => {
    const Terminal = (await import("../Terminal.js")).default;
    const { rerender, container } = render(<Terminal />);
    await act(async () => {});
    const element = container.querySelector('[role="group"]')!;
    expect(element).not.toHaveClass("cursor-blink", "cursor-steady");
    element.classList.add("focused", "has-scrollback");
    rerender(<Terminal cursorBlink />);
    expect(element).toHaveClass("cursor-blink");
    expect(element).toHaveClass("focused", "has-scrollback");
    rerender(<Terminal cursorBlink={false} />);
    expect(element).toHaveClass("cursor-steady", "focused", "has-scrollback");
    expect(element).not.toHaveClass("cursor-blink");
    rerender(<Terminal />);
    expect(element).not.toHaveClass("cursor-blink", "cursor-steady");
    expect(element).toHaveClass("focused", "has-scrollback");
    expect(lastWTermInstance.destroy).not.toHaveBeenCalled();
  });

  it("creates WTerm instance on mount", async () => {
    const { WTerm } = await import("@wterm/dom");
    await renderTerminal();
    expect(WTerm).toHaveBeenCalled();
  });

  it("calls init on mount", async () => {
    await renderTerminal();
    await act(async () => {});
    expect(lastWTermInstance).not.toBeNull();
    expect(lastWTermInstance.init).toHaveBeenCalled();
  });

  it("calls onReady after init", async () => {
    const onReady = vi.fn();
    await renderTerminal({ onReady });
    await act(async () => {});
    expect(onReady).toHaveBeenCalled();
  });

  it("forwards raw mouse bytes and follows onBinary prop changes", async () => {
    const Terminal = (await import("../Terminal.js")).default;
    const first = vi.fn();
    const next = vi.fn();
    const bytes = Uint8Array.of(27, 91, 77, 32, 132, 33);
    const { rerender } = render(<Terminal onBinary={first} />);
    await act(async () => {});

    lastWTermInstance.onBinary(bytes);
    expect(first).toHaveBeenCalledWith(bytes);

    rerender(<Terminal onBinary={next} />);
    lastWTermInstance.onBinary(bytes);
    expect(first).toHaveBeenCalledTimes(1);
    expect(next).toHaveBeenCalledWith(bytes);

    rerender(<Terminal />);
    expect(lastWTermInstance.onBinary).toBeNull();
  });

  it("calls onError on init failure", async () => {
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
      this.setOutputAnnouncements = vi.fn();
      this.setRenderingPaused = vi.fn();
      this.setWebMCP = vi.fn();
      this.init = vi.fn().mockRejectedValue(new Error("WASM failed"));
      lastWTermInstance = this;
    });

    const onError = vi.fn();
    await renderTerminal({ onError });
    await act(async () => {});
    expect(onError).toHaveBeenCalledWith(expect.any(Error));
  });

  it("calls destroy on unmount", async () => {
    const { unmount } = await renderTerminal();
    await act(async () => {});
    const instance = lastWTermInstance;
    unmount();
    expect(instance.destroy).toHaveBeenCalled();
  });

  it("mounts and unmounts in StrictMode without React ref warnings", async () => {
    const Terminal = (await import("../Terminal.js")).default;
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const { unmount } = render(
        <React.StrictMode>
          <Terminal />
        </React.StrictMode>,
      );
      await act(async () => {});
      unmount();
      // React 18 warns once when a host element receives a ref it does not
      // expect; a clean mount and teardown says the ref contract holds there.
      expect(warn).not.toHaveBeenCalled();
      expect(error).not.toHaveBeenCalled();
    } finally {
      error.mockRestore();
      warn.mockRestore();
    }
  });

  it("ignores an in-flight init that settles after unmount", async () => {
    const Terminal = (await import("../Terminal.js")).default;
    const { WTerm } = await import("@wterm/dom");
    let settle!: (error: Error) => void;
    (WTerm as any).mockImplementationOnce(function (
      this: any,
      el: HTMLElement,
    ) {
      this.element = el;
      this.bridge = null;
      this.onData = null;
      this.onBinary = null;
      this.write = vi.fn();
      this.resize = vi.fn();
      this.focus = vi.fn();
      this.destroy = vi.fn();
      this.setOutputAnnouncements = vi.fn();
      this.setRenderingPaused = vi.fn();
      this.setWebMCP = vi.fn();
      this.init = vi.fn(
        () => new Promise((_resolve, reject) => (settle = reject)),
      );
      lastWTermInstance = this;
    });

    const onReady = vi.fn();
    const onError = vi.fn();
    const { unmount } = render(
      <Terminal onReady={onReady} onError={onError} />,
    );
    const instance = lastWTermInstance;
    unmount();
    expect(instance.destroy).toHaveBeenCalled();

    settle(new Error("initialization finished too late"));
    await act(async () => {});
    expect(onReady).not.toHaveBeenCalled();
    expect(onError).not.toHaveBeenCalled();
  });

  it("keeps one terminal after the StrictMode setup and cleanup cycle", async () => {
    const Terminal = (await import("../Terminal.js")).default;
    const { WTerm } = await import("@wterm/dom");
    const onReady = vi.fn();
    const { unmount } = render(
      <React.StrictMode>
        <Terminal onReady={onReady} />
      </React.StrictMode>,
    );
    await act(async () => {});

    const instances = vi.mocked(WTerm).mock.instances as any[];
    expect(instances).toHaveLength(2);
    expect(instances[0].destroy).toHaveBeenCalledTimes(1);
    expect(instances[1].destroy).not.toHaveBeenCalled();
    expect(onReady).toHaveBeenCalledTimes(1);
    expect(onReady).toHaveBeenCalledWith(instances[1]);

    unmount();
    expect(instances[1].destroy).toHaveBeenCalledTimes(1);
  });

  it("rebuilds the terminal when a lifecycle prop changes", async () => {
    const Terminal = (await import("../Terminal.js")).default;
    const { WTerm } = await import("@wterm/dom");
    const { rerender } = render(<Terminal wasmUrl="/first.wasm" />);
    const first = lastWTermInstance;

    rerender(<Terminal wasmUrl="/second.wasm" />);
    expect(lastWTermInstance).not.toBe(first);
    expect(first.destroy).toHaveBeenCalledTimes(1);
    expect(vi.mocked(WTerm)).toHaveBeenCalledTimes(2);
  });

  it("exposes imperative handle via ref", async () => {
    const ref = createRef<TerminalHandle>();
    const Terminal = (await import("../Terminal.js")).default;
    render(<Terminal ref={ref} />);
    await act(async () => {});

    expect(ref.current).not.toBeNull();
    expect(typeof ref.current!.write).toBe("function");
    expect(typeof ref.current!.resize).toBe("function");
    expect(typeof ref.current!.focus).toBe("function");
  });

  it("attaches a forwarded callback ref to a live terminal", async () => {
    const Terminal = (await import("../Terminal.js")).default;
    const instancesAtAttach: (WTerm | null)[] = [];
    const handles: TerminalHandle[] = [];
    render(
      <Terminal
        ref={(handle) => {
          if (!handle) return;
          handles.push(handle);
          instancesAtAttach.push(handle.instance);
          handle.write("REF_INIT");
        }}
      />,
    );

    expect(handles.length).toBeGreaterThan(0);
    expect(instancesAtAttach[0]).not.toBeNull();
    expect(instancesAtAttach[0]).toBe(lastWTermInstance);
    expect(lastWTermInstance.write).toHaveBeenCalledWith("REF_INIT");
    expect(handles[0].instance).toBe(lastWTermInstance);
  });

  it("delegates write through imperative handle", async () => {
    const ref = createRef<TerminalHandle>();
    const Terminal = (await import("../Terminal.js")).default;
    render(<Terminal ref={ref} />);
    await act(async () => {});

    ref.current!.write("test data");
    expect(lastWTermInstance.write).toHaveBeenCalledWith("test data");
  });

  it("delegates resize through imperative handle", async () => {
    const ref = createRef<TerminalHandle>();
    const Terminal = (await import("../Terminal.js")).default;
    render(<Terminal ref={ref} />);
    await act(async () => {});

    ref.current!.resize(120, 40);
    expect(lastWTermInstance.resize).toHaveBeenCalledWith(120, 40);
  });

  it("defers resizing and listener wiring until after render", async () => {
    const Terminal = (await import("../Terminal.js")).default;
    const { rerender } = render(<Terminal cols={80} rows={24} />);
    await act(async () => {});
    const instance = lastWTermInstance;
    instance.resize.mockClear();
    const onData = vi.fn();
    let resizeCallsDuringRender = -1;
    let onDataDuringRender: unknown = "unset";
    function Probe() {
      resizeCallsDuringRender = instance.resize.mock.calls.length;
      onDataDuringRender = instance.onData;
      return null;
    }

    rerender(
      <>
        <Terminal cols={120} rows={40} onData={onData} />
        <Probe />
      </>,
    );

    expect(resizeCallsDuringRender).toBe(0);
    expect(onDataDuringRender).toBeNull();
    expect(instance.resize).toHaveBeenCalledWith(120, 40);
    expect(instance.onData).toBeTypeOf("function");
    instance.onData("hello");
    expect(onData).toHaveBeenCalledWith("hello");
  });

  it("forwards search state changes to the latest callback", async () => {
    const Terminal = (await import("../Terminal.js")).default;
    const first = vi.fn();
    const next = vi.fn();
    const state = {
      query: "needle",
      caseSensitive: false,
      count: 1,
      activeIndex: 0,
      searching: false,
      limited: false,
    };
    const { rerender } = render(<Terminal onSearchChange={first} />);
    await act(async () => {});
    const instance = lastWTermInstance;
    expect(instance.onSearchChange).toBeTypeOf("function");
    instance.onSearchChange(state);
    expect(first).toHaveBeenCalledExactlyOnceWith(state);

    rerender(<Terminal onSearchChange={next} />);
    instance.onSearchChange(state);
    expect(first).toHaveBeenCalledTimes(1);
    expect(next).toHaveBeenCalledExactlyOnceWith(state);
    expect(lastWTermInstance).toBe(instance);
  });

  it("does not repeat a capped size request on unrelated renders", async () => {
    const Terminal = (await import("../Terminal.js")).default;
    const { rerender } = render(<Terminal cols={320} rows={40} />);
    await act(async () => {});
    lastWTermInstance.cols = 256;

    rerender(<Terminal cols={320} rows={40} className="updated" />);
    expect(lastWTermInstance.resize).not.toHaveBeenCalled();

    rerender(<Terminal cols={300} rows={40} className="updated" />);
    expect(lastWTermInstance.resize).toHaveBeenCalledOnce();
    expect(lastWTermInstance.resize).toHaveBeenCalledWith(300, 40);

    rerender(<Terminal cols={300} rows={40} className="again" />);
    expect(lastWTermInstance.resize).toHaveBeenCalledOnce();
  });

  it("delegates focus through imperative handle", async () => {
    const ref = createRef<TerminalHandle>();
    const Terminal = (await import("../Terminal.js")).default;
    render(<Terminal ref={ref} />);
    await act(async () => {});

    ref.current!.focus();
    expect(lastWTermInstance.focus).toHaveBeenCalled();
  });

  it("forwards clipboard requests to the latest callback and honors removal", async () => {
    const Terminal = (await import("../Terminal.js")).default;
    const first = vi.fn();
    const next = vi.fn();
    const { rerender } = render(<Terminal onClipboardWrite={first} />);
    await act(async () => {});
    const instance = lastWTermInstance;
    instance.onClipboardWrite("first");
    rerender(<Terminal onClipboardWrite={next} />);
    instance.onClipboardWrite("");
    rerender(<Terminal />);
    instance.onClipboardWrite("ignored");
    expect(first).toHaveBeenCalledExactlyOnceWith("first");
    expect(next).toHaveBeenCalledExactlyOnceWith("");
    expect(lastWTermInstance).toBe(instance);
  });

  it("forwards shell state to the current callback without replacing the terminal", async () => {
    const Terminal = (await import("../Terminal.js")).default;
    const first = vi.fn(),
      next = vi.fn();
    const { rerender } = render(<Terminal onShellIntegration={first} />);
    await act(async () => {});
    const instance = lastWTermInstance;
    const running = { phase: "running", exitCode: null };
    const complete = { phase: "complete", exitCode: 7 };
    instance.onShellIntegration(running);
    rerender(<Terminal onShellIntegration={next} />);
    instance.onShellIntegration(complete);
    rerender(<Terminal />);
    instance.onShellIntegration(running);
    expect(first).toHaveBeenCalledExactlyOnceWith(running);
    expect(next).toHaveBeenCalledExactlyOnceWith(complete);
    expect(lastWTermInstance).toBe(instance);
  });

  it("forwards directory reports to the latest callback without remounting", async () => {
    const Terminal = (await import("../Terminal.js")).default;
    const first = vi.fn(),
      next = vi.fn();
    const { rerender } = render(<Terminal onWorkingDirectory={first} />);
    await act(async () => {});
    const instance = lastWTermInstance;
    instance.onWorkingDirectory("file://remote/work");
    rerender(<Terminal onWorkingDirectory={next} />);
    instance.onWorkingDirectory("");
    rerender(<Terminal />);
    instance.onWorkingDirectory("file:///ignored");
    expect(first).toHaveBeenCalledExactlyOnceWith("file://remote/work");
    expect(next).toHaveBeenCalledExactlyOnceWith("");
    expect(lastWTermInstance).toBe(instance);
  });

  it("forwards bell counts to the latest callback", async () => {
    const Terminal = (await import("../Terminal.js")).default;
    const first = vi.fn();
    const next = vi.fn();
    const { rerender } = render(<Terminal onBell={first} />);
    await act(async () => {});

    lastWTermInstance.onBell(2);
    expect(first).toHaveBeenCalledWith(2);

    rerender(<Terminal onBell={next} />);
    lastWTermInstance.onBell(1);
    expect(first).toHaveBeenCalledTimes(1);
    expect(next).toHaveBeenCalledWith(1);
  });
});

describe("useTerminal", () => {
  it("returns ref, write, resize, focus", () => {
    let result: ReturnType<typeof useTerminal> | null = null;

    function TestComponent() {
      result = useTerminal();
      return <div />;
    }

    render(<TestComponent />);
    expect(result).not.toBeNull();
    expect(result!.ref).toBeDefined();
    expect(typeof result!.write).toBe("function");
    expect(typeof result!.resize).toBe("function");
    expect(typeof result!.focus).toBe("function");
  });

  it("write is a stable callback", () => {
    const writes: Function[] = [];

    function TestComponent() {
      const { write } = useTerminal();
      writes.push(write);
      return <div />;
    }

    const { rerender } = render(<TestComponent />);
    rerender(<TestComponent />);
    expect(writes[0]).toBe(writes[1]);
  });
});
