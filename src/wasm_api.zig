const terminal_mod = @import("terminal.zig");
const grid_mod = @import("grid.zig");
const cell_mod = @import("cell.zig");
const scrollback_mod = @import("scrollback.zig");
const hyperlink_mod = @import("hyperlink.zig");

const Terminal = terminal_mod.Terminal;
const StateDescriptor = terminal_mod.StateDescriptor;

var terminal: Terminal = undefined;
var scrollback: scrollback_mod.Scrollback = .{};
var alt_grid: grid_mod.Grid = .{};
var input_buffer: [8192]u8 = undefined;
var initialized: bool = false;
var descriptor: StateDescriptor = undefined;

fn syncDescriptor() void {
    const g = &terminal.grid;
    descriptor = .{
        .version = 1, .cols = terminal.cols, .rows = terminal.rows, .stride = g.stride, .row_mask = g.capacity_rows - 1, .top_row = g.top_row,
        .cells_ptr = @truncate(@intFromPtr(g.cells.ptr)), .dirty_ptr = @truncate(@intFromPtr(g.dirty.ptr)), .row_ids_ptr = @truncate(@intFromPtr(g.row_ids.ptr)),
        .colors_ptr = @truncate(@intFromPtr(&terminal.colors.rgb)), .colors_count = terminal.colors.count, .write_buf_ptr = @truncate(@intFromPtr(&input_buffer)), .cursor_row = terminal.cursor_row, .cursor_col = terminal.cursor_col, .cursor_flags = @as(u32, @intFromEnum(terminal.cursor_shape)) | (@as(u32, @intFromBool(terminal.cursor_visible)) << 3) | (@as(u32, @intFromBool(terminal.cursor_blinking)) << 4),
    };
}

// -- Lifecycle --

export fn init(cols: u32, rows: u32) void {
    const c: u16 = if (cols > grid_mod.MAX_COLS) grid_mod.MAX_COLS else if (cols == 0) 1 else @intCast(cols);
    const r: u16 = if (rows > grid_mod.MAX_ROWS) grid_mod.MAX_ROWS else if (rows == 0) 1 else @intCast(rows);
    if (initialized) {
        terminal.reset(c, r);
        alt_grid.deinit();
    } else {
        terminal = Terminal.init(c, r);
    }
    terminal.hyperlinks.reset();
    terminal.clusters.reset();
    terminal.colors.reset();
    terminal.scrollback = &scrollback;
    terminal.alt_grid = &alt_grid;
    scrollback.reset();
    initialized = true;
    terminal.grid.normalize();
    syncDescriptor();
}

export fn resizeTerminal(cols: u32, rows: u32) void {
    const c: u16 = if (cols > grid_mod.MAX_COLS) grid_mod.MAX_COLS else if (cols == 0) 1 else @intCast(cols);
    const r: u16 = if (rows > grid_mod.MAX_ROWS) grid_mod.MAX_ROWS else if (rows == 0) 1 else @intCast(rows);
    terminal.resize(c, r);
    syncDescriptor();
}

// -- Input --

export fn getWriteBuffer() [*]u8 {
    return &input_buffer;
}

export fn writeBytes(len: u32) void {
    const n = if (len > input_buffer.len) input_buffer.len else len;
    terminal.write(input_buffer[0..n]);
    syncDescriptor();
}

// -- Theme --

/// Host theme defaults for OSC 10 and OSC 11 queries and mode 2031, as 0xRRGGBB.
/// A nonzero `quiet` skips the mode 2031 change report.
export fn setThemeColors(foreground: u32, background: u32, quiet: u32) void {
    terminal.setThemeColors(foreground, background, quiet == 0);
}

// -- Grid data --

export fn getDescriptorPtr() [*]const u32 {
    syncDescriptor();
    return @ptrCast(&descriptor);
}

export fn getGridPtr() [*]const u8 {
    terminal.grid.normalize();
    syncDescriptor();
    return @ptrCast(terminal.grid.cells.ptr);
}

export fn getDirtyPtr() [*]const u8 {
    terminal.grid.normalize();
    syncDescriptor();
    return @ptrCast(terminal.grid.dirty.ptr);
}

/// Return the live row identity, or zero for an invalid row or exhausted identities.
export fn getRowId(row: u32) u32 {
    if (row >= terminal.rows) return 0;
    return terminal.grid.getRowId(@intCast(row));
}

export fn clearDirty() void {
    terminal.grid.clearDirty();
    syncDescriptor();
}

// -- Terminal state --

export fn getCursorRow() u32 {
    return terminal.cursor_row;
}

export fn getCursorCol() u32 {
    return terminal.cursor_col;
}

export fn getCursorVisible() u32 {
    return if (terminal.cursor_visible) 1 else 0;
}

export fn getCursorShape() u32 {
    return @intFromEnum(terminal.cursor_shape);
}

export fn getCursorBlinking() u32 {
    return if (terminal.cursor_blinking) 1 else 0;
}

export fn getCols() u32 {
    return terminal.cols;
}

export fn getRows() u32 {
    return terminal.rows;
}

export fn getCursorKeysApp() u32 {
    return if (terminal.cursor_keys_app) 1 else 0;
}

export fn getBracketedPaste() u32 {
    return if (terminal.bracketed_paste) 1 else 0;
}

export fn getUsingAltScreen() u32 {
    return if (terminal.using_alt_screen) 1 else 0;
}

export fn getMouseTracking() u32 {
    return terminal.mouse_tracking;
}

export fn getMouseSgr() u32 {
    return if (terminal.mouse_encoding == .sgr) 1 else 0;
}

export fn getMouseEncoding() u32 {
    return @intFromEnum(terminal.mouse_encoding);
}

export fn getFocusEvents() u32 {
    return if (terminal.focus_events) 1 else 0;
}

export fn getSynchronizedOutput() u32 {
    return if (terminal.synchronized_output) 1 else 0;
}

export fn getSynchronizedOutputGeneration() u32 {
    return terminal.synchronized_output_generation;
}

/// 2 while xterm modifyOtherKeys level 2 is active, otherwise 0.
export fn getModifyOtherKeys() u32 {
    return if (terminal.modify_other_keys_2) 2 else 0;
}

export fn getKittyKeyboardFlags() u32 {
    return terminal.kittyKeyboardFlags();
}

// -- Title --

export fn getTitlePtr() [*]const u8 {
    return &terminal.title_buf;
}

export fn getTitleLen() u32 {
    return terminal.title_len;
}

export fn getTitleChanged() u32 {
    if (terminal.title_changed) {
        terminal.title_changed = false;
        return 1;
    }
    return 0;
}

export fn getBellCount() u32 {
    const count = terminal.bell_count;
    terminal.bell_count = 0;
    return count;
}

export fn getLinkUriPtr(index: u32) [*]const u8 {
    const entry = terminal.hyperlinks.get(@intCast(index)) orelse return &input_buffer;
    return &entry.uri;
}

export fn getLinkUriLen(index: u32) u32 {
    const entry = terminal.hyperlinks.get(@intCast(index)) orelse return 0;
    return entry.uri_len;
}

export fn getLinkIdPtr(index: u32) [*]const u8 {
    const entry = terminal.hyperlinks.get(@intCast(index)) orelse return &input_buffer;
    return &entry.id;
}

export fn getLinkIdLen(index: u32) u32 {
    const entry = terminal.hyperlinks.get(@intCast(index)) orelse return 0;
    return entry.id_len;
}

export fn getHyperlinkCapacity() u32 {
    return hyperlink_mod.MAX_LINKS;
}

export fn getHyperlinkCount() u32 {
    return terminal.hyperlinks.count;
}

export fn getHyperlinkRejectedCount() u32 {
    return terminal.hyperlinks.rejected;
}

/// UTF-8 bytes of a grapheme cluster; `index` is a cell char with its cluster bit cleared.
export fn getClusterPtr(index: u32) [*]const u8 {
    const bytes = terminal.clusters.get(index) orelse return &input_buffer;
    return bytes.ptr;
}

export fn getClusterLen(index: u32) u32 {
    const bytes = terminal.clusters.get(index) orelse return 0;
    return @intCast(bytes.len);
}

/// Returns 0xRRGGBB for a truecolor cell index, or 0xFFFFFFFF when the index is not a truecolor entry.
export fn getColorRgb(index: u32) u32 {
    if (index > 0xffff) return 0xffffffff;
    return terminal.colors.get(@intCast(index)) orelse 0xffffffff;
}

// -- Scrollback --

/// Lines of history to keep, newest first. Returns 0 when the new history
/// could not be allocated, leaving the previous limit in place.
export fn setScrollbackLines(lines: u32) u32 {
    return @intFromBool(scrollback.setLimit(lines));
}

export fn getScrollbackCount() u32 {
    return scrollback.count;
}

export fn getScrollbackClearCount() u32 {
    return scrollback.clears;
}

export fn getScrollbackDiscardedCount() u32 {
    return scrollback.discarded;
}

var scrollback_line_buf: [grid_mod.MAX_COLS * cell_mod.Cell.BYTE_SIZE]u8 = undefined;

export fn getScrollbackLine(offset: u32) [*]const u8 {
    const line = scrollback.getLine(offset);
    if (line) |l| {
        return @ptrCast(l.cells.ptr);
    }
    return &scrollback_line_buf;
}

export fn getScrollbackLineLen(offset: u32) u32 {
    const line = scrollback.getLine(offset);
    if (line) |l| {
        return l.len;
    }
    return 0;
}

// -- Response buffer (for DSR replies) --

export fn getResponsePtr() [*]const u8 {
    return terminal.responsePtr();
}

export fn getResponseLen() u32 {
    return terminal.responseLen();
}

export fn clearResponse() void {
    terminal.popResponse();
}

// -- Debug log (unhandled sequences ring buffer) --

export fn getDebugLogPtr() [*]const u8 {
    return @ptrCast(&terminal.debug_log);
}

export fn getDebugLogCount() u32 {
    return terminal.debug_log_count;
}

export fn getDebugLogEntrySize() u32 {
    return @sizeOf(terminal_mod.DebugLogEntry);
}

export fn getDebugLogMax() u32 {
    return terminal_mod.DEBUG_LOG_MAX;
}

// -- Constants --

export fn getCellSize() u32 {
    return cell_mod.Cell.BYTE_SIZE;
}

export fn getMaxCols() u32 {
    return grid_mod.MAX_COLS;
}

export fn getGridStride() u32 {
    return terminal.grid.stride;
}
