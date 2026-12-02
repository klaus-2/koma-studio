from __future__ import annotations

import os
import struct
from pathlib import Path

import numpy as np

_DT_FLOAT = 1
_DT_DOUBLE = 11


def _read_varint(buf: bytes, pos: int) -> tuple[int, int]:
    shift = 0
    result = 0
    while True:
        b = buf[pos]
        pos += 1
        result |= (b & 0x7F) << shift
        if not (b & 0x80):
            return result, pos
        shift += 7


def _encode_varint(val: int) -> bytes:
    out = bytearray()
    while val > 0x7F:
        out.append((val & 0x7F) | 0x80)
        val >>= 7
    out.append(val & 0x7F)
    return bytes(out)


def _parse_fields(buf: bytes) -> list[tuple[int, int, int | bytes]]:
    pos = 0
    n = len(buf)
    fields: list[tuple[int, int, int | bytes]] = []
    while pos < n:
        tag, pos = _read_varint(buf, pos)
        fn = tag >> 3
        wt = tag & 7
        if wt == 0:
            val, pos = _read_varint(buf, pos)
            fields.append((fn, wt, val))
        elif wt == 1:
            fields.append((fn, wt, buf[pos : pos + 8]))
            pos += 8
        elif wt == 2:
            ln, pos = _read_varint(buf, pos)
            fields.append((fn, wt, buf[pos : pos + ln]))
            pos += ln
        elif wt == 5:
            fields.append((fn, wt, buf[pos : pos + 4]))
            pos += 4
        else:
            raise ValueError(f"Unsupported protobuf wire type: {wt}")
    return fields


def _dump_fields(fields: list[tuple[int, int, int | bytes]]) -> bytes:
    parts: list[bytes] = []
    for fn, wt, val in fields:
        parts.append(_encode_varint((fn << 3) | wt))
        if wt == 0:
            assert isinstance(val, int)
            parts.append(_encode_varint(val))
        elif wt in (1, 5):
            assert isinstance(val, bytes)
            parts.append(val)
        elif wt == 2:
            assert isinstance(val, bytes)
            parts.append(_encode_varint(len(val)))
            parts.append(val)
    return b"".join(parts)


def _patch_tensor(tbytes: bytes) -> tuple[bytes, bool]:
    tf = _parse_fields(tbytes)
    dtype = next((val for fn, wt, val in tf if fn == 2 and wt == 0), None)
    if dtype != _DT_DOUBLE:
        return tbytes, False
    new_tf: list[tuple[int, int, int | bytes]] = []
    for fn, wt, val in tf:
        if fn == 2 and wt == 0:
            new_tf.append((fn, wt, _DT_FLOAT))
        elif fn == 9 and wt == 2 and isinstance(val, bytes):
            arr = np.frombuffer(val, dtype=np.float64).astype(np.float32)
            new_tf.append((fn, wt, arr.tobytes()))
        elif fn == 10 and wt == 2 and isinstance(val, bytes):
            arr = np.frombuffer(val, dtype=np.float64).astype(np.float32)
            new_tf.append((4, 2, arr.tobytes()))
        elif fn == 10 and wt == 1 and isinstance(val, bytes):
            scalar = struct.unpack("<d", val)[0]
            new_tf.append((4, 5, struct.pack("<f", scalar)))
        else:
            new_tf.append((fn, wt, val))
    return _dump_fields(new_tf), True


def _patch_node(nbytes: bytes) -> tuple[bytes, bool]:
    nf = _parse_fields(nbytes)
    op_type = ""
    for fn, wt, val in nf:
        if fn == 4 and wt == 2 and isinstance(val, bytes):
            op_type = val.decode("utf-8", "ignore")
            break
    if op_type not in {"Cast", "Constant"}:
        return nbytes, False
    changed = False
    new_nf: list[tuple[int, int, int | bytes]] = []
    for fn, wt, val in nf:
        if fn == 5 and wt == 2 and isinstance(val, bytes):
            af = _parse_fields(val)
            aname = ""
            for afn, awt, aval in af:
                if afn == 1 and awt == 2 and isinstance(aval, bytes):
                    aname = aval.decode("utf-8", "ignore")
                    break
            if op_type == "Cast" and aname == "to":
                new_af: list[tuple[int, int, int | bytes]] = []
                for afn, awt, aval in af:
                    if afn == 3 and awt == 0 and aval == _DT_DOUBLE:
                        new_af.append((afn, awt, _DT_FLOAT))
                        changed = True
                    else:
                        new_af.append((afn, awt, aval))
                new_nf.append((fn, wt, _dump_fields(new_af)))
            elif op_type == "Constant" and aname == "value":
                new_af = []
                for afn, awt, aval in af:
                    if afn == 5 and awt == 2 and isinstance(aval, bytes):
                        pt, tc = _patch_tensor(aval)
                        if tc:
                            changed = True
                        new_af.append((afn, awt, pt))
                    else:
                        new_af.append((afn, awt, aval))
                new_nf.append((fn, wt, _dump_fields(new_af)))
            else:
                new_nf.append((fn, wt, val))
        else:
            new_nf.append((fn, wt, val))
    return (_dump_fields(new_nf), True) if changed else (nbytes, False)


def _patch_graph(gbytes: bytes) -> tuple[bytes, bool]:
    gf = _parse_fields(gbytes)
    new_gf: list[tuple[int, int, int | bytes]] = []
    changed = False
    for fn, wt, val in gf:
        if fn == 1 and wt == 2 and isinstance(val, bytes):
            pn, c = _patch_node(val)
            if c:
                changed = True
            new_gf.append((fn, wt, pn))
        elif fn == 5 and wt == 2 and isinstance(val, bytes):
            pt, c = _patch_tensor(val)
            if c:
                changed = True
            new_gf.append((fn, wt, pt))
        else:
            new_gf.append((fn, wt, val))
    return (_dump_fields(new_gf), True) if changed else (gbytes, False)


def ensure_float32_cast_onnx(src_path: Path) -> Path:
    """Convert DOUBLE (float64) Cast/Constant nodes in an ONNX graph to FLOAT32."""
    out_path = src_path.with_name(f"{src_path.stem}.ort_f32{src_path.suffix}")
    src_stat = src_path.stat()
    if out_path.is_file() and out_path.stat().st_mtime >= src_stat.st_mtime and out_path.stat().st_size > 0:
        return out_path

    raw = src_path.read_bytes()
    mf = _parse_fields(raw)
    new_mf: list[tuple[int, int, int | bytes]] = []
    changed = False
    for fn, wt, val in mf:
        if fn == 7 and wt == 2 and isinstance(val, bytes):
            pg, c = _patch_graph(val)
            if c:
                changed = True
            new_mf.append((fn, wt, pg))
        else:
            new_mf.append((fn, wt, val))

    if not changed:
        return src_path

    patched = _dump_fields(new_mf)
    tmp_path = out_path.with_name(f"{out_path.name}.{os.getpid()}.tmp")
    tmp_path.write_bytes(patched)
    tmp_path.replace(out_path)
    return out_path
