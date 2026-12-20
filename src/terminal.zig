const std = @import("std");
const cell_mod = @import("cell.zig");
const grid_mod = @import("grid.zig");
const parser_mod = @import("parser.zig");
const scrollback_mod = @import("scrollback.zig");
const hyperlink_mod = @import("hyperlink.zig");
const grapheme_mod = @import("grapheme.zig");
const color_mod = @import("color.zig");
const unicode_width = @import("unicode_width.zig");
const charset_mod = @import("charset.zig");

const Cell = cell_mod.Cell;
const Grid = grid_mod.Grid;
const Parser = parser_mod.Parser;
const Action = parser_mod.Action;
const Scrollback = scrollback_mod.Scrollback;

pub const DEBUG_LOG_MAX: u8 = 32;
pub const RESPONSE_MAX_BYTES: usize = 64;
pub const RESPONSE_QUEUE_MAX: u16 = 2048;

const KittyFlagStack = struct {
    flags: [8]u5 = [_]u5{0} ** 8,
    index: u3 = 0,

    fn current(self: *const KittyFlagStack) u5 {
        return self.flags[self.index];
    }

    fn push(self: *KittyFlagStack, flags: u5) void {
        self.index +%= 1;
        self.flags[self.index] = flags;
    }

    fn pop(self: *KittyFlagStack, count: u16) void {
        if (count >= self.flags.len) {
            self.* = .{};
            return;
        }
        var remaining = count;
        while (remaining > 0) : (remaining -= 1) {
            self.flags[self.index] = 0;
            self.index -%= 1;
        }
    }

    fn set(self: *KittyFlagStack, flags: u5, mode: u16) void {
        switch (mode) {
            1 => self.flags[self.index] = flags,
            2 => self.flags[self.index] |= flags,
            3 => self.flags[self.index] &= ~flags,
            else => {},
        }
    }
};

pub const DebugLogEntry = struct {
    final_byte: u8 = 0,
    private_marker: u8 = 0,
    param_count: u8 = 0,
    _pad: u8 = 0,
    params: [4]u16 = [_]u16{0} ** 4,
};

comptime {
    if (@sizeOf(DebugLogEntry) != 12)
        @compileError("DebugLogEntry size changed — update wasm-bridge.ts entrySize");
}

pub const CursorShape = enum(u8) { block, underline, bar };

pub const StateDescriptor = extern struct {
    version: u32, cols: u32, rows: u32, stride: u32, row_mask: u32, top_row: u32, cells_ptr: u32, dirty_ptr: u32,
    row_ids_ptr: u32, colors_ptr: u32, colors_count: u32, write_buf_ptr: u32, cursor_row: u32, cursor_col: u32, cursor_flags: u32,
};

comptime {
    if (@sizeOf(StateDescriptor) != 60 or @alignOf(StateDescriptor) != 4) @compileError("StateDescriptor must be 15 u32 words");
    for (std.meta.fields(StateDescriptor), 0..) |field, index| if (field.type != u32 or @offsetOf(StateDescriptor, field.name) != index * 4) @compileError("StateDescriptor fields must be contiguous u32 words");
}

pub const MouseEncoding = enum(u8) {
    x10 = 0,
    utf8 = 1,
    sgr = 2,
    urxvt = 3,
    sgr_pixels = 4,
};

// DECSET reports keep independent states even when mouse modes share one
// effective tracking mode or wire encoding.
/// Dark when the relative luminance (Rec. 709 weights) is below one half.
fn isDarkColor(rgb: u32) bool {
    const r: u32 = (rgb >> 16) & 0xff;
    const g: u32 = (rgb >> 8) & 0xff;
    const b: u32 = rgb & 0xff;
    return 2126 * r + 7152 * g + 722 * b < 10000 * 128;
}

fn privateModeBit(mode: u16) ?u4 {
    return switch (mode) {
        47 => 0,
        1000 => 1,
        1002 => 2,
        1003 => 3,
        1005 => 4,
        1006 => 5,
        1015 => 6,
        1016 => 7,
        1047 => 8,
        1048 => 9,
        1049 => 10,
        else => null,
    };
}

// Mouse modes occupy bits 1–7; soft reset leaves alternate-screen state alone.
const mouse_private_mode_bits: u16 = 0x00fe;

/// The code points of the grapheme printed last, as displayed after character
/// set mapping, which REP (`CSI Ps b`) prints again. Any other dispatched
/// command ends it.
const PrintedGraphic = struct {
    bytes: [grapheme_mod.MAX_CLUSTER_CODEPOINTS * 4]u8 = undefined,
    len: usize = 0,

    fn set(self: *PrintedGraphic, codepoint: u21) void {
        self.len = std.unicode.utf8Encode(codepoint, &self.bytes) catch {
            self.len = 0;
            return;
        };
    }

    fn append(self: *PrintedGraphic, codepoint: u21) void {
        // Keep room for a whole encoding; a grapheme at the cluster limit, like
        // the cell's cluster, stops growing here.
        if (self.bytes.len - self.len < 4) return;
        const n = std.unicode.utf8Encode(codepoint, self.bytes[self.len..]) catch return;
        self.len += n;
    }
};

pub const Terminal = struct {
    grid: Grid,
    parser: Parser = .{},
    scrollback: ?*Scrollback = null,
    hyperlinks: hyperlink_mod.Table = .{},
    clusters: grapheme_mod.ClusterTable = .{},
    /// Segments printed code points; reset by anything that is not a print.
    segmenter: grapheme_mod.Segmenter = .{},
    /// Cell holding the cluster the next code point may extend.
    cluster_row: u16 = 0,
    cluster_col: u16 = 0,
    colors: color_mod.Table = .{},

    cols: u16,
    rows: u16,

    cursor_row: u16 = 0,
    cursor_col: u16 = 0,
    cursor_visible: bool = true,
    cursor_shape: CursorShape = .block,
    cursor_blinking: bool = false,
    wrap_pending: bool = false,
    last_print: ?PrintedGraphic = null,

    saved_cursor_row: u16 = 0,
    saved_cursor_col: u16 = 0,
    /// DECSC snapshots the origin and pending-wrap modes alongside the cursor.
    saved_origin_mode: bool = false,
    saved_wrap_pending: bool = false,
    saved_fg: u16 = cell_mod.DEFAULT_COLOR,
    saved_bg: u16 = cell_mod.DEFAULT_COLOR,
    saved_flags: u8 = 0,

    /// Host theme defaults reported to OSC 10 and OSC 11 queries.
    theme_fg: u32 = 0xd4d4d4,
    theme_bg: u32 = 0x1e1e1e,
    current_fg: u16 = cell_mod.DEFAULT_COLOR,
    current_bg: u16 = cell_mod.DEFAULT_COLOR,
    current_flags: u8 = 0,
    current_link: u16 = 0,

    charset: charset_mod.State = .{},
    // DECSC character-set snapshots belong to their screen.
    saved_charset: [2]charset_mod.State = [_]charset_mod.State{.{}} ** 2,
    alt_saved_charset: charset_mod.State = .{},

    scroll_top: u16 = 0,
    scroll_bottom: u16 = 0,

    auto_wrap: bool = true,
    origin_mode: bool = false,
    /// IRM (`CSI 4 h`): printing shifts the rest of the row to the right.
    insert_mode: bool = false,
    cursor_keys_app: bool = false,
    bracketed_paste: bool = false,
    mouse_tracking: u16 = 0,
    mouse_encoding: MouseEncoding = .x10,
    private_mode_bits: u16 = 0,
    focus_events: bool = false,
    /// Mode 2031: report dark/light changes of the theme background.
    report_color_scheme: bool = false,
    synchronized_output: bool = false,
    synchronized_output_generation: u32 = 0,
    linefeed_mode: bool = false,

    // Alternate screen buffer (pointer to avoid doubling struct size)
    alt_grid: ?*Grid = null,
    alt_saved_cursor_row: u16 = 0,
    alt_saved_cursor_col: u16 = 0,
    alt_saved_cursor_shape: CursorShape = .block,
    alt_saved_fg: u16 = cell_mod.DEFAULT_COLOR,
    alt_saved_bg: u16 = cell_mod.DEFAULT_COLOR,
    alt_saved_flags: u8 = 0,
    alt_saved_link: u16 = 0,
    using_alt_screen: bool = false,
    /// xterm modifyOtherKeys level 2 (`CSI > 4 ; 2 m`); other levels encode as legacy.
    modify_other_keys_2: bool = false,
    primary_kitty_keyboard: KittyFlagStack = .{},
    alternate_kitty_keyboard: KittyFlagStack = .{},

    // Title (from OSC 0 / 2)
    title_buf: [256]u8 = undefined,
    title_len: u16 = 0,
    title_changed: bool = false,

    // BEL controls waiting for the host.
    bell_count: u32 = 0,

    // Bounded FIFO for DSR and similar host-to-application replies.
    // When full, new responses are dropped so accepted responses stay ordered.
    response_queue: [RESPONSE_QUEUE_MAX][RESPONSE_MAX_BYTES]u8 = undefined,
    response_lens: [RESPONSE_QUEUE_MAX]u8 = [_]u8{0} ** RESPONSE_QUEUE_MAX,
    response_head: u16 = 0,
    response_tail: u16 = 0,
    response_count: u16 = 0,

    // Ring buffer of unhandled/ignored CSI sequences for debug introspection
    debug_log: [DEBUG_LOG_MAX]DebugLogEntry = [_]DebugLogEntry{.{}} ** DEBUG_LOG_MAX,
    debug_log_idx: u8 = 0,
    debug_log_count: u32 = 0,

    tab_stops: [grid_mod.MAX_COLS]u8 = initTabStops(),

    pub fn init(cols: u16, rows: u16) Terminal {
        return Terminal{
            .grid = Grid.init(cols, rows),
            .cols = cols,
            .rows = rows,
            .scroll_bottom = rows,
        };
    }

    /// Returns a blank (space) cell carrying only the current SGR background.
    /// Foreground and flags are intentionally omitted: ECMA-48 BCE specifies
    /// that erased cells inherit only the background color, not other attrs.
    fn blankCell(self: *const Terminal) Cell {
        return Cell{ .bg = self.current_bg };
    }

    fn continuationCell(self: *const Terminal) Cell {
        return Cell{
            .char = 0,
            .fg = self.current_fg,
            .bg = self.current_bg,
            .flags = self.current_flags,
            .width = cell_mod.WIDTH_CONTINUATION,
            .link = self.current_link,
        };
    }

    /// Copy a scrollback line back into the viewport, padded or truncated to the
    /// current width. The line was stored at whatever width was current when it
    /// left, which need not be this one.
    fn setRowFromScrollback(
        self: *Terminal,
        row: u16,
        line: *const scrollback_mod.ScrollbackLine,
        width: u16,
    ) void {
        var c: u16 = 0;
        while (c < width) : (c += 1) {
            self.grid.getRow(row)[c] = if (c < line.len) line.cells[c] else Cell{};
        }
        self.grid.sanitizeWideRowWidth(row, width, Cell{});
        self.grid.setDirty(row, 1);
        self.grid.setWrapped(row, line.wrapped);
    }

    /// Rewraps primary-screen history and rows at a new width, moving rows
    /// between scrollback and the grid as their wrapped height changes.
    /// Returns false, changing nothing, when the work buffers cannot be allocated.
    fn reflowPrimary(self: *Terminal, cols: u16, rows: u16) bool {
        const alloc = grid_mod.allocator;
        const sb = self.scrollback.?;
        const old_cols = self.cols;

        // Rows below both the cursor and the last written row are not content.
        var last_row: u16 = self.cursor_row;
        var r: u16 = self.rows;
        while (r > self.cursor_row + 1) {
            r -= 1;
            if (!rowIsBlank(self.grid.rowConst(r)[0..old_cols])) {
                last_row = r;
                break;
            }
        }

        // Join source rows into logical lines.
        var cells: std.ArrayList(Cell) = .empty;
        defer cells.deinit(alloc);
        var starts: std.ArrayList(u32) = .empty;
        defer starts.deinit(alloc);
        var cursor_line: u32 = 0;
        var cursor_offset: u32 = 0;

        const source_count: u32 = sb.count + last_row + 1;
        var line_open = false;
        var i: u32 = 0;
        while (i < source_count) : (i += 1) {
            const src = self.sourceRow(i, old_cols);
            if (!line_open) {
                starts.append(alloc, @intCast(cells.items.len)) catch return false;
                line_open = true;
            }
            if (i == sb.count + self.cursor_row) {
                cursor_line = @intCast(starts.items.len - 1);
                cursor_offset = @as(u32, @intCast(cells.items.len)) - starts.items[starts.items.len - 1] +
                    self.cursor_col + @intFromBool(self.wrap_pending);
            }
            var len = src.cells.len;
            if (src.wrapped != 0) {
                // Only a marked padding cell is dropped; a printed space stays.
                if (src.wrapped == WRAPPED_PADDED and len > 0) len -= 1;
            } else {
                len = trimmedLen(src.cells);
                line_open = false;
            }
            cells.appendSlice(alloc, src.cells[0..len]) catch return false;
        }
        starts.append(alloc, @intCast(cells.items.len)) catch return false;

        // Rewrap at the new width, recording where the cursor lands.
        var out = Rewrap{ .cols = cols };
        defer out.deinit(alloc);
        var cursor_out_row: u32 = 0;
        var cursor_out_col: u32 = 0;
        var cursor_pending = false;

        var li: u32 = 0;
        while (li + 1 < starts.items.len) : (li += 1) {
            const line = cells.items[starts.items[li]..starts.items[li + 1]];
            out.newRow(alloc, 0) catch return false;
            const is_cursor_line = li == cursor_line;
            var col: u32 = 0;
            var ci: u32 = 0;
            while (ci < line.len) {
                var cell = line[ci];
                var take: u32 = 1;
                var span: u32 = 1;
                if (cell.width == cell_mod.WIDTH_WIDE) {
                    if (cols < 2) {
                        cell = Cell{};
                    } else {
                        span = 2;
                    }
                    if (ci + 1 < line.len and line[ci + 1].width == cell_mod.WIDTH_CONTINUATION) take = 2;
                } else if (cell.width == cell_mod.WIDTH_CONTINUATION) {
                    // An orphaned continuation carries no glyph.
                    cell = Cell{};
                }
                if (col + span > cols) {
                    // A wide glyph that does not fit leaves a padding cell.
                    out.newRow(alloc, if (col < cols) WRAPPED_PADDED else WRAPPED) catch return false;
                    col = 0;
                }
                if (is_cursor_line and cursor_offset >= ci and cursor_offset < ci + take) {
                    cursor_out_row = out.lastRow();
                    cursor_out_col = col;
                }
                const row = out.row(out.lastRow());
                row[col] = cell;
                if (span == 2) {
                    row[col + 1] = if (take == 2) line[ci + 1] else Cell{
                        .char = 0,
                        .fg = cell.fg,
                        .bg = cell.bg,
                        .flags = cell.flags,
                        .width = cell_mod.WIDTH_CONTINUATION,
                        .link = cell.link,
                    };
                }
                ci += take;
                col += span;
            }
            if (is_cursor_line and cursor_offset >= line.len) {
                // The cursor sits past the content; extend with blank rows.
                var target = col + (cursor_offset - @as(u32, @intCast(line.len)));
                while (target > cols) {
                    out.newRow(alloc, WRAPPED) catch return false;
                    target -= cols;
                }
                cursor_out_row = out.lastRow();
                if (target == cols) {
                    cursor_out_col = cols - 1;
                    cursor_pending = true;
                } else {
                    cursor_out_col = target;
                }
            }
        }

        const total = out.rowCount();
        // Anchor the output to the bottom so rows below the cursor are kept;
        // a cursor that lands in history stays on the top row.
        const grid_start: u32 = if (total > rows) total - rows else 0;

        const discarded = sb.discarded;
        sb.reset();
        var hr: u32 = 0;
        while (hr < grid_start) : (hr += 1) {
            const row = out.row(hr);
            // A wrapped row keeps its trailing spaces: they belong to the line.
            const marker = out.wrapped.items[hr];
            sb.push(row, if (marker != 0) cols else trimmedLen(row), marker);
        }
        sb.discarded +%= discarded;

        self.cols = cols;
        self.rows = rows;
        self.grid.cols = cols;
        self.grid.rows = rows;
        var gr: u16 = 0;
        while (gr < rows) : (gr += 1) {
            const src = grid_start + gr;
            if (src < total) {
                @memcpy(self.grid.getRow(gr)[0..cols], out.row(src));
                self.grid.setWrapped(gr, out.wrapped.items[src]);
                self.grid.setDirty(gr, 1);
                self.grid.setRowId(gr, grid_mod.freshRowId());
            } else {
                self.grid.clearRow(gr);
            }
        }
        self.cursor_row = if (cursor_out_row >= grid_start) @intCast(cursor_out_row - grid_start) else 0;
        self.cursor_col = @intCast(cursor_out_col);
        self.wrap_pending = cursor_pending;
        return true;
    }

    const SourceRow = struct { cells: []const Cell, wrapped: u8 };

    /// Row `index` of history followed by the grid, oldest first.
    fn sourceRow(self: *const Terminal, index: u32, width: u16) SourceRow {
        const sb = self.scrollback.?;
        if (index < sb.count) {
            const line = sb.getLine(sb.count - 1 - index).?;
            return .{ .cells = line.cells[0..line.len], .wrapped = line.wrapped };
        }
        const row: u16 = @intCast(index - sb.count);
        return .{ .cells = self.grid.rowConst(row)[0..width], .wrapped = self.grid.getWrapped(row) };
    }

    fn logUnhandled(self: *Terminal, final: u8, private_marker: u8) void {
        var entry = DebugLogEntry{
            .final_byte = final,
            .private_marker = private_marker,
        };
        entry.param_count = self.parser.param_count;
        const copy_count: u8 = if (self.parser.param_count > 4) 4 else self.parser.param_count;
        var i: u8 = 0;
        while (i < copy_count) : (i += 1) {
            entry.params[i] = self.parser.params[i];
        }
        self.debug_log[self.debug_log_idx] = entry;
        self.debug_log_idx = (self.debug_log_idx + 1) % DEBUG_LOG_MAX;
        self.debug_log_count +|= 1;
    }

    /// Reset in-place without creating large stack temporaries.
    /// Preserves scrollback and alt_grid pointers (set by the host layer).
    pub fn reset(self: *Terminal, cols: u16, rows: u16) void {
        self.grid.reset(cols, rows);
        self.parser = .{};
        self.segmenter = .{};
        self.cluster_row = 0;
        self.cluster_col = 0;
        self.cols = cols;
        self.rows = rows;
        self.cursor_row = 0;
        self.cursor_col = 0;
        self.cursor_visible = true;
        self.cursor_shape = .block;
        self.cursor_blinking = false;
        self.wrap_pending = false;
        self.saved_cursor_row = 0;
        self.saved_cursor_col = 0;
        self.saved_origin_mode = false;
        self.saved_wrap_pending = false;
        self.saved_fg = cell_mod.DEFAULT_COLOR;
        self.saved_bg = cell_mod.DEFAULT_COLOR;
        self.saved_flags = 0;
        self.current_fg = cell_mod.DEFAULT_COLOR;
        self.current_bg = cell_mod.DEFAULT_COLOR;
        self.current_flags = 0;
        self.current_link = 0;
        self.charset = .{};
        self.saved_charset = [_]charset_mod.State{.{}} ** 2;
        self.alt_saved_charset = .{};
        self.scroll_top = 0;
        self.scroll_bottom = rows;
        self.auto_wrap = true;
        self.origin_mode = false;
        self.insert_mode = false;
        self.last_print = null;
        self.cursor_keys_app = false;
        self.bracketed_paste = false;
        self.mouse_tracking = 0;
        self.mouse_encoding = .x10;
        self.private_mode_bits = 0;
        self.report_color_scheme = false;
        self.focus_events = false;
        self.synchronized_output = false;
        self.linefeed_mode = false;
        self.alt_saved_cursor_row = 0;
        self.alt_saved_cursor_col = 0;
        self.alt_saved_cursor_shape = .block;
        self.alt_saved_fg = cell_mod.DEFAULT_COLOR;
        self.alt_saved_bg = cell_mod.DEFAULT_COLOR;
        self.alt_saved_flags = 0;
        self.alt_saved_link = 0;
        self.using_alt_screen = false;
        self.primary_kitty_keyboard = .{};
        self.alternate_kitty_keyboard = .{};
        self.modify_other_keys_2 = false;
        self.title_len = 0;
        self.title_changed = false;
        self.bell_count = 0;
        self.response_head = 0;
        self.response_tail = 0;
        self.response_count = 0;
        self.tab_stops = initTabStops();
    }

    // -- Public API --

    pub fn write(self: *Terminal, data: []const u8) void {
        var i: usize = 0;
        while (i < data.len) {
            if (self.parser.state == .ground) {
                const byte = data[i];
                if (byte == 0x1B and i + 1 < data.len and data[i + 1] == '[') {
                    self.parser.enterCsi();
                    var j = i + 2;
                    j += self.parser.feedCsiParams(data[j..]);
                    if (j < data.len and data[j] >= 0x40 and data[j] <= 0x7E) {
                        self.parser.execute_byte = data[j];
                        self.parser.state = .ground;
                        self.segmenter = .{};
                        if (data[j] == 'm' and self.parser.csi_private == 0 and self.parser.intermediate_count == 0) {
                            self.last_print = null;
                            self.handleSgr();
                        } else {
                            if (!self.isRepeatCsi()) self.last_print = null;
                            self.handleCsi();
                        }
                        i = j + 1;
                        continue;
                    }
                    i = j;
                    if (i >= data.len) break;
                    self.processByte(data[i]);
                    i += 1;
                    continue;
                }
                if (byte == '\r' or byte == '\n') {
                    self.parser.execute_byte = byte;
                    self.segmenter = .{};
                    self.last_print = null;
                    if (byte == '\r') {
                        self.carriageReturn();
                    } else {
                        self.doLinefeed();
                        if (self.linefeed_mode) self.carriageReturn();
                    }
                    i += 1;
                    continue;
                }
                const n = self.printRun(data[i..]);
                if (n > 0) {
                    i += n;
                    continue;
                }
            } else if (self.parser.state == .csi_param) {
                i += self.parser.feedCsiParams(data[i..]);
                if (i == data.len) break;
            } else if (self.parser.state == .osc_string) {
                i += self.parser.feedOscString(data[i..]);
                if (i == data.len) break;
            } else if (self.parser.state == .apc_string) {
                i += self.parser.feedApcString(data[i..]);
                if (i == data.len) break;
            }
            self.processByte(data[i]);
            i += 1;
        }
    }

    /// Writes a run of printable text straight into the cursor row and returns
    /// the bytes consumed. It stops, leaving the rest to printChar, at anything
    /// that needs printChar's care: control bytes, partial or invalid UTF-8,
    /// a mapped charset, a pending wrap, the last column, or a cell that is
    /// already part of a wide pair.
    fn printRun(self: *Terminal, data: []const u8) usize {
        // Only plain ASCII maps code points to themselves; British and DEC
        // graphics take the printChar path. Insert mode shifts the row for each
        // character, which the run cannot do in place.
        if (self.wrap_pending or self.insert_mode or self.charset.single_shift != null or
            self.charset.slots[self.charset.gl] != .ascii) return 0;
        std.debug.assert(self.cursor_row < self.rows);
        const cols = self.cols;
        const row = self.grid.getRow(self.cursor_row);
        var col: u16 = self.cursor_col;
        var i: usize = 0;
        const tmpl = Cell{
            .char = 0,
            .fg = self.current_fg,
            .bg = self.current_bg,
            .flags = self.current_flags,
            .width = cell_mod.WIDTH_NARROW,
            .link = self.current_link,
        };
        while (i < data.len) {
            const b = data[i];
            var cp: u21 = undefined;
            var len: usize = 1;
            var plain = false;
            if (b >= 0x20 and b < 0x7F) {
                cp = b;
                plain = true;
            } else if (b == 0xE2 and i + 2 < data.len and
                data[i + 1] >= 0x94 and data[i + 1] <= 0x96 and
                data[i + 2] >= 0x80 and data[i + 2] <= 0xBF and
                (data[i + 1] < 0x96 or data[i + 2] <= 0x9F))
            {
                cp = @as(u21, 0x2000) | (@as(u21, data[i + 1] & 0x3F) << 6) | @as(u21, data[i + 2] & 0x3F);
                len = 3;
                plain = true;
            } else {
                len = parser_mod.utf8SequenceLength(b);
                if (len < 2 or i + len > data.len) break;
                cp = parser_mod.decodeUtf8Valid(data[i .. i + len]) orelse break;
            }
            if (plain and self.segmenter.inPlainOtherState()) {
                const start = i;
                while (i < data.len and col + 1 < cols and row[col].width == cell_mod.WIDTH_NARROW) {
                    const c = data[i];
                    if (c >= 0x20 and c < 0x7F) {
                        var cell = tmpl;
                        cell.char = c;
                        row[col] = cell;
                        col += 1;
                        i += 1;
                        continue;
                    }
                    if (c == 0xE2 and i + 2 < data.len and
                        data[i + 1] >= 0x94 and data[i + 1] <= 0x96 and
                        data[i + 2] >= 0x80 and data[i + 2] <= 0xBF and
                        (data[i + 1] < 0x96 or data[i + 2] <= 0x9F))
                    {
                        var cell = tmpl;
                        cell.char = @as(u21, 0x2000) | (@as(u21, data[i + 1] & 0x3F) << 6) | @as(u21, data[i + 2] & 0x3F);
                        row[col] = cell;
                        col += 1;
                        i += 3;
                        continue;
                    }
                    break;
                }
                if (i > start) {
                    self.cluster_row = self.cursor_row;
                    self.cluster_col = col - 1;
                    self.recordGraphic(@intCast(row[col - 1].char));
                    continue;
                }
            }
            const width: u16 = if (cp < unicode_width.first_wide) 1 else unicode_width.displayWidth(cp);
            if (col + width >= cols) break;
            if (row[col].width != cell_mod.WIDTH_NARROW) break;
            if (width == 2 and row[col + 1].width != cell_mod.WIDTH_NARROW) break;
            // Checked last so a code point handed back to printChar is segmented once.
            const breaks = if (plain) self.segmenter.breaksBeforePlainOther() else self.segmenter.breaksBefore(cp);
            if (!breaks) {
                self.cursor_col = col;
                if (self.extendCluster(cp)) {
                    self.extendGraphic(cp);
                } else {
                    // printChar opens a new cluster for a code point that cannot
                    // attach here, so hand the rest of the run back to it.
                    self.segmenter = .{};
                    break;
                }
                col = self.cursor_col;
                i += len;
                if (self.wrap_pending) break;
                continue;
            }
            self.cluster_row = self.cursor_row;
            self.cluster_col = col;
            self.recordGraphic(cp);
            var cell = tmpl;
            cell.char = cp;
            cell.width = @intCast(width);
            row[col] = cell;
            if (width == 2) row[col + 1] = self.continuationCell();
            col += width;
            i += len;
        }
        if (i > 0) {
            self.cursor_col = col;
            self.grid.setDirty(self.cursor_row, 1);
        }
        return i;
    }

    pub fn responsePtr(self: *const Terminal) [*]const u8 {
        return &self.response_queue[self.response_head];
    }

    pub fn responseLen(self: *const Terminal) u8 {
        if (self.response_count == 0) return 0;
        return self.response_lens[self.response_head];
    }

    pub fn popResponse(self: *Terminal) void {
        if (self.response_count == 0) return;
        self.response_lens[self.response_head] = 0;
        self.response_head = (self.response_head + 1) % RESPONSE_QUEUE_MAX;
        self.response_count -= 1;
    }

    fn enqueueResponse(self: *Terminal, response: []const u8) void {
        if (self.response_count == RESPONSE_QUEUE_MAX) return;
        const len = @min(response.len, RESPONSE_MAX_BYTES);
        @memcpy(self.response_queue[self.response_tail][0..len], response[0..len]);
        self.response_lens[self.response_tail] = @intCast(len);
        self.response_tail = (self.response_tail + 1) % RESPONSE_QUEUE_MAX;
        self.response_count += 1;
    }

    pub fn resize(self: *Terminal, new_cols: u16, new_rows: u16) void {
        const cols = if (new_cols > grid_mod.MAX_COLS) grid_mod.MAX_COLS else if (new_cols == 0) 1 else new_cols;
        const rows = if (new_rows > grid_mod.MAX_ROWS) grid_mod.MAX_ROWS else if (new_rows == 0) 1 else new_rows;

        const old_cols = self.cols;
        const old_rows = self.rows;

        if (cols == old_cols and rows == old_rows) return;
        // Rows and columns can move under the open cluster.
        self.segmenter = .{};

        // An allocation failure leaves both the active and inactive screens at
        // their old size. The host can read the applied dimensions afterward.
        self.grid.ensureCapacity(cols, rows) catch return;
        if (self.using_alt_screen) {
            self.alt_grid.?.ensureCapacity(cols, rows) catch return;
        }

        const reflowed = cols != old_cols and !self.using_alt_screen and
            self.scrollback != null and self.reflowPrimary(cols, rows);
        // Clear cells beyond the new column width for each preserved row
        if (!reflowed and cols < old_cols) {
            const preserve_rows = if (rows < old_rows) rows else old_rows;
            var r: u16 = 0;
            while (r < preserve_rows) : (r += 1) {
                var c: u16 = cols;
                while (c < old_cols) : (c += 1) {
                    self.grid.getRow(r)[c] = Cell{};
                }
            }
        }

        // Shrinking vertically drops rows off the top into scrollback, not off
        // the bottom: the viewport is a window onto history, and the window
        // keeps the newest rows. Blank trailing rows below the cursor are
        // discarded first so a shrink that fits does not push live content.
        var restored: u16 = 0;
        if (!reflowed and rows < old_rows) {
            // Scroll only as far as it takes to keep the cursor on screen, so a
            // shrink at a fresh prompt pushes nothing and rows below the cursor
            // are discarded rather than preserved.
            const from_top: u16 = if (self.cursor_row >= rows)
                self.cursor_row - rows + 1
            else
                0;

            if (from_top > 0) {
                if (!self.using_alt_screen and self.scrollback != null) {
                    const push_cols = if (cols < old_cols) cols else old_cols;
                    var r: u16 = 0;
                    while (r < from_top) : (r += 1) {
                        // These rows may have skipped the truncation loop above,
                        // which only covers the rows the grid keeps. Repair at
                        // the width they are stored with, or a pair split by that
                        // width survives in history as a wide cell with no
                        // continuation.
                        self.grid.sanitizeWideRowWidth(r, push_cols, Cell{});
                        self.scrollback.?.push(self.grid.getRow(r), push_cols, self.grid.getWrapped(r));
                    }
                }
                self.grid.scrollUp(0, old_rows, from_top, Cell{});
                self.cursor_row = if (self.cursor_row > from_top)
                    self.cursor_row - from_top
                else
                    0;
            }
        }

        self.cols = cols;
        self.rows = rows;
        self.grid.cols = cols;
        self.grid.rows = rows;

        // Growing vertically is the inverse: refill from the top out of history
        // before blanking anything, so shrink then grow is identity on the
        // visible content.
        if (!reflowed and rows > old_rows) {
            const gained = rows - old_rows;
            if (!self.using_alt_screen and self.scrollback != null) {
                const available = self.scrollback.?.count;
                restored = if (gained > available) @intCast(available) else gained;
            }
            if (restored > 0) {
                self.grid.scrollDown(0, old_rows + restored, restored, Cell{});
                var i: u16 = 0;
                while (i < restored) : (i += 1) {
                    // pop returns newest first, so fill the inserted band from
                    // the bottom up to restore chronological order.
                    const line = self.scrollback.?.pop() orelse break;
                    self.setRowFromScrollback(restored - 1 - i, line, cols);
                }
                self.cursor_row += restored;
            }
            var r: u16 = old_rows + restored;
            while (r < rows) : (r += 1) {
                self.grid.clearRow(r);
            }
        }

        // Clear newly exposed columns when growing horizontally
        if (!reflowed and cols > old_cols) {
            const preserve_rows = if (old_rows < rows) old_rows else rows;
            var r2: u16 = 0;
            while (r2 < preserve_rows) : (r2 += 1) {
                var c: u16 = old_cols;
                while (c < cols) : (c += 1) {
                    self.grid.getRow(r2)[c] = Cell{};
                }
                self.grid.setDirty(r2, 1);
            }
        }
        self.scroll_top = 0;
        self.scroll_bottom = rows;

        var sr: u16 = 0;
        while (sr < rows) : (sr += 1) {
            self.grid.sanitizeWideRowWidth(sr, self.cols, Cell{});
        }

        if (self.cursor_col >= cols) self.cursor_col = cols - 1;
        if (self.cursor_row >= rows) self.cursor_row = rows - 1;
        if (self.wrap_pending and self.cursor_col != cols - 1) self.wrap_pending = false;

        // Mark all rows dirty so the renderer picks up the changes
        var r: u16 = 0;
        while (r < rows) : (r += 1) {
            self.grid.setDirty(r, 1);
        }
        if (self.using_alt_screen) self.alt_grid.?.resizeView(cols, rows);
    }

    // -- Byte processing --

    fn processByte(self: *Terminal, byte: u8) void {
        const action = self.parser.feed(byte);
        if (action != .none and action != .print) self.segmenter = .{};
        switch (action) {
            .none => {},
            .print => self.printChar(self.parser.print_char),
            .execute => {
                self.last_print = null;
                self.executeControl(self.parser.execute_byte);
            },
            .csi_dispatch => {
                // REP itself reads the graphic printed last; every other CSI
                // command ends it.
                if (!self.isRepeatCsi()) self.last_print = null;
                self.handleCsi();
            },
            .esc_dispatch => {
                self.last_print = null;
                self.handleEsc();
            },
            .osc_dispatch => {
                self.last_print = null;
                self.handleOsc();
            },
            .unsupported_apc => self.last_print = null,
        }
    }

    /// True when the CSI being dispatched is REP (`CSI Ps b`).
    fn isRepeatCsi(self: *const Terminal) bool {
        return self.parser.execute_byte == 'b' and self.parser.csi_private == 0 and
            self.parser.intermediate_count == 0;
    }

    // -- Print --

    fn printChar(self: *Terminal, codepoint: u21) void {
        self.printMapped(self.charset.map(codepoint));
    }

    /// Prints a code point the character set already mapped, so REP replays the
    /// graphic that was displayed instead of mapping the raw input again.
    fn printMapped(self: *Terminal, mapped: u21) void {
        if (!self.segmenter.breaksBefore(mapped)) {
            if (self.extendCluster(mapped)) {
                self.extendGraphic(mapped);
                return;
            }
            // The cluster is no longer before the cursor. A zero-width
            // continuation has no cell to attach to and is dropped, as in
            // ghostty; the segmenter still holds the grapheme, so the
            // continuations after it are dropped too.
            const gcb = grapheme_mod.props(mapped).gcb;
            if (gcb == .extend or gcb == .zwj) return;
        }

        if (self.wrap_pending and self.auto_wrap) {
            self.grid.setWrapped(self.cursor_row, WRAPPED);
            self.cursor_col = 0;
            self.doLinefeed();
            self.wrap_pending = false;
        }

        var char = mapped;
        var width: u8 = if (char < unicode_width.first_wide) cell_mod.WIDTH_NARROW else unicode_width.displayWidth(char);
        if (width == cell_mod.WIDTH_WIDE and self.cols < 2) {
            // A one-column grid cannot hold a wide pair. Consume a blank
            // cell instead, preserving the usual cursor and wrapping behavior.
            char = ' ';
            width = cell_mod.WIDTH_NARROW;
        }

        if (width == cell_mod.WIDTH_WIDE and self.cursor_col + 1 >= self.cols) {
            if (self.auto_wrap) {
                const blank = self.blankCell();
                self.grid.clearWideCellAt(self.cursor_row, self.cursor_col, blank);
                self.grid.setCell(self.cursor_row, self.cursor_col, blank);
                self.grid.setWrapped(self.cursor_row, WRAPPED_PADDED);
                self.cursor_col = 0;
                self.doLinefeed();
            } else {
                self.segmenter = .{};
                return;
            }
        }

        // IRM (`CSI 4 h`) opens `width` columns before the new character and
        // shifts the rest of the row right, dropping what passes the last column.
        if (self.insert_mode) {
            self.grid.insertCells(self.cursor_row, self.cursor_col, width, self.blankCell());
        }

        // Overwriting a narrow cell with a narrow one cannot split a wide pair.
        if (width == cell_mod.WIDTH_WIDE or self.grid.getCell(self.cursor_row, self.cursor_col).width != cell_mod.WIDTH_NARROW) {
            const blank = self.blankCell();
            self.grid.clearWideCellAt(self.cursor_row, self.cursor_col, blank);
            if (width == cell_mod.WIDTH_WIDE) {
                self.grid.clearWideCellAt(self.cursor_row, self.cursor_col + 1, blank);
            }
        }

        self.cluster_row = self.cursor_row;
        self.cluster_col = self.cursor_col;
        self.recordGraphic(char);
        self.grid.setCell(self.cursor_row, self.cursor_col, Cell{
            .char = @intCast(char),
            .fg = self.current_fg,
            .bg = self.current_bg,
            .flags = self.current_flags,
            .width = width,
            .link = self.current_link,
        });

        if (width == cell_mod.WIDTH_WIDE) {
            self.grid.setCell(self.cursor_row, self.cursor_col + 1, self.continuationCell());
        }

        if (self.cursor_col + width < self.cols) {
            self.cursor_col += width;
        } else if (self.auto_wrap) {
            self.cursor_col = self.cols - 1;
            self.wrap_pending = true;
        } else {
            self.cursor_col = self.cols - 1;
        }
    }

    /// REP (`CSI Ps b`) prints the grapheme printed last Ps more times. With no
    /// preceding graphic it prints nothing.
    fn repeatPrecedingChar(self: *Terminal, n: u16) void {
        const graphic = self.last_print orelse return;
        const count: u32 = if (n == 0) 1 else n;
        var copy: u32 = 0;
        while (copy < count) : (copy += 1) {
            // Each copy is its own grapheme, so it does not merge with what REP
            // repeats, but its code points still join into one cluster.
            self.segmenter = .{};
            var offset: usize = 0;
            while (offset < graphic.len) {
                const seq_len = std.unicode.utf8ByteSequenceLength(graphic.bytes[offset]) catch break;
                if (offset + seq_len > graphic.len) break;
                const cp = std.unicode.utf8Decode(graphic.bytes[offset .. offset + seq_len]) catch break;
                offset += seq_len;
                self.printMapped(cp);
            }
        }
    }

    /// Starts the graphic REP repeats with the code point printed now.
    fn recordGraphic(self: *Terminal, codepoint: u21) void {
        var graphic = PrintedGraphic{};
        graphic.set(codepoint);
        self.last_print = graphic;
    }

    /// Adds a continuation code point to the graphic REP repeats.
    fn extendGraphic(self: *Terminal, codepoint: u21) void {
        if (self.last_print) |*graphic| {
            graphic.append(codepoint);
        } else {
            self.recordGraphic(codepoint);
        }
    }

    /// Appends a code point to the cluster printed last, widening it when VS16,
    /// a second regional indicator, or a ZWJ-joined pictograph turns it into
    /// emoji presentation, and narrowing it when VS15 selects text presentation.
    /// Returns false when the cluster no longer sits before the cursor; the
    /// caller then opens a new cluster.
    fn extendCluster(self: *Terminal, cp: u21) bool {
        const row = self.cluster_row;
        const col = self.cluster_col;
        if (row >= self.rows or col >= self.cols) return false;
        var cell = self.grid.getCell(row, col);
        if (cell.width == cell_mod.WIDTH_CONTINUATION) return false;
        if (!self.clusterAtCursor(cell.width)) return false;

        var buf: [grapheme_mod.MAX_CLUSTER_CODEPOINTS * 4]u8 = undefined;
        var len: usize = 0;
        if (cell.char & grapheme_mod.CLUSTER_BIT != 0) {
            const existing = self.clusters.get(cell.char & ~grapheme_mod.CLUSTER_BIT) orelse return false;
            @memcpy(buf[0..existing.len], existing);
            len = existing.len;
        } else {
            len = std.unicode.utf8Encode(@intCast(cell.char), &buf) catch return false;
        }
        const stored = std.unicode.utf8CountCodepoints(buf[0..len]) catch return false;
        const after_zwj = len >= 3 and std.mem.eql(u8, buf[len - 3 .. len], "\u{200D}");
        if (stored < grapheme_mod.MAX_CLUSTER_CODEPOINTS) {
            len += std.unicode.utf8Encode(cp, buf[len..]) catch return false;
            if (self.clusters.intern(grid_mod.allocator, buf[0..len])) |index| {
                cell.char = grapheme_mod.CLUSTER_BIT | index;
            }
        }

        const widens = cell.width == cell_mod.WIDTH_NARROW and
            (cp == 0xFE0F or grapheme_mod.props(cp).gcb == .regional_indicator or
                (after_zwj and grapheme_mod.props(cp).ext_pict)) and
            col + 1 < self.cols;
        if (widens) {
            const blank = self.blankCell();
            // Insert mode keeps the rest of the row after the grapheme, so the
            // extra column it takes has to be opened, not overwritten.
            if (self.insert_mode) self.grid.insertCells(row, col + 1, 1, blank);
            self.grid.clearWideCellAt(row, col + 1, blank);
            cell.width = cell_mod.WIDTH_WIDE;
            self.grid.setCell(row, col + 1, Cell{
                .char = 0,
                .fg = cell.fg,
                .bg = cell.bg,
                .flags = cell.flags,
                .width = cell_mod.WIDTH_CONTINUATION,
                .link = cell.link,
            });
            if (col + 2 < self.cols) {
                self.cursor_col = col + 2;
            } else if (self.auto_wrap) {
                self.cursor_col = self.cols - 1;
                self.wrap_pending = true;
            } else {
                self.cursor_col = self.cols - 1;
            }
        } else if (cp == 0xFE0E and cell.width == cell_mod.WIDTH_WIDE) {
            // Text presentation: VS15 on an emoji variation base takes one cell.
            const base = std.unicode.utf8Decode(buf[0..(std.unicode.utf8ByteSequenceLength(buf[0]) catch 1)]) catch 0;
            if (grapheme_mod.props(base).emoji_vs_base) {
                cell.width = cell_mod.WIDTH_NARROW;
                // Insert mode keeps the rest of the row after the grapheme, so
                // the column the narrow form frees closes up.
                if (self.insert_mode) {
                    self.grid.deleteCells(row, col + 1, 1, self.blankCell());
                } else {
                    self.grid.setCell(row, col + 1, self.blankCell());
                }
                // Like ghostty, a cursor on the last column stays there.
                if (self.cursor_col != self.cols - 1) self.cursor_col = col + 1;
                self.wrap_pending = false;
            }
        }
        self.grid.setCell(row, col, cell);
        return true;
    }

    /// True when the cluster printed last occupies the cells right before the
    /// cursor, so a continuation code point attaches to it. A wide cluster that
    /// ends at the edge leaves the cursor on its last column instead.
    fn clusterAtCursor(self: *const Terminal, width: u8) bool {
        if (self.cluster_row != self.cursor_row) return false;
        const end: u16 = self.cluster_col + width;
        if (end == self.cursor_col) return true;
        return self.cursor_col == self.cols - 1 and end >= self.cols and
            (self.wrap_pending or !self.auto_wrap);
    }

    // -- C0 control codes --

    fn executeControl(self: *Terminal, byte: u8) void {
        switch (byte) {
            0x07 => self.bell_count +|= 1, // BEL
            0x08, 0x7F => self.backspace(),
            0x09 => self.horizontalTab(),
            0x0A, 0x0B, 0x0C => {
                self.doLinefeed();
                if (self.linefeed_mode) self.carriageReturn();
            },
            0x0D => self.carriageReturn(),
            0x0E => self.charset.gl = 1, // SO / LS1
            0x0F => self.charset.gl = 0, // SI / LS0
            else => {},
        }
    }

    fn backspace(self: *Terminal) void {
        if (self.cursor_col > 0) {
            self.cursor_col -= 1;
            self.wrap_pending = false;
        }
    }

    fn horizontalTab(self: *Terminal) void {
        var col = self.cursor_col + 1;
        while (col < self.cols) : (col += 1) {
            if (self.tab_stops[col] == 1) break;
        }
        self.cursor_col = if (col >= self.cols) self.cols - 1 else col;
        self.wrap_pending = false;
    }

    fn doLinefeed(self: *Terminal) void {
        self.wrap_pending = false;
        if (self.cursor_row + 1 == self.scroll_bottom) {
            if (!self.using_alt_screen and self.scroll_top == 0) {
                if (self.scrollback) |sb| {
                    sb.push(self.grid.getRow(self.scroll_top), self.cols, self.grid.getWrapped(self.scroll_top));
                }
            }
            self.grid.scrollUp(self.scroll_top, self.scroll_bottom, 1, self.blankCell());
        } else if (self.cursor_row + 1 < self.rows) {
            self.cursor_row += 1;
        }
    }

    fn carriageReturn(self: *Terminal) void {
        self.cursor_col = 0;
        self.wrap_pending = false;
    }

    // -- ESC dispatch --

    fn handleEsc(self: *Terminal) void {
        const byte = self.parser.execute_byte;
        if (self.parser.intermediate_count > 0) {
            if (self.parser.intermediate_count != 1) return;
            switch (self.parser.intermediates[0]) {
                '(', ')', '*', '+' => |intermediate| {
                    if (charset_mod.Charset.fromDesignator(byte)) |charset| {
                        self.charset.slots[intermediate - '('] = charset;
                    }
                },
                '#' => if (byte == '8') self.decaln(),
                else => {},
            }
            // An unsupported designation must not dispatch its final byte
            // as a bare ESC command (e.g. ESC ( c must not reset the screen).
            return;
        }

        switch (byte) {
            '7' => self.saveCursor(),
            '8' => self.restoreCursor(),
            'D' => self.doLinefeed(),
            'E' => {
                self.carriageReturn();
                self.doLinefeed();
            },
            'M' => self.reverseIndex(),
            'c' => self.fullReset(),
            'H' => self.setTabStop(),
            'n' => self.charset.gl = 2, // LS2
            'o' => self.charset.gl = 3, // LS3
            'N' => self.charset.single_shift = 2, // SS2
            'O' => self.charset.single_shift = 3, // SS3
            else => {},
        }
    }

    fn decaln(self: *Terminal) void {
        var r: u16 = 0;
        while (r < self.rows) : (r += 1) {
            var c: u16 = 0;
            while (c < self.cols) : (c += 1) {
                self.grid.setCell(r, c, Cell{ .char = 'E' });
            }
        }
        self.cursor_row = 0;
        self.cursor_col = 0;
    }

    fn setTabStop(self: *Terminal) void {
        if (self.cursor_col < grid_mod.MAX_COLS) {
            self.tab_stops[self.cursor_col] = 1;
        }
    }

    fn saveCursor(self: *Terminal) void {
        self.saved_cursor_row = self.cursor_row;
        self.saved_cursor_col = self.cursor_col;
        self.saved_origin_mode = self.origin_mode;
        self.saved_wrap_pending = self.wrap_pending;
        self.saved_fg = self.current_fg;
        self.saved_bg = self.current_bg;
        self.saved_flags = self.current_flags;
        self.saved_charset[@intFromBool(self.using_alt_screen)] = self.charset;
    }

    fn restoreCursor(self: *Terminal) void {
        // DECRC puts the origin mode back before the row is placed, so the row
        // it saved lands inside the margins the way xterm's CursorSet does.
        self.origin_mode = self.saved_origin_mode;
        self.cursor_row = self.savedRow(self.saved_cursor_row);
        self.cursor_col = @min(self.saved_cursor_col, self.cols - 1);
        self.current_fg = self.saved_fg;
        self.current_bg = self.saved_bg;
        self.current_flags = self.saved_flags;
        self.charset = self.saved_charset[@intFromBool(self.using_alt_screen)];
        self.wrap_pending = self.saved_wrap_pending;
    }

    /// The absolute row DECRC restores: clamped to the screen, or to the
    /// scrolling region while origin mode is on.
    fn savedRow(self: *const Terminal, row: u16) u16 {
        const last = @min(self.lastRow(), self.rows - 1);
        if (!self.origin_mode) return @min(row, last);
        return std.math.clamp(row, @min(self.scroll_top, last), last);
    }

    fn reverseIndex(self: *Terminal) void {
        self.wrap_pending = false;
        if (self.cursor_row == self.scroll_top) {
            self.grid.scrollDown(self.scroll_top, self.scroll_bottom, 1, self.blankCell());
        } else if (self.cursor_row > 0) {
            self.cursor_row -= 1;
        }
    }

    fn fullReset(self: *Terminal) void {
        self.reset(self.cols, self.rows);
    }

    // -- CSI dispatch --

    fn handleCsi(self: *Terminal) void {
        const final = self.parser.execute_byte;

        // DECSCUSR is CSI Ps SP q; bare CSI q controls keyboard LEDs.
        if (final == 'q' and self.parser.csi_private == 0 and
            self.parser.intermediate_count == 1 and self.parser.intermediates[0] == ' ')
        {
            if (self.parser.param_count <= 1) {
                const style = self.parser.getParam(0, 0);
                if (style <= 6) {
                    self.cursor_shape = switch (style) {
                        3, 4 => .underline,
                        5, 6 => .bar,
                        else => .block,
                    };
                    // Zero restores wterm's default steady block cursor.
                    self.cursor_blinking = style == 1 or style == 3 or style == 5;
                }
            }
            return;
        }

        if (final == 'c') {
            if (self.parser.csi_private == 0 and self.parser.intermediate_count == 0) {
                // VT100 with the advanced video option, matching Ghostty's DA1 reply.
                self.enqueueResponse("\x1b[?1;2c");
            } else {
                self.logUnhandled(final, self.parser.csi_private);
            }
            return;
        }

        if (final == 'u' and switch (self.parser.csi_private) {
            '?', '>', '<', '=' => true,
            else => false,
        }) {
            self.handleKittyKeyboard();
            return;
        }
        if (self.parser.csi_private == '?' and final == 'm' and self.parser.intermediate_count == 0) {
            // XTQMODKEYS: only the modifyOtherKeys resource is reported.
            if (self.parser.param_count == 1 and self.parser.getParam(0, 0) == 4) {
                self.enqueueResponse(if (self.modify_other_keys_2) "\x1b[>4;2m" else "\x1b[>4;0m");
            }
            return;
        }
        if (self.parser.csi_private == '?') {
            self.handlePrivateMode(final);
            return;
        }
        if (self.parser.csi_private == '!' and final == 'p') {
            self.softReset();
            return;
        }
        if (self.parser.csi_private == '>' and final == 'm' and self.parser.intermediate_count == 0) {
            self.setModifyKeys();
            return;
        }
        if (self.parser.csi_private == '>' and final == 'n' and self.parser.intermediate_count == 0) {
            // Disabling any modifier resource returns other keys to legacy.
            self.modify_other_keys_2 = false;
            return;
        }
        if (self.parser.csi_private == '>') {
            self.logUnhandled(final, '>');
            return;
        }

        switch (final) {
            'A' => self.cursorUp(self.parser.getParam(0, 1)),
            'B' => self.cursorDown(self.parser.getParam(0, 1)),
            'C' => self.cursorForward(self.parser.getParam(0, 1)),
            'D' => self.cursorBackward(self.parser.getParam(0, 1)),
            'E' => {
                self.cursorDown(self.parser.getParam(0, 1));
                self.cursor_col = 0;
            },
            'F' => {
                self.cursorUp(self.parser.getParam(0, 1));
                self.cursor_col = 0;
            },
            'G' => self.cursorToColumn(self.parser.getParam(0, 1)),
            'H', 'f' => self.cursorPosition(self.parser.getParam(0, 1), self.parser.getParam(1, 1)),
            'J' => self.eraseInDisplay(self.parser.getParam(0, 0)),
            'K' => self.eraseInLine(self.parser.getParam(0, 0)),
            'L' => self.insertLines(self.parser.getParam(0, 1)),
            'M' => self.deleteLines(self.parser.getParam(0, 1)),
            'P' => self.deleteChars(self.parser.getParam(0, 1)),
            'S' => self.scrollUpN(self.parser.getParam(0, 1)),
            'T' => self.scrollDownN(self.parser.getParam(0, 1)),
            'X' => self.eraseChars(self.parser.getParam(0, 1)),
            'a' => self.cursorForward(self.parser.getParam(0, 1)),
            'b' => self.repeatPrecedingChar(self.parser.getParam(0, 1)),
            'd' => self.cursorToRow(self.parser.getParam(0, 1)),
            'e' => self.cursorDown(self.parser.getParam(0, 1)),
            'g' => self.clearTabStop(self.parser.getParam(0, 0)),
            'h' => self.handleMode(true),
            'l' => self.handleMode(false),
            'm' => self.handleSgr(),
            'n' => self.handleDeviceStatus(),
            'r' => self.setScrollRegion(self.parser.getParam(0, 1), self.parser.getParam(1, self.rows)),
            's' => self.saveCursor(),
            't' => {}, // window manipulation - ignore
            'u' => self.restoreCursor(),
            '@' => self.insertBlanks(self.parser.getParam(0, 1)),
            '`' => self.cursorToColumn(self.parser.getParam(0, 1)),
            else => self.logUnhandled(final, 0),
        }
    }

    /// XTMODKEYS `CSI > Pp ; Pv m`. Like Ghostty, any valid resource change
    /// leaves level 2 unless it sets modifyOtherKeys (Pp 4) to level 2.
    fn setModifyKeys(self: *Terminal) void {
        if (self.parser.param_count == 0) {
            self.modify_other_keys_2 = false;
            return;
        }
        if (self.parser.param_count > 2) return;
        const resource = self.parser.getParam(0, 0);
        switch (resource) {
            0, 1, 2, 4 => {},
            else => return,
        }
        self.modify_other_keys_2 = resource == 4 and self.parser.param_count == 2 and
            self.parser.getParam(1, 0) == 2;
    }

    fn activeKittyKeyboard(self: *Terminal) *KittyFlagStack {
        return if (self.using_alt_screen)
            &self.alternate_kitty_keyboard
        else
            &self.primary_kitty_keyboard;
    }

    pub fn kittyKeyboardFlags(self: *Terminal) u5 {
        return self.activeKittyKeyboard().current();
    }

    fn handleKittyKeyboard(self: *Terminal) void {
        const stack = self.activeKittyKeyboard();
        switch (self.parser.csi_private) {
            '?' => {
                var buf: [RESPONSE_MAX_BYTES]u8 = undefined;
                const response = std.fmt.bufPrint(
                    &buf,
                    "\x1b[?{d}u",
                    .{stack.current()},
                ) catch return;
                self.enqueueResponse(response);
            },
            '>' => {
                const value = if (self.parser.param_count == 1)
                    self.parser.getParam(0, 0)
                else
                    0;
                if (value <= 31) stack.push(@intCast(value));
            },
            '<' => {
                const count = if (self.parser.param_count == 1)
                    self.parser.getParam(0, 1)
                else
                    1;
                stack.pop(count);
            },
            '=' => {
                const value = self.parser.getParam(0, 0);
                const mode = self.parser.getParam(1, 1);
                if (value <= 31 and mode >= 1 and mode <= 3) {
                    stack.set(@intCast(value), mode);
                }
            },
            else => unreachable,
        }
    }

    fn handlePrivateMode(self: *Terminal, final: u8) void {
        if (final == 'p' and self.parser.intermediate_count == 1 and
            self.parser.intermediates[0] == '$')
        {
            if (self.parser.param_count == 1 and !self.parser.subparam[0]) {
                self.reportPrivateMode(self.parser.params[0]);
            }
            return;
        }
        if (self.parser.intermediate_count != 0) {
            self.logUnhandled(final, '?');
            return;
        }
        switch (final) {
            'h' => self.setPrivateMode(true),
            'l' => self.setPrivateMode(false),
            'n' => {
                if (self.parser.param_count == 1 and !self.parser.subparam[0] and
                    self.parser.params[0] == 996)
                {
                    self.reportColorScheme();
                } else self.logUnhandled(final, '?');
            },
            else => self.logUnhandled(final, '?'),
        }
    }

    /// SM/RM (`CSI Ps h`, `CSI Ps l`) for the non-private modes. Only IRM has
    /// an effect; the rest stay in the unhandled log.
    fn handleMode(self: *Terminal, enabled: bool) void {
        const final: u8 = if (enabled) 'h' else 'l';
        if (self.parser.intermediate_count != 0) {
            self.logUnhandled(final, 0);
            return;
        }
        const count = if (self.parser.param_count == 0) @as(u8, 1) else self.parser.param_count;
        var i: u8 = 0;
        while (i < count) : (i += 1) {
            switch (self.parser.getParam(i, 0)) {
                4 => self.insert_mode = enabled,
                else => self.logUnhandled(final, 0),
            }
        }
    }

    /// DECOM (`CSI ? 6 h`, `CSI ? 6 l`). Toggling it homes the cursor: the top
    /// of the scrolling region when set, the top of the screen when reset.
    fn setOriginMode(self: *Terminal, enabled: bool) void {
        self.origin_mode = enabled;
        self.cursor_row = if (enabled) self.scroll_top else 0;
        self.cursor_col = 0;
        self.wrap_pending = false;
    }

    fn setPrivateMode(self: *Terminal, enabled: bool) void {
        var i: u8 = 0;
        const count = if (self.parser.param_count == 0) @as(u8, 1) else self.parser.param_count;
        while (i < count) : (i += 1) {
            const mode = self.parser.params[i];
            if (privateModeBit(mode)) |bit| {
                const mask = @as(u16, 1) << bit;
                if (enabled) self.private_mode_bits |= mask else self.private_mode_bits &= ~mask;
            }
            switch (mode) {
                1 => self.cursor_keys_app = enabled,
                6 => self.setOriginMode(enabled),
                7 => self.auto_wrap = enabled,
                12 => self.cursor_blinking = enabled,
                20 => self.linefeed_mode = enabled,
                25 => self.cursor_visible = enabled,
                47 => self.switchScreen(enabled, false),
                1000 => self.setMouseTracking(1000, enabled),
                1002 => self.setMouseTracking(1002, enabled),
                1003 => self.setMouseTracking(1003, enabled),
                1004 => self.focus_events = enabled,
                1005 => self.mouse_encoding = if (enabled) .utf8 else .x10,
                1006 => self.mouse_encoding = if (enabled) .sgr else .x10,
                1015 => self.mouse_encoding = if (enabled) .urxvt else .x10,
                1016 => self.mouse_encoding = if (enabled) .sgr_pixels else .x10,
                1047 => self.switchScreen(enabled, false),
                1048 => {
                    if (enabled) self.saveCursor() else self.restoreCursor();
                },
                1049 => self.switchScreen(enabled, true),
                2004 => self.bracketed_paste = enabled,
                2031 => self.report_color_scheme = enabled,
                2026 => {
                    if (enabled and !self.synchronized_output) {
                        self.synchronized_output_generation +%= 1;
                    }
                    self.synchronized_output = enabled;
                },
                else => {},
            }
        }
    }

    fn reportPrivateMode(self: *Terminal, mode: u16) void {
        const active: ?bool = switch (mode) {
            1 => self.cursor_keys_app,
            6 => self.origin_mode,
            7 => self.auto_wrap,
            12 => self.cursor_blinking,
            25 => self.cursor_visible,
            1004 => self.focus_events,
            2004 => self.bracketed_paste,
            2026 => self.synchronized_output,
            2031 => self.report_color_scheme,
            else => if (privateModeBit(mode)) |bit|
                self.private_mode_bits & (@as(u16, 1) << bit) != 0
            else
                null,
        };
        const status: u8 = if (active) |enabled| (if (enabled) @as(u8, 1) else 2) else 0;
        var buf: [RESPONSE_MAX_BYTES]u8 = undefined;
        const response = std.fmt.bufPrint(&buf, "\x1b[?{d};{d}$y", .{ mode, status }) catch return;
        self.enqueueResponse(response);
    }

    fn setMouseTracking(self: *Terminal, mode: u16, enabled: bool) void {
        if (enabled) {
            self.mouse_tracking = mode;
        } else if (self.mouse_tracking == mode) {
            self.mouse_tracking = 0;
        }
    }

    fn switchScreen(self: *Terminal, alt: bool, save_cursor: bool) void {
        if (alt == self.using_alt_screen) return;
        const ag = self.alt_grid orelse return;

        if (alt) {
            ag.ensureCapacity(self.cols, self.rows) catch return;
            self.alt_saved_cursor_shape = self.cursor_shape;
            self.alt_saved_link = self.current_link;
            self.current_link = 0;
            if (save_cursor) self.saveCursorToAlt();
            std.mem.swap(Grid, &self.grid, ag);
            self.grid.reset(self.cols, self.rows);
            self.using_alt_screen = true;
        } else {
            std.mem.swap(Grid, &self.grid, ag);
            self.using_alt_screen = false;
            self.current_link = self.alt_saved_link;
            if (save_cursor) {
                self.restoreCursorFromAlt();
                self.cursor_shape = self.alt_saved_cursor_shape;
            }
            var r: u16 = 0;
            while (r < self.rows) : (r += 1) {
                self.grid.setDirty(r, 1);
            }
        }
        self.scroll_top = 0;
        self.scroll_bottom = self.rows;
    }

    fn saveCursorToAlt(self: *Terminal) void {
        self.alt_saved_cursor_row = self.cursor_row;
        self.alt_saved_cursor_col = self.cursor_col;
        self.alt_saved_fg = self.current_fg;
        self.alt_saved_bg = self.current_bg;
        self.alt_saved_flags = self.current_flags;
        self.alt_saved_charset = self.charset;
    }

    fn restoreCursorFromAlt(self: *Terminal) void {
        self.cursor_row = @min(self.alt_saved_cursor_row, self.rows - 1);
        self.cursor_col = @min(self.alt_saved_cursor_col, self.cols - 1);
        self.current_fg = self.alt_saved_fg;
        self.current_bg = self.alt_saved_bg;
        self.current_flags = self.alt_saved_flags;
        self.charset = self.alt_saved_charset;
        self.wrap_pending = false;
    }

    fn softReset(self: *Terminal) void {
        self.charset = .{};
        self.saved_charset[@intFromBool(self.using_alt_screen)] = .{};
        self.cursor_visible = true;
        self.origin_mode = false;
        self.insert_mode = false;
        self.auto_wrap = true;
        self.cursor_keys_app = false;
        self.bracketed_paste = false;
        self.mouse_tracking = 0;
        self.mouse_encoding = .x10;
        self.private_mode_bits &= ~mouse_private_mode_bits;
        self.focus_events = false;
        self.synchronized_output = false;
        self.scroll_top = 0;
        self.scroll_bottom = self.rows;
        self.resetStyle();
    }

    fn handleDeviceStatus(self: *Terminal) void {
        if (self.parser.csi_private != 0 or self.parser.intermediate_count != 0 or
            self.parser.param_count != 1 or self.parser.subparam[0]) return;

        switch (self.parser.params[0]) {
            5 => self.enqueueResponse("\x1b[0n"),
            6 => {
                // CPR – Cursor Position Report: ESC [ row ; col R. Origin
                // mode reports the row relative to the top margin.
                const row = if (self.origin_mode and self.cursor_row >= self.scroll_top)
                    self.cursor_row - self.scroll_top + 1
                else
                    self.cursor_row + 1;
                const col = self.cursor_col + 1;
                var buf: [64]u8 = undefined;
                var len: u8 = 0;
                buf[len] = 0x1B;
                len += 1;
                buf[len] = '[';
                len += 1;
                len = appendU16(buf[0..], len, row);
                buf[len] = ';';
                len += 1;
                len = appendU16(buf[0..], len, col);
                buf[len] = 'R';
                len += 1;
                self.enqueueResponse(buf[0..len]);
            },
            else => {},
        }
    }

    // -- Cursor movement --

    fn cursorUp(self: *Terminal, n: u16) void {
        const amount = if (n == 0) 1 else n;
        // Origin mode keeps a relative move inside the scrolling region.
        const floor: u16 = if (self.origin_mode) self.scroll_top else 0;
        self.cursor_row = if (self.cursor_row <= floor or amount >= self.cursor_row - floor)
            floor
        else
            self.cursor_row - amount;
        self.wrap_pending = false;
    }

    fn cursorDown(self: *Terminal, n: u16) void {
        const amount = if (n == 0) 1 else n;
        const max = self.lastRow();
        self.cursor_row = if (self.cursor_row >= max or amount > max - self.cursor_row)
            max
        else
            self.cursor_row + amount;
        self.wrap_pending = false;
    }

    /// The last row a relative move may reach: the bottom margin in origin
    /// mode, the screen bottom otherwise.
    fn lastRow(self: *const Terminal) u16 {
        if (!self.origin_mode) return self.rows - 1;
        const bottom = if (self.scroll_bottom == 0) self.rows else self.scroll_bottom;
        return bottom - 1;
    }

    fn cursorForward(self: *Terminal, n: u16) void {
        const amount = if (n == 0) 1 else n;
        self.cursor_col = @min(self.cursor_col +| amount, self.cols - 1);
        self.wrap_pending = false;
    }

    fn cursorBackward(self: *Terminal, n: u16) void {
        const amount = if (n == 0) 1 else n;
        self.cursor_col -|= amount;
        self.wrap_pending = false;
    }

    fn cursorPosition(self: *Terminal, row_param: u16, col_param: u16) void {
        const r = if (row_param == 0) 0 else row_param - 1;
        const c = if (col_param == 0) 0 else col_param - 1;
        self.cursor_row = self.resolveRow(r);
        self.cursor_col = if (c >= self.cols) self.cols - 1 else c;
        self.wrap_pending = false;
    }

    fn cursorToColumn(self: *Terminal, col_param: u16) void {
        self.cursor_col = @min(col_param -| 1, self.cols - 1);
        self.wrap_pending = false;
    }

    fn cursorToRow(self: *Terminal, row_param: u16) void {
        const r = if (row_param == 0) 0 else row_param - 1;
        self.cursor_row = self.resolveRow(r);
        self.wrap_pending = false;
    }

    /// A zero-based row for CUP, HVP, and VPA. In origin mode it counts from
    /// the top margin and stops at the bottom margin, as DECOM specifies.
    fn resolveRow(self: *const Terminal, r: u16) u16 {
        if (!self.origin_mode) return if (r >= self.rows) self.rows - 1 else r;
        const bottom = if (self.scroll_bottom == 0) self.rows else self.scroll_bottom;
        const row = @as(u32, self.scroll_top) + r;
        return if (row + 1 >= bottom) bottom - 1 else @intCast(row);
    }

    // -- Erase operations --

    fn eraseInDisplay(self: *Terminal, mode: u16) void {
        const blank = self.blankCell();
        switch (mode) {
            0 => {
                self.grid.clearRangeAs(self.cursor_row, self.cursor_col, self.cols, blank);
                var r = self.cursor_row + 1;
                while (r < self.rows) : (r += 1) {
                    self.grid.clearRowAs(r, blank);
                }
            },
            1 => {
                var r: u16 = 0;
                while (r < self.cursor_row) : (r += 1) {
                    self.grid.clearRowAs(r, blank);
                }
                self.grid.clearRangeAs(self.cursor_row, 0, self.cursor_col + 1, blank);
            },
            2, 3 => {
                var r: u16 = 0;
                while (r < self.rows) : (r += 1) {
                    self.grid.clearRowAs(r, blank);
                }
                if (mode == 3) {
                    if (self.scrollback) |sb| sb.reset();
                }
            },
            else => {},
        }
    }

    fn eraseInLine(self: *Terminal, mode: u16) void {
        const blank = self.blankCell();
        switch (mode) {
            0 => self.grid.clearRangeAs(self.cursor_row, self.cursor_col, self.cols, blank),
            1 => self.grid.clearRangeAs(self.cursor_row, 0, self.cursor_col + 1, blank),
            2 => self.grid.clearRowAs(self.cursor_row, blank),
            else => {},
        }
    }

    fn eraseChars(self: *Terminal, n: u16) void {
        const count = @min(if (n == 0) 1 else n, self.cols - self.cursor_col);
        const end = self.cursor_col + count;
        self.grid.clearRangeAs(self.cursor_row, self.cursor_col, end, self.blankCell());
    }

    // -- Insert / delete --

    fn insertLines(self: *Terminal, n: u16) void {
        if (self.cursor_row < self.scroll_top or self.cursor_row >= self.scroll_bottom) return;
        self.grid.scrollDown(self.cursor_row, self.scroll_bottom, if (n == 0) 1 else n, self.blankCell());
        self.cursor_col = 0;
        self.wrap_pending = false;
    }

    fn deleteLines(self: *Terminal, n: u16) void {
        if (self.cursor_row < self.scroll_top or self.cursor_row >= self.scroll_bottom) return;
        self.grid.scrollUp(self.cursor_row, self.scroll_bottom, if (n == 0) 1 else n, self.blankCell());
        self.cursor_col = 0;
        self.wrap_pending = false;
    }

    fn deleteChars(self: *Terminal, n: u16) void {
        self.grid.deleteCells(self.cursor_row, self.cursor_col, if (n == 0) 1 else n, self.blankCell());
    }

    fn insertBlanks(self: *Terminal, n: u16) void {
        self.grid.insertCells(self.cursor_row, self.cursor_col, if (n == 0) 1 else n, self.blankCell());
    }

    fn scrollUpN(self: *Terminal, n: u16) void {
        const count = if (n == 0) 1 else n;
        if (!self.using_alt_screen and self.scroll_top == 0) {
            if (self.scrollback) |sb| {
                var i: u16 = 0;
                while (i < count and i < self.scroll_bottom - self.scroll_top) : (i += 1) {
                    sb.push(self.grid.getRow(self.scroll_top + i), self.cols, self.grid.getWrapped(self.scroll_top + i));
                }
            }
        }
        self.grid.scrollUp(self.scroll_top, self.scroll_bottom, count, self.blankCell());
    }

    fn scrollDownN(self: *Terminal, n: u16) void {
        self.grid.scrollDown(self.scroll_top, self.scroll_bottom, if (n == 0) 1 else n, self.blankCell());
    }

    // -- Scroll region --

    fn setScrollRegion(self: *Terminal, top_param: u16, bottom_param: u16) void {
        const top = if (top_param == 0) 0 else top_param - 1;
        const bottom = if (bottom_param > self.rows) self.rows else bottom_param;
        if (top < bottom) {
            self.scroll_top = top;
            self.scroll_bottom = bottom;
            self.cursor_row = if (self.origin_mode) top else 0;
            self.cursor_col = 0;
            self.wrap_pending = false;
        }
    }

    /// Sets the host theme defaults. With mode 2031 on and `report` set, a
    /// background that crosses between dark and light is reported to the
    /// application.
    pub fn setThemeColors(self: *Terminal, foreground: u32, background: u32, report: bool) void {
        const was_dark = isDarkColor(self.theme_bg);
        self.theme_fg = foreground & 0xffffff;
        self.theme_bg = background & 0xffffff;
        if (report and self.report_color_scheme and isDarkColor(self.theme_bg) != was_dark) {
            self.reportColorScheme();
        }
    }

    /// CSI ? 997 ; 1 n for a dark theme, CSI ? 997 ; 2 n for a light one.
    fn reportColorScheme(self: *Terminal) void {
        self.enqueueResponse(if (isDarkColor(self.theme_bg)) "\x1b[?997;1n" else "\x1b[?997;2n");
    }

    fn reportThemeColor(self: *Terminal, number: u8, rgb: u32) void {
        var buf: [RESPONSE_MAX_BYTES]u8 = undefined;
        const channel = struct {
            fn get(value: u32, shift: u5) u16 {
                return @as(u16, @intCast((value >> shift) & 0xff)) * 257;
            }
        };
        const out = std.fmt.bufPrint(&buf, "\x1b]{d};rgb:{x:0>4}/{x:0>4}/{x:0>4}{s}", .{
            number,
            channel.get(rgb, 16),
            channel.get(rgb, 8),
            channel.get(rgb, 0),
            if (self.parser.osc_bel) "\x07" else "\x1b\\",
        }) catch return;
        self.enqueueResponse(out);
    }

    // -- Tab stops --

    fn clearTabStop(self: *Terminal, mode: u16) void {
        switch (mode) {
            0 => {
                if (self.cursor_col < grid_mod.MAX_COLS)
                    self.tab_stops[self.cursor_col] = 0;
            },
            3 => {
                var i: u16 = 0;
                while (i < grid_mod.MAX_COLS) : (i += 1) {
                    self.tab_stops[i] = 0;
                }
            },
            else => {},
        }
    }

    // -- SGR (Select Graphic Rendition) --

    fn handleSgr(self: *Terminal) void {
        if (self.parser.param_count == 0) {
            self.resetStyle();
            return;
        }

        var i: u8 = 0;
        while (i < self.parser.param_count) {
            const p = self.parser.params[i];
            switch (p) {
                0 => self.resetStyle(),
                1 => self.current_flags |= cell_mod.FLAG_BOLD,
                2 => self.current_flags |= cell_mod.FLAG_DIM,
                3 => self.current_flags |= cell_mod.FLAG_ITALIC,
                4 => {
                    if (i + 1 < self.parser.param_count and self.parser.subparam[i + 1]) {
                        const sub = self.parser.params[i + 1];
                        if (sub == 0) {
                            self.current_flags &= ~cell_mod.FLAG_UNDERLINE;
                        } else {
                            self.current_flags |= cell_mod.FLAG_UNDERLINE;
                        }
                        i += 1;
                    } else {
                        self.current_flags |= cell_mod.FLAG_UNDERLINE;
                    }
                },
                5 => self.current_flags |= cell_mod.FLAG_BLINK,
                7 => self.current_flags |= cell_mod.FLAG_REVERSE,
                8 => self.current_flags |= cell_mod.FLAG_INVISIBLE,
                9 => self.current_flags |= cell_mod.FLAG_STRIKETHROUGH,
                22 => self.current_flags &= ~(cell_mod.FLAG_BOLD | cell_mod.FLAG_DIM),
                23 => self.current_flags &= ~cell_mod.FLAG_ITALIC,
                24 => self.current_flags &= ~cell_mod.FLAG_UNDERLINE,
                25 => self.current_flags &= ~cell_mod.FLAG_BLINK,
                27 => self.current_flags &= ~cell_mod.FLAG_REVERSE,
                28 => self.current_flags &= ~cell_mod.FLAG_INVISIBLE,
                29 => self.current_flags &= ~cell_mod.FLAG_STRIKETHROUGH,
                30...37 => self.current_fg = @intCast(p - 30),
                38 => {
                    i += self.parseExtendedColor(i, &self.current_fg);
                },
                39 => self.current_fg = cell_mod.DEFAULT_COLOR,
                40...47 => self.current_bg = @intCast(p - 40),
                48 => {
                    i += self.parseExtendedColor(i, &self.current_bg);
                },
                49 => self.current_bg = cell_mod.DEFAULT_COLOR,
                58 => {
                    var ignored: u16 = cell_mod.DEFAULT_COLOR;
                    i += self.parseExtendedColor(i, &ignored);
                },
                90...97 => self.current_fg = @intCast(p - 90 + 8),
                100...107 => self.current_bg = @intCast(p - 100 + 8),
                else => {
                    // Skip colon sub-parameters we don't handle
                    while (i + 1 < self.parser.param_count and self.parser.subparam[i + 1]) {
                        i += 1;
                    }
                },
            }
            i += 1;
        }
    }

    /// Parses 38;5;n (256-color) and 38;2;r;g;b (24-bit color), consuming every
    /// parameter of a malformed sequence so none of them runs as another SGR.
    fn parseExtendedColor(self: *Terminal, start: u8, color: *u16) u8 {
        const count = self.parser.param_count;
        if (start + 1 >= count) return 0;
        const remaining = count - 1 - start;
        const kind = self.parser.params[start + 1];
        if (kind == 5) {
            if (remaining >= 2) {
                const index = self.parser.params[start + 2];
                if (index <= 255) color.* = index;
                return 2;
            }
            return remaining;
        }
        if (kind == 2) {
            const extra: u8 = if (remaining >= 5 and self.parser.subparam[start + 2] and self.parser.subparam[start + 5]) 1 else 0;
            if (remaining >= 4 + extra) {
                const base = start + 2 + extra;
                const r = self.parser.params[base];
                const g = self.parser.params[base + 1];
                const b_val = self.parser.params[base + 2];
                if (r <= 255 and g <= 255 and b_val <= 255) {
                    const rgb = (@as(u32, r) << 16) | (@as(u32, g) << 8) | b_val;
                    color.* = self.colors.intern(rgb) orelse
                        rgbTo256(@intCast(r), @intCast(g), @intCast(b_val));
                }
                return 4 + extra;
            }
            return remaining;
        }
        return remaining;
    }

    fn resetStyle(self: *Terminal) void {
        self.current_fg = cell_mod.DEFAULT_COLOR;
        self.current_bg = cell_mod.DEFAULT_COLOR;
        self.current_flags = 0;
    }

    // -- OSC --

    fn handleOsc(self: *Terminal) void {
        if (self.parser.osc_len < 2) return;
        const data = self.parser.osc_data[0..self.parser.osc_len];

        // OSC 10 and 11 report the theme foreground and background. Each `?`
        // queries the next color, as in `OSC 10 ; ? ; ?`.
        if (data.len >= 3 and data[0] == '1' and (data[1] == '0' or data[1] == '1') and data[2] == ';') {
            var number: u8 = if (data[1] == '0') 10 else 11;
            var it = std.mem.splitScalar(u8, data[3..], ';');
            while (it.next()) |param| : (number += 1) {
                if (number > 11) break;
                if (!std.mem.eql(u8, param, "?")) continue;
                self.reportThemeColor(number, if (number == 10) self.theme_fg else self.theme_bg);
            }
            return;
        }

        if ((data[0] == '0' or data[0] == '2') and data[1] == ';') {
            const title = data[2..];
            const len = if (title.len > self.title_buf.len) self.title_buf.len else title.len;
            var j: u16 = 0;
            while (j < len) : (j += 1) {
                self.title_buf[j] = title[j];
            }
            self.title_len = @intCast(len);
            self.title_changed = true;
            return;
        }

        if (data[0] == '8' and data[1] == ';') {
            if (self.parser.osc_truncated) {
                self.current_link = 0;
                return;
            }
            const params_end = std.mem.indexOfScalarPos(u8, data, 2, ';') orelse {
                self.current_link = 0;
                return;
            };
            const params = data[2..params_end];
            const uri = data[params_end + 1 ..];
            if (uri.len == 0) {
                self.current_link = 0;
                return;
            }

            var explicit_id: ?[]const u8 = null;
            var params_it = std.mem.splitScalar(u8, params, ':');
            while (params_it.next()) |param| {
                if (std.mem.startsWith(u8, param, "id=") and param.len > 3) {
                    explicit_id = param[3..];
                    break;
                }
            }
            self.current_link = self.hyperlinks.open(uri, explicit_id);
        }
    }

    // -- Tab stops --

    fn initTabStops() [grid_mod.MAX_COLS]u8 {
        var stops = [_]u8{0} ** grid_mod.MAX_COLS;
        var i: u16 = 8;
        while (i < grid_mod.MAX_COLS) : (i += 8) {
            stops[i] = 1;
        }
        return stops;
    }
};

fn appendU16(buf: []u8, start: u8, val: u16) u8 {
    var v = val;
    var tmp: [5]u8 = undefined;
    var count: u8 = 0;
    if (v == 0) {
        buf[start] = '0';
        return start + 1;
    }
    while (v > 0) : (count += 1) {
        tmp[count] = @intCast(v % 10 + '0');
        v /= 10;
    }
    var pos = start;
    var i = count;
    while (i > 0) {
        i -= 1;
        buf[pos] = tmp[i];
        pos += 1;
    }
    return pos;
}

fn rowIsBlank(cells: []const Cell) bool {
    for (cells) |cell| {
        if (!std.meta.eql(cell, Cell{})) return false;
    }
    return true;
}

fn trimmedLen(cells: []const Cell) u16 {
    var len = cells.len;
    while (len > 0 and std.meta.eql(cells[len - 1], Cell{})) len -= 1;
    return @intCast(len);
}

/// Output rows of a reflow, each `cols` cells wide.
const WRAPPED = grid_mod.WRAPPED;
const WRAPPED_PADDED = grid_mod.WRAPPED_PADDED;

const Rewrap = struct {
    cols: u16,
    cells: std.ArrayList(Cell) = .empty,
    wrapped: std.ArrayList(u8) = .empty,

    fn deinit(self: *Rewrap, alloc: std.mem.Allocator) void {
        self.cells.deinit(alloc);
        self.wrapped.deinit(alloc);
    }

    /// Starts a row; a nonzero `marker` records how the previous row wraps into it.
    fn newRow(self: *Rewrap, alloc: std.mem.Allocator, marker: u8) !void {
        if (marker != 0) self.wrapped.items[self.wrapped.items.len - 1] = marker;
        try self.cells.appendNTimes(alloc, Cell{}, self.cols);
        try self.wrapped.append(alloc, 0);
    }

    fn rowCount(self: *const Rewrap) u32 {
        return @intCast(self.wrapped.items.len);
    }

    fn lastRow(self: *const Rewrap) u32 {
        return self.rowCount() - 1;
    }

    fn row(self: *const Rewrap, index: u32) []Cell {
        const start = @as(usize, index) * self.cols;
        return self.cells.items[start .. start + self.cols];
    }
};

fn rgbTo256(r: u8, g: u8, b: u8) u16 {
    // Check grayscale ramp first
    if (r == g and g == b) {
        if (r < 8) return 16;
        if (r > 248) return 231;
        const idx = @min(23, (@as(u32, r) - 8) / 10);
        return @as(u16, @intCast(idx)) + 232;
    }
    // Map to 6x6x6 color cube (indices 16-231)
    const ri: u16 = @intCast((@as(u32, r) * 5 + 127) / 255);
    const gi: u16 = @intCast((@as(u32, g) * 5 + 127) / 255);
    const bi: u16 = @intCast((@as(u32, b) * 5 + 127) / 255);
    return 16 + ri * 36 + gi * 6 + bi;
}

test {
    _ = grapheme_mod;
    _ = color_mod;
    _ = @import("property_tests.zig");
}

test "truecolor SGR keeps exact RGB values" {
    var t = Terminal.init(80, 24);
    t.write("\x1b[38;2;255;100;0mA\x1b[0m \x1b[48;2;10;20;30mB\x1b[0m");
    try std.testing.expectEqual(@as(u32, 0xff6400), t.colors.get(t.grid.getCell(0, 0).fg).?);
    try std.testing.expectEqual(@as(u32, 0x0a141e), t.colors.get(t.grid.getCell(0, 2).bg).?);
    try std.testing.expectEqual(cell_mod.DEFAULT_COLOR, t.grid.getCell(0, 2).fg);
}

test "basic print" {
    var t = Terminal.init(80, 24);
    t.write("Hello");
    const h = t.grid.getCell(0, 0);
    const e = t.grid.getCell(0, 1);
    try @import("std").testing.expectEqual(@as(u32, 'H'), h.char);
    try @import("std").testing.expectEqual(@as(u32, 'e'), e.char);
    try @import("std").testing.expectEqual(@as(u16, 5), t.cursor_col);
}

test "OSC 8 stamps exact cells and closes on BEL or ST" {
    const testing = std.testing;
    var t = Terminal.init(20, 2);
    t.write("\x1b]8;id=docs;https://example.com\x07LINK\x1b]8;;\x1b\\ plain");

    const link = t.grid.getCell(0, 0).link;
    try testing.expect(link != 0);
    try testing.expectEqual(link, t.grid.getCell(0, 3).link);
    try testing.expectEqual(@as(u16, 0), t.grid.getCell(0, 4).link);
    const entry = t.hyperlinks.get(link).?;
    try testing.expectEqualStrings("https://example.com", entry.uri[0..entry.uri_len]);
    try testing.expectEqualStrings("docs", entry.id[0..entry.id_len]);
}

test "OSC 8 overwrite erase and truncation fail closed" {
    const testing = std.testing;
    var t = Terminal.init(20, 2);
    t.write("\x1b]8;;https://example.com\x1b\\LINK\x1b]8;;\x1b\\");
    try testing.expect(t.grid.getCell(0, 0).link != 0);
    t.write("\rX\x1b[K");
    try testing.expectEqual(@as(u16, 0), t.grid.getCell(0, 0).link);
    try testing.expectEqual(@as(u16, 0), t.grid.getCell(0, 1).link);

    t.write("\r\n\x1b]8;;https://old.example\x1b\\");
    try testing.expect(t.current_link != 0);
    t.write("\x1b]8;;");
    var i: usize = 0;
    while (i < parser_mod.MAX_OSC + 1) : (i += 1) t.write("x");
    t.write("\x07Y");
    try testing.expectEqual(@as(u16, 0), t.grid.getCell(1, 0).link);

    t.write("\x1b]8;;https://old.example\x1b\\");
    try testing.expect(t.current_link != 0);
    t.write("\x1b]8;malformed\x07Z");
    try testing.expectEqual(@as(u16, 0), t.grid.getCell(1, 1).link);

    t.write("\x1b[H\x1b]8;;https://active.example\x1b\\LINK");
    t.write("\r\x1b[K");
    try testing.expectEqual(@as(u16, 0), t.grid.getCell(0, 0).link);
    t.write("Q");
    try testing.expect(t.grid.getCell(0, 0).link != 0);
}

test "OSC 8 implicit opens keep distinct identity" {
    const testing = std.testing;
    var t = Terminal.init(20, 2);
    t.write("\x1b]8;;https://example.com\x1b\\A\x1b]8;;\x1b\\");
    t.write("\x1b]8;;https://example.com\x1b\\B\x1b]8;;\x1b\\");
    try testing.expect(t.grid.getCell(0, 0).link != t.grid.getCell(0, 1).link);
}

test "OSC 8 covers wide cells and keeps active link state screen-local" {
    const testing = std.testing;
    var alt = Grid.init(20, 2);
    var t = Terminal.init(20, 2);
    t.alt_grid = &alt;

    t.write("\x1b]8;;https://example.com/wide\x1b\\界");
    const primary_link = t.grid.getCell(0, 0).link;
    try testing.expect(primary_link != 0);
    try testing.expectEqual(primary_link, t.grid.getCell(0, 1).link);

    t.write("\x1b[?1049h\x1b[H");
    try testing.expectEqual(@as(u16, 0), t.grid.getCell(0, 0).link);
    t.write("A");
    try testing.expectEqual(@as(u16, 0), t.grid.getCell(0, 0).link);
    t.write("\x1b]8;;https://example.com/alt\x1b\\B");
    const alt_link = t.grid.getCell(0, 1).link;
    try testing.expect(alt_link != 0);

    t.write("\x1b[?1049l");
    try testing.expectEqual(primary_link, t.grid.getCell(0, 0).link);
    try testing.expectEqual(@as(u32, '界'), t.grid.getCell(0, 0).char);
    t.write("C");
    try testing.expectEqual(primary_link, t.grid.getCell(0, 2).link);
}

test "OSC 8 identities remain stable across RIS" {
    const testing = std.testing;
    var t = Terminal.init(20, 2);
    t.write("\x1b]8;;https://a.example\x1b\\A\x1b]8;;\x1b\\");
    const first_link = t.grid.getCell(0, 0).link;
    try testing.expect(first_link != 0);

    t.write("\x1bc");
    t.write("\x1b]8;;https://b.example\x1b\\B\x1b]8;;\x1b\\");
    const second_link = t.grid.getCell(0, 0).link;
    try testing.expect(second_link != 0);
    try testing.expect(first_link != second_link);
    try testing.expectEqualStrings(
        "https://a.example",
        t.hyperlinks.get(first_link).?.uri[0..t.hyperlinks.get(first_link).?.uri_len],
    );
    try testing.expectEqualStrings(
        "https://b.example",
        t.hyperlinks.get(second_link).?.uri[0..t.hyperlinks.get(second_link).?.uri_len],
    );
}

test "DEC special graphics translates fragmented output with style and links intact" {
    var t = Terminal.init(32, 2);
    const input = "\x1b[1;31;44m\x1b]8;;https://example.com\x07\x1b(0_`abcdefghijklmnopqrstuvwxyz{|}~";
    for (input) |byte| t.write(&.{byte});
    try expectRowCells(&t, 0, "_◆▒␉␌␍␊°±␤␋┘┐┌└┼⎺⎻─⎼⎽├┤┴┬│≤≥π≠£·");
    const link = t.grid.getCell(0, 0).link;
    try std.testing.expect(link != 0);
    for (0..32) |col| {
        const cell = t.grid.getCell(0, @intCast(col));
        try std.testing.expectEqual(@as(u8, 1), cell.width);
        try std.testing.expectEqual(@as(u16, 1), cell.fg);
        try std.testing.expectEqual(@as(u16, 4), cell.bg);
        try std.testing.expectEqual(cell_mod.FLAG_BOLD, cell.flags);
        try std.testing.expectEqual(link, cell.link);
    }
    t.write("\x1b(B\r\nqxa");
    try std.testing.expectEqual(@as(u32, 'q'), t.grid.getCell(1, 0).char);
    try std.testing.expectEqual(@as(u32, 'x'), t.grid.getCell(1, 1).char);
    try std.testing.expectEqual(@as(u32, 'a'), t.grid.getCell(1, 2).char);
}

test "G0 and G1 designation and locking shifts leave the cursor and existing cells alone" {
    var t = Terminal.init(8, 2);
    t.write("q");
    t.grid.clearDirty();
    t.write("\x1b)0\x0e");
    try std.testing.expectEqual(@as(u16, 1), t.cursor_col);
    try std.testing.expectEqual(@as(u8, 0), t.grid.dirty[0]);
    try std.testing.expectEqual(@as(u32, 'q'), t.grid.getCell(0, 0).char);
    t.write("qx\x0fq\x1b(0q\x1b(Bq");
    try expectRowCells(&t, 0, "q─│q─q  ");
}

test "G2 and G3 support single and locking shifts and the British set" {
    var t = Terminal.init(12, 2);
    t.write("\x1b*0\x1b+Aq\x1bNqq\x1bO##\x1bnq\x1bo#\x0f#");
    try expectRowCells(&t, 0, "q─q£#─£#    ");
    t.write("\r\n\x1bN\rqq");
    try expectRowCells(&t, 1, "─q          ");
    t.write("\r\x1bN qq");
    try expectRowCells(&t, 1, " qq         ");
}

test "character set translation preserves UTF-8 and wide-cell pairing" {
    var t = Terminal.init(8, 2);
    const input = "\x1b(0é界🙂q";
    for (input) |byte| t.write(&.{byte});
    try expectRowCells(&t, 0, "é界\x00🙂\x00─  ");
    try std.testing.expectEqual(@as(u16, 6), t.cursor_col);
    t.write("\x1b(B\r\n\x1b*0\x1bN界q");
    try expectRowCells(&t, 1, "界\x00q     ");
}

test "cursor saves restore all character set designations and pending single shifts" {
    var t = Terminal.init(8, 2);
    t.write("\x1b)0\x0e\x1b7\x1b)B\x0f\x1b8q");
    try expectRowCells(&t, 0, "─       ");
    t.write("\x0f\x1b*0\x1bN\x1b[sq\x1b*B\x1b[uqq");
    try expectRowCells(&t, 0, "──q     ");
}

test "alternate screen cursor restoration preserves primary character sets" {
    var alt = Grid.init(8, 2);
    var t = Terminal.init(8, 2);
    t.alt_grid = &alt;
    t.write("\x1b(0\x1b7\x1b[?1049hq");
    try expectRowCells(&t, 0, "─       ");
    t.write("\x1b(B\x1b[H\x1b7q\x1b[?1049lq");
    try expectRowCells(&t, 0, "─       ");
    // Saving an alternate-screen charset must not overwrite primary DECSC.
    t.write("\x1b(B\x1b8q");
    try expectRowCells(&t, 0, "─       ");
    t.write("\x1b[?47h\x1b(B\x1b[?47lq");
    try expectRowCells(&t, 0, "─q      ");
}

test "hard and soft resets clear character set designations and saved shifts" {
    for ([_][]const u8{ "\x1bc", "\x1b[!p" }) |reset_sequence| {
        var t = Terminal.init(8, 2);
        t.write("\x1b(0\x1b)0\x1b*0\x1b+0\x0e\x1bN\x1b7");
        t.write(reset_sequence);
        t.write("q\x0eq\x1bnq\x1boq\x1bNq\x1bOq");
        try expectRowCells(&t, 0, "qqqqqq  ");
        t.write("\x1b8q");
        try std.testing.expectEqual(@as(u32, 'q'), t.grid.getCell(0, 0).char);
    }
}

test "unsupported and cancelled designations do not execute bare ESC commands" {
    var t = Terminal.init(8, 2);
    t.write("AB\x1b7CD\x1b(0\x1b(c\x1b(D\x1b(8\x1b(7\x1b( M\x1b((Bq");
    try expectRowCells(&t, 0, "ABCD─   ");
    try std.testing.expectEqual(@as(u16, 0), t.cursor_row);
    try std.testing.expectEqual(@as(u16, 5), t.cursor_col);
    t.write("\x1b(\x18q\x1b(\x1b(Bq");
    try expectRowCells(&t, 0, "ABCD──q ");
    t.write("\x1b8q");
    try expectRowCells(&t, 0, "ABqD──q ");
}

test "wide characters advance by two cells" {
    const testing = @import("std").testing;
    var t = Terminal.init(80, 24);
    t.write("\xF0\x9F\x93\x81");
    try testing.expectEqual(@as(u16, 2), t.cursor_col);
    try testing.expectEqual(cell_mod.WIDTH_WIDE, t.grid.getCell(0, 0).width);
    try testing.expectEqual(cell_mod.WIDTH_CONTINUATION, t.grid.getCell(0, 1).width);

    t.write("abcd");
    t.write("\x1b[1;4Hx");
    try testing.expectEqual(@as(u32, 0x1F4C1), t.grid.getCell(0, 0).char);
    try testing.expectEqual(@as(u32, 'a'), t.grid.getCell(0, 2).char);
    try testing.expectEqual(@as(u32, 'x'), t.grid.getCell(0, 3).char);
    try testing.expectEqual(@as(u32, 'c'), t.grid.getCell(0, 4).char);
    try testing.expectEqual(@as(u32, 'd'), t.grid.getCell(0, 5).char);
}

test "CJK and fullwidth characters advance by two cells" {
    const testing = @import("std").testing;
    var t = Terminal.init(80, 24);
    t.write("\xE4\xB8\xAD");
    try testing.expectEqual(@as(u16, 2), t.cursor_col);
    try testing.expectEqual(cell_mod.WIDTH_WIDE, t.grid.getCell(0, 0).width);
    try testing.expectEqual(cell_mod.WIDTH_CONTINUATION, t.grid.getCell(0, 1).width);

    t.write("\xEF\xBC\xA1");
    try testing.expectEqual(@as(u16, 4), t.cursor_col);
    try testing.expectEqual(cell_mod.WIDTH_WIDE, t.grid.getCell(0, 2).width);
    try testing.expectEqual(cell_mod.WIDTH_CONTINUATION, t.grid.getCell(0, 3).width);
}

test "printing over wide character clears both cells" {
    const testing = @import("std").testing;
    var t = Terminal.init(80, 24);
    t.write("\xF0\x9F\x93\x81ab");
    t.write("\x1b[1;2Hx");
    try testing.expectEqual(@as(u32, ' '), t.grid.getCell(0, 0).char);
    try testing.expectEqual(cell_mod.WIDTH_NARROW, t.grid.getCell(0, 0).width);
    try testing.expectEqual(@as(u32, 'x'), t.grid.getCell(0, 1).char);
    try testing.expectEqual(cell_mod.WIDTH_NARROW, t.grid.getCell(0, 1).width);
    try testing.expectEqual(@as(u32, 'a'), t.grid.getCell(0, 2).char);
}

fn expectRowCells(t: *const Terminal, row: u16, expected: []const u8) !void {
    var chars = (try std.unicode.Utf8View.init(expected)).iterator();
    var col: u16 = 0;
    while (chars.nextCodepoint()) |char| : (col += 1) {
        const cell = t.grid.getCell(row, col);
        try std.testing.expectEqual(@as(u32, char), cell.char);
        try std.testing.expectEqual(if (char == 0) cell_mod.WIDTH_CONTINUATION else unicode_width.displayWidth(char), cell.width);
    }
    try std.testing.expectEqual(t.cols, col);
}

test "character edits shift exact columns across wide pairs" {
    const cases = [_]struct { input: []const u8, col: u16, edit: []const u8, expected: []const u8 }{
        .{ .input = "A界BC", .col = 1, .edit = "\x1b[P", .expected = "A BC    " },
        .{ .input = "A界BC", .col = 2, .edit = "\x1b[P", .expected = "A BC    " },
        .{ .input = "A界BC", .col = 1, .edit = "\x1b[2P", .expected = "ABC     " },
        .{ .input = "A界語BC", .col = 2, .edit = "\x1b[2P", .expected = "A  BC   " },
        .{ .input = "A界語BC", .col = 2, .edit = "\x1b[P", .expected = "A 語\x00BC  " },
        .{ .input = "A界語BC", .col = 0, .edit = "\x1b[P", .expected = "界\x00語\x00BC  " },
        .{ .input = "A界BC", .col = 2, .edit = "\x1b[0P", .expected = "A BC    " },
        .{ .input = "ABCDEF界", .col = 7, .edit = "\x1b[P", .expected = "ABCDEF  " },
        .{ .input = "A界BC", .col = 2, .edit = "\x1b[65535P", .expected = "A       " },
        .{ .input = "A界BC", .col = 1, .edit = "\x1b[@", .expected = "A 界\x00BC  " },
        .{ .input = "A界BC", .col = 2, .edit = "\x1b[@", .expected = "A   BC  " },
        .{ .input = "A界語BC", .col = 2, .edit = "\x1b[@", .expected = "A   語\x00BC" },
        .{ .input = "A界BC", .col = 2, .edit = "\x1b[0@", .expected = "A   BC  " },
        .{ .input = "ABCDE界F", .col = 1, .edit = "\x1b[@", .expected = "A BCDE界\x00" },
        .{ .input = "ABCDE界F", .col = 1, .edit = "\x1b[2@", .expected = "A  BCDE " },
        .{ .input = "ABCDEF界", .col = 7, .edit = "\x1b[@", .expected = "ABCDEF  " },
        .{ .input = "A界BC", .col = 2, .edit = "\x1b[65535@", .expected = "A       " },
        .{ .input = "A界BC", .col = 0, .edit = "\x1b[65535@", .expected = "        " },
        .{ .input = "A界BC", .col = 2, .edit = "\x1b[65535X", .expected = "A       " },
    };
    for (cases) |case| {
        var t = Terminal.init(8, 2);
        t.write(case.input);
        t.cursorPosition(1, case.col + 1);
        t.grid.clearDirty();
        t.write(case.edit);
        try expectRowCells(&t, 0, case.expected);
        try expectRowCells(&t, 1, "        ");
        try std.testing.expectEqual(case.col, t.cursor_col);
        try std.testing.expectEqual(@as(u16, 0), t.cursor_row);
        try std.testing.expectEqual(@as(u8, 1), t.grid.dirty[0]);
        try std.testing.expectEqual(@as(u8, 0), t.grid.dirty[1]);
    }
}

test "wide edit repairs use erase background and preserve shifted attributes and links" {
    for ([_][]const u8{ "\x1b[P", "\x1b[@" }) |edit| {
        var t = Terminal.init(8, 2);
        t.write("\x1b[1;31;44m\x1b]8;;https://example.com\x07A界語B");
        const lead = t.grid.getCell(0, 3);
        const continuation = t.grid.getCell(0, 4);
        const following = t.grid.getCell(0, 5);
        t.write("\x1b[42m\x1b[1;3H");
        t.write(edit);
        const insert = edit[2] == '@';
        const shifted: u16 = if (insert) 4 else 2;
        try std.testing.expectEqualDeep(lead, t.grid.getCell(0, shifted));
        try std.testing.expectEqualDeep(continuation, t.grid.getCell(0, shifted + 1));
        try std.testing.expectEqualDeep(following, t.grid.getCell(0, shifted + 2));
        try std.testing.expectEqualDeep(Cell{ .bg = 2 }, t.grid.getCell(0, 1));
        if (insert) {
            try std.testing.expectEqualDeep(Cell{ .bg = 2 }, t.grid.getCell(0, 2));
            try std.testing.expectEqualDeep(Cell{ .bg = 2 }, t.grid.getCell(0, 3));
        } else {
            try std.testing.expectEqualDeep(Cell{ .bg = 2 }, t.grid.getCell(0, 7));
        }
    }
}

test "insert blanks shifts wide cells without splitting them" {
    const testing = @import("std").testing;
    var t = Terminal.init(80, 24);
    t.write("ab\xF0\x9F\x93\x81");
    t.write("\x1b[1;3H\x1b[@");
    try testing.expectEqual(@as(u32, 'a'), t.grid.getCell(0, 0).char);
    try testing.expectEqual(@as(u32, 'b'), t.grid.getCell(0, 1).char);
    try testing.expectEqual(@as(u32, ' '), t.grid.getCell(0, 2).char);
    try testing.expectEqual(@as(u32, 0x1F4C1), t.grid.getCell(0, 3).char);
    try testing.expectEqual(cell_mod.WIDTH_WIDE, t.grid.getCell(0, 3).width);
    try testing.expectEqual(cell_mod.WIDTH_CONTINUATION, t.grid.getCell(0, 4).width);
}

test "wide character wraps before final column" {
    const testing = @import("std").testing;
    var t = Terminal.init(5, 2);
    t.write("1234");
    t.write("\xF0\x9F\x93\x81");
    try testing.expectEqual(@as(u32, ' '), t.grid.getCell(0, 4).char);
    try testing.expectEqual(@as(u32, 0x1F4C1), t.grid.getCell(1, 0).char);
    try testing.expectEqual(cell_mod.WIDTH_CONTINUATION, t.grid.getCell(1, 1).width);
    try testing.expectEqual(@as(u16, 1), t.cursor_row);
    try testing.expectEqual(@as(u16, 2), t.cursor_col);
}

test "wide characters that cannot fit with wrapping disabled leave the grid untouched" {
    for ([_][]const u8{ "abcd", "abcde", "abc界" }) |input| {
        var t = Terminal.init(5, 2);
        t.write(input);
        const before: [5]Cell = t.grid.getRow(0)[0..5].*;
        t.grid.clearDirty();
        t.write("\x1b[?7l界");
        try std.testing.expectEqualDeep(before, t.grid.getRow(0)[0..5].*);
        try std.testing.expectEqual(@as(u8, 0), t.grid.dirty[0]);
        try std.testing.expectEqual(@as(u8, 0), t.grid.dirty[1]);
        try std.testing.expectEqual(@as(u16, 0), t.cursor_row);
        try std.testing.expectEqual(@as(u16, 4), t.cursor_col);
    }
}

test "disabling wrapping suspends a pending wrap" {
    var t = Terminal.init(5, 2);
    t.write("abcde\x1b[?7l界X");
    try expectRowCells(&t, 0, "abcdX");
    try std.testing.expectEqual(@as(u16, 0), t.cursor_row);
    t.write("\x1b[?7hY");
    try expectRowCells(&t, 1, "Y    ");
    try std.testing.expectEqual(@as(u16, 1), t.cursor_row);
    try std.testing.expectEqual(@as(u16, 1), t.cursor_col);
}

test "single-column grids consume wide characters as spaces" {
    for ([_]bool{ true, false }) |wrap| {
        var t = Terminal.init(1, 2);
        if (!wrap) t.write("\x1b[?7l");
        t.write("a\r界");
        try expectRowCells(&t, 0, " ");
        try std.testing.expectEqual(wrap, t.wrap_pending);
        t.write("B");
        try expectRowCells(&t, if (wrap) 1 else 0, "B");
        try std.testing.expectEqual(@as(u16, if (wrap) 1 else 0), t.cursor_row);
        try std.testing.expectEqual(@as(u16, 0), t.cursor_col);
    }
}

test "linefeed and carriage return" {
    var t = Terminal.init(80, 24);
    t.write("AB\r\nCD");
    try @import("std").testing.expectEqual(@as(u32, 'A'), t.grid.getCell(0, 0).char);
    try @import("std").testing.expectEqual(@as(u32, 'C'), t.grid.getCell(1, 0).char);
    try @import("std").testing.expectEqual(@as(u16, 1), t.cursor_row);
    try @import("std").testing.expectEqual(@as(u16, 2), t.cursor_col);
}

test "cursor movement CSI" {
    var t = Terminal.init(80, 24);
    t.write("\x1b[5;10H");
    try @import("std").testing.expectEqual(@as(u16, 4), t.cursor_row);
    try @import("std").testing.expectEqual(@as(u16, 9), t.cursor_col);
}

test "REP repeats the preceding graphic character" {
    var t = Terminal.init(20, 2);
    t.write("a\x1b[3bq");
    try std.testing.expectEqual(@as(u32, 'a'), t.grid.getCell(0, 0).char);
    try std.testing.expectEqual(@as(u32, 'a'), t.grid.getCell(0, 1).char);
    try std.testing.expectEqual(@as(u32, 'a'), t.grid.getCell(0, 3).char);
    try std.testing.expectEqual(@as(u32, 'q'), t.grid.getCell(0, 4).char);
    try std.testing.expectEqual(@as(u16, 5), t.cursor_col);
}

test "REP defaults to one repeat and repeats wide characters by their width" {
    var t = Terminal.init(20, 2);
    t.write("x\x1b[bq");
    try std.testing.expectEqual(@as(u32, 'x'), t.grid.getCell(0, 1).char);
    try std.testing.expectEqual(@as(u32, 'q'), t.grid.getCell(0, 2).char);

    var w = Terminal.init(20, 2);
    w.write("\u{65E5}\x1b[2b");
    try std.testing.expectEqual(@as(u32, 0x65E5), w.grid.getCell(0, 4).char);
    try std.testing.expectEqual(@as(u8, cell_mod.WIDTH_CONTINUATION), w.grid.getCell(0, 5).width);
    try std.testing.expectEqual(@as(u16, 6), w.cursor_col);
}

test "insert mode shifts the rest of the row and reset stops it" {
    var t = Terminal.init(20, 2);
    t.write("abcd\x1b[2G\x1b[4hX");
    try std.testing.expectEqual(@as(u32, 'a'), t.grid.getCell(0, 0).char);
    try std.testing.expectEqual(@as(u32, 'X'), t.grid.getCell(0, 1).char);
    try std.testing.expectEqual(@as(u32, 'd'), t.grid.getCell(0, 4).char);

    t.write("\x1b[4l\x1b[3GZ");
    try std.testing.expectEqual(@as(u32, 'Z'), t.grid.getCell(0, 2).char);
    try std.testing.expectEqual(@as(u32, 'c'), t.grid.getCell(0, 3).char);
}

test "insert mode shifts a wide character by two columns" {
    var t = Terminal.init(6, 1);
    t.write("abcdef\r\x1b[4h\u{65E5}");
    try std.testing.expectEqual(@as(u32, 0x65E5), t.grid.getCell(0, 0).char);
    try std.testing.expectEqual(@as(u8, cell_mod.WIDTH_CONTINUATION), t.grid.getCell(0, 1).width);
    try std.testing.expectEqual(@as(u32, 'a'), t.grid.getCell(0, 2).char);
    try std.testing.expectEqual(@as(u32, 'd'), t.grid.getCell(0, 5).char);
}

test "origin mode offsets and clamps row addressing" {
    var t = Terminal.init(20, 6);
    t.write("\x1b[2;4r\x1b[?6h");
    try std.testing.expectEqual(@as(u16, 1), t.cursor_row);
    try std.testing.expectEqual(@as(u16, 0), t.cursor_col);

    t.write("\x1b[2;4H");
    try std.testing.expectEqual(@as(u16, 2), t.cursor_row);
    try std.testing.expectEqual(@as(u16, 3), t.cursor_col);

    t.write("\x1b[9;1f");
    try std.testing.expectEqual(@as(u16, 3), t.cursor_row);

    t.write("\x1b[2dV");
    try std.testing.expectEqual(@as(u16, 2), t.cursor_row);
    try std.testing.expectEqual(@as(u32, 'V'), t.grid.getCell(2, 0).char);

    t.write("\x1b[?6l");
    try std.testing.expectEqual(@as(u16, 0), t.cursor_row);
    try std.testing.expectEqual(@as(u16, 0), t.cursor_col);

    t.write("\x1b[5;1H");
    try std.testing.expectEqual(@as(u16, 4), t.cursor_row);
}

test "insert mode opens the column a grapheme takes when VS16 widens it" {
    var t = Terminal.init(10, 2);
    t.write("abc\x1b[2G\x1b[4h\u{2764}\u{FE0F}");
    try std.testing.expectEqual(@as(u32, 'a'), t.grid.getCell(0, 0).char);
    try std.testing.expectEqualStrings("\u{2764}\u{FE0F}", testClusterText(&t, 0, 1));
    try std.testing.expectEqual(@as(u8, cell_mod.WIDTH_WIDE), t.grid.getCell(0, 1).width);
    try std.testing.expectEqual(@as(u8, cell_mod.WIDTH_CONTINUATION), t.grid.getCell(0, 2).width);
    try std.testing.expectEqual(@as(u32, 'b'), t.grid.getCell(0, 3).char);
    try std.testing.expectEqual(@as(u32, 'c'), t.grid.getCell(0, 4).char);
}

test "insert mode closes the column a grapheme frees when VS15 narrows it" {
    var t = Terminal.init(10, 2);
    t.write("ABCD\x1b[1G\x1b[4h\u{26A1}\u{FE0E}");
    try std.testing.expectEqualStrings("\u{26A1}\u{FE0E}", testClusterText(&t, 0, 0));
    try std.testing.expectEqual(@as(u8, cell_mod.WIDTH_NARROW), t.grid.getCell(0, 0).width);
    try std.testing.expectEqual(@as(u32, 'A'), t.grid.getCell(0, 1).char);
    try std.testing.expectEqual(@as(u32, 'D'), t.grid.getCell(0, 4).char);
    try std.testing.expectEqual(@as(u16, 1), t.cursor_col);
}

test "REP prints nothing before any graphic and after another command" {
    var t = Terminal.init(20, 2);
    t.write("\x1b[3b");
    try std.testing.expectEqual(@as(u32, ' '), t.grid.getCell(0, 0).char);
    try std.testing.expectEqual(@as(u16, 0), t.cursor_col);

    t.write("a\x1b[3b\x1b[C\x1b[2b");
    try std.testing.expectEqual(@as(u32, 'a'), t.grid.getCell(0, 3).char);
    try std.testing.expectEqual(@as(u32, ' '), t.grid.getCell(0, 4).char);
    try std.testing.expectEqual(@as(u16, 5), t.cursor_col);

    t.write("\r\x1b[2Kb\x07\x1b[2b");
    try std.testing.expectEqual(@as(u32, ' '), t.grid.getCell(0, 1).char);
    try std.testing.expectEqual(@as(u16, 1), t.cursor_col);
}

test "consecutive REP keeps repeating the same graphic" {
    var t = Terminal.init(20, 2);
    t.write("a\x1b[3b\x1b[2b");
    try std.testing.expectEqual(@as(u32, 'a'), t.grid.getCell(0, 5).char);
    try std.testing.expectEqual(@as(u16, 6), t.cursor_col);
}

test "REP repeats the whole grapheme printed last" {
    var t = Terminal.init(20, 2);
    t.write("e\u{301}\x1b[2b");
    try std.testing.expectEqualStrings("e\u{301}", testClusterText(&t, 0, 0));
    try std.testing.expectEqualStrings("e\u{301}", testClusterText(&t, 0, 1));
    try std.testing.expectEqualStrings("e\u{301}", testClusterText(&t, 0, 2));
    try std.testing.expectEqual(@as(u16, 3), t.cursor_col);
}

test "REP repeats the graphic printed through a shifting character set" {
    var single = Terminal.init(8, 2);
    single.write("\x1b*0\x1bNq\x1b[2b");
    try expectRowCells(&single, 0, "───     ");

    var british = Terminal.init(8, 2);
    british.write("\x1b+A\x1bO#\x1b[2b");
    try expectRowCells(&british, 0, "£££     ");

    // A locking shift maps REP's replay the same way it mapped the input.
    var locking = Terminal.init(8, 2);
    locking.write("\x1b(0q\x1b[2b");
    try expectRowCells(&locking, 0, "───     ");
}

test "origin mode keeps relative moves inside the margins and reports rows from the top" {
    const testing = @import("std").testing;
    var t = Terminal.init(20, 6);
    t.write("\x1b[2;4r\x1b[?6h\x1b[9BZ");
    try testing.expectEqual(@as(u16, 3), t.cursor_row);
    try testing.expectEqual(@as(u32, 'Z'), t.grid.getCell(3, 0).char);

    t.write("\x1b[9A");
    try testing.expectEqual(@as(u16, 1), t.cursor_row);
    try testing.expectEqual(@as(u16, 1), t.cursor_col);

    t.write("\x1b[6n");
    try testing.expectEqualStrings("\x1b[1;2R", t.responsePtr()[0..t.responseLen()]);
    t.popResponse();

    t.write("\x1b[9B\x1b[6n");
    try testing.expectEqual(@as(u16, 3), t.cursor_row);
    try testing.expectEqualStrings("\x1b[3;2R", t.responsePtr()[0..t.responseLen()]);
    t.popResponse();
}

test "DECRC restores origin mode and clamps a saved row to the margins" {
    const testing = @import("std").testing;

    var t = Terminal.init(20, 6);
    // The cursor sits on the bottom margin when DECOM saves it.
    t.write("\x1b[2;4r\x1b[?6h\x1b[3;1H\x1b7");
    t.write("\x1b[?6l");
    try testing.expectEqual(@as(u16, 0), t.cursor_row);
    t.write("\x1b8\x1b[6n");
    try testing.expectEqual(@as(u16, 3), t.cursor_row);
    try testing.expectEqualStrings("\x1b[3;1R", t.responsePtr()[0..t.responseLen()]);
    t.popResponse();

    // A row saved below a region narrowed after the save clamps to the bottom
    // margin instead of landing outside it.
    var u = Terminal.init(20, 6);
    u.write("\x1b[?6h\x1b[6;1H\x1b7");
    u.write("\x1b[2;4r\x1b8");
    try testing.expectEqual(@as(u16, 3), u.cursor_row);
}

test "DECRC restores the pending wrap saved with the cursor" {
    var t = Terminal.init(10, 2);
    t.write("0123456789\x1b7");
    try std.testing.expect(t.wrap_pending);
    t.write("\x1b[H\x1b8A");
    // The restored pending wrap sends the next graphic to the following row.
    try std.testing.expectEqual(@as(u32, '9'), t.grid.getCell(0, 9).char);
    try std.testing.expectEqual(@as(u32, 'A'), t.grid.getCell(1, 0).char);
}

test "insert and delete lines move the cursor to column zero" {
    var t = Terminal.init(20, 3);
    t.write("x\x1b[Ly");
    try std.testing.expectEqual(@as(u32, 'y'), t.grid.getCell(0, 0).char);
    try std.testing.expectEqual(@as(u32, 'x'), t.grid.getCell(1, 0).char);

    var d = Terminal.init(20, 3);
    d.write("x\x1b[Mz");
    try std.testing.expectEqual(@as(u32, 'z'), d.grid.getCell(0, 0).char);
    try std.testing.expectEqual(@as(u32, ' '), d.grid.getCell(1, 0).char);
}

test "queues consecutive CPR responses in order" {
    const testing = @import("std").testing;
    var t = Terminal.init(80, 24);
    t.write("\x1b[1G\x1b[6n\x1b[2G\x1b[6n");

    try testing.expectEqualStrings("\x1b[1;1R", t.responsePtr()[0..t.responseLen()]);
    t.popResponse();
    try testing.expectEqualStrings("\x1b[1;2R", t.responsePtr()[0..t.responseLen()]);
    t.popResponse();
    try testing.expectEqual(@as(u8, 0), t.responseLen());
}

test "reports operating status in order and ignores malformed status requests" {
    const testing = @import("std").testing;
    var t = Terminal.init(80, 24);
    t.write("\x1b[5n\x1b[2G\x1b[6n\x1b[5n");

    for ([_][]const u8{ "\x1b[0n", "\x1b[1;2R", "\x1b[0n" }) |expected| {
        try testing.expectEqualStrings(expected, t.responsePtr()[0..t.responseLen()]);
        t.popResponse();
    }

    t.write("\x1b[?5n\x1b[!5n\x1b[5;6n\x1b[5$n\x1b[6;1n\x1b[0n");
    try testing.expectEqual(@as(u8, 0), t.responseLen());
}

test "answers primary device attributes without claiming other variants" {
    const testing = @import("std").testing;
    var t = Terminal.init(80, 24);

    t.write("\x1b[c\x1b[6n\x1b[0c\x1b[2c\x1b[0;0c");
    for ([_][]const u8{
        "\x1b[?1;2c",
        "\x1b[1;1R",
        "\x1b[?1;2c",
        "\x1b[?1;2c",
        "\x1b[?1;2c",
    }) |expected| {
        try testing.expectEqualStrings(expected, t.responsePtr()[0..t.responseLen()]);
        t.popResponse();
    }

    t.write("\x1b[?c\x1b[>c\x1b[!c\x1b[=c\x1b[ c");
    try testing.expectEqual(@as(u8, 0), t.responseLen());
}

test "reports DEC private modes and ignores malformed queries" {
    const testing = @import("std").testing;
    var t = Terminal.init(80, 24);
    var ag = Grid.init(80, 24);
    t.alt_grid = &ag;

    t.write("\x1b[?7$p\x1b[?25$p\x1b[?2026$p\x1b[?7777$p");
    for ([_][]const u8{
        "\x1b[?7;1$y",
        "\x1b[?25;1$y",
        "\x1b[?2026;2$y",
        "\x1b[?7777;0$y",
    }) |expected| {
        try testing.expectEqualStrings(expected, t.responsePtr()[0..t.responseLen()]);
        t.popResponse();
    }

    t.write("\x1b[?2026h\x1b[?2026$");
    t.write("p\x1b[?2004h\x1b[?2004$p");
    try testing.expectEqualStrings("\x1b[?2026;1$y", t.responsePtr()[0..t.responseLen()]);
    t.popResponse();
    try testing.expectEqualStrings("\x1b[?2004;1$y", t.responsePtr()[0..t.responseLen()]);
    t.popResponse();
    try testing.expect(t.synchronized_output);
    try testing.expectEqual(@as(u32, 1), t.synchronized_output_generation);

    t.write("\x1b[?2026l\x1b[?2026$p\x1b[?2004l\x1b[?2004$p");
    try testing.expectEqualStrings("\x1b[?2026;2$y", t.responsePtr()[0..t.responseLen()]);
    t.popResponse();
    try testing.expectEqualStrings("\x1b[?2004;2$y", t.responsePtr()[0..t.responseLen()]);
    t.popResponse();

    t.write("\x1b[?2026p\x1b[2026$p\x1b[?25;2026$p");
    try testing.expectEqual(@as(u8, 0), t.responseLen());
}

test "reports independently enabled mouse and alternate-screen modes" {
    const testing = @import("std").testing;
    var t = Terminal.init(80, 24);
    var ag = Grid.init(80, 24);
    t.alt_grid = &ag;

    t.write("\x1b[?1000h\x1b[?1002h\x1b[?1005h\x1b[?1006h");
    t.write("\x1b[?1000$p\x1b[?1002$p\x1b[?1005$p\x1b[?1006$p");
    for ([_][]const u8{
        "\x1b[?1000;1$y",
        "\x1b[?1002;1$y",
        "\x1b[?1005;1$y",
        "\x1b[?1006;1$y",
    }) |expected| {
        try testing.expectEqualStrings(expected, t.responsePtr()[0..t.responseLen()]);
        t.popResponse();
    }

    t.write("\x1b[?1002l\x1b[?1006l\x1b[?1000$p\x1b[?1002$p\x1b[?1005$p\x1b[?1006$p");
    for ([_][]const u8{
        "\x1b[?1000;1$y",
        "\x1b[?1002;2$y",
        "\x1b[?1005;1$y",
        "\x1b[?1006;2$y",
    }) |expected| {
        try testing.expectEqualStrings(expected, t.responsePtr()[0..t.responseLen()]);
        t.popResponse();
    }

    t.write("\x1b[?1016h\x1b[?1016l\x1b[?1005$p\x1b[?1016$p");
    try testing.expectEqualStrings("\x1b[?1005;1$y", t.responsePtr()[0..t.responseLen()]);
    t.popResponse();
    try testing.expectEqualStrings("\x1b[?1016;2$y", t.responsePtr()[0..t.responseLen()]);
    t.popResponse();

    t.write("\x1b[?1049h\x1b[?1048h\x1b[?47$p\x1b[?1048$p\x1b[?1049$p");
    for ([_][]const u8{
        "\x1b[?47;2$y",
        "\x1b[?1048;1$y",
        "\x1b[?1049;1$y",
    }) |expected| {
        try testing.expectEqualStrings(expected, t.responsePtr()[0..t.responseLen()]);
        t.popResponse();
    }

    t.write("\x1b[?1049l\x1b[!p\x1b[?1000$p\x1b[?1005$p\x1b[?1049$p");
    for ([_][]const u8{
        "\x1b[?1000;2$y",
        "\x1b[?1005;2$y",
        "\x1b[?1049;2$y",
    }) |expected| {
        try testing.expectEqualStrings(expected, t.responsePtr()[0..t.responseLen()]);
        t.popResponse();
    }
}

test "response FIFO wraps and drops newest when full" {
    const testing = @import("std").testing;
    var t = Terminal.init(80, 24);
    var index: u16 = 0;
    while (index < RESPONSE_QUEUE_MAX) : (index += 1) t.write("\x1b[6n");
    try testing.expectEqual(RESPONSE_QUEUE_MAX, t.response_count);
    t.write("\x1b[2G\x1b[6n");
    try testing.expectEqual(RESPONSE_QUEUE_MAX, t.response_count);

    index = 0;
    while (index < RESPONSE_QUEUE_MAX) : (index += 1) t.popResponse();
    try testing.expectEqual(@as(u8, 0), t.responseLen());
    t.write("\x1b[3G\x1b[6n");
    try testing.expectEqualStrings("\x1b[1;3R", t.responsePtr()[0..t.responseLen()]);
}

test "reset clears queued responses" {
    const testing = @import("std").testing;
    var t = Terminal.init(80, 24);
    t.write("\x1b[6n\x1b[6n");
    try testing.expectEqual(@as(u16, 2), t.response_count);
    t.reset(80, 24);
    try testing.expectEqual(@as(u8, 0), t.responseLen());
}

test "kitty keyboard state transitions and query" {
    const testing = @import("std").testing;
    var t = Terminal.init(80, 24);
    t.write("\x1b[?u");
    try testing.expectEqualStrings("\x1b[?0u", t.responsePtr()[0..t.responseLen()]);
    t.popResponse();
    t.write("\x1b[>5u\x1b[=2;2u\x1b[=1;3u\x1b[?u");
    try testing.expectEqual(@as(u5, 6), t.kittyKeyboardFlags());
    try testing.expectEqualStrings("\x1b[?6u", t.responsePtr()[0..t.responseLen()]);
    t.popResponse();
    t.write("\x1b[<u\x1b[?u");
    try testing.expectEqual(@as(u5, 0), t.kittyKeyboardFlags());
    try testing.expectEqualStrings("\x1b[?0u", t.responsePtr()[0..t.responseLen()]);
}

test "kitty keyboard stack wraps and oversized pop clears" {
    const testing = @import("std").testing;
    var t = Terminal.init(80, 24);
    var count: u8 = 0;
    while (count < 9) : (count += 1) t.write("\x1b[>1u");
    try testing.expectEqual(@as(u5, 1), t.kittyKeyboardFlags());
    t.write("\x1b[<10u");
    try testing.expectEqual(@as(u5, 0), t.kittyKeyboardFlags());
}

test "kitty keyboard push and pop default extra parameters" {
    const testing = @import("std").testing;
    var t = Terminal.init(80, 24);
    t.write("\x1b[>5u\x1b[>7;2u");
    try testing.expectEqual(@as(u5, 0), t.kittyKeyboardFlags());
    t.write("\x1b[<u");
    try testing.expectEqual(@as(u5, 5), t.kittyKeyboardFlags());
    t.write("\x1b[<1;2u");
    try testing.expectEqual(@as(u5, 0), t.kittyKeyboardFlags());
}

test "kitty keyboard state is per screen and follows reset semantics" {
    const testing = @import("std").testing;
    var t = Terminal.init(80, 24);
    var ag = Grid.init(80, 24);
    t.alt_grid = &ag;
    t.write("\x1b[>6u\x1b[?1049h");
    try testing.expectEqual(@as(u5, 0), t.kittyKeyboardFlags());
    t.write("\x1b[>9u\x1b[!p");
    try testing.expectEqual(@as(u5, 9), t.kittyKeyboardFlags());
    t.write("\x1b[?1049l");
    try testing.expectEqual(@as(u5, 6), t.kittyKeyboardFlags());
    t.write("\x1bc");
    try testing.expectEqual(@as(u5, 0), t.kittyKeyboardFlags());
    try testing.expect(!t.using_alt_screen);
}

test "plain CSI u remains cursor restore" {
    const testing = @import("std").testing;
    var t = Terminal.init(80, 24);
    t.write("\x1b[4;5H\x1b[s\x1b[8;9H\x1b[u");
    try testing.expectEqual(@as(u16, 3), t.cursor_row);
    try testing.expectEqual(@as(u16, 4), t.cursor_col);
}

test "SGR colors" {
    var t = Terminal.init(80, 24);
    t.write("\x1b[31mR\x1b[0mN");
    const r_cell = t.grid.getCell(0, 0);
    const n_cell = t.grid.getCell(0, 1);
    try @import("std").testing.expectEqual(@as(u16, 1), r_cell.fg);
    try @import("std").testing.expectEqual(cell_mod.DEFAULT_COLOR, n_cell.fg);
}

test "erase in display" {
    var t = Terminal.init(80, 24);
    t.write("ABCDE\x1b[1;3H\x1b[J");
    try @import("std").testing.expectEqual(@as(u32, 'A'), t.grid.getCell(0, 0).char);
    try @import("std").testing.expectEqual(@as(u32, 'B'), t.grid.getCell(0, 1).char);
    try @import("std").testing.expectEqual(@as(u32, ' '), t.grid.getCell(0, 2).char);
}

test "scroll on linefeed at bottom" {
    var t = Terminal.init(80, 3);
    t.write("L1\r\nL2\r\nL3\r\nL4");
    try @import("std").testing.expectEqual(@as(u32, 'L'), t.grid.getCell(0, 0).char);
    try @import("std").testing.expectEqual(@as(u32, '2'), t.grid.getCell(0, 1).char);
}

test "wrap pending" {
    var t = Terminal.init(5, 3);
    t.write("12345");
    try @import("std").testing.expectEqual(true, t.wrap_pending);
    try @import("std").testing.expectEqual(@as(u16, 0), t.cursor_row);
    t.write("6");
    try @import("std").testing.expectEqual(@as(u16, 1), t.cursor_row);
    try @import("std").testing.expectEqual(@as(u16, 1), t.cursor_col);
}

test "alternate screen buffer" {
    const testing = @import("std").testing;
    var t = Terminal.init(80, 24);
    var ag = Grid.init(80, 24);
    t.alt_grid = &ag;
    t.write("main screen");
    try testing.expectEqual(@as(u32, 'm'), t.grid.getCell(0, 0).char);
    t.write("\x1b[?1049h");
    try testing.expect(t.using_alt_screen);
    try testing.expectEqual(@as(u32, ' '), t.grid.getCell(0, 0).char);
    t.write("alt screen");
    t.write("\x1b[?1049l");
    try testing.expect(!t.using_alt_screen);
    try testing.expectEqual(@as(u32, 'm'), t.grid.getCell(0, 0).char);
}

test "tracks mouse and focus modes across reset" {
    const testing = @import("std").testing;
    var t = Terminal.init(80, 24);
    t.write("\x1b[?1000h\x1b[?1004h\x1b[?1006h");
    try testing.expectEqual(@as(u16, 1000), t.mouse_tracking);
    try testing.expectEqual(MouseEncoding.sgr, t.mouse_encoding);
    try testing.expect(t.focus_events);
    t.write("\x1b[?1002h\x1b[?1000l");
    try testing.expectEqual(@as(u16, 1002), t.mouse_tracking);
    t.write("\x1b[?1003h\x1b[?1002l");
    try testing.expectEqual(@as(u16, 1003), t.mouse_tracking);
    t.write("\x1b[?1003l");
    try testing.expectEqual(@as(u16, 0), t.mouse_tracking);
    t.write("\x1b[?1003h");
    t.write("\x1b[!p");
    try testing.expectEqual(@as(u16, 0), t.mouse_tracking);
    try testing.expectEqual(MouseEncoding.x10, t.mouse_encoding);
    try testing.expect(!t.focus_events);
}

test "tracks mouse wire encoding modes" {
    const testing = @import("std").testing;
    var t = Terminal.init(80, 24);
    try testing.expectEqual(MouseEncoding.x10, t.mouse_encoding);

    t.write("\x1b[?1005h");
    try testing.expectEqual(MouseEncoding.utf8, t.mouse_encoding);
    t.write("\x1b[?1015h");
    try testing.expectEqual(MouseEncoding.urxvt, t.mouse_encoding);
    t.write("\x1b[?1006h");
    try testing.expectEqual(MouseEncoding.sgr, t.mouse_encoding);
    t.write("\x1b[?1016h");
    try testing.expectEqual(MouseEncoding.sgr_pixels, t.mouse_encoding);

    t.write("\x1b[?1016l");
    try testing.expectEqual(MouseEncoding.x10, t.mouse_encoding);
    t.write("\x1b[?1005h\x1b[!p");
    try testing.expectEqual(MouseEncoding.x10, t.mouse_encoding);
}

test "tracks synchronized output across fragmented writes and reset" {
    const testing = @import("std").testing;
    var t = Terminal.init(80, 24);
    t.write("\x1b[?20");
    t.write("26h");
    try testing.expect(t.synchronized_output);
    t.write("\x1b[?2026l");
    try testing.expect(!t.synchronized_output);
    t.write("\x1b[?2026h\x1b[!p");
    try testing.expect(!t.synchronized_output);
    t.write("\x1b[?2026h");
    t.reset(80, 24);
    try testing.expect(!t.synchronized_output);
}

test "erase inherits current background color" {
    const testing = @import("std").testing;
    var t = Terminal.init(80, 24);
    // Set bg to red (index 1) and write some text
    t.write("\x1b[41m");
    try testing.expectEqual(@as(u16, 1), t.current_bg);
    // Erase the line — erased cells should inherit the red bg
    t.write("\x1b[2K");
    const cell = t.grid.getCell(0, 0);
    try testing.expectEqual(@as(u16, 1), cell.bg);
    try testing.expectEqual(@as(u32, ' '), cell.char);
    // Erase in display (mode 2) — all cells should have red bg
    t.write("\x1b[2J");
    const cell2 = t.grid.getCell(5, 10);
    try testing.expectEqual(@as(u16, 1), cell2.bg);
    // After SGR reset, erase should use default bg
    t.write("\x1b[0m\x1b[2K");
    const cell3 = t.grid.getCell(0, 0);
    try testing.expectEqual(cell_mod.DEFAULT_COLOR, cell3.bg);
}

test "scroll fills new lines with current background" {
    const testing = @import("std").testing;
    var t = Terminal.init(80, 3);
    t.write("\x1b[42m"); // green bg
    t.write("L1\r\nL2\r\nL3\r\nL4");
    // After scrolling, the bottom row's empty cells should have green bg
    const blank_cell = t.grid.getCell(2, 79);
    try testing.expectEqual(@as(u16, 2), blank_cell.bg);
}

test "scrollback stays ordered across a vertical shrink (#43)" {
    const testing = std.testing;
    const sb = try testing.allocator.create(Scrollback);
    defer testing.allocator.destroy(sb);
    sb.* = .{};
    var t = Terminal.init(80, 24);
    t.scrollback = sb;

    var buf: [32]u8 = undefined;
    var i: u32 = 1;
    while (i <= 200) : (i += 1) {
        t.write(try std.fmt.bufPrint(&buf, "line {d}\r\n", .{i}));
    }
    t.resize(80, 6);

    // Oldest to newest, every stored line must be the next one written.
    var prev: u32 = 0;
    var off: u32 = sb.count;
    while (off > 0) {
        off -= 1;
        const line = sb.getLine(off).?;
        var text: [32]u8 = undefined;
        var n: usize = 0;
        var c: u16 = 0;
        while (c < line.len and n < text.len) : (c += 1) {
            const ch = line.cells[c].char;
            if (ch >= 32 and ch < 127) {
                text[n] = @intCast(ch);
                n += 1;
            }
        }
        while (n > 0 and text[n - 1] == ' ') n -= 1;
        if (n == 0) continue;
        try testing.expect(std.mem.startsWith(u8, text[0..n], "line "));
        const num = try std.fmt.parseInt(u32, text[5..n], 10);
        if (prev != 0) try testing.expectEqual(prev + 1, num);
        prev = num;
    }
    try testing.expect(prev > 0);
}

test "scrollback reads stay correct after a pop on a wrapped ring" {
    const testing = @import("std").testing;
    const sb = try testing.allocator.create(Scrollback);
    defer testing.allocator.destroy(sb);
    sb.* = .{};

    // Fill past capacity so the ring wraps, then take one back out. `count`
    // now drops below the maximum while `write_pos` sits mid-ring, so any read
    // that treats "count < max" as "never wrapped" lands on the wrong line.
    var row: [grid_mod.MAX_COLS]Cell = undefined;
    var i: u32 = 0;
    while (i < scrollback_mod.DEFAULT_SCROLLBACK_LINES + 10) : (i += 1) {
        row[0] = Cell{ .char = 'a' + @as(u32, @intCast(i % 26)) };
        sb.push(&row, 1, 0);
    }
    const newest = sb.getLine(0).?.cells[0].char;
    const second = sb.getLine(1).?.cells[0].char;

    _ = sb.pop();
    try testing.expectEqual(second, sb.getLine(0).?.cells[0].char);
    try testing.expect(sb.getLine(0).?.cells[0].char != newest);
}

test "vertical shrink then grow restores the viewport" {
    const testing = @import("std").testing;
    const sb = try testing.allocator.create(Scrollback);
    defer testing.allocator.destroy(sb);
    sb.* = .{};
    var t = Terminal.init(20, 6);
    t.scrollback = sb;
    t.write("r0\r\nr1\r\nr2\r\nr3\r\nr4\r\nr5");

    var before: [6][2]u32 = undefined;
    for (0..6) |r| {
        before[r][0] = t.grid.getCell(@intCast(r), 0).char;
        before[r][1] = t.grid.getCell(@intCast(r), 1).char;
    }
    const scrollback_before = sb.count;

    t.resize(20, 3);
    // The window keeps the newest rows, so the bottom of the screen is unchanged.
    try testing.expectEqual(@as(u32, 'r'), t.grid.getCell(2, 0).char);
    try testing.expectEqual(@as(u32, '5'), t.grid.getCell(2, 1).char);
    try testing.expectEqual(scrollback_before + 3, sb.count);

    t.resize(20, 6);
    for (0..6) |r| {
        try testing.expectEqual(before[r][0], t.grid.getCell(@intCast(r), 0).char);
        try testing.expectEqual(before[r][1], t.grid.getCell(@intCast(r), 1).char);
    }
    try testing.expectEqual(scrollback_before, sb.count);
}

test "shrink at a top-of-screen prompt adds no scrollback" {
    const testing = @import("std").testing;
    const sb = try testing.allocator.create(Scrollback);
    defer testing.allocator.destroy(sb);
    sb.* = .{};
    var t = Terminal.init(80, 24);
    t.scrollback = sb;
    t.write("$ ");
    try testing.expectEqual(@as(u16, 0), t.cursor_row);
    t.resize(80, 8);
    try testing.expectEqual(@as(u32, 0), sb.count);
    try testing.expectEqual(@as(u16, 0), t.cursor_row);
    try testing.expectEqual(@as(u32, '$'), t.grid.getCell(0, 0).char);
}

test "shrink keeps the cursor row on screen when content sits below it" {
    const testing = @import("std").testing;
    const sb = try testing.allocator.create(Scrollback);
    defer testing.allocator.destroy(sb);
    sb.* = .{};
    var t = Terminal.init(20, 8);
    t.scrollback = sb;
    t.write("r0\r\nr1\r\nr2\r\nr3\r\nr4\r\nr5\r\nr6\r\nr7");
    t.write("\x1b[3;1H");
    try testing.expectEqual(@as(u16, 2), t.cursor_row);
    t.resize(20, 3);
    try testing.expectEqual(@as(u32, '2'), t.grid.getCell(t.cursor_row, 1).char);
}

test "alternate screen resize does not touch scrollback" {
    const testing = @import("std").testing;
    const sb = try testing.allocator.create(Scrollback);
    defer testing.allocator.destroy(sb);
    sb.* = .{};
    var t = Terminal.init(20, 6);
    t.scrollback = sb;
    t.write("\x1b[?1049h");
    t.write("a0\r\na1\r\na2\r\na3\r\na4\r\na5");
    const before = sb.count;
    t.resize(20, 3);
    t.resize(20, 6);
    try testing.expectEqual(before, sb.count);
}

test "scrollback" {
    const testing = @import("std").testing;
    const sb = try testing.allocator.create(Scrollback);
    defer testing.allocator.destroy(sb);
    sb.* = .{};
    var t = Terminal.init(80, 3);
    t.scrollback = sb;
    t.write("L1\r\nL2\r\nL3\r\nL4\r\nL5");
    try testing.expectEqual(@as(u32, 2), sb.count);
    const line0 = sb.getLine(0).?;
    try testing.expectEqual(@as(u32, 'L'), line0.cells[0].char);
    try testing.expectEqual(@as(u32, '2'), line0.cells[1].char);
}

test "grids grow beyond 256 columns and rows without losing cells" {
    const testing = std.testing;
    var t = Terminal.init(80, 24);
    defer t.grid.deinit();
    t.write("A");

    t.resize(320, 300);
    try testing.expectEqual(@as(u16, 320), t.cols);
    try testing.expectEqual(@as(u16, 300), t.rows);
    try testing.expectEqual(@as(u32, 'A'), t.grid.getCell(0, 0).char);
    t.write("\x1b[300;320HZ");
    try testing.expectEqual(@as(u32, 'Z'), t.grid.getCell(299, 319).char);

    t.resize(520, 320);
    try testing.expectEqual(@as(u32, 'Z'), t.grid.getCell(299, 319).char);
    t.grid.clearDirty();
    t.grid.setCell(319, 519, Cell{ .char = 'X' });
    try testing.expectEqual(@as(u8, 1), t.grid.dirty[319]);
    try testing.expectEqual(@as(u32, 'X'), t.grid.getCell(319, 519).char);
}

test "scrollback preserves columns beyond 256" {
    const testing = std.testing;
    const sb = try testing.allocator.create(Scrollback);
    defer testing.allocator.destroy(sb);
    sb.* = .{};
    defer sb.reset();
    var t = Terminal.init(320, 2);
    defer t.grid.deinit();
    t.scrollback = sb;

    t.write("\x1b[1;300HQ\x1b[2;1H\n");
    try testing.expectEqual(@as(u32, 1), sb.count);
    try testing.expectEqual(@as(u16, 320), sb.getLine(0).?.len);
    try testing.expectEqual(@as(u32, 'Q'), sb.getLine(0).?.cells[299].char);

    t.resize(320, 3);
    try testing.expectEqual(@as(u32, 'Q'), t.grid.getCell(0, 299).char);
}

test "alternate screen and hidden primary resize together" {
    const testing = std.testing;
    var t = Terminal.init(320, 3);
    defer t.grid.deinit();
    var alternate = Grid.init(1, 1);
    defer alternate.deinit();
    t.alt_grid = &alternate;

    t.write("\x1b[1;300HP\x1b[?1049h");
    try testing.expect(t.using_alt_screen);
    t.resize(400, 4);
    t.write("\x1b[4;399HA\x1b[?1049l");
    try testing.expect(!t.using_alt_screen);
    try testing.expectEqual(@as(u16, 400), t.grid.cols);
    try testing.expectEqual(@as(u16, 4), t.grid.rows);
    try testing.expectEqual(@as(u32, 'P'), t.grid.getCell(0, 299).char);
    try testing.expectEqual(@as(u32, ' '), t.grid.getCell(3, 398).char);
}

test "alternate screen exit clamps a saved cursor after shrinking" {
    const testing = std.testing;
    var t = Terminal.init(320, 4);
    defer t.grid.deinit();
    var alternate = Grid.init(1, 1);
    defer alternate.deinit();
    t.alt_grid = &alternate;

    t.write("\x1b[4;320H\x1b[?1049h");
    t.resize(80, 2);
    t.write("\x1b[?1049l");
    try testing.expectEqual(@as(u16, 1), t.cursor_row);
    try testing.expectEqual(@as(u16, 79), t.cursor_col);
    t.write("X");
    try testing.expectEqual(@as(u32, 'X'), t.grid.getCell(1, 79).char);
}

fn testRowText(t: *Terminal, row: u16, buf: []u8) []const u8 {
    var n: usize = 0;
    var c: u16 = 0;
    while (c < t.cols) : (c += 1) {
        const cell = t.grid.getCell(row, c);
        if (cell.width == cell_mod.WIDTH_CONTINUATION) continue;
        n += std.unicode.utf8Encode(@intCast(cell.char), buf[n..]) catch unreachable;
    }
    return std.mem.trimEnd(u8, buf[0..n], " ");
}

fn testScrollbackText(sb: *const Scrollback, offset: u32, buf: []u8) []const u8 {
    const line = sb.getLine(offset).?;
    var n: usize = 0;
    for (line.cells[0..line.len]) |cell| {
        if (cell.width == cell_mod.WIDTH_CONTINUATION) continue;
        n += std.unicode.utf8Encode(@intCast(cell.char), buf[n..]) catch unreachable;
    }
    return std.mem.trimEnd(u8, buf[0..n], " ");
}

test "narrowing reflows a soft-wrapped line instead of discarding it" {
    const testing = std.testing;
    const sb = try testing.allocator.create(Scrollback);
    defer testing.allocator.destroy(sb);
    sb.* = .{};
    defer sb.reset();
    var t = Terminal.init(80, 24);
    t.scrollback = sb;
    var long: [80]u8 = undefined;
    for (&long, 0..) |*b, idx| b.* = 'a' + @as(u8, @intCast(idx % 26));
    t.write(&long);
    t.write("\r\nsecond\r\n");

    t.resize(40, 24);
    var buf: [512]u8 = undefined;
    try testing.expectEqualStrings(long[0..40], testRowText(&t, 0, &buf));
    try testing.expectEqualStrings(long[40..80], testRowText(&t, 1, &buf));
    try testing.expectEqualStrings("second", testRowText(&t, 2, &buf));
    try testing.expectEqual(@as(u16, 3), t.cursor_row);
    try testing.expectEqual(@as(u16, 0), t.cursor_col);

    t.resize(80, 24);
    try testing.expectEqualStrings(&long, testRowText(&t, 0, &buf));
    try testing.expectEqualStrings("second", testRowText(&t, 1, &buf));
    try testing.expectEqual(@as(u16, 2), t.cursor_row);
}

test "reflow keeps hard line breaks and the cursor inside its line" {
    const testing = std.testing;
    const sb = try testing.allocator.create(Scrollback);
    defer testing.allocator.destroy(sb);
    sb.* = .{};
    defer sb.reset();
    var t = Terminal.init(10, 5);
    t.scrollback = sb;
    t.write("0123456789\r\n$ abcdefgh");
    try testing.expectEqual(@as(u16, 1), t.cursor_row);
    try testing.expectEqual(@as(u16, 9), t.cursor_col);

    t.resize(4, 5);
    var buf: [64]u8 = undefined;
    // Six rows of output in a five-row grid: the oldest moves into history.
    try testing.expectEqual(@as(u32, 1), sb.count);
    try testing.expectEqualStrings("0123", testScrollbackText(sb, 0, &buf));
    try testing.expectEqualStrings("4567", testRowText(&t, 0, &buf));
    try testing.expectEqualStrings("89", testRowText(&t, 1, &buf));
    try testing.expectEqualStrings("$ ab", testRowText(&t, 2, &buf));
    try testing.expectEqualStrings("cdef", testRowText(&t, 3, &buf));
    try testing.expectEqualStrings("gh", testRowText(&t, 4, &buf));
    try testing.expectEqual(@as(u16, 4), t.cursor_row);
    try testing.expectEqual(@as(u16, 2), t.cursor_col);
}

test "reflow rewraps scrollback and keeps wide cells paired" {
    const testing = std.testing;
    const sb = try testing.allocator.create(Scrollback);
    defer testing.allocator.destroy(sb);
    sb.* = .{};
    defer sb.reset();
    var t = Terminal.init(6, 2);
    t.scrollback = sb;
    t.write("ab\u{4e2d}\u{6587}x\r\nend");
    // Row 0 "ab中文" is full, "x" wrapped; the first row scrolled into history.
    try testing.expectEqual(@as(u32, 1), sb.count);

    t.resize(5, 2);
    var buf: [64]u8 = undefined;
    // "ab中" fits in 4 of 5 columns; "文" would split, so it moves down.
    try testing.expectEqual(@as(u32, 1), sb.count);
    try testing.expectEqualStrings("ab\u{4e2d}", testScrollbackText(sb, 0, &buf));
    try testing.expectEqualStrings("\u{6587}x", testRowText(&t, 0, &buf));
    try testing.expectEqualStrings("end", testRowText(&t, 1, &buf));
    var c: u16 = 0;
    while (c < t.cols) : (c += 1) {
        const cell = t.grid.getCell(1, c);
        if (cell.width == cell_mod.WIDTH_WIDE) try testing.expectEqual(cell_mod.WIDTH_CONTINUATION, t.grid.getCell(1, c + 1).width);
    }
}

test "alternate screen does not reflow" {
    const testing = std.testing;
    const sb = try testing.allocator.create(Scrollback);
    defer testing.allocator.destroy(sb);
    sb.* = .{};
    defer sb.reset();
    var t = Terminal.init(10, 3);
    t.scrollback = sb;
    var alt = Grid.init(10, 3);
    defer alt.deinit();
    t.alt_grid = &alt;
    t.write("\x1b[?1049h0123456789x");
    t.resize(5, 3);
    var buf: [64]u8 = undefined;
    try testing.expectEqualStrings("01234", testRowText(&t, 0, &buf));
    try testing.expectEqualStrings("x", testRowText(&t, 1, &buf));
}

fn testClusterText(t: *const Terminal, row: u16, col: u16) []const u8 {
    const cell = t.grid.getCell(row, col);
    return t.clusters.get(cell.char & ~grapheme_mod.CLUSTER_BIT).?;
}

test "grapheme clusters share one cell group" {
    const testing = std.testing;
    var t = Terminal.init(20, 4);
    t.write("\u{1F468}\u{200D}\u{1F469}\u{200D}\u{1F467}x\r\n\u{1F1EF}\u{1F1F5}y\r\ne\u{301}z");
    try testing.expectEqualStrings("\u{1F468}\u{200D}\u{1F469}\u{200D}\u{1F467}", testClusterText(&t, 0, 0));
    try testing.expectEqual(cell_mod.WIDTH_WIDE, t.grid.getCell(0, 0).width);
    try testing.expectEqual(@as(u32, 'x'), t.grid.getCell(0, 2).char);
    // Two regional indicators widen into one flag.
    try testing.expectEqualStrings("\u{1F1EF}\u{1F1F5}", testClusterText(&t, 1, 0));
    try testing.expectEqual(cell_mod.WIDTH_WIDE, t.grid.getCell(1, 0).width);
    try testing.expectEqual(@as(u32, 'y'), t.grid.getCell(1, 2).char);
    try testing.expectEqualStrings("e\u{301}", testClusterText(&t, 2, 0));
    try testing.expectEqual(@as(u32, 'z'), t.grid.getCell(2, 1).char);
    try testing.expectEqual(@as(u16, 2), t.cursor_col);
}

test "a control sequence ends the cluster" {
    var t = Terminal.init(20, 2);
    t.write("e\x1b[1m\u{301}");
    try std.testing.expectEqual(@as(u32, 'e'), t.grid.getCell(0, 0).char);
    try std.testing.expectEqual(@as(u32, 0x301), t.grid.getCell(0, 1).char);
}

test "VS15 narrows a default-emoji base to one cell" {
    var t = Terminal.init(20, 2);
    t.write("\u{26A1}\u{FE0E}A");
    try std.testing.expectEqual(cell_mod.WIDTH_NARROW, t.grid.getCell(0, 0).width);
    try std.testing.expectEqualStrings("\u{26A1}\u{FE0E}", testClusterText(&t, 0, 0));
    try std.testing.expectEqual(@as(u32, 'A'), t.grid.getCell(0, 1).char);
    try std.testing.expectEqual(@as(u16, 2), t.cursor_col);
}

test "VS15 keeps later absolute positioning aligned" {
    var t = Terminal.init(20, 2);
    t.write("\u{26A1}\u{FE0E}x\x1b[1;5HZ");
    try std.testing.expectEqual(@as(u32, 'x'), t.grid.getCell(0, 1).char);
    try std.testing.expectEqual(@as(u32, 'Z'), t.grid.getCell(0, 4).char);
}

test "VS15 at the end of a row clears the pending wrap" {
    var t = Terminal.init(4, 2);
    t.write("ab\u{26A1}\u{FE0E}c");
    try std.testing.expectEqual(cell_mod.WIDTH_NARROW, t.grid.getCell(0, 2).width);
    try std.testing.expectEqual(@as(u32, 'c'), t.grid.getCell(0, 3).char);
    try std.testing.expectEqual(@as(u16, 0), t.cursor_row);
}

test "VS15 ending one column before the edge keeps the cursor on the last column" {
    var t = Terminal.init(5, 2);
    t.write("ab\u{26A1}\u{FE0E}c");
    try std.testing.expectEqual(cell_mod.WIDTH_NARROW, t.grid.getCell(0, 2).width);
    try std.testing.expectEqual(@as(u32, 'c'), t.grid.getCell(0, 4).char);
    try std.testing.expectEqual(@as(u16, 0), t.cursor_row);
}

test "VS15 leaves a wide CJK base alone" {
    var t = Terminal.init(20, 2);
    t.write("\u{4E2D}\u{FE0E}A");
    try std.testing.expectEqual(cell_mod.WIDTH_WIDE, t.grid.getCell(0, 0).width);
    try std.testing.expectEqual(@as(u32, 'A'), t.grid.getCell(0, 2).char);
}

test "VS15 leaves an emoji without a text variation wide" {
    var t = Terminal.init(20, 4);
    t.write("\u{1F600}\u{FE0E}A\r\n\u{1F468}\u{200D}\u{1F469}\u{200D}\u{1F467}\u{FE0E}A\r\n\u{1F44B}\u{1F3FD}\u{FE0E}A");
    for (0..3) |row| {
        try std.testing.expectEqual(cell_mod.WIDTH_WIDE, t.grid.getCell(@intCast(row), 0).width);
        try std.testing.expectEqual(@as(u32, 'A'), t.grid.getCell(@intCast(row), 2).char);
    }
}

test "a ZWJ-joined pictograph widens a narrow cluster" {
    var t = Terminal.init(20, 3);
    t.write("\u{26A1}\u{FE0E}\u{200D}\u{26A1}A\r\n\u{2764}\u{200D}\u{1F525}A");
    for (0..2) |row| {
        try std.testing.expectEqual(cell_mod.WIDTH_WIDE, t.grid.getCell(@intCast(row), 0).width);
        try std.testing.expectEqual(@as(u32, 'A'), t.grid.getCell(@intCast(row), 2).char);
    }
}

test "a ZWJ-joined pictograph past the cursor starts a new cluster" {
    var t = Terminal.init(5, 3);
    t.write("ab\u{26A1}\u{FE0E}\u{200D}\u{26A1}A");
    try std.testing.expectEqual(cell_mod.WIDTH_NARROW, t.grid.getCell(0, 2).width);
    try std.testing.expectEqualStrings("\u{26A1}\u{FE0E}", testClusterText(&t, 0, 2));
    try std.testing.expectEqual(cell_mod.WIDTH_WIDE, t.grid.getCell(1, 0).width);
    try std.testing.expectEqual(@as(u32, 'A'), t.grid.getCell(1, 2).char);
    try std.testing.expectEqual(@as(u16, 1), t.cursor_row);
    try std.testing.expectEqual(@as(u16, 3), t.cursor_col);
}

test "a ZWJ-joined pictograph at the edge wraps after VS15 narrowing" {
    var t = Terminal.init(4, 3);
    t.write("a\u{26A1}\u{FE0E}\u{200D}\u{26A1}A");
    try std.testing.expectEqual(cell_mod.WIDTH_NARROW, t.grid.getCell(0, 1).width);
    try std.testing.expectEqual(cell_mod.WIDTH_WIDE, t.grid.getCell(1, 0).width);
    try std.testing.expectEqual(@as(u32, 'A'), t.grid.getCell(1, 2).char);
    try std.testing.expectEqual(@as(u16, 1), t.cursor_row);
}

test "a combining mark after VS15 on the last column is dropped" {
    var t = Terminal.init(5, 2);
    t.write("ab\u{26A1}\u{FE0E}\u{0301}A");
    try std.testing.expectEqual(cell_mod.WIDTH_NARROW, t.grid.getCell(0, 2).width);
    try std.testing.expectEqualStrings("\u{26A1}\u{FE0E}", testClusterText(&t, 0, 2));
    try std.testing.expectEqual(@as(u32, 'A'), t.grid.getCell(0, 4).char);
    try std.testing.expectEqual(@as(u16, 0), t.cursor_row);
}

test "a second combining mark after VS15 on the last column is dropped" {
    var t = Terminal.init(5, 2);
    t.write("ab\u{26A1}\u{FE0E}\u{0301}\u{0301}A");
    try std.testing.expectEqual(cell_mod.WIDTH_NARROW, t.grid.getCell(0, 2).width);
    try std.testing.expectEqualStrings("\u{26A1}\u{FE0E}", testClusterText(&t, 0, 2));
    try std.testing.expectEqual(@as(u32, 'A'), t.grid.getCell(0, 4).char);
    try std.testing.expectEqual(@as(u16, 0), t.cursor_row);
}

test "a distinct second combining mark after VS15 on the last column is dropped" {
    var t = Terminal.init(5, 2);
    t.write("ab\u{26A1}\u{FE0E}\u{0301}\u{0302}A");
    try std.testing.expectEqual(cell_mod.WIDTH_NARROW, t.grid.getCell(0, 2).width);
    try std.testing.expectEqualStrings("\u{26A1}\u{FE0E}", testClusterText(&t, 0, 2));
    try std.testing.expectEqual(@as(u32, 'A'), t.grid.getCell(0, 4).char);
    try std.testing.expectEqual(@as(u32, ' '), t.grid.getCell(1, 0).char);
    try std.testing.expectEqual(@as(u16, 0), t.cursor_row);
}

test "a variation selector after VS15 on the last column is dropped" {
    var t = Terminal.init(6, 2);
    t.write("abc\u{26A1}\u{FE0E}\u{FE0F}");
    try std.testing.expectEqual(@as(u32, ' '), t.grid.getCell(0, 5).char);
    try std.testing.expectEqual(@as(u16, 5), t.cursor_col);
    t.write("A");
    try std.testing.expectEqual(@as(u32, 'A'), t.grid.getCell(0, 5).char);
}

test "a combining mark attaches while the cluster is before the cursor" {
    var t = Terminal.init(4, 2);
    t.write("ab\u{26A1}\u{FE0E}\u{0301}A");
    try std.testing.expectEqualStrings("\u{26A1}\u{FE0E}\u{0301}", testClusterText(&t, 0, 2));
    try std.testing.expectEqual(@as(u32, 'A'), t.grid.getCell(0, 3).char);
}

test "VS15 after a keycap sequence narrows it" {
    var t = Terminal.init(20, 2);
    t.write("1\u{FE0F}\u{20E3}\u{FE0E}A");
    try std.testing.expectEqual(cell_mod.WIDTH_NARROW, t.grid.getCell(0, 0).width);
    try std.testing.expectEqual(@as(u32, 'A'), t.grid.getCell(0, 1).char);
}

test "VS16 still widens and plain emoji stay wide" {
    var t = Terminal.init(20, 3);
    t.write("\u{2764}\u{FE0F}A\r\n\u{26A1}A");
    try std.testing.expectEqual(cell_mod.WIDTH_WIDE, t.grid.getCell(0, 0).width);
    try std.testing.expectEqual(@as(u32, 'A'), t.grid.getCell(0, 2).char);
    try std.testing.expectEqual(cell_mod.WIDTH_WIDE, t.grid.getCell(1, 0).width);
    try std.testing.expectEqual(@as(u32, 'A'), t.grid.getCell(1, 2).char);
}

test "VS16 at the last column keeps the cell narrow" {
    var t = Terminal.init(4, 2);
    t.write("abc\u{2764}\u{FE0F}");
    try std.testing.expectEqual(cell_mod.WIDTH_NARROW, t.grid.getCell(0, 3).width);
    try std.testing.expectEqualStrings("\u{2764}\u{FE0F}", testClusterText(&t, 0, 3));
}

test "long runs of combining marks keep a bounded cluster" {
    var t = Terminal.init(20, 2);
    t.write("a");
    var i: usize = 0;
    while (i < 200) : (i += 1) t.write("\u{301}");
    t.write("b");
    const stored = try std.unicode.utf8CountCodepoints(testClusterText(&t, 0, 0));
    try std.testing.expectEqual(grapheme_mod.MAX_CLUSTER_CODEPOINTS, stored);
    try std.testing.expectEqual(@as(u32, 'b'), t.grid.getCell(0, 1).char);
}

test "a resize between a base and its mark starts a new cluster" {
    var t = Terminal.init(10, 4);
    t.write("A\r\nB\r\nC\r\nDe");
    t.resize(10, 2);
    t.write("\u{301}");
    // The base may have moved; the mark must not vanish or attach elsewhere.
    try std.testing.expectEqual(@as(u32, 0x301), t.grid.getCell(t.cursor_row, t.cursor_col - 1).char);
}

fn testFeedBytewise(t: *Terminal, data: []const u8) void {
    for (data) |b| t.processByte(b);
}

test "printable runs match byte-at-a-time parsing" {
    const inputs = [_][]const u8{
        "plain ascii that runs past the last column of a narrow grid",
        "\x1b[31;44mstyled\x1b[0m \x1b]8;;https://x.test\x07link\x1b]8;;\x07 done",
        "\x1b[38;2;12;34;56;48;2;78;90;123m▀▀\x1b[38;5;255;48;5;16m▄█\x1b[0mend",
        "\x1b[1;4:0;38:2:12:34:56m▀\x1b[38;2;65536;2;3m▄\x1b[mreset",
        "\u{754C}\u{1F600}\u{E9} wide at the edge \u{8A9E}\u{8A9E}\u{8A9E}\u{8A9E}",
        "\x1b(0lqqk\x1b(B mapped then ascii",
        "bad \xC3 utf8 \xE2\x82 cut \xFF\xFE end",
        "\x1b[1;9H\u{754C}\u{754C}over\x1b[1;10Hx",
        "\u{754C}\u{754C}\x1b[1;2Hxy\x1b[2;1H\u{754C}\x1b[2;1Hz",
        "a\u{754C}\x1b[1;1H\u{8A9E}",
        "e\u{301}z \u{1F1EF}\u{1F1F5} \u{1F468}\u{200D}\u{1F469} \u{2764}\u{FE0F}",
        "abc",
    };
    for (inputs) |input| {
        var fast = Terminal.init(9, 4);
        var slow = Terminal.init(9, 4);
        // Start clean so dirty marks come only from the input.
        fast.grid.clearDirty();
        slow.grid.clearDirty();
        fast.write(input);
        testFeedBytewise(&slow, input);
        try std.testing.expectEqual(slow.cursor_row, fast.cursor_row);
        try std.testing.expectEqual(slow.cursor_col, fast.cursor_col);
        try std.testing.expectEqual(slow.wrap_pending, fast.wrap_pending);
        var r: u16 = 0;
        while (r < 4) : (r += 1) {
            try std.testing.expectEqual(slow.grid.isDirty(r), fast.grid.isDirty(r));
            var c: u16 = 0;
            while (c < 9) : (c += 1) try std.testing.expectEqualDeep(slow.grid.getCell(r, c), fast.grid.getCell(r, c));
        }
    }
}

test "a UTF-8 sequence split across writes still decodes" {
    var t = Terminal.init(10, 2);
    t.write("a\xE7\x95");
    t.write("\x8Cb");
    try std.testing.expectEqual(@as(u32, 0x754C), t.grid.getCell(0, 1).char);
    try std.testing.expectEqual(@as(u32, 'b'), t.grid.getCell(0, 3).char);
}

fn testExpectRowsLogical(t: *Terminal, first: u8) !void {
    // Rows hold consecutive letters from `first`, read both through the
    // accessors and through the physical layout the host sees.
    t.grid.normalize();
    var r: u16 = 0;
    while (r < t.rows) : (r += 1) {
        const want: u32 = first + r;
        try std.testing.expectEqual(want, t.grid.getCell(r, 0).char);
        try std.testing.expectEqual(want, t.grid.cells[@as(usize, r) * t.grid.stride].char);
    }
}

test "full-screen scrolls keep logical rows and normalize for the host" {
    var t = Terminal.init(4, 3);
    var c: u8 = 'a';
    while (c <= 'z') : (c += 1) {
        t.write(&.{c});
        if (c != 'z') t.write("\r\n");
    }
    try testExpectRowsLogical(&t, 'x');
    for (t.grid.dirty[0..t.rows]) |d| try std.testing.expectEqual(@as(u8, 1), d);
}

test "full-screen scrolls carry row identities and content dirtiness through normalization" {
    for ([_]u16{ 3, grid_mod.MAX_ROWS }) |rows| {
        var t = Terminal.init(4, rows);
        defer t.grid.deinit();
        var iteration: u16 = 0;
        while (iteration < 32) : (iteration += 1) {
            t.grid.clearDirty();
            t.grid.setCell(rows - 1, 0, Cell{ .char = 'A' + iteration });
            var ids: [grid_mod.MAX_ROWS]u32 = undefined;
            var chars: [grid_mod.MAX_ROWS]u32 = undefined;
            @memcpy(ids[0..rows], t.grid.row_ids[0..rows]);
            for (0..rows) |row| chars[row] = t.grid.getCell(@intCast(row), 0).char;
            const count = iteration % 3 + 1;
            t.grid.scrollUp(0, rows, count, Cell{});
            t.grid.normalize();
            for (0..rows) |row| {
                if (row + count < rows) {
                    try std.testing.expectEqual(ids[row + count], t.grid.row_ids[row]);
                    try std.testing.expectEqual(chars[row + count], t.grid.getCell(@intCast(row), 0).char);
                    try std.testing.expectEqual(@as(u8, if (row + count == rows - 1) 1 else 0), t.grid.dirty[row]);
                } else {
                    for (ids[0..rows]) |id| try std.testing.expect(id != t.grid.row_ids[row]);
                    try std.testing.expectEqual(@as(u32, ' '), t.grid.getCell(@intCast(row), 0).char);
                    try std.testing.expectEqual(@as(u8, 1), t.grid.dirty[row]);
                }
            }
        }
    }
}

test "scroll regions reverse index and line edits carry row identities and dirty flags" {
    const scenarios = [_]struct { sequence: []const u8, sources: [5]?usize }{
        .{ .sequence = "\x1b[2;4r\x1b[S", .sources = .{ 0, 2, 3, null, 4 } },
        .{ .sequence = "\x1b[2;4r\x1b[T", .sources = .{ 0, null, 1, 2, 4 } },
        .{ .sequence = "\x1b[2;4r\x1b[2;1H\x1b[L", .sources = .{ 0, null, 1, 2, 4 } },
        .{ .sequence = "\x1b[2;4r\x1b[2;1H\x1b[M", .sources = .{ 0, 2, 3, null, 4 } },
        .{ .sequence = "\x1b[2;4r\x1b[2;1H\x1bM", .sources = .{ 0, null, 1, 2, 4 } },
        .{ .sequence = "\x1b[2;4r\x1b[99S", .sources = .{ 0, null, null, null, 4 } },
        .{ .sequence = "\x1b[2;4r\x1b[99T", .sources = .{ 0, null, null, null, 4 } },
    };
    for (scenarios) |scenario| {
        var t = Terminal.init(4, 5);
        defer t.grid.deinit();
        t.write("A\r\nB\r\nC\r\nD\r\nE");
        const ids = t.grid.row_ids[0..5].*;
        t.grid.clearDirty();
        t.write("\x1b[3;1HX");
        t.write(scenario.sequence);
        for (scenario.sources, 0..) |source, row| {
            if (source) |original| {
                try std.testing.expectEqual(ids[original], t.grid.row_ids[row]);
                try std.testing.expectEqual(@as(u32, if (original == 2) 'X' else 'A' + @as(u32, @intCast(original))), t.grid.getCell(@intCast(row), 0).char);
                try std.testing.expectEqual(@as(u8, if (original == 2) 1 else 0), t.grid.dirty[row]);
            } else {
                for (ids) |id| try std.testing.expect(id != t.grid.row_ids[row]);
                try std.testing.expectEqual(@as(u32, ' '), t.grid.getCell(@intCast(row), 0).char);
                try std.testing.expectEqual(@as(u8, 1), t.grid.dirty[row]);
            }
        }
    }
}

test "row identities survive screen switches but not clearing and reset" {
    var t = Terminal.init(4, 3);
    defer t.grid.deinit();
    var alt = Grid.init(4, 3);
    defer alt.deinit();
    t.alt_grid = &alt;
    t.write("A\r\nB\r\nC");
    const primary_ids = t.grid.row_ids[0..3].*;
    t.grid.clearDirty();
    t.write("\x1b[?1049h");
    const alt_ids = t.grid.row_ids[0..3].*;
    for (alt_ids) |id| {
        for (primary_ids) |primary_id| try std.testing.expect(id != primary_id);
    }
    t.write("\x1b[?1049l");
    try std.testing.expectEqualSlices(u32, &primary_ids, t.grid.row_ids[0..3]);
    try std.testing.expectEqualSlices(u8, &.{ 1, 1, 1 }, t.grid.dirty[0..3]);
    t.write("\x1b[2;1H\x1b[K");
    try std.testing.expect(t.grid.row_ids[1] != primary_ids[1]);
    try std.testing.expectEqual(primary_ids[0], t.grid.row_ids[0]);
    t.write("\x1b[2J");
    const cleared_ids = t.grid.row_ids[0..3].*;
    for (cleared_ids) |id| {
        for (primary_ids) |primary_id| try std.testing.expect(id != primary_id);
        for (alt_ids) |alt_id| try std.testing.expect(id != alt_id);
    }
    t.write("\x1bc");
    for (t.grid.row_ids[0..3]) |id| {
        for (cleared_ids) |cleared_id| try std.testing.expect(id != cleared_id);
    }
}

test "resize preserves retained row identities and creates new identities for restored history" {
    const sb = try std.testing.allocator.create(Scrollback);
    defer std.testing.allocator.destroy(sb);
    sb.* = .{};
    defer sb.reset();
    var t = Terminal.init(4, 3);
    defer t.grid.deinit();
    var alt = Grid.init(4, 3);
    defer alt.deinit();
    t.scrollback = sb;
    t.alt_grid = &alt;
    t.write("A\r\nB\r\nC");
    const ids = t.grid.row_ids[0..3].*;
    t.resize(4, 2);
    t.grid.normalize();
    try std.testing.expectEqual(ids[1], t.grid.row_ids[0]);
    try std.testing.expectEqual(ids[2], t.grid.row_ids[1]);
    t.resize(4, 3);
    try std.testing.expect(t.grid.row_ids[0] != ids[0]);
    try std.testing.expectEqual(@as(u32, 'A'), t.grid.getCell(0, 0).char);
    try std.testing.expectEqualSlices(u32, ids[1..], t.grid.row_ids[1..3]);
    const restored_ids = t.grid.row_ids[0..3].*;
    t.write("\x1b[?1049h");
    t.resize(40, 5);
    t.write("\x1b[?1049l");
    try std.testing.expectEqualSlices(u32, &restored_ids, t.grid.row_ids[0..3]);
    for (t.grid.row_ids[3..5]) |id| {
        try std.testing.expect(id != 0);
        for (restored_ids) |restored_id| try std.testing.expect(id != restored_id);
    }
    for (t.grid.dirty[0..5]) |dirty| try std.testing.expectEqual(@as(u8, 1), dirty);
}

test "a scroll region interleaved with full-screen scrolls" {
    var t = Terminal.init(4, 4);
    t.write("a\r\nb\r\nc\r\nd\r\ne\r\nf");
    // Rows c d e f; scroll only rows 2-3, then scroll the whole screen again.
    t.write("\x1b[2;3r\x1b[3;1H\nX\x1b[r\x1b[4;1H\ng");
    t.grid.normalize();
    try std.testing.expectEqual(@as(u32, 'X'), t.grid.getCell(1, 0).char);
    try std.testing.expectEqual(@as(u32, 'f'), t.grid.getCell(2, 0).char);
    try std.testing.expectEqual(@as(u32, 'g'), t.grid.getCell(3, 0).char);
    try std.testing.expectEqual(@as(u32, 'X'), t.grid.cells[1 * @as(usize, t.grid.stride)].char);
}

test "resize right after a scroll burst keeps content" {
    var t = Terminal.init(5, 3);
    t.write("a\r\nb\r\nc\r\nd\r\ne");
    t.resize(5, 6);
    t.grid.normalize();
    try std.testing.expectEqual(@as(u32, 'e'), t.grid.getCell(t.cursor_row, 0).char);
    try std.testing.expectEqual(@as(u32, 'e'), t.grid.cells[@as(usize, t.cursor_row) * t.grid.stride].char);
    t.resize(5, 2);
    t.grid.normalize();
    try std.testing.expectEqual(@as(u32, 'e'), t.grid.cells[@as(usize, t.cursor_row) * t.grid.stride].char);
}

test "alternate screen scrolls do not disturb the primary layout" {
    var t = Terminal.init(4, 3);
    var alt = Grid.init(4, 3);
    defer alt.deinit();
    t.alt_grid = &alt;
    t.write("a\r\nb\r\nc\r\nd");
    t.write("\x1b[?1049h1\r\n2\r\n3\r\n4\r\n5");
    t.write("\x1b[?1049l");
    try testExpectRowsLogical(&t, 'b');
}

test "resizing while the primary screen is hidden after scrolls" {
    var t = Terminal.init(4, 3);
    var alt = Grid.init(4, 3);
    defer alt.deinit();
    t.alt_grid = &alt;
    t.write("a\r\nb\r\nc\r\nd\r\ne\r\nf\r\ng\r\nh\x1b[?1049h");
    t.resize(4, 4);
    t.write("\x1b[?1049l");
    t.grid.normalize();
    try std.testing.expectEqual(@as(u32, 'h'), t.grid.getCell(t.cursor_row, 0).char);
}

test "entering the alternate screen after it scrolled and the terminal grew" {
    var t = Terminal.init(4, 3);
    var alt = Grid.init(4, 3);
    defer alt.deinit();
    t.alt_grid = &alt;
    t.write("\x1b[?1049h1\r\n2\r\n3\r\n4\r\n5\r\n6\r\n7\r\n8\x1b[?1049l");
    t.resize(4, 4);
    t.write("\x1b[?1049hX");
    t.grid.normalize();
    try std.testing.expectEqual(@as(u32, 'X'), t.grid.cells[0].char);
}

test "reflow keeps output below a cursor that sits above it" {
    const testing = std.testing;
    const sb = try testing.allocator.create(Scrollback);
    defer testing.allocator.destroy(sb);
    sb.* = .{};
    defer sb.reset();
    var t = Terminal.init(6, 3);
    t.scrollback = sb;
    t.write("abcdef\r\nghijkl\r\nmnopqr\x1b[H");

    t.resize(3, 3);
    var buf: [64]u8 = undefined;
    try testing.expectEqual(@as(u32, 3), sb.count);
    try testing.expectEqualStrings("jkl", testRowText(&t, 0, &buf));
    try testing.expectEqualStrings("pqr", testRowText(&t, 2, &buf));
    try testing.expectEqual(@as(u16, 0), t.cursor_row);

    t.resize(6, 3);
    try testing.expectEqual(@as(u32, 0), sb.count);
    try testing.expectEqualStrings("abcdef", testRowText(&t, 0, &buf));
    try testing.expectEqualStrings("ghijkl", testRowText(&t, 1, &buf));
    try testing.expectEqualStrings("mnopqr", testRowText(&t, 2, &buf));
    try testing.expect(t.cursor_row < t.rows);
}

test "reinitializing starts a fresh cluster at the home position" {
    var t = Terminal.init(10, 2);
    t.write("ABC");
    t.clusters.reset();
    t.reset(10, 2);
    t.write("\u{301}");
    try std.testing.expectEqual(@as(u32, 0x301), t.grid.getCell(0, 0).char);
    try std.testing.expectEqual(@as(u32, ' '), t.grid.getCell(0, 2).char);
    try std.testing.expectEqual(@as(u16, 1), t.cursor_col);
}

test "a cursor saved before a shrink is clamped when restored" {
    var t = Terminal.init(10, 10);
    var alt = Grid.init(10, 10);
    defer alt.deinit();
    t.alt_grid = &alt;
    t.write("\x1b[10;10H\x1b7");
    t.resize(10, 4);
    t.write("\x1b[?47h\x1b8x");
    try std.testing.expect(t.cursor_row < t.rows);
    try std.testing.expect(t.cursor_col < t.cols);
    try std.testing.expectEqual(@as(u32, 'x'), t.grid.getCell(3, 9).char);
}

test "reflow keeps spaces inside a wrapped line" {
    const testing = std.testing;
    const sb = try testing.allocator.create(Scrollback);
    defer testing.allocator.destroy(sb);
    sb.* = .{};
    defer sb.reset();
    var t = Terminal.init(10, 2);
    t.scrollback = sb;
    t.write("abc   defgh");
    t.resize(5, 2);
    t.resize(10, 2);
    var buf: [64]u8 = undefined;
    try testing.expectEqualStrings("abc   defg", testRowText(&t, 0, &buf));
    try testing.expectEqualStrings("h", testRowText(&t, 1, &buf));
}

test "reflow keeps a printed space before a wide glyph" {
    const testing = std.testing;
    const sb = try testing.allocator.create(Scrollback);
    defer testing.allocator.destroy(sb);
    sb.* = .{};
    defer sb.reset();
    var t = Terminal.init(5, 3);
    t.scrollback = sb;
    t.write("abcd \u{4e2d}X");
    t.resize(10, 3);
    var buf: [64]u8 = undefined;
    try testing.expectEqualStrings("abcd \u{4e2d}X", testRowText(&t, 0, &buf));
}

test "reflow drops only the padding a wide glyph left" {
    const testing = std.testing;
    const sb = try testing.allocator.create(Scrollback);
    defer testing.allocator.destroy(sb);
    sb.* = .{};
    defer sb.reset();
    var t = Terminal.init(5, 3);
    t.scrollback = sb;
    t.write("abcd\u{4e2d}X");
    t.resize(10, 3);
    var buf: [64]u8 = undefined;
    try testing.expectEqualStrings("abcd\u{4e2d}X", testRowText(&t, 0, &buf));
}

test "modifyOtherKeys level 2 state, query and reset" {
    const testing = std.testing;
    var t = Terminal.init(10, 2);
    t.write("\x1b[?4m");
    try testing.expectEqualStrings("\x1b[>4;0m", t.responsePtr()[0..t.responseLen()]);
    t.popResponse();
    t.write("\x1b[>4;2m");
    try testing.expect(t.modify_other_keys_2);
    t.write("\x1b[?4m");
    try testing.expectEqualStrings("\x1b[>4;2m", t.responsePtr()[0..t.responseLen()]);
    t.popResponse();
    // Level 1, a reset, another resource or disabling all leave level 2.
    for ([_][]const u8{ "\x1b[>4;1m", "\x1b[>4m", "\x1b[>1m", "\x1b[>4n" }) |seq| {
        t.write("\x1b[>4;2m");
        t.write(seq);
        try testing.expect(!t.modify_other_keys_2);
    }
    // Unknown resources and too many parameters are ignored.
    t.write("\x1b[>4;2m\x1b[>3m\x1b[>4;2;1m");
    try testing.expect(t.modify_other_keys_2);
    // RIS clears it.
    t.write("\x1bc");
    try testing.expect(!t.modify_other_keys_2);
}

test "mode 2031 reports dark and light theme changes" {
    var t = Terminal.init(10, 2);
    const expectResponse = struct {
        fn f(term: *Terminal, expected: []const u8) !void {
            try std.testing.expectEqualStrings(expected, term.responsePtr()[0..term.responseLen()]);
            term.popResponse();
        }
    }.f;
    // CSI ? 996 n answers with the current scheme whether or not 2031 is on.
    t.write("\x1b[?996n");
    try expectResponse(&t, "\x1b[?997;1n");
    t.setThemeColors(0x111111, 0xfafafa, true);
    t.write("\x1b[?996n");
    try expectResponse(&t, "\x1b[?997;2n");

    // Without the mode, a theme change sends nothing.
    t.setThemeColors(0xd4d4d4, 0x1e1e1e, true);
    try std.testing.expectEqual(@as(u8, 0), t.responseLen());

    t.write("\x1b[?2031h\x1b[?2031$p");
    try expectResponse(&t, "\x1b[?2031;1$y");
    t.setThemeColors(0x111111, 0xfafafa, true);
    try expectResponse(&t, "\x1b[?997;2n");
    // A new background on the same side is not a scheme change.
    t.setThemeColors(0x222222, 0xeeeeee, true);
    try std.testing.expectEqual(@as(u8, 0), t.responseLen());
    t.setThemeColors(0xd4d4d4, 0x101010, true);
    try expectResponse(&t, "\x1b[?997;1n");

    // A quiet update changes the scheme that queries report without a change report.
    t.setThemeColors(0x111111, 0xfafafa, false);
    try std.testing.expectEqual(@as(u8, 0), t.responseLen());
    t.write("\x1b[?996n");
    try expectResponse(&t, "\x1b[?997;2n");
    try std.testing.expectEqual(@as(u8, 0), t.responseLen());
    t.setThemeColors(0xd4d4d4, 0x101010, true);
    try expectResponse(&t, "\x1b[?997;1n");

    t.write("\x1b[?2031l");
    t.setThemeColors(0x111111, 0xfafafa, true);
    try std.testing.expectEqual(@as(u8, 0), t.responseLen());

    // Full reset turns the mode off.
    t.write("\x1b[?2031h\x1bc");
    t.setThemeColors(0xd4d4d4, 0x1e1e1e, true);
    try std.testing.expectEqual(@as(u8, 0), t.responseLen());
}

test "OSC 10 and 11 report the theme colors with the query's terminator" {
    var t = Terminal.init(10, 2);
    t.theme_fg = 0x112233;
    t.theme_bg = 0xfafafa;
    t.write("\x1b]10;?\x07");
    try std.testing.expectEqualStrings("\x1b]10;rgb:1111/2222/3333\x07", t.responsePtr()[0..t.responseLen()]);
    t.popResponse();
    t.write("\x1b]11;?\x1b\\");
    try std.testing.expectEqualStrings("\x1b]11;rgb:fafa/fafa/fafa\x1b\\", t.responsePtr()[0..t.responseLen()]);
    t.popResponse();
    // One OSC can query both, and setting a color is not answered.
    t.write("\x1b]10;?;?\x07\x1b]10;#ffffff\x07");
    try std.testing.expectEqualStrings("\x1b]10;rgb:1111/2222/3333\x07", t.responsePtr()[0..t.responseLen()]);
    t.popResponse();
    try std.testing.expectEqualStrings("\x1b]11;rgb:fafa/fafa/fafa\x07", t.responsePtr()[0..t.responseLen()]);
    t.popResponse();
    try std.testing.expectEqual(@as(u8, 0), t.responseLen());
}

test "reflow keeps a character written over wide-glyph padding" {
    const testing = std.testing;
    const sb = try testing.allocator.create(Scrollback);
    defer testing.allocator.destroy(sb);
    sb.* = .{};
    defer sb.reset();
    var t = Terminal.init(5, 3);
    t.scrollback = sb;
    t.write("abcd\u{4e2d}X");
    t.write("\x1b[1;5HZ");
    t.resize(10, 3);
    var buf: [64]u8 = undefined;
    try testing.expectEqualStrings("abcdZ\u{4e2d}X", testRowText(&t, 0, &buf));
}

test "inserting characters over wide-glyph padding ends the wrap without loss" {
    const testing = std.testing;
    const sb = try testing.allocator.create(Scrollback);
    defer testing.allocator.destroy(sb);
    sb.* = .{};
    defer sb.reset();
    var t = Terminal.init(5, 3);
    t.scrollback = sb;
    t.write("abcd\u{4e2d}X");
    // Inserting a blank pushes the padding off the end and ends the wrap.
    t.write("\x1b[1;1H\x1b[@");
    t.resize(10, 3);
    var buf: [64]u8 = undefined;
    try testing.expectEqualStrings(" abcd", testRowText(&t, 0, &buf));
    try testing.expectEqualStrings("\u{4e2d}X", testRowText(&t, 1, &buf));
}

test "cursor movement saturates instead of overflowing" {
    const testing = std.testing;
    var t = Terminal.init(8, 4);
    t.write("\x1b[2;2H\x1b[65535B\x1b[65535C");
    try testing.expectEqual(@as(u16, 3), t.cursor_row);
    try testing.expectEqual(@as(u16, 7), t.cursor_col);
    t.write("\x1b[65535A\x1b[65535D");
    try testing.expectEqual(@as(u16, 0), t.cursor_row);
    try testing.expectEqual(@as(u16, 0), t.cursor_col);
    t.write("\x1b[2;2H\x1b[65535;65535H");
    try testing.expectEqual(@as(u16, 3), t.cursor_row);
    try testing.expectEqual(@as(u16, 7), t.cursor_col);
}

test "origin mode addresses the scroll region and homes the cursor" {
    const testing = std.testing;
    var t = Terminal.init(8, 5);
    t.write("\x1b[2;4r\x1b[?6h");
    try testing.expect(t.origin_mode);
    try testing.expectEqual(@as(u16, 1), t.cursor_row);
    try testing.expectEqual(@as(u16, 0), t.cursor_col);
    t.write("\x1b[1;1H");
    try testing.expectEqual(@as(u16, 1), t.cursor_row);
    try testing.expectEqual(@as(u16, 0), t.cursor_col);
    t.write("\x1b[3;4H");
    try testing.expectEqual(@as(u16, 3), t.cursor_row);
    try testing.expectEqual(@as(u16, 3), t.cursor_col);
    t.write("\x1b[99;99H");
    try testing.expectEqual(@as(u16, 3), t.cursor_row);
    try testing.expectEqual(@as(u16, 7), t.cursor_col);
    t.write("\x1b[2d");
    try testing.expectEqual(@as(u16, 2), t.cursor_row);
    t.write("\x1b[?6l");
    try testing.expect(!t.origin_mode);
    try testing.expectEqual(@as(u16, 0), t.cursor_row);
    try testing.expectEqual(@as(u16, 0), t.cursor_col);
    t.write("\x1b[2;2H");
    try testing.expectEqual(@as(u16, 1), t.cursor_row);
    var w = Terminal.init(4, 5);
    w.write("abcd");
    try testing.expect(w.wrap_pending);
    w.write("\x1b[?6h");
    try testing.expect(!w.wrap_pending);
}

test "extended color indices and malformed parameters cannot leak into SGR" {
    const testing = std.testing;
    var t = Terminal.init(8, 2);
    t.write("\x1b[38;5;257mA\x1b[0m\x1b[38;2;1;2;3mB\x1b[38;5;255mC");
    try testing.expectEqual(cell_mod.DEFAULT_COLOR, t.grid.getCell(0, 0).fg);
    const b_fg = t.grid.getCell(0, 1).fg;
    try testing.expect(b_fg > cell_mod.DEFAULT_COLOR);
    try testing.expectEqual(@as(?u32, 0x010203), t.colors.get(b_fg));
    try testing.expectEqual(@as(u16, 255), t.grid.getCell(0, 2).fg);
    var m = Terminal.init(8, 2);
    m.write("\x1b[38;2;1mX\x1b[38;5mY\x1b[38;1mZ");
    try testing.expectEqual(@as(u8, 0), m.grid.getCell(0, 0).flags);
    try testing.expectEqual(cell_mod.DEFAULT_COLOR, m.grid.getCell(0, 0).fg);
    try testing.expectEqual(@as(u8, 0), m.grid.getCell(0, 1).flags);
    try testing.expectEqual(@as(u8, 0), m.grid.getCell(0, 2).flags);
    m.write("\x1b[38;2;1;2;3;1mW");
    try testing.expectEqual(cell_mod.FLAG_BOLD, m.grid.getCell(0, 3).flags);
    try testing.expect(m.grid.getCell(0, 3).fg > cell_mod.DEFAULT_COLOR);
}

test "line feed below the scroll region never scrolls it and clears pending wrap" {
    const testing = std.testing;
    var t = Terminal.init(4, 4);
    t.write("A\r\nB\r\nC\r\nD");
    t.write("\x1b[2;3r\x1b[4;1H\n");
    try testing.expectEqual(@as(u16, 3), t.cursor_row);
    try testing.expectEqual(@as(u32, 'B'), t.grid.getCell(1, 0).char);
    try testing.expectEqual(@as(u32, 'C'), t.grid.getCell(2, 0).char);
    try testing.expectEqual(@as(u32, 'D'), t.grid.getCell(3, 0).char);
    var w = Terminal.init(4, 3);
    w.write("abcd\nZ");
    try testing.expectEqual(@as(u16, 1), w.cursor_row);
    try testing.expectEqual(@as(u16, 3), w.cursor_col);
    try testing.expectEqual(@as(u32, 'Z'), w.grid.getCell(1, 3).char);
    try testing.expectEqual(@as(u32, ' '), w.grid.getCell(2, 0).char);
    try testing.expectEqual(@as(u8, 0), w.grid.wrapped[0]);
    try testing.expectEqual(@as(u8, 0), w.grid.wrapped[1]);
}

test "reflow assigns fresh row identities" {
    const testing = std.testing;
    const sb = try testing.allocator.create(Scrollback);
    defer testing.allocator.destroy(sb);
    sb.* = .{};
    defer sb.reset();
    var t = Terminal.init(10, 2);
    t.scrollback = sb;
    t.write("0123456789abcdefghij");
    t.resize(5, 6);
    for (t.grid.row_ids[0..t.rows], 0..) |id, row| {
        try testing.expect(id != 0);
        for (t.grid.row_ids[row + 1 .. t.rows]) |later| try testing.expect(later != id);
    }
}

fn testExpectSameTerminal(want: *const Terminal, got: *const Terminal, cols: u16, rows: u16) !void {
    try std.testing.expectEqual(want.cursor_row, got.cursor_row);
    try std.testing.expectEqual(want.cursor_col, got.cursor_col);
    try std.testing.expectEqual(want.wrap_pending, got.wrap_pending);
    try std.testing.expectEqual(want.current_fg, got.current_fg);
    try std.testing.expectEqual(want.current_bg, got.current_bg);
    try std.testing.expectEqual(want.current_flags, got.current_flags);
    try std.testing.expectEqual(want.current_link, got.current_link);
    try std.testing.expectEqual(want.parser.state, got.parser.state);
    try std.testing.expectEqual(want.parser.osc_len, got.parser.osc_len);
    try std.testing.expectEqual(want.parser.apc_len, got.parser.apc_len);
    var r: u16 = 0;
    while (r < rows) : (r += 1) {
        try std.testing.expectEqual(want.grid.isDirty(r), got.grid.isDirty(r));
        try std.testing.expectEqual(want.grid.getWrapped(r), got.grid.getWrapped(r));
        var c: u16 = 0;
        while (c < cols) : (c += 1) try std.testing.expectEqualDeep(want.grid.getCell(r, c), got.grid.getCell(r, c));
    }
}

test "fast write matches bytewise and chunked parsing on mixed content" {
    const input = "ab▀▄█ cd\r\n" ++
        "\x1b[1;38;2;10;20;30;48;5;200m▀e\u{301}\u{754C}\x1b[0m\r\n" ++
        "\x1b]8;;https://example.test/a?b=1\x07link\x1b]8;;\x07 " ++
        "\x1b_apc payload ; 123\x1b\\tail" ++
        "\x1b[2;3H\x1b[4mA\tB\x08C\x1b[?25h\x1b(0lqk\x1b(B" ++
        "\x1b]0;title\x1b\\\x1b]1;icon\x07" ++
        "bad \xC3 \xE2\x82 \xFF end \u{1F468}\u{200D}\u{1F469}\u{2764}\u{FE0F}";
    const cols = 24;
    const rows = 6;
    var slow = Terminal.init(cols, rows);
    testFeedBytewise(&slow, input);
    for ([_]usize{ input.len, 1, 2, 3, 7 }) |chunk| {
        var fast = Terminal.init(cols, rows);
        var off: usize = 0;
        while (off < input.len) {
            const end = @min(off + chunk, input.len);
            fast.write(input[off..end]);
            off = end;
        }
        try testExpectSameTerminal(&slow, &fast, cols, rows);
    }
}
