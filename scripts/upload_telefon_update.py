"""Upload dist update artifacts to marvar.id SFTP /telefon/ (fast path)."""

from __future__ import annotations

import hashlib
import os
import sys
import time
from pathlib import Path

from dotenv import load_dotenv

try:
    import paramiko
except ImportError as exc:  # pragma: no cover
    raise SystemExit("Install paramiko: python -m pip install paramiko") from exc

ROOT = Path(__file__).resolve().parents[1]

# Large windows help, but some SFTP servers drop the connection if too aggressive.
_WINDOW = 8 * 1024 * 1024
_PACKET = 32 * 1024
_CHUNK = 256 * 1024
_PUT_RETRIES = 3


def _sha256(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as f:
        while True:
            chunk = f.read(1024 * 1024)
            if not chunk:
                break
            h.update(chunk)
    return h.hexdigest()


def _ensure_remote_dir(sftp: paramiko.SFTPClient, remote_dir: str) -> None:
    parts = [p for p in remote_dir.split("/") if p]
    cur = ""
    for part in parts:
        cur += "/" + part
        try:
            sftp.stat(cur)
        except FileNotFoundError:
            sftp.mkdir(cur)
            print(f"mkdir {cur}", flush=True)


def _remote_text(sftp: paramiko.SFTPClient, remote: str) -> str | None:
    try:
        with sftp.open(remote, "r") as rf:
            return rf.read().decode("utf-8", errors="replace").strip()
    except FileNotFoundError:
        return None


def _put_bytes(sftp: paramiko.SFTPClient, data: bytes, remote: str) -> None:
    tmp = f"{remote}.part"
    try:
        try:
            sftp.remove(tmp)
        except FileNotFoundError:
            pass
        with sftp.file(tmp, "wb") as rf:
            rf.set_pipelined(True)
            rf.write(data)
        try:
            sftp.remove(remote)
        except FileNotFoundError:
            pass
        sftp.rename(tmp, remote)
    except Exception:
        try:
            sftp.remove(tmp)
        except Exception:
            pass
        raise


def _put_file(sftp: paramiko.SFTPClient, local: Path, remote: str) -> None:
    tmp = f"{remote}.part"
    size = local.stat().st_size
    t0 = time.perf_counter()
    last_pct = -1
    transferred = 0

    try:
        try:
            sftp.remove(tmp)
        except FileNotFoundError:
            pass

        with local.open("rb") as lf, sftp.file(tmp, "wb") as rf:
            rf.set_pipelined(True)
            while True:
                chunk = lf.read(_CHUNK)
                if not chunk:
                    break
                rf.write(chunk)
                transferred += len(chunk)
                pct = int(transferred * 100 / max(size, 1))
                if pct >= last_pct + 10 or transferred >= size:
                    last_pct = pct
                    print(
                        f"  {local.name}: {pct}% ({transferred / (1024 * 1024):.1f} MB)",
                        flush=True,
                    )

        try:
            sftp.remove(remote)
        except FileNotFoundError:
            pass
        sftp.rename(tmp, remote)
    except Exception:
        try:
            sftp.remove(tmp)
        except Exception:
            pass
        raise

    elapsed = max(time.perf_counter() - t0, 0.001)
    mb = size / (1024 * 1024)
    print(f"put {local.name} -> {remote} ({mb:.1f} MB, {mb / elapsed:.1f} MB/s)", flush=True)


def main() -> int:
    load_dotenv(ROOT / ".env", override=True)
    host = (os.environ.get("TELEFON_SFTP_HOST") or "").strip()
    port = int((os.environ.get("TELEFON_SFTP_PORT") or "2022").strip() or "2022")
    user = (os.environ.get("TELEFON_SFTP_USER") or "").strip()
    password = os.environ.get("TELEFON_SFTP_PASSWORD") or ""
    remote_dir = (os.environ.get("TELEFON_SFTP_REMOTE_DIR") or "/telefon").strip().rstrip("/") or "/telefon"
    base = (os.environ.get("TELEFON_UPDATE_BASE_URL") or "https://marvar.id/media/telefon").strip().rstrip("/")

    if not host or not user or not password:
        print("Missing TELEFON_SFTP_HOST / TELEFON_SFTP_USER / TELEFON_SFTP_PASSWORD in .env", file=sys.stderr)
        return 1

    # Large payloads first; manifest last.
    # (name, skip_if_hash_matches)
    files = [
        ("telefon.zip", True),
        ("telefon.exe", True),
        ("update.json", True),
    ]

    prepared: list[tuple[Path, str, bool, str]] = []
    for name, skip_same in files:
        path = ROOT / "dist" / name
        if not path.is_file():
            print(f"Missing {path} - run npm run build first", file=sys.stderr)
            return 1
        digest = _sha256(path)
        prepared.append((path, f"{remote_dir}/{name}", skip_same, digest))

    t0 = time.perf_counter()
    transport = paramiko.Transport((host, port))
    transport.default_window_size = _WINDOW
    transport.default_max_packet_size = _PACKET
    try:
        transport.connect(username=user, password=password)
        transport.packetizer.REKEY_BYTES = pow(2, 40)
        transport.packetizer.REKEY_PACKETS = pow(2, 40)
        sftp = paramiko.SFTPClient.from_transport(transport)
        assert sftp is not None
        try:
            sftp.get_channel().settimeout(180)
            _ensure_remote_dir(sftp, remote_dir)

            for local, remote, skip_same, digest in prepared:
                sidecar = f"{remote}.sha256"
                if skip_same and _remote_text(sftp, sidecar) == digest:
                    mb = local.stat().st_size / (1024 * 1024)
                    print(f"skip {local.name} (sha256 match, {mb:.1f} MB)", flush=True)
                    continue

                print(f"uploading {local.name}...", flush=True)
                last_err: Exception | None = None
                for attempt in range(1, _PUT_RETRIES + 1):
                    try:
                        _put_file(sftp, local, remote)
                        _put_bytes(sftp, (digest + "\n").encode("ascii"), sidecar)
                        last_err = None
                        break
                    except Exception as err:  # noqa: BLE001 — retry transient SFTP drops
                        last_err = err
                        print(f"  retry {attempt}/{_PUT_RETRIES}: {err}", flush=True)
                        time.sleep(1.5 * attempt)
                        try:
                            sftp.close()
                        except Exception:
                            pass
                        try:
                            transport.close()
                        except Exception:
                            pass
                        transport = paramiko.Transport((host, port))
                        transport.default_window_size = _WINDOW
                        transport.default_max_packet_size = _PACKET
                        transport.connect(username=user, password=password)
                        transport.packetizer.REKEY_BYTES = pow(2, 40)
                        transport.packetizer.REKEY_PACKETS = pow(2, 40)
                        sftp = paramiko.SFTPClient.from_transport(transport)
                        assert sftp is not None
                        sftp.get_channel().settimeout(180)
                if last_err is not None:
                    raise last_err
        finally:
            sftp.close()
    finally:
        transport.close()

    print(f"Done in {time.perf_counter() - t0:.1f}s. Clients check: {base}/update.json", flush=True)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
