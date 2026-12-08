"""Tee stdout/stderr to logs/aiphone.log (for windowless / Neutralino shell)."""

from __future__ import annotations

import sys
import threading
from pathlib import Path
from typing import Optional, TextIO

from app_paths import app_dir

_LOG_NAME = "aiphone.log"
# UI keeps 1000 lines. Allow a short overshoot so we don't rewrite the file on every line.
_MAX_LOG_LINES = 1000
_TRIM_OVERSHOOT = 100
_MAX_LOG_BYTES = 1_500_000
_lock = threading.RLock()
_tees: list["Tee"] = []
_log_file: Optional[TextIO] = None
_line_count = 0


def log_dir() -> Path:
    d = app_dir() / "logs"
    d.mkdir(parents=True, exist_ok=True)
    return d


def log_path() -> Path:
    return log_dir() / _LOG_NAME


def _open_log_file(path: Path) -> TextIO:
    return path.open("a", encoding="utf-8", errors="replace", buffering=1)


def _read_tail_lines(path: Path, max_lines: int) -> list[str]:
    """Last max_lines of a log, reading from the end so a huge file stays on disk."""
    size = path.stat().st_size
    if size <= 0 or max_lines <= 0:
        return []
    with path.open("rb") as handle:
        chunk = 8192
        data = b""
        pos = size
        while pos > 0 and data.count(b"\n") <= max_lines:
            step = min(chunk, pos)
            pos -= step
            handle.seek(pos)
            data = handle.read(step) + data
            chunk = min(chunk * 2, 1024 * 1024)
        if pos > 0:
            newline = data.find(b"\n")
            if newline >= 0:
                data = data[newline + 1 :]
    lines = data.decode("utf-8", errors="replace").splitlines()
    if len(lines) > max_lines:
        return lines[-max_lines:]
    return lines


def _shrink_log_file(path: Path) -> int:
    """Leave at most _MAX_LOG_LINES. Returns how many newlines remain."""
    if not path.exists():
        return 0
    size = path.stat().st_size
    if size <= 0:
        return 0
    if size <= 256 * 1024:
        text = path.read_text(encoding="utf-8", errors="replace")
        lines = text.splitlines()
        if len(lines) <= _MAX_LOG_LINES:
            return text.count("\n")
    else:
        lines = _read_tail_lines(path, _MAX_LOG_LINES)
    kept = "\n".join(lines[-_MAX_LOG_LINES:])
    if kept:
        kept += "\n"
    path.write_text(kept, encoding="utf-8")
    return kept.count("\n")


def _shrink_open_log() -> None:
    """Close, keep the last 1000 lines, reopen. Caller holds _lock."""
    global _log_file, _line_count
    path = log_path()
    if _log_file is not None:
        try:
            _log_file.flush()
        except Exception:
            pass
        try:
            _log_file.close()
        except Exception:
            pass
        _log_file = None
    try:
        _line_count = _shrink_log_file(path)
    except Exception:
        _line_count = 0
    if _tees:
        try:
            _log_file = _open_log_file(path)
        except Exception:
            _log_file = None


class Tee:
    """Write to original stream (if any) and a shared log file."""

    def __init__(self, stream: Optional[TextIO]) -> None:
        self._stream = stream

    def write(self, data: str) -> int:
        if self._stream is not None:
            try:
                self._stream.write(data)
                self._stream.flush()
            except Exception:
                pass
        with _lock:
            if _log_file is not None:
                try:
                    _log_file.write(data)
                    _log_file.flush()
                except Exception:
                    pass
                global _line_count
                if isinstance(data, str):
                    _line_count += data.count("\n")
                too_big = False
                try:
                    too_big = _log_file is not None and _log_file.tell() > _MAX_LOG_BYTES
                except Exception:
                    too_big = False
                if _line_count > _MAX_LOG_LINES + _TRIM_OVERSHOOT or too_big:
                    _shrink_open_log()
        return len(data) if isinstance(data, str) else 0

    def flush(self) -> None:
        if self._stream is not None:
            try:
                self._stream.flush()
            except Exception:
                pass
        with _lock:
            if _log_file is not None:
                try:
                    _log_file.flush()
                except Exception:
                    pass

    def isatty(self) -> bool:
        if self._stream is None:
            return False
        try:
            return bool(self._stream.isatty())
        except Exception:
            return False

    def fileno(self) -> int:
        if self._stream is None:
            raise OSError("no underlying stream")
        return self._stream.fileno()

    def close(self) -> None:
        # Shared log file is closed via clear_log / process exit.
        pass


def setup_file_logging() -> Path:
    """Install stdout/stderr tees. Idempotent. Returns log path."""
    global _log_file
    path = log_path()
    with _lock:
        if _tees:
            return path
        # Windowless builds often have stdout/stderr = None — log file still works.
        global _line_count
        try:
            _line_count = _shrink_log_file(path)
        except Exception:
            _line_count = 0
        base_out = sys.__stdout__ if sys.__stdout__ is not None else sys.stdout
        base_err = sys.__stderr__ if sys.__stderr__ is not None else sys.stderr
        _log_file = _open_log_file(path)
        out = Tee(base_out)
        err = Tee(base_err)
        _tees.extend([out, err])
        sys.stdout = out  # type: ignore[assignment]
        sys.stderr = err  # type: ignore[assignment]
    print(f"[log] writing to {path}", flush=True)
    return path


def clear_log() -> Path:
    """Truncate aiphone.log and reopen the shared tee handle so clears stick."""
    global _log_file, _line_count
    path = log_path()
    path.parent.mkdir(parents=True, exist_ok=True)
    with _lock:
        if _log_file is not None:
            try:
                _log_file.flush()
            except Exception:
                pass
            try:
                _log_file.close()
            except Exception:
                pass
            _log_file = None
        path.write_text("", encoding="utf-8")
        _line_count = 0
        if _tees:
            _log_file = _open_log_file(path)
    return path
