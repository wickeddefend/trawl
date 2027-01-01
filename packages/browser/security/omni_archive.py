"""Read standard ZIP and Mozilla optimized JAR archives."""

from io import BytesIO
from pathlib import Path
import struct
from zipfile import BadZipFile, ZipFile


def open_archive(path: Path) -> ZipFile:
    try:
        return ZipFile(path)
    except BadZipFile:
        # Mozilla's optimized JAR puts its central directory before the entries.
        data = path.read_bytes()
        end = data.rfind(b"PK\x05\x06")
        if end < 0 or data[4:8] != b"PK\x01\x02":
            raise
        record = list(struct.unpack_from("<4s4H2LH", data, end))
        size, offset, comment_size = record[5:]
        if offset != 4 or end + 22 + comment_size != len(data) or offset + size > end:
            raise ValueError(f"Unexpected optimized JAR layout: {path}")
        central = data[offset : offset + size]
        record[6] = end
        readable = data[:end] + central + struct.pack("<4s4H2LH", *record) + data[end + 22 :]
        return ZipFile(BytesIO(readable))
