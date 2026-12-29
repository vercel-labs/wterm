import { beforeEach, describe, expect, it, vi } from "vitest";
import { GraphicsLayer } from "../graphics-layer.js";
import type { TerminalCore, TerminalGraphicsState } from "@wterm/core";

function coreWith(
  state: TerminalGraphicsState | null,
  dimensions: { cols?: number; rows?: number } = {},
) {
  const rgba = new Uint8Array([255, 0, 0, 255]);
  return {
    getCols: () => dimensions.cols ?? 4,
    getRows: () => dimensions.rows ?? 4,
    getScrollbackCount: () => 2,
    getGraphicsState: () => state,
    getGraphicsImage: vi.fn(() => ({
      imageId: 7,
      version: 1,
      width: 1,
      height: 1,
      rgba,
    })),
  } as unknown as TerminalCore & { getGraphicsImage: ReturnType<typeof vi.fn> };
}

const state: TerminalGraphicsState = {
  generation: 1,
  images: [{ imageId: 7, version: 1, width: 1, height: 1 }],
  placements: [
    {
      placementKey: "p",
      imageId: 7,
      imageVersion: 1,
      row: 2,
      col: 3,
      offsetX: 2,
      offsetY: 4,
      sourceX: 0,
      sourceY: 0,
      sourceWidth: 1,
      sourceHeight: 1,
      columns: 2,
      rows: 1,
      z: 4,
    },
  ],
};

describe("GraphicsLayer", () => {
  let container: HTMLDivElement;

  beforeEach(() => {
    container = document.createElement("div");
    document.body.appendChild(container);
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockImplementation(
      () =>
        ({
          putImageData: vi.fn(),
          clearRect: vi.fn(),
          drawImage: vi.fn(),
        }) as unknown as CanvasRenderingContext2D,
    );
  });

  it("materializes a decorative canvas at cell and pixel offsets", () => {
    const layer = new GraphicsLayer(container);
    layer.setup();
    const core = coreWith(state);
    layer.reconcile(core, {
      scrollTop: 34,
      clientHeight: 68,
      rowHeight: 17,
      charWidth: 8,
      overscanRows: 0,
      scrollbackCount: 2,
    });

    const canvas = container.querySelector("canvas") as HTMLCanvasElement;
    expect(canvas).not.toBeNull();
    expect(canvas.style.left).toBe("26px");
    expect(canvas.style.top).toBe("38px");
    expect(canvas.style.width).toBe("16px");
    expect(canvas.style.height).toBe("17px");
    expect(canvas.getAttribute("aria-hidden")).toBe("true");
    expect(canvas.tabIndex).toBe(-1);
    expect(canvas.style.pointerEvents).toBe("none");
  });

  it("scales oversized images proportionally within configured bounds", () => {
    const layer = new GraphicsLayer(container, {
      maxImageWidth: 10,
      maxImageHeight: 10,
    });
    layer.setup();
    const core = coreWith(state);
    layer.reconcile(core, {
      scrollTop: 34,
      clientHeight: 68,
      rowHeight: 17,
      charWidth: 8,
      overscanRows: 0,
      scrollbackCount: 2,
    });

    const canvas = container.querySelector("canvas") as HTMLCanvasElement;
    expect(parseFloat(canvas.style.width)).toBeCloseTo(160 / 17);
    expect(parseFloat(canvas.style.height)).toBeCloseTo(10);
  });

  it("does not enlarge images that are already within the bounds", () => {
    const layer = new GraphicsLayer(container, {
      maxImageWidth: 100,
      maxImageHeight: 100,
    });
    layer.setup();
    const core = coreWith(state);
    layer.reconcile(core, {
      scrollTop: 34,
      clientHeight: 68,
      rowHeight: 17,
      charWidth: 8,
      overscanRows: 0,
      scrollbackCount: 2,
    });

    const canvas = container.querySelector("canvas") as HTMLCanvasElement;
    expect(canvas.style.width).toBe("16px");
    expect(canvas.style.height).toBe("17px");
  });

  it("reserves flow space for an implicit image before the next prompt", () => {
    const implicitState: TerminalGraphicsState = {
      generation: 1,
      images: [{ imageId: 7, version: 1, width: 1, height: 1 }],
      placements: [
        {
          ...state.placements[0],
          offsetY: 0,
          rows: 0,
        },
      ],
    };
    const layer = new GraphicsLayer(container);
    layer.setup();
    const core = coreWith(implicitState);
    const rows = Array.from({ length: 4 }, () => {
      const row = document.createElement("div");
      row.className = "term-row";
      container.querySelector(".term-images")?.before(row);
      return row;
    });

    layer.reconcile(core, {
      scrollTop: 34,
      clientHeight: 68,
      rowHeight: 17,
      charWidth: 8,
      overscanRows: 0,
      scrollbackCount: 2,
    });

    // The two-column implicit image is 16px tall. Its row and following rows
    // shift visually, while the canvas remains at the original row anchor.
    expect(rows[0].style.transform).toBe("translateY(16px)");
    expect(rows[1].style.transform).toBe("translateY(16px)");
    expect(
      container.querySelector<HTMLDivElement>(".term-image-flow-spacer")?.style
        .height,
    ).toBe("16px");
    expect(container.classList.contains("has-image-flow")).toBe(false);
    expect(container.parentElement?.classList.contains("has-image-flow")).toBe(
      true,
    );
    const canvas = container.querySelector("canvas") as HTMLCanvasElement;
    expect(canvas.style.top).toBe("34px");
  });

  it("clears reserved flow space when implicit graphics disappear", () => {
    const implicitState: TerminalGraphicsState = {
      generation: 1,
      images: [{ imageId: 7, version: 1, width: 1, height: 1 }],
      placements: [{ ...state.placements[0], rows: 0 }],
    };
    const layer = new GraphicsLayer(container);
    layer.setup();
    const core = coreWith(implicitState);
    layer.reconcile(core, {
      scrollTop: 0,
      clientHeight: 68,
      rowHeight: 17,
      charWidth: 8,
      overscanRows: 0,
      scrollbackCount: 0,
    });

    expect(container.parentElement?.classList.contains("has-image-flow")).toBe(
      true,
    );
    layer.reconcile(coreWith({ generation: 2, images: [], placements: [] }), {
      scrollTop: 0,
      clientHeight: 68,
      rowHeight: 17,
      charWidth: 8,
      overscanRows: 0,
      scrollbackCount: 0,
    });

    expect(
      container.querySelector<HTMLDivElement>(".term-image-flow-spacer")?.style
        .height,
    ).toBe("0px");
    expect(container.parentElement?.classList.contains("has-image-flow")).toBe(
      false,
    );
  });

  it("does not scan retained rows when there are no implicit placements", () => {
    const layer = new GraphicsLayer(container);
    layer.setup();
    const querySelectorAll = vi.spyOn(container, "querySelectorAll");

    layer.reconcile(coreWith(state, { rows: 4 }), {
      scrollTop: 0,
      clientHeight: 68,
      rowHeight: 17,
      charWidth: 8,
      overscanRows: 0,
      scrollbackCount: 10_000,
    });

    expect(querySelectorAll).not.toHaveBeenCalled();
  });

  it("anchors implicit images to the terminal content origin", () => {
    const implicitState: TerminalGraphicsState = {
      generation: 1,
      images: [{ imageId: 7, version: 1, width: 1, height: 1 }],
      placements: [
        {
          ...state.placements[0],
          col: 4,
          offsetX: 3,
          rows: 0,
        },
      ],
    };
    const layer = new GraphicsLayer(container);
    layer.setup();
    const core = coreWith(implicitState);
    layer.reconcile(core, {
      scrollTop: 34,
      clientHeight: 68,
      rowHeight: 17,
      charWidth: 8,
      overscanRows: 0,
      scrollbackCount: 2,
    });

    const canvas = container.querySelector("canvas") as HTMLCanvasElement;
    expect(canvas.style.left).toBe("3px");
  });

  it("offsets later image placements by earlier implicit image space", () => {
    const laterState: TerminalGraphicsState = {
      generation: 1,
      images: [{ imageId: 7, version: 1, width: 1, height: 1 }],
      placements: [
        {
          ...state.placements[0],
          placementKey: "first",
          offsetY: 0,
          rows: 0,
        },
        {
          ...state.placements[0],
          placementKey: "second",
          row: 3,
          rows: 1,
        },
      ],
    };
    const layer = new GraphicsLayer(container);
    layer.setup();
    const core = coreWith(laterState);
    layer.reconcile(core, {
      scrollTop: 34,
      clientHeight: 68,
      rowHeight: 17,
      charWidth: 8,
      overscanRows: 0,
      scrollbackCount: 2,
    });

    const canvases = container.querySelectorAll("canvas");
    expect(canvases).toHaveLength(2);
    expect((canvases[0] as HTMLCanvasElement).style.top).toBe("34px");
    expect((canvases[1] as HTMLCanvasElement).style.top).toBe("71px");
  });

  it("filters placements outside the viewport and clears deleted graphics", () => {
    const layer = new GraphicsLayer(container);
    layer.setup();
    const core = coreWith(state);
    layer.reconcile(core, {
      scrollTop: 0,
      clientHeight: 17,
      rowHeight: 17,
      charWidth: 8,
      overscanRows: 0,
      scrollbackCount: 2,
    });
    expect(container.querySelectorAll("canvas")).toHaveLength(0);
    layer.reconcile(core, {
      scrollTop: 34,
      clientHeight: 17,
      rowHeight: 17,
      charWidth: 8,
      overscanRows: 0,
      scrollbackCount: 2,
    });
    expect(container.querySelectorAll("canvas")).toHaveLength(1);
    layer.reconcile(coreWith({ generation: 2, images: [], placements: [] }), {
      scrollTop: 34,
      clientHeight: 17,
      rowHeight: 17,
      charWidth: 8,
      overscanRows: 0,
      scrollbackCount: 2,
    });
    expect(container.querySelectorAll("canvas")).toHaveLength(0);
  });

  it("does not render without an optional graphics provider", () => {
    const layer = new GraphicsLayer(container);
    layer.setup();
    layer.reconcile(coreWith(null), {
      scrollTop: 0,
      clientHeight: 100,
      rowHeight: 17,
      charWidth: 8,
      overscanRows: 2,
      scrollbackCount: 0,
    });
    expect(container.querySelectorAll("canvas")).toHaveLength(0);
  });

  it("repositions without repainting when graphics generation is unchanged", () => {
    const layer = new GraphicsLayer(container);
    layer.setup();
    const core = coreWith(state);
    const context = {
      putImageData: vi.fn(),
      clearRect: vi.fn(),
      drawImage: vi.fn(),
    };
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(
      context as unknown as CanvasRenderingContext2D,
    );
    const viewport = {
      scrollTop: 34,
      clientHeight: 17,
      rowHeight: 17,
      charWidth: 8,
      overscanRows: 0,
      scrollbackCount: 2,
    };

    layer.reconcile(core, viewport);
    const initialDraws = context.drawImage.mock.calls.length;
    const initialClears = context.clearRect.mock.calls.length;
    viewport.scrollTop = 51;
    layer.reconcile(core, viewport);

    expect(context.drawImage).toHaveBeenCalledTimes(initialDraws);
    expect(context.clearRect).toHaveBeenCalledTimes(initialClears);
    expect(
      (container.querySelector("canvas") as HTMLCanvasElement).style.top,
    ).toBe("38px");
  });

  it("bounds hostile placement geometry to the terminal pixel area", () => {
    const layer = new GraphicsLayer(container);
    layer.setup();
    layer.reconcile(
      coreWith(
        {
          generation: 1,
          images: [{ imageId: 7, version: 1, width: 1, height: 1 }],
          placements: [
            {
              ...state.placements[0],
              columns: 4_000,
              rows: 2_000,
            },
          ],
        },
        { cols: 4, rows: 4 },
      ),
      {
        scrollTop: 0,
        clientHeight: 68,
        rowHeight: 17,
        charWidth: 8,
        overscanRows: 0,
        scrollbackCount: 0,
      },
    );

    const canvas = container.querySelector("canvas") as HTMLCanvasElement;
    expect(canvas).not.toBeNull();
    expect(canvas.width).toBe(32);
    expect(canvas.height).toBe(34);
    expect(canvas.style.width).toBe("32px");
    expect(canvas.style.height).toBe("34px");
  });

  it("keeps total visible canvas backing stores within the overlay budget", () => {
    const layer = new GraphicsLayer(container);
    layer.setup();
    const placements = Array.from({ length: 100 }, (_, index) => ({
      ...state.placements[0],
      placementKey: `placement-${index}`,
      columns: 4_000,
      rows: 2_000,
    }));
    layer.reconcile(
      coreWith(
        { generation: 1, images: state.images, placements },
        { cols: 80, rows: 24 },
      ),
      {
        scrollTop: 0,
        clientHeight: 68,
        rowHeight: 17,
        charWidth: 8,
        overscanRows: 0,
        scrollbackCount: 0,
      },
    );

    // Each materialized canvas is bounded by the terminal's 640 * 408 pixel
    // area, and the total backing-store bytes must stay within 32 MiB.
    const canvases = Array.from(container.querySelectorAll("canvas"));
    const backingStoreBytes = canvases.reduce(
      (total, canvas) => total + canvas.width * canvas.height * 4,
      0,
    );
    expect(canvases.length).toBeLessThan(placements.length);
    expect(backingStoreBytes).toBeLessThanOrEqual(32 * 1024 * 1024);
  });

  describe("image grids", () => {
    const viewport = {
      scrollTop: 0,
      clientHeight: 80,
      rowHeight: 20,
      charWidth: 10,
      overscanRows: 0,
      scrollbackCount: 0,
    };
    const slice = (overrides: object, key = "slice") => ({
      ...state.placements[0],
      placementKey: key,
      row: 1,
      col: 1,
      offsetX: 0,
      offsetY: 0,
      sourceWidth: 0,
      sourceHeight: 0,
      ...overrides,
    });
    const setup = (options = {}) => {
      const context = {
        putImageData: vi.fn(),
        clearRect: vi.fn(),
        drawImage: vi.fn(),
      };
      vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(
        context as unknown as CanvasRenderingContext2D,
      );
      const layer = new GraphicsLayer(container, options);
      layer.setup();
      return { layer, context };
    };
    const graphics = (
      placements: TerminalGraphicsState["placements"],
    ): TerminalGraphicsState => ({ ...state, placements });

    it("covers its cells and centers the whole image in the grid", () => {
      const { layer, context } = setup();
      layer.reconcile(
        coreWith(
          graphics([
            slice({
              columns: 2,
              rows: 1,
              grid: { col: 1, row: 1, columns: 3, rows: 3 },
            }),
          ]),
        ),
        viewport,
      );
      const canvas = container.querySelector("canvas")!;
      expect(canvas.style.cssText).toContain("left: 10px");
      expect(canvas.style.top).toBe("20px");
      expect(canvas.style.width).toBe("20px");
      expect(canvas.style.height).toBe("20px");
      // The square image fits a 30x60 grid at 30x30, 15px from its top. This
      // slice starts one 10x20 cell in.
      expect(context.drawImage.mock.calls[0].slice(1)).toEqual([
        0, 0, 1, 1, -10, -5, 30, 30,
      ]);
    });

    it("sizes unspecified grid dimensions from the image", () => {
      const { layer, context } = setup();
      layer.reconcile(
        coreWith(
          graphics([
            slice({
              columns: 1,
              rows: 1,
              grid: { col: 0, row: 0, columns: 0, rows: 0 },
            }),
          ]),
        ),
        viewport,
      );
      expect(context.drawImage.mock.calls[0].slice(5)).toEqual([0, 5, 10, 10]);
    });

    it("counts unspecified dimensions in reported whole-pixel cells", () => {
      const { layer, context } = setup();
      const core = coreWith(
        {
          generation: 1,
          images: [{ imageId: 7, version: 1, width: 232, height: 145 }],
          placements: [
            slice({
              columns: 29,
              rows: 9,
              grid: { col: 0, row: 0, columns: 0, rows: 0 },
            }),
          ],
        },
        { cols: 80, rows: 24 },
      );
      core.getGraphicsImage.mockReturnValue({
        imageId: 7,
        version: 1,
        width: 232,
        height: 145,
        rgba: new Uint8Array(232 * 145 * 4),
      });
      layer.reconcile(core, { ...viewport, charWidth: 7.7, rowHeight: 17 });
      // 29 reported 8px columns, not the 31 that 7.7px columns would make.
      const [x, , width] = context.drawImage.mock.calls[0].slice(5);
      expect(x).toBeCloseTo(0);
      expect(width).toBeCloseTo(container.querySelector("canvas")!.width);
    });

    it("applies the size limits to the whole image", () => {
      const { layer, context } = setup({ maxImageWidth: 20 });
      layer.reconcile(
        coreWith(
          graphics([
            slice({
              columns: 3,
              rows: 3,
              grid: { col: 0, row: 0, columns: 3, rows: 3 },
            }),
          ]),
        ),
        viewport,
      );
      expect(container.querySelector("canvas")!.style.width).toBe("30px");
      expect(context.drawImage.mock.calls[0].slice(5)).toEqual([5, 20, 20, 20]);
    });

    it("uploads an image once for all its slices and repaints on cell resize", () => {
      const { layer, context } = setup();
      const grid = { col: 0, row: 0, columns: 1, rows: 2 };
      const core = coreWith(
        graphics([
          slice({ columns: 1, rows: 1, grid }, "a"),
          slice(
            { columns: 1, rows: 1, row: 3, grid: { ...grid, row: 1 } },
            "b",
          ),
        ]),
      );
      layer.reconcile(core, viewport);
      expect(context.putImageData).toHaveBeenCalledTimes(1);
      expect(context.drawImage).toHaveBeenCalledTimes(2);
      layer.reconcile(core, viewport);
      expect(context.drawImage).toHaveBeenCalledTimes(2);
      layer.reconcile(core, { ...viewport, charWidth: 12 });
      expect(context.drawImage).toHaveBeenCalledTimes(4);
      expect(container.querySelector("canvas")!.style.width).toBe("12px");
    });

    it("skips slices larger than the terminal", () => {
      const { layer } = setup();
      layer.reconcile(
        coreWith(
          graphics([
            slice({
              columns: 9,
              rows: 1,
              grid: { col: 0, row: 0, columns: 9, rows: 1 },
            }),
          ]),
        ),
        viewport,
      );
      expect(container.querySelectorAll("canvas")).toHaveLength(0);
    });

    it("uploads interleaved images once each, in placement order", () => {
      const { layer, context } = setup();
      const grid = { col: 0, row: 0, columns: 1, rows: 1 };
      const placements = Array.from({ length: 4 }, (_, i) =>
        slice(
          { imageId: 7 + (i % 2), columns: 1, rows: 1, col: i, grid },
          `${i}`,
        ),
      );
      const core = coreWith({
        generation: 1,
        images: [state.images[0], { ...state.images[0], imageId: 8 }],
        placements,
      });
      core.getGraphicsImage.mockImplementation((imageId: number) => ({
        imageId,
        version: 1,
        width: 1,
        height: 1,
        rgba: new Uint8Array(4),
      }));
      layer.reconcile(core, viewport);
      expect(context.putImageData).toHaveBeenCalledTimes(2);
      expect(context.drawImage).toHaveBeenCalledTimes(4);
      expect(
        [...container.querySelectorAll("canvas")].map((c) => c.style.left),
      ).toEqual(["0px", "10px", "20px", "30px"]);
    });

    it("moves with its text when an auto-sized image reserves space", () => {
      const { layer } = setup();
      // The 1x1 auto-sized image on row 2 moves rows 2 and 3 down by 1px.
      layer.reconcile(
        coreWith(
          graphics([
            { ...state.placements[0], offsetY: 0, columns: 0, rows: 0 },
            slice({
              columns: 1,
              rows: 3,
              grid: { col: 0, row: 0, columns: 3, rows: 3 },
            }),
          ]),
        ),
        viewport,
      );
      const slices = [...container.querySelectorAll("canvas")].slice(1);
      expect(slices.map((c) => [c.style.top, c.style.height])).toEqual([
        ["20px", "20px"],
        ["41px", "40px"],
      ]);
    });

    it("repaints a piece that grows when an auto-sized image leaves the screen", () => {
      const { layer } = setup();
      const auto = (row: number) => ({
        ...state.placements[0],
        placementKey: `auto-${row}`,
        row,
        offsetY: 0,
        columns: 0,
        rows: 0,
      });
      const core = coreWith(
        graphics([
          auto(1),
          auto(2),
          slice({
            row: 0,
            columns: 1,
            rows: 3,
            grid: { col: 0, row: 0, columns: 6, rows: 3 },
          }),
        ]),
      );
      const heights = () =>
        [...container.querySelectorAll("canvas")]
          .slice(2)
          .map((canvas) => canvas.style.height);
      layer.reconcile(core, viewport);
      expect(heights()).toEqual(["20px", "20px", "20px"]);
      // Row 1 is now history, which reserves no space, in the same generation.
      layer.reconcile(core, { ...viewport, scrollbackCount: 2 });
      expect(heights().sort()).toEqual(["20px", "40px"]);
    });

    it("skips cells the image does not reach and malformed grids", () => {
      const { layer } = setup();
      const cell = { columns: 1, rows: 1 };
      layer.reconcile(
        coreWith(
          graphics([
            // A 10x10 image in the middle of 100px has nothing on its first row.
            slice({ ...cell, grid: { col: 0, row: 0, columns: 1, rows: 5 } }),
            slice(
              { ...cell, grid: { col: -1, row: 0, columns: 1, rows: 1 } },
              "bad",
            ),
            slice({ ...cell, grid: null, row: 3 }, "plain"),
          ]),
        ),
        viewport,
      );
      const canvases = container.querySelectorAll("canvas");
      expect(canvases).toHaveLength(1);
      expect(canvases[0].style.top).toBe("60px");
    });

    it("asks for whole screens of rows that hold still as history moves", () => {
      const { layer } = setup();
      const getGraphicsState = vi.fn(() => state);
      const range = (
        scrollTop: number,
        scrollbackCount: number,
        dropped = 0,
      ) => {
        layer.reconcile(
          {
            ...coreWith(state),
            getGraphicsState,
            getScrollbackDiscardedCount: () => dropped,
          } as unknown as TerminalCore,
          { ...viewport, scrollTop, scrollbackCount, overscanRows: 1 },
        );
        return (getGraphicsState.mock.lastCall as unknown[])[0];
      };
      expect(range(20 * 20, 100)).toEqual({ start: 16, end: 28 });
      expect(range(21 * 20, 100)).toEqual({ start: 20, end: 28 });
      // One more discarded row moves every row, and the range with them.
      expect(range(20 * 20, 100, 1)).toEqual({ start: 19, end: 27 });
      // All of the active screen is included when any of it is in view.
      expect(range(8 * 20, 8)).toEqual({ start: 4, end: 16 });
    });
  });
});
