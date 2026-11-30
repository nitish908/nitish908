"""Follow a Tetragon JSON export file (handles rotation/truncation) and ship batches to the API."""
from __future__ import annotations

import os
import time
from collections.abc import Iterator


def read_existing(path: str) -> Iterator[str]:
    with open(path, "r", encoding="utf-8", errors="replace") as fh:
        for line in fh:
            line = line.strip()
            if line:
                yield line


def follow(path: str, poll_s: float = 0.5, from_start: bool = False, stop=lambda: False) -> Iterator[str]:
    fh = None
    inode = None
    pos = 0
    while not stop():
        try:
            st = os.stat(path)
        except FileNotFoundError:
            time.sleep(poll_s)
            continue
        if fh is None or st.st_ino != inode or st.st_size < pos:  # rotated or truncated
            if fh:
                fh.close()
            fh = open(path, "r", encoding="utf-8", errors="replace")
            inode = st.st_ino
            if not from_start and pos == 0:
                fh.seek(0, os.SEEK_END)
            pos = fh.tell()
            from_start = True  # after a rotation always read the new file from the start
        line = fh.readline()
        if line.endswith("\n"):
            pos = fh.tell()
            if line.strip():
                yield line.strip()
        else:
            if line:  # partial line: rewind and wait for the rest
                fh.seek(pos)
            time.sleep(poll_s)
