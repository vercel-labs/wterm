#!/usr/bin/env python3
"""Apply the verified Terminal.print wasm32 fast-path patch to ghostty-vt.wasm.

Verifies the structural and struct-offset fingerprint of the target function
before splicing. Fails closed if zero or multiple functions match, or if the
replacement fallback call cannot be relocated in place.
"""

from __future__ import annotations

import argparse
import json
import os
import sys
import tempfile
from pathlib import Path

VALTYPE_NAMES = {
    0x7F: "i32",
    0x7E: "i64",
    0x7D: "f32",
    0x7C: "f64",
    0x7B: "v128",
    0x70: "funcref",
    0x6F: "externref",
}

MEM_OP_NAMES = {
    0x28: "i32.load",
    0x29: "i64.load",
    0x2A: "f32.load",
    0x2B: "f64.load",
    0x2C: "i32.load8_s",
    0x2D: "i32.load8_u",
    0x2E: "i32.load16_s",
    0x2F: "i32.load16_u",
    0x30: "i64.load8_s",
    0x31: "i64.load8_u",
    0x32: "i64.load16_s",
    0x33: "i64.load16_u",
    0x34: "i64.load32_s",
    0x35: "i64.load32_u",
    0x36: "i32.store",
    0x37: "i64.store",
    0x38: "f32.store",
    0x39: "f64.store",
    0x3A: "i32.store8",
    0x3B: "i32.store16",
    0x3C: "i64.store8",
    0x3D: "i64.store16",
    0x3E: "i64.store32",
}


def read_uleb(buf: bytes | bytearray, pos: int, max_bits: int = 32) -> tuple[int, int]:
    val = 0
    shift = 0
    max_bytes = (max_bits + 6) // 7
    for i in range(max_bytes):
        if pos >= len(buf):
            raise ValueError("unexpected EOF reading ULEB128")
        b = buf[pos]
        pos += 1
        val |= (b & 0x7F) << shift
        if (b & 0x80) == 0:
            return val, pos
        shift += 7
    raise ValueError("ULEB128 overflow")


def read_sleb(buf: bytes | bytearray, pos: int, max_bits: int = 32) -> tuple[int, int]:
    val = 0
    shift = 0
    max_bytes = (max_bits + 6) // 7
    for _ in range(max_bytes):
        if pos >= len(buf):
            raise ValueError("unexpected EOF reading SLEB128")
        b = buf[pos]
        pos += 1
        val |= (b & 0x7F) << shift
        shift += 7
        if (b & 0x80) == 0:
            if shift < max_bits and (b & 0x40):
                val |= -(1 << shift)
            return val, pos
    raise ValueError("SLEB128 overflow")


def write_uleb(val: int) -> bytes:
    if val < 0:
        raise ValueError("ULEB128 value must be non-negative")
    out = bytearray()
    while True:
        b = val & 0x7F
        val >>= 7
        if val:
            out.append(b | 0x80)
        else:
            out.append(b)
            break
    return bytes(out)


def write_uleb_padded5(val: int) -> bytes:
    if val < 0 or val > 0xFFFFFFFF:
        raise ValueError(f"u32 out of range for padded5 ULEB128: {val}")
    return bytes(
        [
            (val & 0x7F) | 0x80,
            ((val >> 7) & 0x7F) | 0x80,
            ((val >> 14) & 0x7F) | 0x80,
            ((val >> 21) & 0x7F) | 0x80,
            (val >> 28) & 0x0F,
        ]
    )


def parse_hex_file(path: Path) -> bytearray:
    out = bytearray()
    for lineno, raw in enumerate(path.read_text(encoding="utf-8").splitlines(), 1):
        line = raw.split("#", 1)[0].strip()
        if not line:
            continue
        for tok in line.split():
            if len(tok) != 2:
                raise ValueError(f"{path}:{lineno}: invalid hex byte token {tok!r}")
            out.append(int(tok, 16))
    return out


def parse_sections(wasm: bytes) -> list[tuple[int, bytes]]:
    if len(wasm) < 8 or wasm[:8] != b"\x00asm\x01\x00\x00\x00":
        raise ValueError("input is not a valid WebAssembly v1 module")
    sections: list[tuple[int, bytes]] = []
    pos = 8
    while pos < len(wasm):
        sec_id = wasm[pos]
        pos += 1
        sec_len, pos = read_uleb(wasm, pos)
        end = pos + sec_len
        if end > len(wasm):
            raise ValueError(f"truncated section id={sec_id}")
        sections.append((sec_id, wasm[pos:end]))
        pos = end
    return sections


def parse_types(payload: bytes) -> list[tuple[list[str], list[str]]]:
    cnt, pos = read_uleb(payload, 0)
    types: list[tuple[list[str], list[str]]] = []
    for _ in range(cnt):
        if payload[pos] != 0x60:
            raise ValueError(f"unsupported type form 0x{payload[pos]:02x}")
        pos += 1
        pcnt, pos = read_uleb(payload, pos)
        params = [VALTYPE_NAMES.get(payload[pos + i], f"0x{payload[pos + i]:02x}") for i in range(pcnt)]
        pos += pcnt
        rcnt, pos = read_uleb(payload, pos)
        results = [VALTYPE_NAMES.get(payload[pos + i], f"0x{payload[pos + i]:02x}") for i in range(rcnt)]
        pos += rcnt
        types.append((params, results))
    return types


def count_imported_funcs(payload: bytes) -> int:
    cnt, pos = read_uleb(payload, 0)
    imported_funcs = 0
    for _ in range(cnt):
        mlen, pos = read_uleb(payload, pos)
        pos += mlen
        nlen, pos = read_uleb(payload, pos)
        pos += nlen
        kind = payload[pos]
        pos += 1
        if kind == 0x00:
            _, pos = read_uleb(payload, pos)
            imported_funcs += 1
        elif kind == 0x01:
            pos += 1  # reftype
            flags = payload[pos]
            pos += 1
            _, pos = read_uleb(payload, pos)
            if flags & 1:
                _, pos = read_uleb(payload, pos)
        elif kind == 0x02:
            flags = payload[pos]
            pos += 1
            _, pos = read_uleb(payload, pos)
            if flags & 1:
                _, pos = read_uleb(payload, pos)
        elif kind == 0x03:
            pos += 2  # valtype + mut
        else:
            raise ValueError(f"unsupported import kind 0x{kind:02x}")
    return imported_funcs


def parse_func_type_indices(payload: bytes) -> list[int]:
    cnt, pos = read_uleb(payload, 0)
    out: list[int] = []
    for _ in range(cnt):
        idx, pos = read_uleb(payload, pos)
        out.append(idx)
    return out


def parse_code_bodies(payload: bytes) -> list[bytes]:
    cnt, pos = read_uleb(payload, 0)
    bodies: list[bytes] = []
    for _ in range(cnt):
        blen, pos = read_uleb(payload, pos)
        end = pos + blen
        if end > len(payload):
            raise ValueError("truncated code body")
        bodies.append(payload[pos:end])
        pos = end
    return bodies


def decode_body(body: bytes | bytearray) -> dict:
    """Decode a wasm32 function body into structural metrics and call sites."""
    n = len(body)
    groups, pos = read_uleb(body, 0)
    for _ in range(groups):
        _, pos = read_uleb(body, pos)
        pos += 1  # valtype

    insn_count = 0
    loop_count = 0
    consts: set[tuple[str, int]] = set()
    mem_offsets: set[tuple[str, int]] = set()
    call_sites: list[tuple[int, int, int]] = []  # (op_offset, target_idx, imm_len)

    while pos < n:
        op_off = pos
        op = body[pos]
        pos += 1
        insn_count += 1

        if op in (0x02, 0x03, 0x04):  # block, loop, if
            if op == 0x03:
                loop_count += 1
            bt = body[pos]
            if bt == 0x40 or bt in VALTYPE_NAMES:
                pos += 1
            else:
                _, pos = read_sleb(body, pos, 33)
        elif op in (0x0C, 0x0D, 0x20, 0x21, 0x22, 0x23, 0x24, 0x25, 0x26, 0xD2):
            _, pos = read_uleb(body, pos)
        elif op == 0x10:  # call
            imm_start = pos
            target, pos = read_uleb(body, pos)
            call_sites.append((op_off, target, pos - imm_start))
        elif op == 0x11:  # call_indirect
            _, pos = read_uleb(body, pos)
            _, pos = read_uleb(body, pos)
        elif op == 0x0E:  # br_table
            tcnt, pos = read_uleb(body, pos)
            for _ in range(tcnt + 1):
                _, pos = read_uleb(body, pos)
        elif op == 0x1C:  # typed select
            vcnt, pos = read_uleb(body, pos)
            pos += vcnt
        elif op in MEM_OP_NAMES:
            align, pos = read_uleb(body, pos)
            if align & 0x40:
                _, pos = read_uleb(body, pos)  # multi-memory index
            offset, pos = read_uleb(body, pos)
            mem_offsets.add((MEM_OP_NAMES[op], offset))
        elif op in (0x3F, 0x40, 0xD0):  # memory.size, memory.grow, ref.null
            _, pos = read_uleb(body, pos)
        elif op == 0x41:  # i32.const
            v, pos = read_sleb(body, pos, 32)
            consts.add(("i32.const", v))
        elif op == 0x42:  # i64.const
            v, pos = read_sleb(body, pos, 64)
            consts.add(("i64.const", v))
        elif op == 0x43:  # f32.const
            pos += 4
        elif op == 0x44:  # f64.const
            pos += 8
        elif op == 0xFC:  # saturating / bulk memory / table ops
            sub, pos = read_uleb(body, pos)
            if sub in (8, 10, 12, 14):  # memory.init, memory.copy, table.init, table.copy
                _, pos = read_uleb(body, pos)
                _, pos = read_uleb(body, pos)
            elif sub in (9, 11, 13, 15, 16, 17):
                _, pos = read_uleb(body, pos)
        elif op == 0xFD:  # SIMD
            sub, pos = read_uleb(body, pos)
            if sub <= 11 or sub in (92, 93):  # v128.load* / store
                align, pos = read_uleb(body, pos)
                if align & 0x40:
                    _, pos = read_uleb(body, pos)
                _, pos = read_uleb(body, pos)
            elif sub in (12, 13):  # v128.const / i8x16.shuffle
                pos += 16
            elif 21 <= sub <= 34:  # extract_lane / replace_lane
                pos += 1
            elif 84 <= sub <= 91:  # load*_lane / store*_lane
                align, pos = read_uleb(body, pos)
                if align & 0x40:
                    _, pos = read_uleb(body, pos)
                _, pos = read_uleb(body, pos)
                pos += 1
        elif op == 0xFE:  # atomic/threads
            sub, pos = read_uleb(body, pos)
            if sub == 0x03:  # atomic.fence
                pos += 1
            else:
                align, pos = read_uleb(body, pos)
                if align & 0x40:
                    _, pos = read_uleb(body, pos)
                _, pos = read_uleb(body, pos)
        # All other single-byte opcodes (0x00, 0x01, 0x05, 0x0B, 0x0F, 0x1A, 0x1B, 0x45..0xC4, 0xD1) have no immediates.

    return {
        "bytes": n,
        "insn_count": insn_count,
        "loop_count": loop_count,
        "consts": consts,
        "mem_offsets": mem_offsets,
        "call_sites": call_sites,
    }


def match_fingerprint(
    sections: list[tuple[int, bytes]],
    fp: dict,
) -> tuple[int, int, int, int]:
    """Return (target_def_idx, target_func_idx, target_type_idx, fallback_func_idx)."""
    if fp.get("schema") != "zerolang-wasm-fingerprint-v1":
        raise ValueError(f"unsupported fingerprint schema: {fp.get('schema')!r}")

    types: list[tuple[list[str], list[str]]] = []
    imported_funcs = 0
    func_type_indices: list[int] = []
    bodies: list[bytes] = []

    for sec_id, payload in sections:
        if sec_id == 1:
            types = parse_types(payload)
        elif sec_id == 2:
            imported_funcs = count_imported_funcs(payload)
        elif sec_id == 3:
            func_type_indices = parse_func_type_indices(payload)
        elif sec_id == 10:
            bodies = parse_code_bodies(payload)

    if len(func_type_indices) != len(bodies):
        raise ValueError("Function and Code section lengths differ")

    want_params = fp["params"]
    want_results = fp["results"]
    imin = fp.get("minInsns")
    imax = fp.get("maxInsns")
    lmin = fp.get("minLoops")
    lmax = fp.get("maxLoops")
    req_consts = {
        (f"{c['type']}.const", int(c["value"])) for c in fp.get("requiredConsts", [])
    }
    req_mem = {
        (m["mnemonic"], int(m["offset"])) for m in fp.get("requiredMemOffsets", [])
    }

    matches: list[tuple[int, int, int]] = []
    for def_idx, body in enumerate(bodies):
        type_idx = func_type_indices[def_idx]
        params, results = types[type_idx]
        if params != want_params or results != want_results:
            continue
        info = decode_body(body)
        if imin is not None and info["insn_count"] < imin:
            continue
        if imax is not None and info["insn_count"] > imax:
            continue
        if lmin is not None and info["loop_count"] < lmin:
            continue
        if lmax is not None and info["loop_count"] > lmax:
            continue
        if not req_consts.issubset(info["consts"]):
            continue
        if not req_mem.issubset(info["mem_offsets"]):
            continue
        matches.append((def_idx, imported_funcs + def_idx, type_idx))

    if len(matches) == 0:
        raise ValueError(
            "fingerprint matched 0 functions "
            "(upstream layout changed or module already patched)"
        )
    if len(matches) > 1:
        ids = [m[1] for m in matches]
        raise ValueError(f"fingerprint matched multiple functions: {ids}")

    def_idx, func_idx, type_idx = matches[0]
    fallback_func_idx = imported_funcs + len(bodies)
    return def_idx, func_idx, type_idx, fallback_func_idx


def relocate_replacement(
    replacement: bytearray,
    placeholder: int,
    fallback_func_idx: int,
) -> bytes:
    info = decode_body(replacement)
    hits = [site for site in info["call_sites"] if site[1] == placeholder]
    if not hits:
        raise ValueError(f"replacement body has no `call {placeholder}` fallback site")
    out = bytearray(replacement)
    encoded = write_uleb_padded5(fallback_func_idx)
    for op_off, _, imm_len in hits:
        if imm_len != 5:
            raise ValueError(
                f"fallback `call {placeholder}` at byte {op_off} uses {imm_len}-byte immediate "
                "(expected 5-byte padded LEB128 for in-place relocation)"
            )
        out[op_off + 1 : op_off + 6] = encoded
    return bytes(out)


def is_already_patched(
    bodies: list[bytes],
    replacement: bytearray,
    placeholder: int,
) -> int | None:
    """Return def_idx if any existing body matches replacement (ignoring relocated call immediates)."""
    info = decode_body(replacement)
    imm_ranges = [
        (op_off + 1, op_off + 6)
        for op_off, target, imm_len in info["call_sites"]
        if target == placeholder and imm_len == 5
    ]
    rlen = len(replacement)
    for def_idx, body in enumerate(bodies):
        if len(body) != rlen:
            continue
        masked_body = bytearray(body)
        masked_rep = bytearray(replacement)
        for lo, hi in imm_ranges:
            masked_body[lo:hi] = b"\x00\x00\x00\x00\x00"
            masked_rep[lo:hi] = b"\x00\x00\x00\x00\x00"
        if masked_body == masked_rep:
            return def_idx
    return None


def apply_patch(
    wasm_bytes: bytes,
    fingerprint: dict,
    replacement_hex_path: Path,
    placeholder: int = 909,
) -> tuple[bytes, dict]:
    sections = parse_sections(wasm_bytes)
    raw_replacement = parse_hex_file(replacement_hex_path)
    imported_funcs = 0
    existing_bodies: list[bytes] = []
    for sec_id, payload in sections:
        if sec_id == 2:
            imported_funcs = count_imported_funcs(payload)
        elif sec_id == 10:
            existing_bodies = parse_code_bodies(payload)
    already = is_already_patched(existing_bodies, raw_replacement, placeholder)
    if already is not None:
        raise ValueError(
            f"module already contains the patched body at func[{imported_funcs + already}]"
        )
    target_def_idx, target_func_idx, target_type_idx, fallback_func_idx = match_fingerprint(
        sections, fingerprint
    )
    relocated = relocate_replacement(raw_replacement, placeholder, fallback_func_idx)

    new_sections: list[tuple[int, bytes]] = []
    orig_body_len = 0
    for sec_id, payload in sections:
        if sec_id == 3:  # Function section: append target_type_idx for fallback
            type_indices = parse_func_type_indices(payload)
            type_indices.append(target_type_idx)
            buf = bytearray(write_uleb(len(type_indices)))
            for idx in type_indices:
                buf.extend(write_uleb(idx))
            new_sections.append((sec_id, bytes(buf)))
        elif sec_id == 10:  # Code section: replace target body, append original as fallback
            bodies = parse_code_bodies(payload)
            orig_body = bodies[target_def_idx]
            orig_body_len = len(orig_body)
            bodies[target_def_idx] = relocated
            bodies.append(orig_body)
            buf = bytearray(write_uleb(len(bodies)))
            for body in bodies:
                buf.extend(write_uleb(len(body)))
                buf.extend(body)
            new_sections.append((sec_id, bytes(buf)))
        else:
            new_sections.append((sec_id, payload))

    out = bytearray(b"\x00asm\x01\x00\x00\x00")
    for sec_id, payload in new_sections:
        out.append(sec_id)
        out.extend(write_uleb(len(payload)))
        out.extend(payload)

    meta = {
        "targetFuncIndex": target_func_idx,
        "fallbackFuncIndex": fallback_func_idx,
        "origBodyBytes": orig_body_len,
        "patchedBodyBytes": len(relocated),
        "outputBytes": len(out),
    }
    return bytes(out), meta


def main(argv: list[str]) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--wasm", required=True, type=Path, help="Input ghostty-vt.wasm path")
    parser.add_argument(
        "--patches-dir",
        required=True,
        type=Path,
        help="Directory containing terminal-print.{hex,fingerprint.json}",
    )
    parser.add_argument("--output", required=True, type=Path, help="Output patched wasm path")
    parser.add_argument(
        "--placeholder",
        type=int,
        default=909,
        help="Fallback call placeholder function index in terminal-print.hex",
    )
    args = parser.parse_args(argv)

    fp_path = args.patches_dir / "terminal-print.fingerprint.json"
    hex_path = args.patches_dir / "terminal-print.hex"
    try:
        wasm_bytes = args.wasm.read_bytes()
        fp = json.loads(fp_path.read_text(encoding="utf-8"))
        patched, meta = apply_patch(wasm_bytes, fp, hex_path, placeholder=args.placeholder)
    except Exception as exc:
        print(f"apply-wasm-patch.py: {exc}", file=sys.stderr)
        return 1

    args.output.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp_name = tempfile.mkstemp(prefix=".ghostty-patch.", dir=str(args.output.parent))
    try:
        with os.fdopen(fd, "wb") as f:
            f.write(patched)
        os.replace(tmp_name, args.output)
    except Exception:
        if os.path.exists(tmp_name):
            os.unlink(tmp_name)
        raise

    print(
        f"Patched func[{meta['targetFuncIndex']}] "
        f"({meta['origBodyBytes']}B -> {meta['patchedBodyBytes']}B, "
        f"fallback=func[{meta['fallbackFuncIndex']}], total={meta['outputBytes']}B)"
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1:]))
