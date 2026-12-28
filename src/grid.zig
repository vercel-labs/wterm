const std = @import("std");
const cell_mod = @import("cell.zig");
const Cell = cell_mod.Cell;

pub const MAX_COLS: u16 = 1024;
pub const MAX_ROWS: u16 = 512;
pub const allocator = if (@import("builtin").target.cpu.arch == .wasm32)
    std.heap.wasm_allocator
else
    std.heap.page_allocator;

var next_row_id: u32 = 1;

fn freshRowId() u32 {
    if (next_row_id == 0) return 0;
    const id = next_row_id;
    next_row_id +%= 1;
    return id;
}

fn grownCapacity(current: u16, needed: u16, maximum: u16) u16 {
    std.debug.assert(needed <= maximum);
    var capacity: u16 = if (current == 0) 1 else current;
    while (capacity < needed) capacity = @min(capacity * 2, maximum);
    return capacity;
}

/// Wide cells and their continuations stay paired within each visible row.
/// Column edits blank split pairs without changing the requested shift.
/// Row markers in `Grid.wrapped` and `ScrollbackLine.wrapped`.
pub const WRAPPED: u8 = 1;
/// Wrapped, and the last cell is padding left by a wide glyph that moved on.
pub const WRAPPED_PADDED: u8 = 2;

pub const Grid = struct {
    cells: []Cell = undefined,
    dirty: []u8 = undefined,
    /// 1 when the row's content continues on the next row through autowrap.
    wrapped: []u8 = undefined,
    row_ids: []u32 = undefined,
    stride: u16 = 0,
    capacity_rows: u16 = 0,
    /// Physical row holding logical row 0. Full-screen scrolls advance it
    /// instead of moving memory; normalize() restores 0 before JS reads.
    top_row: u16 = 0,
    cols: u16 = 0,
    rows: u16 = 0,

    pub fn init(cols: u16, rows: u16) Grid {
        var g = Grid{};
        g.reset(cols, rows);
        return g;
    }

    pub fn deinit(self: *Grid) void {
        if (self.stride != 0) {
            allocator.free(self.cells);
            allocator.free(self.dirty);
            allocator.free(self.wrapped);
            allocator.free(self.row_ids);
        }
        self.* = .{};
    }

    pub fn ensureCapacity(self: *Grid, cols: u16, rows: u16) error{OutOfMemory}!void {
        // A size change must start from physical row 0, or rows past the old
        // window can run off the end of the buffer, also on a hidden screen.
        self.normalize();
        const stride = grownCapacity(self.stride, cols, MAX_COLS);
        const slack_rows: u16 = @min(@as(u32, rows) * 2, MAX_ROWS);
        const capacity_rows = grownCapacity(self.capacity_rows, slack_rows, MAX_ROWS);
        if (stride == self.stride and capacity_rows == self.capacity_rows) return;

        const cells = try allocator.alloc(Cell, @as(usize, stride) * capacity_rows);
        errdefer allocator.free(cells);
        const dirty = try allocator.alloc(u8, capacity_rows);
        errdefer allocator.free(dirty);
        const row_ids = try allocator.alloc(u32, capacity_rows);
        errdefer allocator.free(row_ids);
        @memset(dirty, 1);
        @memset(row_ids, 0);
        const wrapped = try allocator.alloc(u8, capacity_rows);
        errdefer allocator.free(wrapped);
        @memset(wrapped, 0);

        var r: u16 = 0;
        while (r < self.rows) : (r += 1) {
            const start = @as(usize, r) * stride;
            @memcpy(cells[start .. start + self.cols], self.rowConst(r)[0..self.cols]);
            dirty[r] = self.dirty[r];
            wrapped[r] = self.wrapped[r];
            row_ids[r] = self.row_ids[r];
        }
        if (self.stride != 0) {
            allocator.free(self.cells);
            allocator.free(self.dirty);
            allocator.free(self.row_ids);
            allocator.free(self.wrapped);
        }
        self.cells = cells;
        self.dirty = dirty;
        self.row_ids = row_ids;
        self.wrapped = wrapped;
        self.stride = stride;
        self.capacity_rows = capacity_rows;
        self.top_row = 0;
    }

    pub fn getRow(self: *Grid, index: u16) []Cell {
        const start = (@as(usize, self.top_row) + index) * self.stride;
        return self.cells[start .. start + self.stride];
    }

    pub fn rowConst(self: *const Grid, index: u16) []const Cell {
        const start = (@as(usize, self.top_row) + index) * self.stride;
        return self.cells[start .. start + self.stride];
    }

    /// Reset an existing grid in-place while retaining its allocated capacity.
    pub fn reset(self: *Grid, cols: u16, rows: u16) void {
        self.ensureCapacity(cols, rows) catch @panic("terminal grid allocation failed");
        self.cols = cols;
        self.rows = rows;
        self.clear();
    }

    /// Resize an inactive screen, retaining cells in the shared top-left area.
    pub fn resizeView(self: *Grid, cols: u16, rows: u16) void {
        self.normalize();
        const old_cols = self.cols;
        const old_rows = self.rows;
        self.cols = cols;
        self.rows = rows;
        var r: u16 = 0;
        while (r < rows) : (r += 1) {
            if (r >= old_rows) {
                self.clearRow(r);
            } else {
                if (cols > old_cols) @memset(self.getRow(r)[old_cols..cols], Cell{});
                if (cols != old_cols or r + 1 == rows) self.wrapped[r] = 0;
                self.sanitizeWideRowWidth(r, cols, Cell{});
                self.dirty[r] = 1;
            }
        }
    }

    pub fn getCell(self: *const Grid, row: u16, col: u16) Cell {
        if (row >= self.rows or col >= self.cols) return Cell{};
        return self.rowConst(row)[col];
    }

    pub fn setCell(self: *Grid, row: u16, col: u16, cell: Cell) void {
        if (row >= self.rows or col >= self.cols) return;
        self.getRow(row)[col] = cell;
        self.dirty[row] = 1;
        // A write to the last column replaces any wide-glyph padding there.
        if (col + 1 == self.cols and self.wrapped[row] == WRAPPED_PADDED) self.wrapped[row] = WRAPPED;
    }

    pub fn clear(self: *Grid) void {
        var r: u16 = 0;
        while (r < self.rows) : (r += 1) {
            self.clearRow(r);
        }
    }

    pub fn clearRow(self: *Grid, row: u16) void {
        self.clearRowAs(row, Cell{});
    }

    pub fn clearRowAs(self: *Grid, row: u16, blank: Cell) void {
        if (row >= self.rows) return;
        var c: u16 = 0;
        while (c < self.cols) : (c += 1) {
            self.getRow(row)[c] = blank;
        }
        self.dirty[row] = 1;
        self.wrapped[row] = 0;
        self.row_ids[row] = freshRowId();
    }

    pub fn clearRange(self: *Grid, row: u16, start_col: u16, end_col: u16) void {
        _ = self.clearRangeAs(row, start_col, end_col, Cell{});
    }

    /// Returns whether the erase covers the whole row after expanding wide cells.
    pub fn clearRangeAs(self: *Grid, row: u16, start_col: u16, end_col: u16, blank: Cell) bool {
        if (row >= self.rows) return false;
        var start = if (start_col > self.cols) self.cols else start_col;
        var end = if (end_col > self.cols) self.cols else end_col;

        if (start < end) {
            if (start < self.cols and self.getRow(row)[start].width == cell_mod.WIDTH_CONTINUATION and start > 0) {
                start -= 1;
            }
            if (end < self.cols and self.getRow(row)[end].width == cell_mod.WIDTH_CONTINUATION) {
                end += 1;
            } else if (end > 0 and end < self.cols and self.getRow(row)[end - 1].width == cell_mod.WIDTH_WIDE) {
                end += 1;
            }
        }

        var c = start;
        while (c < end) : (c += 1) {
            self.getRow(row)[c] = blank;
        }
        self.dirty[row] = 1;
        if (end >= self.cols) self.wrapped[row] = 0;
        const full = start == 0 and end == self.cols;
        if (full) self.row_ids[row] = freshRowId();
        return full;
    }

    pub fn clearWideCellAt(self: *Grid, row: u16, col: u16, blank: Cell) void {
        if (row >= self.rows or col >= self.cols) return;
        const cell = self.getRow(row)[col];
        if (cell.width == cell_mod.WIDTH_CONTINUATION) {
            if (col > 0 and self.getRow(row)[col - 1].width == cell_mod.WIDTH_WIDE) {
                self.getRow(row)[col - 1] = blank;
            }
            self.getRow(row)[col] = blank;
            self.dirty[row] = 1;
            return;
        }
        if (cell.width == cell_mod.WIDTH_WIDE) {
            self.getRow(row)[col] = blank;
            if (col + 1 < self.cols and self.getRow(row)[col + 1].width == cell_mod.WIDTH_CONTINUATION) {
                self.getRow(row)[col + 1] = blank;
            }
            self.dirty[row] = 1;
        }
    }

    /// Repair a row so no wide cell lacks its continuation and no continuation
    /// lacks its wide cell, considering only the first `width` columns.
    ///
    /// The width argument matters when a row is about to be stored at a
    /// narrower width than the grid it came from: a pair straddling that
    /// boundary must be blanked before the prefix is copied, or the copy keeps
    /// a wide cell whose continuation was left behind.
    pub fn sanitizeWideRowWidth(self: *Grid, row: u16, width: u16, blank: Cell) void {
        var c: u16 = 0;
        var changed = false;
        while (c < width) {
            const cell = self.getRow(row)[c];
            if (cell.width == cell_mod.WIDTH_CONTINUATION) {
                if (c == 0 or self.getRow(row)[c - 1].width != cell_mod.WIDTH_WIDE) {
                    self.getRow(row)[c] = blank;
                    changed = true;
                }
                c += 1;
            } else if (cell.width == cell_mod.WIDTH_WIDE) {
                if (c + 1 >= width or self.getRow(row)[c + 1].width != cell_mod.WIDTH_CONTINUATION) {
                    self.getRow(row)[c] = blank;
                    changed = true;
                    c += 1;
                } else {
                    c += 2;
                }
            } else {
                if (cell.width != cell_mod.WIDTH_NARROW) {
                    self.getRow(row)[c].width = cell_mod.WIDTH_NARROW;
                    changed = true;
                }
                c += 1;
            }
        }
        if (changed) self.dirty[row] = 1;
    }

    /// Delete exactly `count` columns, blanking any wide pair split by the
    /// deletion before shifting. Repairing only after the shift could join
    /// halves of two different wide characters into a seemingly valid pair.
    pub fn deleteCells(self: *Grid, row: u16, start: u16, count: u16, blank: Cell) bool {
        if (row >= self.rows or start >= self.cols or count == 0) return false;
        const n = @min(count, self.cols - start);
        if (self.clearRangeAs(row, start, start + n, blank)) return true;
        var col = start;
        while (col + n < self.cols) : (col += 1) {
            self.getRow(row)[col] = self.getRow(row)[col + n];
        }
        while (col < self.cols) : (col += 1) {
            self.getRow(row)[col] = blank;
        }
        return false;
    }

    /// Insert exactly `count` columns at `start`, clearing wide pairs split
    /// by the insertion point or the right edge without moving either boundary.
    pub fn insertCells(self: *Grid, row: u16, start: u16, count: u16, blank: Cell) bool {
        if (row >= self.rows or start >= self.cols or count == 0) return false;
        const n = @min(count, self.cols - start);
        if (self.getRow(row)[start].width == cell_mod.WIDTH_CONTINUATION) {
            self.clearWideCellAt(row, start, blank);
        }
        if (self.clearRangeAs(row, self.cols - n, self.cols, blank)) return true;
        var col = self.cols;
        while (col > start + n) {
            col -= 1;
            self.getRow(row)[col] = self.getRow(row)[col - n];
        }
        col = start;
        while (col < start + n) : (col += 1) {
            self.getRow(row)[col] = blank;
        }
        return false;
    }

    pub fn scrollUp(self: *Grid, top: u16, bottom: u16, count: u16, blank: Cell) void {
        if (count == 0 or top >= bottom) return;
        const n = if (count > bottom - top) bottom - top else count;

        if (top == 0 and bottom == self.rows) {
            if (@as(u32, self.top_row) + n + self.rows > self.capacity_rows) self.normalize();
            if (@as(u32, self.top_row) + n + self.rows <= self.capacity_rows) {
                self.top_row += n;
                std.mem.copyForwards(u8, self.dirty[0 .. self.rows - n], self.dirty[n..self.rows]);
                std.mem.copyForwards(u32, self.row_ids[0 .. self.rows - n], self.row_ids[n..self.rows]);
                std.mem.copyForwards(u8, self.wrapped[0 .. self.rows - n], self.wrapped[n..self.rows]);
                var r: u16 = self.rows - n;
                while (r < self.rows) : (r += 1) self.clearRowAs(r, blank);
                return;
            }
        }

        var row = top;
        while (row + n < bottom) : (row += 1) {
            @memcpy(self.getRow(row)[0..self.cols], self.getRow(row + n)[0..self.cols]);
            self.dirty[row] = self.dirty[row + n];
            self.row_ids[row] = self.row_ids[row + n];
            self.wrapped[row] = self.wrapped[row + n];
        }
        while (row < bottom) : (row += 1) {
            self.clearRowAs(row, blank);
        }
    }

    /// Advance live row identities for `count` skipped upward scrolls whose
    /// visible cells already match the settled state of `[top, bottom)`.
    pub fn advanceScrollRowIds(self: *Grid, top: u16, bottom: u16, count: u32) void {
        if (count == 0 or top >= bottom) return;
        const height: u32 = bottom - top;
        const n: u16 = if (count >= height) bottom - top else @intCast(count);
        if (n < bottom - top) {
            std.mem.copyForwards(u32, self.row_ids[top .. bottom - n], self.row_ids[top + n .. bottom]);
        }
        var d: u16 = top;
        while (d < bottom - n) : (d += 1) self.dirty[d] = 1;
        var r: u16 = bottom - n;
        while (r < bottom) : (r += 1) {
            self.row_ids[r] = freshRowId();
            self.dirty[r] = 1;
        }
    }

    /// Move the visible window back to physical row 0 so `cells.ptr` addresses
    /// logical row 0, the layout the host reads.
    pub fn normalize(self: *Grid) void {
        if (self.top_row == 0) return;
        const len = @as(usize, self.rows) * self.stride;
        const start = @as(usize, self.top_row) * self.stride;
        std.mem.copyForwards(Cell, self.cells[0..len], self.cells[start .. start + len]);
        self.top_row = 0;
    }

    pub fn scrollDown(self: *Grid, top: u16, bottom: u16, count: u16, blank: Cell) void {
        if (count == 0 or top >= bottom) return;
        const n = if (count > bottom - top) bottom - top else count;
        const span = bottom - top - n;

        var i: u16 = 0;
        while (i < span) : (i += 1) {
            const dst = bottom - 1 - i;
            const src = dst - n;
            @memcpy(self.getRow(dst)[0..self.cols], self.getRow(src)[0..self.cols]);
            self.dirty[dst] = self.dirty[src];
            self.row_ids[dst] = self.row_ids[src];
            self.wrapped[dst] = self.wrapped[src];
        }
        var row = top;
        while (row < top + n) : (row += 1) {
            self.clearRowAs(row, blank);
        }
    }

    pub fn clearDirty(self: *Grid) void {
        var r: u16 = 0;
        while (r < self.rows) : (r += 1) {
            self.dirty[r] = 0;
        }
    }
};

test "exhausted row identities disable reuse instead of wrapping" {
    const saved_next_row_id = next_row_id;
    defer next_row_id = saved_next_row_id;
    var grid = Grid.init(2, 2);
    defer grid.deinit();
    next_row_id = std.math.maxInt(u32);
    grid.clearRow(0);
    const final_id = grid.row_ids[0];
    grid.clearRow(1);
    try std.testing.expectEqual(@as(u32, 0), grid.row_ids[1]);
    grid.scrollUp(0, 2, 1, Cell{});
    try std.testing.expectEqual(@as(u32, 0), grid.row_ids[0]);
    try std.testing.expectEqual(@as(u32, 0), grid.row_ids[1]);
    try std.testing.expect(final_id != grid.row_ids[1]);
}
