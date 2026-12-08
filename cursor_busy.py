"""Detect when the user is busy in Cursor (presence files + microphone)."""

from __future__ import annotations

import json
import os
import time
from pathlib import Path
from typing import Optional

_PRESENCE_FRESH_MS = 4000
_MIC_STICKY_SEC = 15.0
_mic_sticky_until = 0.0
_mic_cache_until = 0.0
_mic_cache_value = False

_MIC_REG_BASE = (
    r"Software\Microsoft\Windows\CurrentVersion\CapabilityAccessManager"
    r"\ConsentStore\microphone\NonPackaged"
)


def _presence_dir() -> Path:
    return Path.home() / ".cursor" / "telefon-presence"


def _presence_busy() -> bool:
    root = _presence_dir()
    if not root.is_dir():
        return False
    now_ms = time.time() * 1000.0
    try:
        names = list(root.iterdir())
    except OSError:
        return False
    for path in names:
        if path.suffix.lower() != ".json":
            continue
        try:
            data = json.loads(path.read_text(encoding="utf-8"))
        except (OSError, json.JSONDecodeError, TypeError):
            continue
        if not data.get("busy"):
            continue
        at = float(data.get("at") or 0)
        if now_ms - at <= _PRESENCE_FRESH_MS:
            return True
    return False


def _cursor_mic_live() -> bool:
    """True when Windows reports Cursor.exe currently capturing the microphone."""
    if os.name != "nt":
        return False
    try:
        import winreg
    except ImportError:
        return False
    try:
        key = winreg.OpenKey(winreg.HKEY_CURRENT_USER, _MIC_REG_BASE)
    except OSError:
        return False
    try:
        i = 0
        while True:
            try:
                name = winreg.EnumKey(key, i)
            except OSError:
                break
            i += 1
            lower = name.lower().replace("/", "#")
            if "cursor.exe" not in lower and "#cursor#" not in lower:
                continue
            try:
                sub = winreg.OpenKey(key, name)
            except OSError:
                continue
            try:
                start, _ = winreg.QueryValueEx(sub, "LastUsedTimeStart")
                try:
                    stop, _ = winreg.QueryValueEx(sub, "LastUsedTimeStop")
                except OSError:
                    stop = 0
            except OSError:
                continue
            finally:
                winreg.CloseKey(sub)
            # Stop == 0 means capture session still open.
            if int(start or 0) > 0 and int(stop or 0) == 0:
                return True
    finally:
        winreg.CloseKey(key)
    return False


def _cursor_mic_busy() -> bool:
    global _mic_sticky_until, _mic_cache_until, _mic_cache_value
    now = time.time()
    if now < _mic_cache_until:
        live = _mic_cache_value
    else:
        live = _cursor_mic_live()
        _mic_cache_value = live
        _mic_cache_until = now + 1.0
    if live:
        _mic_sticky_until = now + _MIC_STICKY_SEC
        return True
    return now < _mic_sticky_until


def is_cursor_busy() -> bool:
    """True when Cursor marks the user busy, or Cursor speech has the mic open."""
    return _presence_busy() or _cursor_mic_busy()


def cursor_busy_reason() -> Optional[str]:
    if _presence_busy():
        return "cursor-presence"
    if _cursor_mic_busy():
        return "cursor-microphone"
    return None
