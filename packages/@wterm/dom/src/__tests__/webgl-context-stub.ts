import { onTestFinished, vi } from "vitest";

function contextFor(canvas: HTMLCanvasElement) {
  let lost = false;
  const lose = () => {
    lost = true;
    canvas.dispatchEvent(new Event("webglcontextlost", { cancelable: true }));
  };
  const loseContext = vi.fn(lose);
  const gl = {
    get drawingBufferWidth() {
      return canvas.width;
    },
    get drawingBufferHeight() {
      return canvas.height;
    },
    getShaderParameter: () => true,
    getProgramParameter: () => true,
    isContextLost: () => lost,
    getExtension: (name: string) =>
      name === "WEBGL_lose_context" ? { loseContext } : null,
    createProgram: vi.fn(() => ({})),
    createBuffer: vi.fn(() => ({})),
    createVertexArray: vi.fn(() => ({})),
    createTexture: vi.fn(() => ({})),
    deleteBuffer: vi.fn(),
    deleteVertexArray: vi.fn(),
    deleteTexture: vi.fn(),
    deleteProgram: vi.fn(),
    viewport: vi.fn(),
    drawArraysInstanced: vi.fn(),
  };
  // Tests observe resource ownership and draw calls, not shader execution.
  const context = new Proxy(gl, {
    get: (target, key) =>
      Reflect.has(target, key)
        ? Reflect.get(target, key)
        : typeof key === "string" && /^[A-Z0-9_]+$/.test(key)
          ? 0
          : () => ({}),
  }) as unknown as WebGL2RenderingContext;
  return { canvas, gl, context, lose, loseContext };
}

export function mockWebGL() {
  const contexts: ReturnType<typeof contextFor>[] = [];
  const getContext = vi
    .spyOn(HTMLCanvasElement.prototype, "getContext")
    .mockImplementation(function (this: HTMLCanvasElement, type: string) {
      if (type !== "webgl2") return null;
      const existing = contexts.find((entry) => entry.canvas === this);
      if (existing) return existing.context;
      const entry = contextFor(this);
      contexts.push(entry);
      return entry.context;
    });
  const getOffscreenContext = vi.fn((type: string) =>
    type === "2d"
      ? {
          beginPath() {},
          clip() {},
          fillText() {},
          measureText: () => ({
            fontBoundingBoxAscent: 10,
            fontBoundingBoxDescent: 4,
          }),
          rect() {},
          restore() {},
          save() {},
        }
      : null,
  );
  const original = Object.getOwnPropertyDescriptor(
    globalThis,
    "OffscreenCanvas",
  );
  Object.defineProperty(globalThis, "OffscreenCanvas", {
    configurable: true,
    value: class {
      getContext = getOffscreenContext;
    },
  });
  onTestFinished(() => {
    if (original)
      Object.defineProperty(globalThis, "OffscreenCanvas", original);
    else Reflect.deleteProperty(globalThis, "OffscreenCanvas");
  });
  return { contexts, getContext, getOffscreenContext };
}
