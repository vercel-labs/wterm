// Some browsers only highlight glyphs. Paint the full cell height without
// touching the native range or mounting the rows between its endpoints.
export function trackNativeSelection(grid: HTMLElement): () => void {
  const doc = grid.ownerDocument;
  const changes = new MutationObserver(paint);
  const resize = new ResizeObserver(paint);

  function clear() {
    if (!grid.classList.contains("term-native-selection")) return;
    changes.disconnect();
    resize.disconnect();
    grid.classList.remove("term-native-selection");
    grid.style.removeProperty("--term-selection-shape");
  }

  function paint() {
    const selection = doc.getSelection();
    if (!selection || selection.isCollapsed || selection.rangeCount !== 1)
      return clear();
    const range = selection.getRangeAt(0);
    if (!grid.contains(range.commonAncestorContainer)) return clear();
    const first = endpoint(range, true);
    const last = endpoint(range, false);
    if (!first || !last) return clear();

    const bounds = grid.getBoundingClientRect();
    const x1 = first.x - bounds.left;
    const x2 = last.x - bounds.left;
    const top = first.row.top - bounds.top;
    const bottom = last.row.bottom - bounds.top;
    const firstBottom = first.row.bottom - bounds.top;
    const lastTop = last.row.top - bounds.top;
    const shape =
      top === lastTop
        ? `inset(${top}px calc(100% - ${Math.max(x1, x2)}px) calc(100% - ${bottom}px) ${Math.min(x1, x2)}px)`
        : `polygon(${x1}px ${top}px, 100% ${top}px, 100% ${lastTop}px, ${x2}px ${lastTop}px, ${x2}px ${bottom}px, 0 ${bottom}px, 0 ${firstBottom}px, ${x1}px ${firstBottom}px)`;
    grid.style.setProperty("--term-selection-shape", shape);
    if (!grid.classList.contains("term-native-selection")) {
      grid.classList.add("term-native-selection");
      changes.observe(grid, {
        childList: true,
        characterData: true,
        subtree: true,
      });
      resize.observe(grid);
    }
  }

  doc.addEventListener("selectionchange", paint);
  return () => {
    doc.removeEventListener("selectionchange", paint);
    clear();
  };
}

function endpoint(range: Range, start: boolean) {
  const caret = range.cloneRange();
  caret.collapse(start);
  const row = caret.startContainer.parentElement?.closest(".term-row");
  if (!row || !caret.getBoundingClientRect) return null;
  const rect = caret.getBoundingClientRect();
  return rect.height
    ? { x: rect.left, row: row.getBoundingClientRect() }
    : null;
}
