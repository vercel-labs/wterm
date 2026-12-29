import { expect, test, type Page } from "@playwright/test";

const DIACRITICS = [..."\u0305\u030d\u030e\u0310\u0312\u033d\u033e\u033f"];

async function write(page: Page, value: string) {
  await page.evaluate(
    (data) => window.ptyHarness.replayWrite(data, 1),
    Buffer.from(value).toString("base64"),
  );
  await page.evaluate(() => window.ptyHarness.frame());
}

/** Pixel at the center of a terminal cell, read from the canvas covering it. */
function pixel(page: Page, row: number, col: number) {
  return page.evaluate(
    ([row, col]) => {
      const grid = document
        .querySelector(".term-row:not(.term-scrollback-row)")!
        .getBoundingClientRect();
      const width = parseFloat(
        getComputedStyle(document.querySelector(".wterm")!).getPropertyValue(
          "--term-cell-width",
        ),
      );
      const x = grid.left + (col + 0.5) * width;
      const y = grid.top + (row + 0.5) * grid.height;
      for (const canvas of document.querySelectorAll<HTMLCanvasElement>(
        "canvas.term-image",
      )) {
        const box = canvas.getBoundingClientRect();
        if (x < box.left || x >= box.right || y < box.top || y >= box.bottom)
          continue;
        const data = canvas
          .getContext("2d")!
          .getImageData(
            Math.floor(((x - box.left) * canvas.width) / box.width),
            Math.floor(((y - box.top) * canvas.height) / box.height),
            1,
            1,
          ).data;
        return [...data];
      }
      return null;
    },
    [row, col],
  );
}

test("ghostty draws Kitty images at Unicode placeholder cells", async ({
  page,
}) => {
  await page.goto("/?core=ghostty&mode=replay");
  await expect(page.locator("#status")).toHaveText("Replay ready");

  // 80x80 quadrants: red, green / blue, white. Cells are about twice as tall
  // as wide, so an 8x4 grid shows the image nearly edge to edge.
  const size = 80;
  const rgb = Buffer.alloc(size * size * 3);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const right = x >= size / 2;
      const bottom = y >= size / 2;
      const color = bottom
        ? right
          ? [255, 255, 255]
          : [0, 0, 255]
        : right
          ? [0, 255, 0]
          : [255, 0, 0];
      rgb.set(color, (y * size + x) * 3);
    }
  }
  const chunks = rgb.toString("base64").match(/.{1,4096}/g)!;
  const image = chunks
    .map((chunk, i) => {
      const more = i < chunks.length - 1 ? 1 : 0;
      const keys =
        i === 0
          ? `a=T,U=1,q=2,f=24,s=${size},v=${size},i=42,c=8,r=4,m=${more}`
          : `m=${more}`;
      return `\x1b_G${keys};${chunk}\x1b\\`;
    })
    .join("");
  // Spell out both coordinates: a cell that omits them continues from the cell
  // to its left, which stops working once text overwrites that cell.
  const rows = DIACRITICS.slice(0, 4)
    .map((row) => {
      const cells = DIACRITICS.map((col) => `\u{10eeee}${row}${col}`).join("");
      return `  \x1b[38;5;42m${cells}\x1b[39m|`;
    })
    .join("\r\n");
  await write(page, `\x1b[?25l${image}${rows}`);

  const canvases = page.locator("canvas.term-image");
  await expect(canvases).toHaveCount(1);
  const RED = [255, 0, 0, 255];
  const GREEN = [0, 255, 0, 255];
  const BLUE = [0, 0, 255, 255];
  const WHITE = [255, 255, 255, 255];
  expect(await pixel(page, 1, 4)).toEqual(RED);
  expect(await pixel(page, 1, 7)).toEqual(GREEN);
  expect(await pixel(page, 2, 4)).toEqual(BLUE);
  expect(await pixel(page, 2, 7)).toEqual(WHITE);
  expect(await pixel(page, 1, 10)).toBeNull();
  // The placeholder characters themselves are not drawn as text.
  expect(await page.locator(".term-row").first().textContent()).not.toContain(
    "\u{10eeee}",
  );
  await page.screenshot({ path: test.info().outputPath("placeholders.png") });

  // Text drawn over the image, as a popup would be, cuts a hole in it.
  await write(page, "\x1b[2;4Hhello\x1b[m");
  expect(await pixel(page, 1, 4)).toBeNull();
  expect(await pixel(page, 1, 9)).toEqual(GREEN);
  expect(await pixel(page, 2, 4)).toEqual(BLUE);

  // Scrolling moves the image with its cells.
  await write(page, "\x1b[H\x1bM");
  expect(await pixel(page, 3, 4)).toEqual(BLUE);
  expect(await pixel(page, 3, 7)).toEqual(WHITE);

  await write(page, "\x1b[2J");
  await expect(canvases).toHaveCount(0);
});

test("ghostty keeps placeholders on their cells below an auto-sized image", async ({
  page,
}) => {
  await page.goto("/?core=ghostty&mode=replay");
  await expect(page.locator("#status")).toHaveText("Replay ready");
  const pixels = Buffer.alloc(30 * 30 * 3, 255).toString("base64");
  const cells = (row: number) =>
    `\x1b[38;5;42m\u{10eeee}${DIACRITICS[row]}${DIACRITICS[0]}\x1b[39m|`;
  // The auto-sized image on the second row moves that row and the next down.
  await write(
    page,
    "\x1b_Ga=T,U=1,q=2,f=24,s=1,v=1,i=42,c=1,r=3;/wAA\x1b\\" +
      `${cells(0)}\r\n${cells(1)}\r\n${cells(2)}` +
      `\x1b[2;4H\x1b_Ga=T,C=1,q=2,f=24,s=30,v=30,i=7;${pixels}\x1b\\`,
  );
  const boxes = await page.evaluate(() => {
    const tops = (selector: string) =>
      [...document.querySelectorAll(selector)].map((element) => {
        const { top, bottom } = element.getBoundingClientRect();
        return { top: Math.round(top), bottom: Math.round(bottom) };
      });
    return {
      rows: tops(".term-row:not(.term-scrollback-row)").slice(0, 3),
      canvases: tops("canvas.term-image"),
    };
  });
  expect(boxes.rows[1].top - boxes.rows[0].bottom).toBeGreaterThanOrEqual(29);
  // The slice is cut where the rows part, and its lower piece moves with them.
  expect(boxes.canvases.at(-1)).toEqual({
    top: boxes.rows[1].top,
    bottom: boxes.rows[2].bottom,
  });
});
