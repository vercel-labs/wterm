import { expect, it } from "vitest";
import { trackNativeSelection } from "../native-selection.js";

it("paints a backward selection to the row edges without changing native text", () => {
  const grid = document.createElement("div");
  document.body.append(grid);
  const rows = ["first", "     ", "third"].map((text, index) => {
    const row = document.createElement("div");
    row.className = "term-row";
    row.textContent = text;
    row.getBoundingClientRect = () => new DOMRect(0, index * 20, 50, 20);
    grid.append(row);
    return row;
  });
  const selection = document.getSelection()!;
  const stop = trackNativeSelection(grid);
  // jsdom has no layout. The caret is shorter than its row, as in Firefox.
  const original = Range.prototype.getBoundingClientRect;
  Range.prototype.getBoundingClientRect = function () {
    return new DOMRect(this.startOffset * 10, 3, 0, 14);
  };
  try {
    selection.setBaseAndExtent(rows[2].firstChild!, 3, rows[0].firstChild!, 1);
    document.dispatchEvent(new Event("selectionchange"));
    expect(selection.toString()).toBe("irst     thi");
    expect(grid.style.getPropertyValue("--term-selection-shape")).toBe(
      "polygon(10px 0px, 100% 0px, 100% 40px, 30px 40px, 30px 60px, 0 60px, 0 20px, 10px 20px)",
    );
    selection.removeAllRanges();
    document.dispatchEvent(new Event("selectionchange"));
    expect(grid.style.getPropertyValue("--term-selection-shape")).toBe("");
  } finally {
    Range.prototype.getBoundingClientRect = original;
    stop();
    grid.remove();
  }
});
