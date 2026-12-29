"""
Agente ligero de captura de pantalla Full HD para Windows.
Envía la pantalla de esta PC al servidor central por WebSocket con nitidez 4:4:4.
"""

import argparse
import asyncio
import base64
import io
import json
import queue
import socket
import struct
import subprocess
import sys
import threading
import time
import zlib
from collections.abc import Callable
from pathlib import Path

import mss
import websockets
from PIL import Image, ImageGrab

if getattr(sys, "frozen", False):
    BASE_AGENT_DIR = Path(sys.executable).resolve().parent
else:
    BASE_AGENT_DIR = Path(__file__).resolve().parent

CONFIG_PATH = BASE_AGENT_DIR / "config.json"
TOKEN_STORE_PATH = Path.home() / ".thalix_vision" / "agent_tokens.json"


def _load_device_token(server_ip: str, server_port: int, pc_id: str) -> str:
    if not TOKEN_STORE_PATH.exists():
        return ""
    try:
        data = json.loads(TOKEN_STORE_PATH.read_text(encoding="utf-8"))
        if not isinstance(data, dict):
            return ""
        exact = str(data.get(f"{server_ip}:{server_port}:{pc_id}") or "").strip()
        if exact:
            return exact
        by_pc = str(data.get(f"pc:{pc_id}") or "").strip()
        if by_pc:
            return by_pc
        suffix = f":{pc_id}"
        for k, v in data.items():
            if isinstance(k, str) and k.endswith(suffix) and str(v or "").strip():
                return str(v).strip()
        return ""
    except Exception:
        return ""


def has_saved_device_token(pc_id: str) -> bool:
    return bool(_load_device_token("", 0, pc_id.strip().lower()))


def _save_device_token(server_ip: str, server_port: int, pc_id: str, token: str) -> None:
    if not token:
        return
    try:
        TOKEN_STORE_PATH.parent.mkdir(parents=True, exist_ok=True)
        data: dict = {}
        if TOKEN_STORE_PATH.exists():
            try:
                data = json.loads(TOKEN_STORE_PATH.read_text(encoding="utf-8"))
            except Exception:
                data = {}
        data[f"{server_ip}:{server_port}:{pc_id}"] = token
        data[f"pc:{pc_id}"] = token
        TOKEN_STORE_PATH.write_text(json.dumps(data, indent=2), encoding="utf-8")
    except Exception:
        pass


def _enable_dpi_awareness() -> None:
    """Activa DPI-awareness para capturar pantallas con escalado Windows sin borrosidad."""
    try:
        import ctypes

        ctypes.windll.shcore.SetProcessDpiAwareness(2)
    except Exception:
        try:
            import ctypes

            ctypes.windll.user32.SetProcessDPIAware()
        except Exception:
            pass


def _find_rust_capture_bin() -> Path | None:
    candidates = [
        BASE_AGENT_DIR / "thalix_capture.exe",
        BASE_AGENT_DIR.parent / "thalix_capture.exe",
        BASE_AGENT_DIR.parent / "rust_engine" / "target" / "release" / "thalix_capture.exe",
    ]
    for p in candidates:
        if p.exists() and p.is_file():
            return p
    return None


def _stop_rust_capture(proc: subprocess.Popen | None) -> None:
    if proc is not None:
        try:
            proc.terminate()
            proc.wait(timeout=2)
        except Exception:
            try:
                proc.kill()
            except Exception:
                pass


def load_config() -> dict:
    defaults = {
        "server_ip": "127.0.0.1",
        "server_port": 8080,
        "pc_name": "",
        "fps": 8,
        "max_width": 1920,
        "jpeg_quality": 84,
        "lossless": False,
    }
    if CONFIG_PATH.exists():
        try:
            loaded = json.loads(CONFIG_PATH.read_text(encoding="utf-8"))
            defaults.update(loaded)
        except Exception:
            pass
    return defaults


def grab_screen_image(sct: mss.MSS) -> tuple[Image.Image, int, str]:
    """Captura el monitor principal y devuelve (PIL.Image RGB, adler32, resolucion)."""
    try:
        monitor = sct.monitors[1]
        raw = sct.grab(monitor)
        resolution = f"{raw.width}x{raw.height}"
        frame_hash = zlib.adler32(raw.bgra)
        img = Image.frombytes("RGB", raw.size, raw.bgra, "raw", "BGRX")
        return img, frame_hash, resolution
    except Exception:
        img = ImageGrab.grab().convert("RGB")
        resolution = f"{img.width}x{img.height}"
        frame_hash = zlib.adler32(img.tobytes())
        return img, frame_hash, resolution


def encode_screen_frame(
    img: Image.Image,
    max_width: int,
    quality: int,
    lossless: bool = False,
) -> tuple[str, str]:
    """Redimensiona rápido (BILINEAR) y codifica JPEG fluido de baja latencia."""
    if max_width > 0 and img.width > max_width:
        ratio = max_width / float(img.width)
        new_height = max(1, int(img.height * ratio))
        img = img.resize((max_width, new_height), Image.Resampling.BILINEAR)

    buf_jpg = io.BytesIO()
    if lossless:
        img.save(buf_jpg, format="JPEG", quality=88, subsampling=0, optimize=False)
    else:
        safe_q = max(55, min(92, int(quality)))
        img.save(buf_jpg, format="JPEG", quality=safe_q, subsampling=2, optimize=False)
    return base64.b64encode(buf_jpg.getvalue()).decode("ascii"), "jpeg"


def encode_jpeg_b64(img: Image.Image, max_width: int, quality: int) -> str:
    """Redimensiona con LANCZOS (solo si excede max_width) y codifica JPEG 4:4:4."""
    if max_width > 0 and img.width > max_width:
        ratio = max_width / float(img.width)
        new_height = max(1, int(img.height * ratio))
        img = img.resize((max_width, new_height), Image.Resampling.LANCZOS)
    buf_jpg = io.BytesIO()
    img.save(buf_jpg, format="JPEG", quality=quality, subsampling=0, optimize=True)
    return base64.b64encode(buf_jpg.getvalue()).decode("ascii")


def capture_screen_jpeg_b64(sct: mss.MSS, max_width: int, quality: int) -> tuple[str, str]:
    """Captura el monitor principal y devuelve (base64_jpeg, resolucion_original)."""
    img, _, resolution = grab_screen_image(sct)
    return encode_jpeg_b64(img, max_width, quality), resolution


class SystemAudioStreamer:
    """Captura audio del sistema en Windows (WASAPI Loopback) solo cuando el servidor lo activa."""

    def __init__(self, loop: asyncio.AbstractEventLoop, out_queue: asyncio.Queue[dict]) -> None:
        self._loop = loop
        self._out_queue = out_queue
        self._stop_ev = threading.Event()
        self._thread: threading.Thread | None = None

    def start(self) -> None:
        if self._thread and self._thread.is_alive():
            return
        self._stop_ev.clear()
        self._thread = threading.Thread(target=self._run, daemon=True)
        self._thread.start()

    def stop(self) -> None:
        self._stop_ev.set()

    def _run(self) -> None:
        try:
            import pyaudiowpatch as pyaudio  # type: ignore
        except Exception:
            return
        p = None
        stream = None
        try:
            p = pyaudio.PyAudio()
            loopback = p.get_default_wasapi_loopback()
            src_rate = int(loopback["defaultSampleRate"])
            src_ch = max(1, int(loopback["maxInputChannels"]))
            target_rate = 16000
            step = max(1.0, src_rate / float(target_rate))
            chunk_frames = max(256, int(src_rate * 0.04))
            stream = p.open(
                format=pyaudio.paInt16,
                channels=src_ch,
                rate=src_rate,
                input=True,
                input_device_index=int(loopback["index"]),
                frames_per_buffer=chunk_frames,
            )
            acc = bytearray()
            target_bytes = 640 * 2  # 40ms @ 16kHz mono PCM16
            while not self._stop_ev.is_set():
                raw = stream.read(chunk_frames, exception_on_overflow=False)
                if not raw:
                    continue
                total_samples = len(raw) // 2
                samples = struct.unpack(f"<{total_samples}h", raw)
                n_frames = total_samples // src_ch
                out_vals: list[int] = []
                pos = 0.0
                while pos < n_frames:
                    idx = int(pos) * src_ch
                    if src_ch == 1:
                        val = samples[idx]
                    else:
                        val = (samples[idx] + samples[idx + 1]) >> 1
                    out_vals.append(val)
                    pos += step
                if out_vals:
                    acc.extend(struct.pack(f"<{len(out_vals)}h", *out_vals))
                while len(acc) >= target_bytes:
                    piece = bytes(acc[:target_bytes])
                    del acc[:target_bytes]
                    msg = {
                        "type": "audio",
                        "sample_rate": target_rate,
                        "channels": 1,
                        "data": base64.b64encode(piece).decode("ascii"),
                    }
                    def _push(m: dict = msg) -> None:
                        if self._out_queue.full():
                            try:
                                self._out_queue.get_nowait()
                            except asyncio.QueueEmpty:
                                pass
                        try:
                            self._out_queue.put_nowait(m)
                        except asyncio.QueueFull:
                            pass
                    self._loop.call_soon_threadsafe(_push)
        except Exception:
            pass
        finally:
            try:
                if stream is not None:
                    stream.stop_stream()
                    stream.close()
            except Exception:
                pass
            try:
                if p is not None:
                    p.terminate()
            except Exception:
                pass


async def run_agent(
    server_ip: str,
    server_port: int,
    pc_name: str,
    fps: float,
    max_width: int,
    quality: int,
    stop_event: object = None,
    pause_event: object = None,
    on_status: Callable[[str, str], None] | None = None,
    command_queue: queue.SimpleQueue | None = None,
    lossless: bool = False,
    worker_user: str = "",
    discover_server: Callable[[int], str | None] | None = None,
    on_server_ip_changed: Callable[[str], None] | None = None,
    on_update_notice: Callable[[dict], None] | None = None,
) -> None:
    _enable_dpi_awareness()
    hostname = socket.gethostname()
    display_name = pc_name.strip() or hostname
    pc_id = hostname.lower()
    current_ip = server_ip.strip() or "127.0.0.1"
    interval = 1.0 / max(0.5, fps)

    def _stopped() -> bool:
        return bool(stop_event is not None and getattr(stop_event, "is_set", lambda: False)())

    def _paused() -> bool:
        return bool(pause_event is not None and getattr(pause_event, "is_set", lambda: False)())

    first_connect = True
    consecutive_failures = 0
    with mss.MSS() as sct:
        while not _stopped():
            ws_url = f"ws://{current_ip}:{server_port}/ws/agent"
            try:
                async with websockets.connect(
                    ws_url,
                    max_size=16 * 1024 * 1024,
                    ping_interval=15,
                    ping_timeout=10,
                    close_timeout=5,
                ) as ws:
                    consecutive_failures = 0
                    resolution = ""
                    try:
                        _, _, resolution = grab_screen_image(sct)
                    except Exception:
                        pass

                    dev_tok = _load_device_token(current_ip, server_port, pc_id)
                    await ws.send(
                        json.dumps(
                            {
                                "type": "register",
                                "pc_id": pc_id,
                                "name": display_name,
                                "hostname": hostname,
                                "resolution": resolution,
                                "device_token": dev_tok,
                                "worker_user": worker_user.strip(),
                                "re_request": first_connect,
                            }
                        )
                    )
                    first_connect = False

                    last_hash: int | None = None
                    last_frame_sent_mono = 0.0
                    audio_queue: asyncio.Queue[dict] = asyncio.Queue(maxsize=6)
                    audio_streamer = SystemAudioStreamer(asyncio.get_running_loop(), audio_queue)
                    rust_cap_proc: subprocess.Popen | None = None

                    def _ensure_rust_capture(sfu_port: int, sfu_token: str) -> None:
                        nonlocal rust_cap_proc
                        if rust_cap_proc is not None and rust_cap_proc.poll() is None:
                            return
                        if sfu_port <= 0:
                            return
                        bin_path = _find_rust_capture_bin()
                        if not bin_path:
                            return
                        ingest_url = f"ws://{current_ip}:{sfu_port}/ingest/{pc_id}"
                        if sfu_token:
                            ingest_url += f"?token={sfu_token}"
                        creation_flags = getattr(subprocess, "CREATE_NO_WINDOW", 0)
                        try:
                            rust_cap_proc = subprocess.Popen(
                                [
                                    str(bin_path),
                                    "--url",
                                    ingest_url,
                                    "--fps",
                                    str(max(15, min(60, int(fps)))),
                                    "--max-width",
                                    str(max_width),
                                ],
                                stdout=subprocess.DEVNULL,
                                stderr=subprocess.DEVNULL,
                                creationflags=creation_flags,
                            )
                            audio_streamer.stop()
                        except Exception:
                            rust_cap_proc = None

                    def _rust_capture_alive() -> bool:
                        return bool(rust_cap_proc is not None and rust_cap_proc.poll() is None)

                    async def _audio_sender() -> None:
                        try:
                            while not _stopped():
                                msg = await audio_queue.get()
                                if not _paused():
                                    await ws.send(json.dumps(msg))
                        except Exception:
                            pass

                    async def _reader() -> None:
                        nonlocal last_hash
                        try:
                            async for raw_msg in ws:
                                if not isinstance(raw_msg, str):
                                    continue
                                data = json.loads(raw_msg)
                                mtype = data.get("type")
                                if mtype == "agent_status":
                                    st = str(data.get("status") or "pending")
                                    nm = str(data.get("name") or display_name)
                                    tok = str(data.get("device_token") or "")
                                    if tok:
                                        _save_device_token(current_ip, server_port, pc_id, tok)
                                    if st == "accepted":
                                        last_hash = None
                                        sfu_p = int(data.get("sfu_port") or 0)
                                        sfu_t = str(data.get("sfu_token") or "")
                                        if sfu_p > 0:
                                            _ensure_rust_capture(sfu_p, sfu_t)
                                            async def _announce_rtc() -> None:
                                                await asyncio.sleep(1.0)
                                                if _rust_capture_alive():
                                                    try:
                                                        await ws.send(json.dumps({"type": "webrtc_ready", "ready": True}))
                                                    except Exception:
                                                        pass
                                            asyncio.create_task(_announce_rtc())
                                    else:
                                        _stop_rust_capture(rust_cap_proc)
                                        rust_cap_proc = None
                                    if on_status:
                                        on_status(st, nm)
                                elif mtype == "app_update":
                                    if on_update_notice:
                                        try:
                                            threading.Thread(target=on_update_notice, args=(data,), daemon=True).start()
                                        except Exception:
                                            pass
                                elif mtype == "audio_control":
                                    if _rust_capture_alive():
                                        audio_streamer.stop()
                                    elif bool(data.get("enabled")):
                                        audio_streamer.start()
                                    else:
                                        audio_streamer.stop()
                        except Exception:
                            pass

                    reader_task = asyncio.create_task(_reader())
                    audio_task = asyncio.create_task(_audio_sender())
                    last_hb_mono = time.monotonic()

                    try:
                        while not _stopped() and not reader_task.done():
                            if command_queue is not None:
                                while not command_queue.empty():
                                    cmd = command_queue.get_nowait()
                                    if isinstance(cmd, dict):
                                        await ws.send(json.dumps(cmd))

                            if _paused():
                                last_hash = None
                                if _rust_capture_alive():
                                    _stop_rust_capture(rust_cap_proc)
                                    rust_cap_proc = None
                                if (time.monotonic() - last_hb_mono) >= 2.0:
                                    await ws.send(json.dumps({"type": "heartbeat", "paused": True}))
                                    last_hb_mono = time.monotonic()
                                await asyncio.sleep(0.25)
                                continue

                            t0 = time.perf_counter()
                            try:
                                if _rust_capture_alive():
                                    now_mono = time.monotonic()
                                    if (now_mono - last_frame_sent_mono) >= 6.0:
                                        img, frame_hash, _ = grab_screen_image(sct)
                                        b64, fmt = await asyncio.to_thread(
                                            encode_screen_frame, img, min(960, max_width), 62, False
                                        )
                                        await ws.send(
                                            json.dumps(
                                                {
                                                    "type": "frame",
                                                    "data": b64,
                                                    "format": fmt,
                                                    "timestamp": time.time(),
                                                }
                                            )
                                        )
                                        last_hash = frame_hash
                                        last_frame_sent_mono = now_mono
                                        last_hb_mono = now_mono
                                    elif (now_mono - last_hb_mono) >= 2.0:
                                        await ws.send(json.dumps({"type": "heartbeat"}))
                                        last_hb_mono = now_mono
                                    await asyncio.sleep(0.25)
                                    continue

                                img, frame_hash, _ = grab_screen_image(sct)
                                now_mono = time.monotonic()
                                if last_hash == frame_hash and (now_mono - last_frame_sent_mono) < 3.0:
                                    if (now_mono - last_hb_mono) >= 2.0:
                                        await ws.send(json.dumps({"type": "heartbeat"}))
                                        last_hb_mono = now_mono
                                else:
                                    b64, fmt = await asyncio.to_thread(
                                        encode_screen_frame, img, max_width, quality, lossless
                                    )
                                    await ws.send(
                                        json.dumps(
                                            {
                                                "type": "frame",
                                                "data": b64,
                                                "format": fmt,
                                                "timestamp": time.time(),
                                            }
                                        )
                                    )
                                    last_hash = frame_hash
                                    last_frame_sent_mono = now_mono
                                    last_hb_mono = now_mono
                            except Exception as cap_exc:
                                await ws.send(json.dumps({"type": "heartbeat", "error": str(cap_exc)}))
                            elapsed = time.perf_counter() - t0
                            await asyncio.sleep(max(0.004, interval - elapsed))
                    finally:
                        _stop_rust_capture(rust_cap_proc)
                        rust_cap_proc = None
                        audio_streamer.stop()
                        reader_task.cancel()
                        audio_task.cancel()
                        try:
                            await reader_task
                        except (asyncio.CancelledError, Exception):
                            pass
                        try:
                            await audio_task
                        except (asyncio.CancelledError, Exception):
                            pass
                if not _stopped():
                    await asyncio.sleep(1.5)
            except Exception:
                if _stopped():
                    break
                consecutive_failures += 1
                if on_status:
                    on_status("offline", display_name)
                if discover_server is not None and consecutive_failures >= 2 and (consecutive_failures % 2 == 0):
                    try:
                        found_ip = await asyncio.to_thread(discover_server, server_port)
                        if found_ip and found_ip.strip() and found_ip.strip() != current_ip:
                            current_ip = found_ip.strip()
                            consecutive_failures = 0
                            if on_server_ip_changed:
                                try:
                                    on_server_ip_changed(current_ip)
                                except Exception:
                                    pass
                            continue
                    except Exception:
                        pass
                await asyncio.sleep(1.5)


def main() -> None:
    _enable_dpi_awareness()
    if sys.stdout is None:
        log_file = open(BASE_AGENT_DIR / "agent.log", "a", encoding="utf-8")
        sys.stdout = log_file  # type: ignore[assignment]
        sys.stderr = log_file  # type: ignore[assignment]

    cfg = load_config()
    parser = argparse.ArgumentParser(description="Agente de Pantalla Control")
    parser.add_argument("--server", default=cfg["server_ip"], help="IP del servidor")
    parser.add_argument("--port", type=int, default=cfg["server_port"], help="Puerto del servidor")
    parser.add_argument("--name", default=cfg["pc_name"], help="Nombre visible de esta PC")
    parser.add_argument("--fps", type=float, default=cfg["fps"], help="Cuadros por segundo")
    parser.add_argument("--width", type=int, default=cfg["max_width"], help="Ancho máximo de imagen")
    parser.add_argument("--quality", type=int, default=cfg["jpeg_quality"], help="Calidad JPEG (1-95)")
    args = parser.parse_args()

    asyncio.run(
        run_agent(
            server_ip=args.server,
            server_port=args.port,
            pc_name=args.name,
            fps=args.fps,
            max_width=args.width,
            quality=args.quality,
            lossless=bool(cfg.get("lossless", True)),
        )
    )


if __name__ == "__main__":
    main()
