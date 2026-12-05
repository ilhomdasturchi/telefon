"""Tee stdout/stderr to logs/aiphone.log (for windowless / Neutralino shell)."""

from __future__ import annotations

import sys
import threading
from pathlib import Path
from typing import Optional, TextIO

from app_paths import app_dir

_LOG_NAME = "aiphone.log"
_lock = threading.RLock()
_tees: list["Tee"] = []
_log_file: Optional[TextIO] = None


def log_dir() -> Path:
    d = app_dir() / "logs"
    d.mkdir(parents=True, exist_ok=True)
    return d


def log_path() -> Path:
    return log_dir() / _LOG_NAME


def _open_log_file(path: Path) -> TextIO:
    return path.open("a", encoding="utf-8", errors="replace", buffering=1)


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
    global _log_file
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
        if _tees:
            _log_file = _open_log_file(path)
    return path
