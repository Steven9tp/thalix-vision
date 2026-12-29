"""
Aplicación unificada Thalix Vision para Windows.
Separa estrictamente los roles Administrador y Cliente con captura Full HD.
"""

import argparse
import asyncio
import ctypes
import json
import os
import platform
import queue
import socket
import subprocess
import sys
import threading
import time
import urllib.error
import urllib.request
from urllib.parse import quote
import webbrowser
from concurrent.futures import ThreadPoolExecutor, as_completed
from pathlib import Path
from typing import Any

import uvicorn
from fastapi import Body, FastAPI, HTTPException, Request
from fastapi.responses import FileResponse, JSONResponse, Response
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel


def _enable_dpi_awareness() -> None:
    try:
        ctypes.windll.shcore.SetProcessDpiAwareness(2)
    except Exception:
        try:
            ctypes.windll.user32.SetProcessDPIAware()
        except Exception:
            pass


_enable_dpi_awareness()

if getattr(sys, "frozen", False):
    EXE_DIR = Path(sys.executable).resolve().parent
    APP_ROOT = Path(getattr(sys, "_MEIPASS", EXE_DIR))
    if not (APP_ROOT / "server" / "static").exists() and (EXE_DIR / "_internal" / "server" / "static").exists():
        APP_ROOT = EXE_DIR / "_internal"
    elif not (APP_ROOT / "server" / "static").exists() and (EXE_DIR / "server" / "static").exists():
        APP_ROOT = EXE_DIR
    APP_LAUNCHER_DIR = APP_ROOT / "app_launcher" if (APP_ROOT / "app_launcher").exists() else APP_ROOT
else:
    APP_LAUNCHER_DIR = Path(__file__).resolve().parent
    APP_ROOT = APP_LAUNCHER_DIR.parent
    EXE_DIR = APP_LAUNCHER_DIR

USER_STATE_DIR = Path.home() / ".thalix_vision"
USER_STATE_DIR.mkdir(parents=True, exist_ok=True)
LOCAL_CONFIG_FILE = USER_STATE_DIR / "local_config.json"

SERVER_SCRIPT = APP_ROOT / "server" / "main.py"
AGENT_SCRIPT = APP_ROOT / "agent" / "agent.py"
STATIC_DIR = APP_ROOT / "server" / "static"
if (APP_LAUNCHER_DIR / "ui.html").exists():
    UI_HTML_FILE = APP_LAUNCHER_DIR / "ui.html"
elif (APP_ROOT / "app_launcher" / "ui.html").exists():
    UI_HTML_FILE = APP_ROOT / "app_launcher" / "ui.html"
else:
    UI_HTML_FILE = APP_ROOT / "ui.html"
ICON_PATH = STATIC_DIR / "thalix-logo.ico"

LOCAL_PORT = 8099
STARTUP_LNK_NAME = "Thalix Vision.lnk"
LEGACY_STARTUP_LNK_NAME = "ThalixVision.lnk"

QUALITY_PRESETS: dict[str, tuple[int, int, float, bool]] = {
    "balanced": (1600, 76, 18.0, False),
    "ultra": (1920, 86, 14.0, False),
    "fast": (1280, 70, 22.0, False),
}

app = FastAPI(title="Thalix Vision App", version="4.0.0")

# Seguridad de la API local (127.0.0.1:8099):
# - Solo responde si el Host es 127.0.0.1/localhost (bloquea DNS rebinding).
# - Las paginas de otros sitios web NO pueden llamar a la API local.
# - El panel del servidor configurado solo puede consultar /api/local/ping y cerrar sesion.
LOCAL_HOSTS = {f"127.0.0.1:{LOCAL_PORT}", f"localhost:{LOCAL_PORT}"}
LAUNCHER_ORIGINS = {f"http://127.0.0.1:{LOCAL_PORT}", f"http://localhost:{LOCAL_PORT}"}
CROSS_ORIGIN_PATHS = {
    "/api/local/ping",
    "/api/local/state",
    "/api/local/server/power",
    "/api/local/admin/options",
    "/api/local/toggle-pause",
    "/api/local/autostart",
    "/api/local/discover",
    "/api/local/ping-server",
    "/api/local/switch-server",
    "/api/local/credentials",
    "/api/local/logout",
    "/api/local/check-update",
    "/api/local/apply-update",
}


def _server_panel_origins() -> set[str]:
    origins: set[str] = set()
    try:
        cfg = load_local_config()
        ports = {int(cfg.get("server_port", 8080) or 8080)}
        hosts = {"127.0.0.1", "localhost", str(cfg.get("server_ip") or ""), *get_lan_ips()}
        if current_local_session:
            hosts.add(str(current_local_session.get("server_ip") or ""))
            ports.add(int(current_local_session.get("server_port") or 8080))
        for h in hosts:
            if h:
                for p in ports:
                    origins.add(f"http://{h}:{p}")
    except Exception:
        pass
    return origins


@app.middleware("http")
async def add_security_and_cache_headers(request: Request, call_next: Any) -> Any:
    host = (request.headers.get("host") or "").lower()
    if host not in LOCAL_HOSTS:
        return JSONResponse({"detail": "Host no permitido."}, status_code=403)

    origin = request.headers.get("origin")
    cors_ok = False
    if origin and origin not in LAUNCHER_ORIGINS:
        path = request.url.path
        if path.startswith("/api/"):
            if path not in CROSS_ORIGIN_PATHS or origin not in _server_panel_origins():
                return JSONResponse({"detail": "Origen no permitido."}, status_code=403)
            cors_ok = True

    if request.method == "OPTIONS" and cors_ok:
        response: Any = Response(status_code=204)
        response.headers["Access-Control-Allow-Methods"] = "GET, POST, OPTIONS"
        response.headers["Access-Control-Allow-Headers"] = "Content-Type"
    else:
        response = await call_next(request)

    if cors_ok and origin:
        response.headers["Access-Control-Allow-Origin"] = origin
        response.headers["Access-Control-Allow-Private-Network"] = "true"
        response.headers["Vary"] = "Origin"
    response.headers["X-Frame-Options"] = "DENY"
    if request.url.path == "/" or request.url.path.startswith("/static/"):
        response.headers["Cache-Control"] = "no-store, no-cache, must-revalidate, max-age=0"
    return response


app.mount("/static", StaticFiles(directory=str(STATIC_DIR)), name="static")

if str(APP_ROOT) not in sys.path:
    sys.path.insert(0, str(APP_ROOT))

try:
    from version import APP_VERSION  # noqa: E402
except Exception:
    APP_VERSION = "7.2.0"

GITHUB_REPO = os.environ.get("THALIX_GITHUB_REPO", "Steven9tp/thalix-vision").strip() or "Steven9tp/thalix-vision"
_gh_pc_cache: dict[str, Any] = {"ts": 0.0, "data": None}


def _fetch_github_pc_release(force: bool = False) -> dict[str, Any] | None:
    now = time.time()
    if not force and (now - float(_gh_pc_cache.get("ts") or 0.0)) < 300.0:
        return _gh_pc_cache.get("data")
    url = f"https://api.github.com/repos/{GITHUB_REPO}/releases/latest"
    req = urllib.request.Request(
        url,
        headers={"Accept": "application/vnd.github+json", "User-Agent": "Thalix-Vision-Updater/7.1"},
        method="GET",
    )
    try:
        with urllib.request.urlopen(req, timeout=3.5) as resp:
            raw = json.loads(resp.read().decode("utf-8", errors="ignore"))
        tag = str(raw.get("tag_name") or "").strip().lstrip("vV")
        notes = str(raw.get("body") or "").strip()[:240]
        for a in raw.get("assets") or []:
            aname = str(a.get("name") or "").lower()
            dl = str(a.get("browser_download_url") or "").strip()
            if aname.endswith(".exe") and dl:
                parsed = {"available": True, "version": tag, "download_url": dl, "size": int(a.get("size") or 0), "notes": notes, "source": "github"}
                _gh_pc_cache["ts"] = now
                _gh_pc_cache["data"] = parsed
                return parsed
    except Exception:
        _gh_pc_cache["ts"] = now - 240.0
    return _gh_pc_cache.get("data")


def _version_tuple(v: str) -> tuple[int, ...]:
    nums: list[int] = []
    for part in str(v or "").strip().lstrip("vV").split("."):
        digits = "".join(ch for ch in part if ch.isdigit())
        nums.append(int(digits) if digits else 0)
    return tuple(nums or [0])

server_instance: uvicorn.Server | None = None
server_thread: threading.Thread | None = None
https_server_instance: uvicorn.Server | None = None
https_server_thread: threading.Thread | None = None
server_running_port: int = 0
sfu_process: subprocess.Popen | None = None
auth_process: subprocess.Popen | None = None
SFU_SECRET_FILE = USER_STATE_DIR / "sfu_secret.txt"


def _find_rust_binary(name: str) -> Path | None:
    candidates = [
        EXE_DIR / name,
        APP_ROOT / name,
        APP_ROOT / "rust_engine" / "target" / "release" / name,
    ]
    for p in candidates:
        if p.exists() and p.is_file():
            return p
    return None


def _get_or_create_sfu_secret() -> str:
    try:
        if SFU_SECRET_FILE.exists():
            val = SFU_SECRET_FILE.read_text(encoding="utf-8").strip()
            if len(val) >= 16:
                return val
        import secrets as _sec
        val = _sec.token_hex(24)
        SFU_SECRET_FILE.write_text(val, encoding="utf-8")
        return val
    except Exception:
        return "thalix-local-sfu-secret"


def _start_auth(port: int) -> None:
    global auth_process
    _stop_auth()
    auth_bin = _find_rust_binary("thalix_auth.exe")
    if not auth_bin:
        os.environ["THALIX_AUTH_PORT"] = "0"
        return
    auth_port = port + 3
    secret = _get_or_create_sfu_secret()
    data_dir = str(USER_STATE_DIR / "data")
    os.environ["THALIX_AUTH_PORT"] = str(auth_port)
    os.environ["THALIX_AUTH_SECRET"] = secret
    os.environ["THALIX_DATA_DIR"] = data_dir
    os.environ["THALIX_SERVER_PORT"] = str(port)
    env = os.environ.copy()
    creation_flags = getattr(subprocess, "CREATE_NO_WINDOW", 0)
    try:
        auth_process = subprocess.Popen(
            [str(auth_bin)],
            env=env,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            creationflags=creation_flags,
        )
        for _ in range(25):
            if is_port_open("127.0.0.1", auth_port):
                break
            time.sleep(0.08)
    except Exception:
        auth_process = None
        os.environ["THALIX_AUTH_PORT"] = "0"


def _stop_auth() -> None:
    global auth_process
    proc = auth_process
    auth_process = None
    os.environ["THALIX_AUTH_PORT"] = "0"
    if proc is not None:
        try:
            proc.terminate()
            proc.wait(timeout=2)
        except Exception:
            try:
                proc.kill()
            except Exception:
                pass


def _start_sfu(port: int) -> None:
    global sfu_process
    _stop_sfu()
    _stop_auth()
    sfu_bin = _find_rust_binary("thalix_sfu.exe")
    if not sfu_bin:
        os.environ["THALIX_SFU_PORT"] = "0"
        return
    sfu_http = port + 1
    sfu_udp = port + 2
    sfu_media_udp = port + 5
    secret = _get_or_create_sfu_secret()
    os.environ["THALIX_SFU_PORT"] = str(sfu_http)
    os.environ["THALIX_SFU_UDP_PORT"] = str(sfu_udp)
    os.environ["THALIX_SFU_MEDIA_UDP_PORT"] = str(sfu_media_udp)
    os.environ["THALIX_SFU_SECRET"] = secret
    creation_flags = getattr(subprocess, "CREATE_NO_WINDOW", 0)
    try:
        sfu_process = subprocess.Popen(
            [
                str(sfu_bin),
                "--http-port",
                str(sfu_http),
                "--udp-port",
                str(sfu_udp),
                "--media-udp-port",
                str(sfu_media_udp),
                "--secret",
                secret,
            ],
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            creationflags=creation_flags,
        )
    except Exception:
        sfu_process = None
        os.environ["THALIX_SFU_PORT"] = "0"


def _stop_sfu() -> None:
    global sfu_process
    proc = sfu_process
    sfu_process = None
    os.environ["THALIX_SFU_PORT"] = "0"
    if proc is not None:
        try:
            proc.terminate()
            proc.wait(timeout=2)
        except Exception:
            try:
                proc.kill()
            except Exception:
                pass
agent_stop_event: threading.Event | None = None
agent_pause_event: threading.Event | None = None
explicit_logout: bool = False
agent_command_queue: queue.SimpleQueue | None = None
agent_thread: threading.Thread | None = None
agent_remote_status: str = "offline"
agent_remote_name: str = ""
current_local_session: dict[str, Any] | None = None
tray_icon: Any = None


def is_agent_active() -> bool:
    return bool(agent_thread is not None and agent_thread.is_alive())


def get_pythonw_exe() -> str:
    exe = Path(sys.executable)
    pyw = exe.parent / "pythonw.exe"
    return str(pyw if pyw.exists() else exe)


def get_startup_lnk_path() -> Path:
    appdata = os.environ.get("APPDATA", "")
    return Path(appdata) / "Microsoft" / "Windows" / "Start Menu" / "Programs" / "Startup" / STARTUP_LNK_NAME


def is_autostart_enabled() -> bool:
    lnk = get_startup_lnk_path()
    legacy = lnk.parent / LEGACY_STARTUP_LNK_NAME
    return lnk.exists() or legacy.exists()


def set_autostart(enabled: bool) -> bool:
    lnk = get_startup_lnk_path()
    legacy = lnk.parent / LEGACY_STARTUP_LNK_NAME
    if not enabled:
        try:
            if lnk.exists():
                lnk.unlink()
            if legacy.exists():
                legacy.unlink()
            return True
        except Exception:
            return False

    try:
        lnk.parent.mkdir(parents=True, exist_ok=True)
        ico = str(ICON_PATH) if ICON_PATH.exists() else ""
        if getattr(sys, "frozen", False):
            target_exe = str(Path(sys.executable).resolve())
            args_str = "--silent"
            work_dir = str(EXE_DIR)
        else:
            target_exe = get_pythonw_exe()
            script_path = str(Path(__file__).resolve())
            args_str = f'`"{script_path}`" --silent'
            work_dir = str(APP_LAUNCHER_DIR)
        ps_cmd = (
            f'$ws = New-Object -ComObject WScript.Shell; '
            f'$s = $ws.CreateShortcut("{lnk}"); '
            f'$s.TargetPath = "{target_exe}"; '
            f'$s.Arguments = "{args_str}"; '
            f'$s.WorkingDirectory = "{work_dir}"; '
            + (f'$s.IconLocation = "{ico}"; ' if ico else "")
            + '$s.Save()'
        )
        subprocess.run(
            ["powershell", "-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", ps_cmd],
            check=True,
            creationflags=subprocess.CREATE_NO_WINDOW,
        )
        return True
    except Exception:
        return False


def _infer_quality_preset(max_width: int, quality: int, lossless: bool = False) -> str:
    if lossless and max_width >= 1800:
        return "ultra"
    if max_width >= 1600:
        return "balanced"
    return "fast"


def load_local_config() -> dict[str, Any]:
    defaults: dict[str, Any] = {
        "server_ip": "127.0.0.1",
        "server_port": 8080,
        "is_local_server": False,
        "dedicated_server_host": False,
        "share_server_screen": False,
        "pc_name": socket.gethostname(),
        "fps": 18.0,
        "max_width": 1600,
        "jpeg_quality": 76,
        "lossless": False,
        "quality_preset": "balanced",
        "quality_v41_migrated": True,
        "remember_credentials": False,
        "saved_role": "",
        "saved_user": "",
        "saved_password": "",
    }
    if LOCAL_CONFIG_FILE.exists():
        try:
            data = json.loads(LOCAL_CONFIG_FILE.read_text(encoding="utf-8"))
            if isinstance(data, dict):
                defaults.update(data)
        except Exception:
            pass
    # Migrar configuraciones previas a perfil JPEG fluido (18 FPS)
    if not defaults.get("quality_v41_migrated"):
        defaults["quality_v41_migrated"] = True
        preset_key = str(defaults.get("quality_preset") or "balanced")
        if preset_key not in QUALITY_PRESETS:
            preset_key = "balanced"
        mw, jq, fps_v, ll = QUALITY_PRESETS[preset_key]
        defaults["max_width"] = mw
        defaults["jpeg_quality"] = jq
        defaults["fps"] = fps_v
        defaults["lossless"] = ll
        defaults["quality_preset"] = preset_key
    if defaults.get("saved_role") not in {"", "admin"}:
        defaults["saved_role"] = "client"
    return defaults


def save_local_config(cfg: dict[str, Any]) -> None:
    LOCAL_CONFIG_FILE.write_text(json.dumps(cfg, indent=2, ensure_ascii=False), encoding="utf-8")


def get_lan_ips() -> list[str]:
    ips: list[str] = []
    for probe_ip in ("8.8.8.8", "192.168.1.1", "10.0.0.1"):
        try:
            with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as s:
                s.connect((probe_ip, 80))
                ip = s.getsockname()[0]
                if ip and not ip.startswith("127.") and not ip.startswith("169.254.") and ip not in ips:
                    ips.append(ip)
                    break
        except OSError:
            pass
    try:
        hostname = socket.gethostname()
        for info in socket.getaddrinfo(hostname, None, socket.AF_INET):
            ip = info[4][0]
            if not ip.startswith("127.") and not ip.startswith("169.254.") and ip not in ips:
                ips.append(ip)
    except OSError:
        pass
    return ips or ["127.0.0.1"]


def get_system_pc_info() -> dict[str, Any]:
    """Obtiene información real de hardware y red de esta PC Windows."""
    ram_total_gb = 0.0
    ram_used_pct = 0
    try:
        class MEMORYSTATUSEX(ctypes.Structure):
            _fields_ = [
                ("dwLength", ctypes.c_ulong),
                ("dwMemoryLoad", ctypes.c_ulong),
                ("ullTotalPhys", ctypes.c_ulonglong),
                ("ullAvailPhys", ctypes.c_ulonglong),
                ("ullTotalPageFile", ctypes.c_ulonglong),
                ("ullAvailPageFile", ctypes.c_ulonglong),
                ("ullTotalVirtual", ctypes.c_ulonglong),
                ("ullAvailVirtual", ctypes.c_ulonglong),
                ("sullAvailExtendedVirtual", ctypes.c_ulonglong),
            ]

        mem = MEMORYSTATUSEX()
        mem.dwLength = ctypes.sizeof(MEMORYSTATUSEX)
        if ctypes.windll.kernel32.GlobalMemoryStatusEx(ctypes.byref(mem)):
            ram_total_gb = round(mem.ullTotalPhys / (1024**3), 1)
            ram_used_pct = int(mem.dwMemoryLoad)
    except Exception:
        pass

    screen_res = "Desconocida"
    try:
        user32 = ctypes.windll.user32
        screen_res = f"{user32.GetSystemMetrics(0)} x {user32.GetSystemMetrics(1)}"
    except Exception:
        pass

    return {
        "hostname": socket.gethostname(),
        "lan_ips": get_lan_ips(),
        "os": f"{platform.system()} {platform.release()}",
        "arch": platform.machine(),
        "cpu_cores": os.cpu_count() or 1,
        "ram_total_gb": ram_total_gb,
        "ram_used_pct": ram_used_pct,
        "resolution": screen_res,
    }


def is_port_open(host: str, port: int) -> bool:
    try:
        with socket.create_connection((host, port), timeout=0.6):
            return True
    except OSError:
        return False


def is_thalix_server(host: str, port: int) -> bool:
    try:
        with urllib.request.urlopen(f"http://{host}:{port}/api/health", timeout=1.2) as resp:
            data = json.loads(resp.read().decode("utf-8"))
            return bool(data.get("ok") and data.get("service") == "Thalix Vision")
    except Exception:
        return False


def is_own_server_running() -> bool:
    return bool(server_instance is not None and server_thread is not None and server_thread.is_alive())


def start_local_server(port: int = 8080) -> bool:
    """Enciende el servidor dentro de esta aplicacion. Devuelve True si queda activo."""
    global server_instance, server_thread, https_server_instance, https_server_thread, server_running_port
    if is_own_server_running() and server_running_port == port:
        return True
    if is_own_server_running() and server_running_port != port:
        stop_local_server()
    if is_port_open("127.0.0.1", port):
        # Ya hay algo en ese puerto: solo sirve si es un servidor Thalix Vision.
        return is_thalix_server("127.0.0.1", port)

    from server import main as server_mod

    _start_auth(port)
    _start_sfu(port)
    server_mod.set_server_port(port)
    cfg_kwargs: dict[str, Any] = dict(
        host="0.0.0.0",
        port=port,
        log_config=None,
        ws_ping_interval=15.0,
        ws_ping_timeout=20.0,
        ws_per_message_deflate=False,
        ws_max_queue=8,
    )
    try:
        cfg = uvicorn.Config(server_mod.app, timeout_graceful_shutdown=2, **cfg_kwargs)
    except TypeError:
        cfg = uvicorn.Config(server_mod.app, **cfg_kwargs)
    server_instance = uvicorn.Server(cfg)
    server_thread = threading.Thread(target=server_instance.run, daemon=True)
    server_thread.start()
    server_running_port = port

    https_port = 8443 if port == 8080 else (port + 363)
    os.environ["THALIX_HTTPS_PORT"] = str(https_port)
    try:
        from server.tls_helper import ensure_local_tls_cert
        cert_file, key_file = ensure_local_tls_cert(USER_STATE_DIR / "certs", get_lan_ips())
        https_cfg = uvicorn.Config(
            server_mod.app,
            host="0.0.0.0",
            port=https_port,
            ssl_certfile=str(cert_file),
            ssl_keyfile=str(key_file),
            log_config=None,
            ws_ping_interval=15.0,
            ws_ping_timeout=20.0,
            ws_per_message_deflate=False,
            ws_max_queue=8,
        )
        https_server_instance = uvicorn.Server(https_cfg)
        https_server_thread = threading.Thread(target=https_server_instance.run, daemon=True)
        https_server_thread.start()
    except Exception:
        https_server_instance = None
        https_server_thread = None

    for _ in range(30):
        if is_port_open("127.0.0.1", port):
            return True
        if not server_thread.is_alive():
            break
        time.sleep(0.2)
    ok = is_port_open("127.0.0.1", port)
    if not ok:
        server_instance = None
        server_thread = None
        server_running_port = 0
    return ok


def stop_local_server() -> None:
    global server_instance, server_thread, https_server_instance, https_server_thread, server_running_port
    _stop_sfu()
    _stop_auth()
    inst, th = server_instance, server_thread
    hinst, hth = https_server_instance, https_server_thread
    server_instance = None
    server_thread = None
    https_server_instance = None
    https_server_thread = None
    server_running_port = 0
    if inst is not None:
        inst.should_exit = True
    if hinst is not None:
        hinst.should_exit = True
    if th is not None and th.is_alive() and th is not threading.current_thread():
        th.join(timeout=6)
    if hth is not None and hth.is_alive() and hth is not threading.current_thread():
        hth.join(timeout=3)


def _is_local_target_ip(target_ip: str) -> bool:
    cleaned = target_ip.strip().lower()
    if cleaned in {"", "127.0.0.1", "localhost"}:
        return True
    return cleaned in set(get_lan_ips())


def _discover_udp_beacon(beacon_port: int = 8084, timeout: float = 0.35) -> list[dict[str, Any]]:
    found: list[dict[str, Any]] = []
    seen: set[str] = set()
    try:
        sock = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        sock.setsockopt(socket.SOL_SOCKET, socket.SO_BROADCAST, 1)
        sock.settimeout(timeout)
        sock.sendto(b"THALIX_DISCOVER_V6", ("255.255.255.255", beacon_port))
        deadline = time.monotonic() + timeout
        while time.monotonic() < deadline:
            try:
                raw, addr = sock.recvfrom(1024)
                ip = addr[0]
                if ip in seen:
                    continue
                info = json.loads(raw.decode("utf-8", errors="ignore"))
                if info.get("thalix"):
                    seen.add(ip)
                    found.append({
                        "ip": ip,
                        "port": int(info.get("port") or 8080),
                        "name": str(info.get("name") or ip),
                        "version": str(info.get("version") or ""),
                    })
            except socket.timeout:
                break
            except Exception:
                continue
        sock.close()
    except Exception:
        pass
    return found


def discover_lan_servers(port: int = 8080) -> list[dict[str, Any]]:
    """Escanea las subredes LAN locales buscando servidores Thalix Vision activos."""
    beacon_hits = _discover_udp_beacon(8084, timeout=0.35)
    if beacon_hits:
        return beacon_hits
    lan_ips = get_lan_ips()
    self_ips = set(lan_ips)
    prefixes: list[str] = []

    def _priority(ip: str) -> int:
        if ip.startswith("192.168."):
            return 0
        if ip.startswith("10."):
            return 1
        if ip.startswith("172."):
            return 2
        return 3

    for ip in sorted(lan_ips, key=_priority):
        if ip.startswith("127.") or ip.startswith("169.254."):
            continue
        parts = ip.split(".")
        if len(parts) == 4:
            prefix = f"{parts[0]}.{parts[1]}.{parts[2]}"
            if prefix not in prefixes:
                prefixes.append(prefix)

    candidates: list[str] = []
    for prefix in prefixes[:3]:
        for host_num in range(1, 255):
            candidates.append(f"{prefix}.{host_num}")
    if "127.0.0.1" not in candidates:
        candidates.append("127.0.0.1")

    def _probe(ip: str) -> dict[str, Any] | None:
        try:
            with socket.create_connection((ip, port), timeout=0.22):
                pass
        except OSError:
            return None
        try:
            req = urllib.request.Request(f"http://{ip}:{port}/api/health", method="GET")
            with urllib.request.urlopen(req, timeout=0.6) as resp:
                data = json.loads(resp.read().decode("utf-8"))
                if data.get("ok") and data.get("service") == "Thalix Vision":
                    srv_ips = data.get("lan_ips") if isinstance(data.get("lan_ips"), list) else []
                    is_self = (
                        ip == "127.0.0.1"
                        or ip in self_ips
                        or any(str(x) in self_ips for x in srv_ips)
                    )
                    return {
                        "ip": ip,
                        "port": port,
                        "hostname": str(data.get("hostname") or ip),
                        "is_self": bool(is_self),
                    }
        except Exception:
            pass
        return None

    found: list[dict[str, Any]] = []
    with ThreadPoolExecutor(max_workers=64) as pool:
        futures = [pool.submit(_probe, ip) for ip in candidates]
        for fut in as_completed(futures):
            item = fut.result()
            if item is not None:
                found.append(item)

    dedup: dict[tuple[str, bool], dict[str, Any]] = {}
    for item in found:
        key = (item["hostname"].lower(), bool(item["is_self"]))
        existing = dedup.get(key)
        if existing is None or (existing["ip"] == "127.0.0.1" and item["ip"] != "127.0.0.1"):
            dedup[key] = item

    results = list(dedup.values())
    results.sort(key=lambda s: (1 if s["is_self"] else 0, s["hostname"].lower(), s["ip"]))
    return results


def start_client_agent(
    server_ip: str,
    server_port: int,
    pc_name: str,
    fps: float = 8.0,
    max_width: int = 1920,
    quality: int = 84,
    lossless: bool = False,
    worker_user: str = "",
) -> None:
    global agent_stop_event, agent_pause_event, agent_command_queue, agent_thread
    global agent_remote_status, agent_remote_name
    stop_client_agent()

    from agent.agent import run_agent

    stop_ev = threading.Event()
    pause_ev = threading.Event()
    cmd_q: queue.SimpleQueue = queue.SimpleQueue()
    agent_stop_event = stop_ev
    agent_pause_event = pause_ev
    agent_command_queue = cmd_q
    agent_remote_status = "connecting"
    agent_remote_name = pc_name

    def _on_status(status: str, name: str) -> None:
        global agent_remote_status, agent_remote_name
        agent_remote_status = status
        if name:
            agent_remote_name = name

    def _discover_for_agent(target_port: int) -> str | None:
        servers = discover_lan_servers(target_port)
        if not servers:
            return None
        remote = next((s for s in servers if not s.get("is_self")), None)
        chosen = remote or servers[0]
        return str(chosen.get("ip") or "").strip() or None

    def _on_ip_changed(new_ip: str) -> None:
        try:
            c = load_local_config()
            if not _is_local_target_ip(str(c.get("server_ip") or "")) or not (c.get("dedicated_server_host") or c.get("is_local_server")):
                c["server_ip"] = new_ip
                save_local_config(c)
            if current_local_session and not _is_local_target_ip(str(current_local_session.get("server_ip") or "")):
                current_local_session["server_ip"] = new_ip
        except Exception:
            pass

    def _on_update_notice(payload: dict[str, Any] | None = None) -> None:
        try:
            ip, port = _update_server_target()
            if _is_local_target_ip(ip):
                return
            with urllib.request.urlopen(f"http://{ip}:{port}/api/update/latest", timeout=3) as resp:
                data = json.loads(resp.read().decode("utf-8"))
            pc_info = (data.get("targets") or {}).get("pc") or data
            remote_ver = str(pc_info.get("version") or data.get("version") or APP_VERSION)
            if bool(pc_info.get("available")) and _version_tuple(remote_ver) > _version_tuple(APP_VERSION):
                if tray_icon is not None and hasattr(tray_icon, "notify"):
                    try:
                        tray_icon.notify(f"Nueva versión v{remote_ver} disponible en la PC Madre.", "Thalix Vision")
                    except Exception:
                        pass
        except Exception:
            pass

    def _worker() -> None:
        asyncio.run(
            run_agent(
                server_ip=server_ip,
                server_port=server_port,
                pc_name=pc_name,
                fps=fps,
                max_width=max_width,
                quality=quality,
                stop_event=stop_ev,
                pause_event=pause_ev,
                on_status=_on_status,
                command_queue=cmd_q,
                lossless=lossless,
                worker_user=worker_user,
                discover_server=_discover_for_agent,
                on_server_ip_changed=_on_ip_changed,
                on_update_notice=_on_update_notice,
            )
        )

    agent_thread = threading.Thread(target=_worker, daemon=True)
    agent_thread.start()


def stop_client_agent() -> None:
    global agent_stop_event, agent_pause_event, agent_command_queue, agent_thread
    global agent_remote_status, agent_remote_name
    if agent_stop_event is not None:
        agent_stop_event.set()
        agent_stop_event = None
    agent_pause_event = None
    agent_command_queue = None
    agent_thread = None
    agent_remote_status = "offline"
    agent_remote_name = ""


class LoginPayload(BaseModel):
    username: str
    password: str
    expected_role: str | None = None
    remember_credentials: bool = False


class CredentialsPrefPayload(BaseModel):
    remember_credentials: bool = False


class PreparePayload(BaseModel):
    role: str
    mode: str = "remote"
    server_ip: str = ""
    server_port: int = 8080


class ServerPowerPayload(BaseModel):
    on: bool
    port: int | None = None


class AdminOptionsPayload(BaseModel):
    share_screen: bool | None = None
    keep_server_on: bool | None = None
    quality_preset: str | None = None
    pc_name: str | None = None


class RegisterPayload(BaseModel):
    username: str
    password: str
    display_name: str = ""
    role: str = "client"


class SettingsPayload(BaseModel):
    server_ip: str = "127.0.0.1"
    server_port: int = 8080
    is_local_server: bool = False
    pc_name: str = ""
    fps: float = 8.0
    max_width: int = 1920
    jpeg_quality: int = 84
    quality_preset: str | None = None
    autostart: bool | None = None


class AutostartPayload(BaseModel):
    enabled: bool


class PausePayload(BaseModel):
    paused: bool | None = None


class ChangePasswordPayload(BaseModel):
    password: str = ""
    display_name: str | None = None


class ServerHostPayload(BaseModel):
    dedicated_server_host: bool
    share_server_screen: bool
    quality_preset: str | None = None
    admin_token: str = ""


class SwitchServerPayload(BaseModel):
    server_ip: str
    server_port: int = 8080


def _verify_admin_token(port: int, token: str) -> bool:
    if not token.strip():
        return False
    try:
        req = urllib.request.Request(
            f"http://127.0.0.1:{port}/api/me",
            headers={"Cookie": f"thalix_session={token.strip()}"},
            method="GET",
        )
        with urllib.request.urlopen(req, timeout=3) as resp:
            data = json.loads(resp.read().decode("utf-8"))
            return data.get("role") == "admin"
    except Exception:
        return False


@app.get("/")
async def ui_page() -> FileResponse:
    return FileResponse(UI_HTML_FILE)


@app.get("/api/local/state")
async def local_state() -> JSONResponse:
    cfg = load_local_config()
    port = int(cfg.get("server_port", 8080))
    paused = bool(agent_pause_event and agent_pause_event.is_set())
    active = is_agent_active()
    eff_status = "paused" if (active and paused and agent_remote_status == "accepted") else agent_remote_status
    if not active and not eff_status:
        eff_status = "offline"
    safe_cfg = dict(cfg)
    if not safe_cfg.get("remember_credentials"):
        safe_cfg["saved_user"] = ""
        safe_cfg["saved_password"] = ""
    return JSONResponse(
        {
            "config": safe_cfg,
            "app_version": APP_VERSION,
            "remember_credentials": bool(cfg.get("remember_credentials", False)),
            "saved_user": str(cfg.get("saved_user") or "") if cfg.get("remember_credentials") else "",
            "saved_password": str(cfg.get("saved_password") or "") if cfg.get("remember_credentials") else "",
            "explicit_logout": explicit_logout,
            "autostart": is_autostart_enabled(),
            "lan_ips": get_lan_ips(),
            "pc_info": get_system_pc_info(),
            "server_running": is_port_open("127.0.0.1", port),
            "server_owned": is_own_server_running(),
            "server_port": port,
            "admin_mode": _current_admin_mode(),
            "share_screen": bool(cfg.get("share_server_screen", False)),
            "keep_server_on": bool(cfg.get("dedicated_server_host", False)),
            "server_is_local": _is_local_target_ip(str(cfg.get("server_ip", "127.0.0.1"))),
            "agent_running": active,
            "agent_paused": paused,
            "agent_status": eff_status,
            "agent_remote_status": agent_remote_status,
            "agent_remote_name": agent_remote_name or cfg.get("pc_name", socket.gethostname()),
            "session": (
                {
                    "user": current_local_session.get("user"),
                    "server_ip": current_local_session.get("server_ip"),
                    "server_port": current_local_session.get("server_port"),
                }
                if current_local_session
                else None
            ),
        }
    )


@app.get("/api/local/ping")
async def local_ping() -> JSONResponse:
    return JSONResponse({"ok": True, "app": "Thalix Vision", "version": APP_VERSION})


def _update_server_target() -> tuple[str, int]:
    cfg = load_local_config()
    if current_local_session:
        ip = str(current_local_session.get("server_ip") or cfg.get("server_ip") or "127.0.0.1").strip()
        port = int(current_local_session.get("server_port") or cfg.get("server_port") or 8080)
        return ip or "127.0.0.1", port
    return str(cfg.get("server_ip") or "127.0.0.1").strip() or "127.0.0.1", int(cfg.get("server_port") or 8080)


@app.get("/api/local/check-update")
async def local_check_update(force: bool = False) -> JSONResponse:
    ip, port = _update_server_target()
    is_host = _is_local_target_ip(ip)
    lan_info: dict[str, Any] | None = None
    try:
        q = "?force=1" if force else ""
        with urllib.request.urlopen(f"http://{ip}:{port}/api/update/latest{q}", timeout=3) as resp:
            data = json.loads(resp.read().decode("utf-8"))
        pc_i = (data.get("targets") or {}).get("pc") or data
        if pc_i.get("available"):
            lan_info = {
                "available": True,
                "version": str(pc_i.get("version") or APP_VERSION),
                "source": str(pc_i.get("source") or "lan"),
                "download_url": str(pc_i.get("download_url") or f"http://{ip}:{port}/api/update/download/pc"),
                "sha256": str(pc_i.get("sha256") or ""),
                "size": int(pc_i.get("size") or 0),
                "notes": str(pc_i.get("notes") or ""),
            }
    except Exception:
        lan_info = None

    gh_info = await asyncio.to_thread(_fetch_github_pc_release, bool(force))
    chosen: dict[str, Any] | None = lan_info
    if gh_info and gh_info.get("available"):
        if not chosen or _version_tuple(gh_info["version"]) > _version_tuple(chosen["version"]):
            chosen = gh_info

    if not chosen:
        return JSONResponse({
            "ok": False,
            "local_version": APP_VERSION,
            "remote_version": APP_VERSION,
            "update_available": False,
            "available": False,
            "source": "lan",
            "is_host": is_host,
        })

    remote_ver = str(chosen.get("version") or APP_VERSION)
    upd_avail = bool(chosen.get("available")) and (_version_tuple(remote_ver) > _version_tuple(APP_VERSION))
    return JSONResponse({
        "ok": True,
        "local_version": APP_VERSION,
        "remote_version": remote_ver,
        "update_available": upd_avail,
        "available": True,
        "source": str(chosen.get("source") or "lan"),
        "download_url": str(chosen.get("download_url") or ""),
        "sha256": str(chosen.get("sha256") or ""),
        "size": int(chosen.get("size") or 0),
        "notes": str(chosen.get("notes") or ""),
        "is_host": is_host,
    })


@app.post("/api/local/apply-update")
async def local_apply_update() -> JSONResponse:
    import hashlib as _hashlib

    ip, port = _update_server_target()
    dl_url = ""
    expected_sha = ""
    lan_ver = "0.0.0"
    try:
        with urllib.request.urlopen(f"http://{ip}:{port}/api/update/latest", timeout=4) as resp:
            meta = json.loads(resp.read().decode("utf-8"))
        pc_info = (meta.get("targets") or {}).get("pc") or meta
        if pc_info.get("available"):
            lan_ver = str(pc_info.get("version") or "0.0.0")
            raw_dl = str(pc_info.get("download_url") or "/api/update/download/pc")
            dl_url = raw_dl if raw_dl.startswith(("http://", "https://")) else f"http://{ip}:{port}{raw_dl}"
            expected_sha = str(pc_info.get("sha256") or "").strip().lower()
    except Exception:
        pass

    gh_info = await asyncio.to_thread(_fetch_github_pc_release, False)
    if gh_info and gh_info.get("available") and (_version_tuple(gh_info["version"]) > _version_tuple(lan_ver)):
        dl_url = str(gh_info["download_url"])
        expected_sha = ""

    if not dl_url:
        raise HTTPException(status_code=404, detail="No hay instalador disponible en LAN ni en GitHub.")

    upd_dir = USER_STATE_DIR / "data" / "updates"
    upd_dir.mkdir(parents=True, exist_ok=True)
    pending_exe = upd_dir / "Instalar_Thalix_Vision_pending.exe"
    tmp_exe = upd_dir / "Instalar_Thalix_Vision_pending.tmp"

    def _download() -> str:
        h = _hashlib.sha256()
        req = urllib.request.Request(dl_url, headers={"User-Agent": "Thalix-Vision-Updater/7.1"})
        with urllib.request.urlopen(req, timeout=120) as r:
            with tmp_exe.open("wb") as out:
                while True:
                    chunk = r.read(256 * 1024)
                    if not chunk:
                        break
                    out.write(chunk)
                    h.update(chunk)
        os.replace(tmp_exe, pending_exe)
        return h.hexdigest().lower()

    try:
        actual_sha = await asyncio.to_thread(_download)
    except Exception as exc:
        raise HTTPException(status_code=502, detail=f"Error descargando actualización: {exc}")

    if expected_sha and actual_sha != expected_sha:
        try:
            pending_exe.unlink(missing_ok=True)
        except Exception:
            pass
        raise HTTPException(status_code=500, detail="El archivo descargado está incompleto o corrupto.")

    try:
        params = "/SILENT /NORESTART /CLOSEAPPLICATIONS"
        ret = ctypes.windll.shell32.ShellExecuteW(None, "runas", str(pending_exe), params, str(upd_dir), 1)
        if int(ret) <= 32:
            subprocess.Popen([str(pending_exe), "/SILENT", "/NORESTART", "/CLOSEAPPLICATIONS"])
    except Exception:
        subprocess.Popen([str(pending_exe), "/SILENT", "/NORESTART", "/CLOSEAPPLICATIONS"])

    def _delayed_exit() -> None:
        time.sleep(1.2)
        os._exit(0)

    threading.Thread(target=_delayed_exit, daemon=True).start()
    return JSONResponse({"ok": True, "message": "Instalando actualización..."})


def _current_admin_mode() -> str:
    """'host' si el admin usa el servidor de esta PC, 'remote' si usa el de otra PC, '' si no hay admin."""
    if not current_local_session or current_local_session.get("user", {}).get("role") != "admin":
        return ""
    return "host" if _is_local_target_ip(str(current_local_session.get("server_ip") or "")) else "remote"


def _require_local_admin() -> dict[str, Any]:
    if not current_local_session or current_local_session.get("user", {}).get("role") != "admin":
        raise HTTPException(status_code=403, detail="Solo el Administrador puede hacer este cambio.")
    return current_local_session


def _agent_target_for_admin() -> tuple[str, int]:
    sess = current_local_session or {}
    ip = str(sess.get("server_ip") or "127.0.0.1")
    port = int(sess.get("server_port") or 8080)
    return ("127.0.0.1" if _is_local_target_ip(ip) else ip), port


def _start_agent_from_cfg(cfg: dict[str, Any], ip: str, port: int) -> None:
    start_client_agent(
        ip,
        port,
        str(cfg.get("pc_name") or socket.gethostname()),
        float(cfg.get("fps", 6.0)),
        int(cfg.get("max_width", 1920)),
        int(cfg.get("jpeg_quality", 84)),
        bool(cfg.get("lossless", True)),
        worker_user=str(cfg.get("saved_user") or ""),
    )


@app.post("/api/local/prepare")
async def prepare_connection(payload: PreparePayload) -> JSONResponse:
    """Guarda a que servidor se conectara la app antes de iniciar sesion."""
    if current_local_session:
        raise HTTPException(status_code=409, detail="Ya hay una sesion iniciada. Cierra sesion primero.")
    role = "admin" if payload.role == "admin" else "client"
    port = max(1024, min(65535, int(payload.server_port or 8080)))
    cfg = load_local_config()
    if role == "admin" and payload.mode == "host":
        cfg["server_ip"] = "127.0.0.1"
        cfg["server_enabled"] = True
    else:
        ip = payload.server_ip.strip()
        if role == "admin" and not ip:
            raise HTTPException(status_code=400, detail="Escribe la IP del servidor o pulsa Buscar.")
        if ip:
            cfg["server_ip"] = ip
    cfg["server_port"] = port
    cfg["last_role_choice"] = role
    cfg["last_admin_mode"] = payload.mode if role == "admin" else cfg.get("last_admin_mode", "host")
    save_local_config(cfg)
    return JSONResponse({"ok": True, "config": cfg})


@app.post("/api/local/server/power")
async def server_power(payload: ServerPowerPayload) -> JSONResponse:
    """Encender, apagar o cambiar el puerto del servidor que vive dentro de esta app."""
    sess = _require_local_admin()
    if _current_admin_mode() != "host":
        raise HTTPException(
            status_code=400,
            detail="Estas conectado al servidor de otra PC. El servidor solo se controla desde la PC que lo tiene.",
        )
    cfg = load_local_config()
    old_port = int(cfg.get("server_port", 8080))
    port = max(1024, min(65535, int(payload.port or old_port)))

    if payload.on:
        if port != old_port and is_own_server_running():
            await asyncio.to_thread(stop_local_server)
        if port != old_port and is_port_open("127.0.0.1", port):
            raise HTTPException(status_code=409, detail=f"El puerto {port} ya esta en uso por otro programa. Elige otro.")
        ok = await asyncio.to_thread(start_local_server, port)
        if not ok:
            raise HTTPException(status_code=500, detail=f"No se pudo encender el servidor en el puerto {port}.")
        cfg["server_port"] = port
        cfg["server_enabled"] = True
        cfg["is_local_server"] = True
        sess["server_port"] = port
        if port != old_port and cfg.get("share_server_screen") and is_agent_active():
            _start_agent_from_cfg(cfg, "127.0.0.1", port)
    else:
        await asyncio.to_thread(stop_local_server)
        cfg["server_enabled"] = False

    save_local_config(cfg)
    active_port = int(cfg["server_port"])
    running = is_port_open("127.0.0.1", active_port)
    panel_url = ""
    if payload.on and running:
        panel_url = f"http://127.0.0.1:{active_port}/auth/sso?token={quote(str(sess.get('token') or ''))}&next_url=/master"
    return JSONResponse(
        {
            "ok": True,
            "server_running": running,
            "server_port": active_port,
            "panel_url": panel_url,
        }
    )


@app.post("/api/local/admin/options")
async def admin_options(payload: AdminOptionsPayload) -> JSONResponse:
    _require_local_admin()
    cfg = load_local_config()
    restart_agent = False

    if payload.quality_preset and payload.quality_preset in QUALITY_PRESETS:
        mw, jq, fps_val, ll = QUALITY_PRESETS[payload.quality_preset]
        cfg.update({"max_width": mw, "jpeg_quality": jq, "fps": fps_val, "lossless": ll})
        cfg["quality_preset"] = payload.quality_preset
        restart_agent = True
    if payload.pc_name is not None and payload.pc_name.strip():
        cfg["pc_name"] = payload.pc_name.strip()[:60]
        restart_agent = True
    if payload.keep_server_on is not None:
        cfg["dedicated_server_host"] = bool(payload.keep_server_on) and _current_admin_mode() == "host"
    if payload.share_screen is not None:
        cfg["share_server_screen"] = bool(payload.share_screen)
    save_local_config(cfg)

    ip, port = _agent_target_for_admin()
    if cfg.get("share_server_screen"):
        if payload.share_screen or (restart_agent and is_agent_active()) or not is_agent_active():
            _start_agent_from_cfg(cfg, ip, port)
    else:
        stop_client_agent()

    return JSONResponse({"ok": True, "config": cfg, "agent_running": is_agent_active()})


@app.get("/api/local/admin/panel-url")
async def admin_panel_url() -> JSONResponse:
    sess = _require_local_admin()
    ip = str(sess.get("server_ip") or "127.0.0.1")
    port = int(sess.get("server_port") or 8080)
    if not is_port_open(ip, port):
        raise HTTPException(status_code=503, detail="El servidor esta apagado. Enciendelo para abrir el panel.")
    tok = str(sess.get("token") or "")
    from urllib.parse import quote

    return JSONResponse({"ok": True, "url": f"http://{ip}:{port}/auth/sso?token={quote(tok)}&next_url=/master"})


@app.get("/api/local/discover")
async def discover_servers_endpoint(port: int = 8080) -> JSONResponse:
    safe_port = max(1024, min(65535, int(port)))
    servers = await asyncio.to_thread(discover_lan_servers, safe_port)
    return JSONResponse({"ok": True, "servers": servers})


@app.get("/api/local/open-url")
async def get_local_open_url() -> JSONResponse:
    return JSONResponse({"ok": True, "url": _resolve_valid_open_url()})


@app.get("/api/local/ping-server")
async def ping_server(ip: str | None = None, port: int | None = None) -> JSONResponse:
    cfg = load_local_config()
    target_ip = (ip or cfg.get("server_ip", "127.0.0.1")).strip()
    target_port = int(port or cfg.get("server_port", 8080))
    reachable = is_port_open(target_ip, target_port)
    return JSONResponse({"reachable": reachable, "ip": target_ip, "port": target_port})


@app.post("/api/local/settings")
async def update_settings(payload: SettingsPayload) -> JSONResponse:
    cfg = load_local_config()
    old_ip = str(cfg.get("server_ip", "127.0.0.1")).strip()
    old_port = int(cfg.get("server_port", 8080))
    old_fps = float(cfg.get("fps", 5.0))
    old_width = int(cfg.get("max_width", 1920))
    old_quality = int(cfg.get("jpeg_quality", 95))
    old_lossless = bool(cfg.get("lossless", True))
    old_name = str(cfg.get("pc_name", socket.gethostname()))

    port = max(1024, min(65535, int(payload.server_port)))
    is_admin_session = bool(
        current_local_session and current_local_session.get("user", {}).get("role") == "admin"
    )
    dedicated = bool(cfg.get("dedicated_server_host", False))
    allow_local_server = bool((payload.is_local_server and is_admin_session) or dedicated)
    target_ip = "127.0.0.1" if allow_local_server else (payload.server_ip.strip() or "127.0.0.1")
    pc_name = payload.pc_name.strip() or socket.gethostname()

    if payload.quality_preset and payload.quality_preset in QUALITY_PRESETS:
        max_width, jpeg_quality, fps_val, lossless_val = QUALITY_PRESETS[payload.quality_preset]
        preset = payload.quality_preset
    else:
        max_width = max(640, min(3840, int(payload.max_width)))
        jpeg_quality = max(40, min(95, int(payload.jpeg_quality)))
        fps_val = max(1.0, min(30.0, float(payload.fps)))
        lossless_val = bool(cfg.get("lossless", True))
        preset = _infer_quality_preset(max_width, jpeg_quality, lossless_val)

    cfg["server_ip"] = target_ip
    cfg["server_port"] = port
    cfg["is_local_server"] = allow_local_server
    cfg["pc_name"] = pc_name
    cfg["fps"] = fps_val
    cfg["max_width"] = max_width
    cfg["jpeg_quality"] = jpeg_quality
    cfg["lossless"] = lossless_val
    cfg["quality_preset"] = preset
    save_local_config(cfg)

    if payload.autostart is not None:
        set_autostart(payload.autostart)

    if allow_local_server:
        start_local_server(port)
    elif not is_admin_session and not dedicated:
        stop_local_server()

    if (cfg.get("saved_role") == "client" or cfg.get("share_server_screen")) and is_agent_active():
        stream_changed = (
            target_ip != old_ip
            or port != old_port
            or fps_val != old_fps
            or max_width != old_width
            or jpeg_quality != old_quality
            or lossless_val != old_lossless
        )
        if stream_changed:
            start_client_agent(
                "127.0.0.1" if dedicated else target_ip,
                port,
                pc_name,
                fps_val,
                max_width,
                jpeg_quality,
                lossless_val,
                worker_user=str(cfg.get("saved_user") or ""),
            )
        elif pc_name != old_name and agent_command_queue is not None:
            agent_command_queue.put({"type": "rename_self", "name": pc_name})

    return JSONResponse(
        {
            "ok": True,
            "config": cfg,
            "autostart": is_autostart_enabled(),
            "server_running": is_port_open("127.0.0.1", port),
        }
    )


@app.get("/api/local/server-host")
async def get_server_host() -> JSONResponse:
    cfg = load_local_config()
    return JSONResponse(
        {
            "ok": True,
            "dedicated_server_host": bool(cfg.get("dedicated_server_host", False)),
            "share_server_screen": bool(cfg.get("share_server_screen", False)),
            "quality_preset": str(cfg.get("quality_preset", "balanced")),
            "autostart": is_autostart_enabled(),
            "agent_running": is_agent_active(),
            "lan_ips": get_lan_ips(),
        }
    )


@app.post("/api/local/server-host")
async def set_server_host(payload: ServerHostPayload) -> JSONResponse:
    cfg = load_local_config()
    port = int(cfg.get("server_port", 8080))
    is_local_admin = bool(
        current_local_session and current_local_session.get("user", {}).get("role") == "admin"
    )
    if not is_local_admin and not _verify_admin_token(port, payload.admin_token):
        raise HTTPException(
            status_code=403,
            detail="Solo un Administrador puede modificar el modo de Servidor Principal.",
        )

    cfg["dedicated_server_host"] = bool(payload.dedicated_server_host)
    cfg["share_server_screen"] = bool(payload.share_server_screen)
    if payload.quality_preset and payload.quality_preset in QUALITY_PRESETS:
        mw, jq, fps_val, ll = QUALITY_PRESETS[payload.quality_preset]
        cfg["max_width"] = mw
        cfg["jpeg_quality"] = jq
        cfg["fps"] = fps_val
        cfg["lossless"] = ll
        cfg["quality_preset"] = payload.quality_preset
        cfg["quality_v31_migrated"] = True
    if payload.dedicated_server_host:
        cfg["is_local_server"] = True
    else:
        cfg["is_local_server"] = bool(
            is_local_admin and _is_local_target_ip(str(cfg.get("server_ip", "127.0.0.1")))
        )
    save_local_config(cfg)

    if payload.dedicated_server_host:
        start_local_server(port)

    pc_name = str(cfg.get("pc_name") or socket.gethostname())
    if payload.share_server_screen:
        start_client_agent(
            "127.0.0.1",
            port,
            pc_name,
            float(cfg.get("fps", 6.0)),
            int(cfg.get("max_width", 1920)),
            int(cfg.get("jpeg_quality", 84)),
            bool(cfg.get("lossless", True)),
            worker_user=str(cfg.get("saved_user") or ""),
        )
    elif cfg.get("saved_role") != "client":
        stop_client_agent()

    return JSONResponse(
        {
            "ok": True,
            "config": cfg,
            "agent_running": is_agent_active(),
            "server_running": is_port_open("127.0.0.1", port),
        }
    )


@app.get("/api/local/autostart")
async def get_autostart() -> JSONResponse:
    return JSONResponse({"ok": True, "autostart": is_autostart_enabled()})


@app.post("/api/local/autostart")
async def toggle_autostart(payload: AutostartPayload) -> JSONResponse:
    ok = set_autostart(payload.enabled)
    return JSONResponse({"ok": ok, "autostart": is_autostart_enabled()})


@app.post("/api/local/toggle-pause")
async def api_toggle_pause(payload: PausePayload | None = Body(default=None)) -> JSONResponse:
    if not is_agent_active() or agent_pause_event is None:
        raise HTTPException(status_code=400, detail="El agente no está activo.")
    if payload and payload.paused is not None:
        if payload.paused:
            agent_pause_event.set()
        else:
            agent_pause_event.clear()
    else:
        if agent_pause_event.is_set():
            agent_pause_event.clear()
        else:
            agent_pause_event.set()
    paused = agent_pause_event.is_set()
    return JSONResponse({"ok": True, "paused": paused})


@app.post("/api/local/change-password")
async def api_change_password(payload: ChangePasswordPayload) -> JSONResponse:
    global current_local_session
    if not current_local_session:
        raise HTTPException(status_code=401, detail="Sesión no iniciada.")
    token = str(current_local_session.get("token") or "")
    user = current_local_session.get("user") or {}
    username = str(user.get("username") or "")
    target_ip = str(current_local_session.get("server_ip") or "127.0.0.1")
    port = int(current_local_session.get("server_port") or 8080)
    if not payload.password and payload.display_name is None:
        raise HTTPException(status_code=400, detail="No hay cambios para guardar.")

    patch_data: dict[str, Any] = {}
    if payload.password:
        patch_data["password"] = payload.password
    if payload.display_name is not None and payload.display_name.strip():
        patch_data["display_name"] = payload.display_name.strip()

    req_url = f"http://{target_ip}:{port}/api/users/{username}"
    req = urllib.request.Request(
        req_url,
        data=json.dumps(patch_data).encode("utf-8"),
        headers={
            "Content-Type": "application/json",
            "Cookie": f"thalix_session={token}",
        },
        method="PATCH",
    )
    try:
        with urllib.request.urlopen(req, timeout=5) as resp:
            resp_data = json.loads(resp.read().decode("utf-8"))
    except urllib.error.HTTPError as err:
        detail = "No se pudo actualizar el perfil."
        try:
            err_json = json.loads(err.read().decode("utf-8"))
            detail = err_json.get("detail", detail)
        except Exception:
            pass
        raise HTTPException(status_code=err.code, detail=detail)
    except Exception:
        raise HTTPException(status_code=503, detail="No se pudo conectar con el servidor.")

    if "display_name" in patch_data:
        user["display_name"] = patch_data["display_name"]
    if "password" in patch_data:
        user["is_default_password"] = False
        current_local_session["password"] = patch_data["password"]
        cfg_pw = load_local_config()
        if cfg_pw.get("remember_credentials"):
            cfg_pw["saved_password"] = patch_data["password"]
            save_local_config(cfg_pw)
    current_local_session["user"] = user
    return JSONResponse({"ok": True, "message": resp_data.get("message", "Perfil actualizado."), "user": user})


def _revoke_remote_session(session: dict[str, Any] | None) -> None:
    if not session:
        return
    tok = str(session.get("token") or "").strip()
    ip = str(session.get("server_ip") or "").strip()
    port = int(session.get("server_port") or 8080)
    if not tok or not ip:
        return
    try:
        req = urllib.request.Request(
            f"http://{ip}:{port}/api/logout",
            data=b"{}",
            headers={
                "Content-Type": "application/json",
                "Cookie": f"thalix_session={tok}",
            },
            method="POST",
        )
        with urllib.request.urlopen(req, timeout=2):
            pass
    except Exception:
        pass


@app.post("/api/local/stop-agent")
async def api_stop_agent() -> JSONResponse:
    global current_local_session, explicit_logout
    stop_client_agent()
    await asyncio.to_thread(_revoke_remote_session, current_local_session)
    current_local_session = None
    explicit_logout = True
    cfg = load_local_config()
    if not cfg.get("remember_credentials"):
        cfg["saved_role"] = ""
        cfg["saved_user"] = ""
        cfg["saved_password"] = ""
    save_local_config(cfg)
    return JSONResponse({"ok": True})


@app.post("/api/local/credentials")
async def set_credentials_pref(payload: CredentialsPrefPayload) -> JSONResponse:
    cfg = load_local_config()
    remember = bool(payload.remember_credentials)
    cfg["remember_credentials"] = remember
    if remember:
        if current_local_session:
            u_obj = current_local_session.get("user") or {}
            u_name = str(u_obj.get("username") or "").strip()
            u_role = str(u_obj.get("role") or "").strip()
            u_pass = str(current_local_session.get("password") or "")
            if u_name:
                cfg["saved_user"] = u_name
            if u_pass:
                cfg["saved_password"] = u_pass
            if u_role:
                cfg["saved_role"] = u_role
    else:
        cfg["saved_user"] = ""
        cfg["saved_password"] = ""
        cfg["saved_role"] = ""
    save_local_config(cfg)
    return JSONResponse({
        "ok": True,
        "remember_credentials": bool(cfg["remember_credentials"]),
        "saved_user": str(cfg.get("saved_user") or "") if remember else "",
    })


@app.get("/api/local/my-pnl")
async def get_local_my_pnl() -> JSONResponse:
    if not current_local_session:
        return JSONResponse({"ok": False, "pnl": None})
    ip = str(current_local_session.get("server_ip") or "127.0.0.1")
    port = int(current_local_session.get("server_port") or 8080)
    tok = str(current_local_session.get("token") or "")
    pc_id = socket.gethostname().lower()
    if not tok:
        return JSONResponse({"ok": False, "pnl": None})
    try:
        req = urllib.request.Request(
            f"http://{ip}:{port}/api/pcs/{pc_id}/pnl",
            headers={"Cookie": f"thalix_session={tok}"},
            method="GET",
        )
        with urllib.request.urlopen(req, timeout=2) as resp:
            data = json.loads(resp.read().decode("utf-8"))
            return JSONResponse({"ok": True, "pnl": data.get("pnl")})
    except Exception:
        try:
            req2 = urllib.request.Request(
                f"http://{ip}:{port}/api/my-device/pnl-apis?pc_id={quote(pc_id)}",
                headers={"Cookie": f"thalix_session={tok}"},
                method="GET",
            )
            with urllib.request.urlopen(req2, timeout=2) as resp2:
                data2 = json.loads(resp2.read().decode("utf-8"))
                return JSONResponse({"ok": True, "pnl": data2.get("pnl")})
        except Exception:
            return JSONResponse({"ok": False, "pnl": None})


class LocalPnlApisPayload(BaseModel):
    worker_user: str = ""
    pnl_enabled: bool = True
    apis: list[dict[str, Any]] = []


@app.get("/api/local/my-pnl-apis")
async def get_local_my_pnl_apis() -> JSONResponse:
    if not current_local_session:
        return JSONResponse({"ok": False, "apis": [], "pnl_enabled": True, "worker_user": ""})
    ip = str(current_local_session.get("server_ip") or "127.0.0.1")
    port = int(current_local_session.get("server_port") or 8080)
    tok = str(current_local_session.get("token") or "")
    pc_id = socket.gethostname().lower()
    if not tok:
        return JSONResponse({"ok": False, "apis": [], "pnl_enabled": True, "worker_user": ""})
    try:
        req = urllib.request.Request(
            f"http://{ip}:{port}/api/my-device/pnl-apis?pc_id={quote(pc_id)}",
            headers={"Cookie": f"thalix_session={tok}"},
            method="GET",
        )
        with urllib.request.urlopen(req, timeout=3) as resp:
            return JSONResponse(json.loads(resp.read().decode("utf-8")))
    except Exception:
        return JSONResponse({"ok": False, "apis": [], "pnl_enabled": True, "worker_user": ""})


@app.post("/api/local/my-pnl-apis")
async def post_local_my_pnl_apis(payload: LocalPnlApisPayload) -> JSONResponse:
    if not current_local_session:
        raise HTTPException(status_code=401, detail="Sesión no iniciada.")
    ip = str(current_local_session.get("server_ip") or "127.0.0.1")
    port = int(current_local_session.get("server_port") or 8080)
    tok = str(current_local_session.get("token") or "")
    pc_id = socket.gethostname().lower()
    body = json.dumps({
        "pc_id": pc_id,
        "worker_user": payload.worker_user,
        "pnl_enabled": payload.pnl_enabled,
        "apis": payload.apis,
    }).encode("utf-8")
    try:
        req = urllib.request.Request(
            f"http://{ip}:{port}/api/my-device/pnl-apis",
            data=body,
            headers={"Cookie": f"thalix_session={tok}", "Content-Type": "application/json"},
            method="POST",
        )
        with urllib.request.urlopen(req, timeout=5) as resp:
            return JSONResponse(json.loads(resp.read().decode("utf-8")))
    except urllib.error.HTTPError as exc:
        detail = exc.read().decode("utf-8", errors="ignore")
        raise HTTPException(status_code=exc.code, detail=detail or "Error guardando APIs.")
    except Exception as exc:
        raise HTTPException(status_code=502, detail=f"Sin conexión con el servidor: {exc}")


@app.post("/api/local/logout")
async def api_local_logout() -> JSONResponse:
    global current_local_session
    await asyncio.to_thread(_revoke_remote_session, current_local_session)
    global explicit_logout
    current_local_session = None
    explicit_logout = True
    cfg = load_local_config()
    if not cfg.get("remember_credentials"):
        cfg["saved_role"] = ""
        cfg["saved_user"] = ""
        cfg["saved_password"] = ""
    save_local_config(cfg)
    if not cfg.get("share_server_screen"):
        stop_client_agent()
    return JSONResponse({"ok": True, "login_url": f"http://127.0.0.1:{LOCAL_PORT}"})


@app.post("/api/local/switch-server")
async def api_switch_server(payload: SwitchServerPayload) -> JSONResponse:
    global current_local_session
    target_ip = payload.server_ip.strip() or "127.0.0.1"
    port = max(1024, min(65535, int(payload.server_port)))
    cfg = load_local_config()
    cfg["server_ip"] = target_ip
    cfg["server_port"] = port
    cfg["saved_role"] = ""
    await asyncio.to_thread(_revoke_remote_session, current_local_session)
    if not _is_local_target_ip(target_ip):
        cfg["is_local_server"] = False
        cfg["dedicated_server_host"] = False
        cfg["share_server_screen"] = False
        stop_client_agent()
        stop_local_server()
    current_local_session = None
    save_local_config(cfg)
    return JSONResponse({"ok": True, "config": cfg, "login_url": f"http://127.0.0.1:{LOCAL_PORT}"})


async def _auto_resolve_target_ip(
    target_ip: str, port: int, dedicated: bool, allow_discovery: bool = True
) -> str:
    """Usa el servidor configurado si responde; si no, busca uno activo en la red LAN."""
    if dedicated:
        await asyncio.to_thread(start_local_server, port)
        return "127.0.0.1" if _is_local_target_ip(target_ip) else target_ip
    if is_port_open(target_ip, port) or not allow_discovery:
        return target_ip
    servers = await asyncio.to_thread(discover_lan_servers, port)
    if servers:
        remote = next((s for s in servers if not s.get("is_self")), None)
        chosen = remote or servers[0]
        return str(chosen.get("ip") or target_ip)
    return target_ip


@app.post("/api/local/login")
async def local_login(payload: LoginPayload) -> JSONResponse:
    global current_local_session
    cfg = load_local_config()
    target_ip = str(cfg.get("server_ip", "127.0.0.1")).strip() or "127.0.0.1"
    port = int(cfg.get("server_port", 8080))
    started_local_server = False
    dedicated = bool(cfg.get("dedicated_server_host", False))
    share_screen = bool(cfg.get("share_server_screen", False))
    expected = payload.expected_role if payload.expected_role in {"admin", "client"} else None

    # El Administrador que eligio "Esta PC es el servidor" nunca debe saltar a otro servidor de la red.
    host_mode = expected == "admin" and _is_local_target_ip(target_ip)
    target_ip = await _auto_resolve_target_ip(target_ip, port, dedicated, allow_discovery=not host_mode)

    # Solo un Administrador puede levantar automáticamente el servidor local si aún no existe en esta PC
    if _is_local_target_ip(target_ip) and not is_port_open("127.0.0.1", port):
        from server.auth import AuthManager, normalize_role

        auth_mgr = AuthManager(USER_STATE_DIR / "data" / "users.json")
        probe = auth_mgr.authenticate(
            payload.username, payload.password, device_id=socket.gethostname().lower()
        )
        if probe and normalize_role(probe.get("role")) == "admin":
            if not await asyncio.to_thread(start_local_server, port):
                raise HTTPException(
                    status_code=409,
                    detail=f"No se pudo encender el servidor: el puerto {port} está ocupado por otro programa.",
                )
            target_ip = "127.0.0.1"
            started_local_server = True
        elif probe and normalize_role(probe.get("role")) != "admin":
            raise HTTPException(
                status_code=503,
                detail="No se encontró el Servidor Principal activo en la red. Verifica que la PC Servidor esté encendida.",
            )
        elif not probe and host_mode:
            raise HTTPException(status_code=401, detail="Usuario o contraseña incorrectos.")

    req_url = f"http://{target_ip}:{port}/api/login"
    body = json.dumps(
        {
            "username": payload.username,
            "password": payload.password,
            "device_id": socket.gethostname().lower(),
        }
    ).encode("utf-8")
    req = urllib.request.Request(
        req_url, data=body, headers={"Content-Type": "application/json"}, method="POST"
    )
    try:
        with urllib.request.urlopen(req, timeout=5) as resp:
            resp_data = json.loads(resp.read().decode("utf-8"))
    except urllib.error.HTTPError as err:
        detail = "Usuario o contraseña incorrectos."
        try:
            err_json = json.loads(err.read().decode("utf-8"))
            detail = err_json.get("detail", detail)
        except Exception:
            pass
        raise HTTPException(status_code=err.code, detail=detail)
    except Exception:
        raise HTTPException(
            status_code=503,
            detail="No se encontró el Servidor Principal activo en la red. Verifica que la PC Servidor esté encendida.",
        )

    if resp_data.get("status") == "pending" or "user" not in resp_data:
        return JSONResponse(
            {
                "ok": True,
                "status": "pending",
                "username": payload.username.strip().lower(),
                "message": resp_data.get(
                    "message",
                    "Solicitud enviada. Espera a que la PC Madre admita tu cuenta.",
                ),
            }
        )

    user = resp_data["user"]
    role = "admin" if user.get("role") == "admin" else "client"
    user["role"] = role
    token = resp_data.get("token", "")
    pc_name = cfg.get("pc_name") or socket.gethostname()

    if expected and role != expected:
        await asyncio.to_thread(
            _revoke_remote_session, {"token": token, "server_ip": target_ip, "server_port": port}
        )
        if role == "admin":
            msg = "Esta cuenta es de Administrador. Vuelve atrás y elige «Administrador»."
        else:
            msg = "Esta cuenta es de Cliente. Vuelve atrás y elige «Cliente»."
        raise HTTPException(status_code=403, detail=msg)

    if role == "admin":
        cfg["is_local_server"] = started_local_server or _is_local_target_ip(target_ip) or dedicated
        if _is_local_target_ip(target_ip):
            cfg["server_enabled"] = True
    else:
        cfg["is_local_server"] = dedicated
        if not dedicated:
            stop_local_server()

    cfg["remember_credentials"] = bool(payload.remember_credentials)
    if payload.remember_credentials:
        cfg["saved_role"] = role
        cfg["saved_user"] = user["username"]
        cfg["saved_password"] = payload.password
    else:
        cfg["saved_role"] = ""
        cfg["saved_user"] = ""
        cfg["saved_password"] = ""
    cfg["server_ip"] = target_ip
    save_local_config(cfg)

    global explicit_logout
    explicit_logout = False
    current_local_session = {
        "token": token,
        "user": user,
        "password": payload.password,
        "server_ip": target_ip,
        "server_port": port,
    }

    if role == "client":
        start_client_agent(
            target_ip,
            port,
            pc_name,
            float(cfg.get("fps", 5.0)),
            int(cfg.get("max_width", 1920)),
            int(cfg.get("jpeg_quality", 95)),
            bool(cfg.get("lossless", True)),
            worker_user=str(user.get("username") or ""),
        )
    elif role == "admin" and share_screen:
        start_client_agent(
            "127.0.0.1" if _is_local_target_ip(target_ip) else target_ip,
            port,
            pc_name,
            float(cfg.get("fps", 5.0)),
            int(cfg.get("max_width", 1920)),
            int(cfg.get("jpeg_quality", 95)),
            bool(cfg.get("lossless", True)),
            worker_user=str(user.get("username") or ""),
        )
    else:
        stop_client_agent()

    tv_urls: list[str] = []
    tv_code = ""
    if role == "admin":
        try:
            info_req = urllib.request.Request(
                f"http://{target_ip}:{port}/api/info",
                headers={"Cookie": f"thalix_session={token}"},
                method="GET",
            )
            with urllib.request.urlopen(info_req, timeout=3) as info_resp:
                info_json = json.loads(info_resp.read().decode("utf-8"))
                tv_urls = info_json.get("tv_urls", [])
                tv_code = info_json.get("tv_code", "")
        except Exception:
            tv_urls = [f"http://{ip}:{port}/tv" for ip in get_lan_ips()]

    panel_url = (
        f"http://{target_ip}:{port}/auth/sso?token={quote(token)}&next_url=/master"
        if role == "admin"
        else ""
    )

    return JSONResponse(
        {
            "ok": True,
            "token": token,
            "user": user,
            "config": cfg,
            "pc_info": get_system_pc_info(),
            "lan_ips": get_lan_ips(),
            "tv_urls": tv_urls,
            "tv_code": tv_code,
            "panel_url": panel_url,
        }
    )


@app.post("/api/local/register")
async def local_register(payload: RegisterPayload) -> JSONResponse:
    global current_local_session
    cfg = load_local_config()
    dedicated = bool(cfg.get("dedicated_server_host", False))
    cfg["is_local_server"] = dedicated
    target_ip = str(cfg.get("server_ip", "127.0.0.1")).strip() or "127.0.0.1"
    port = int(cfg.get("server_port", 8080))
    target_ip = await _auto_resolve_target_ip(target_ip, port, dedicated)

    req_url = f"http://{target_ip}:{port}/api/register"
    body = json.dumps(
        {
            "username": payload.username,
            "password": payload.password,
            "display_name": payload.display_name,
            "role": "client",
        }
    ).encode("utf-8")
    req = urllib.request.Request(
        req_url, data=body, headers={"Content-Type": "application/json"}, method="POST"
    )
    try:
        with urllib.request.urlopen(req, timeout=5) as resp:
            resp_data = json.loads(resp.read().decode("utf-8"))
    except urllib.error.HTTPError as err:
        detail = "No se pudo crear la cuenta."
        try:
            err_json = json.loads(err.read().decode("utf-8"))
            detail = err_json.get("detail", detail)
        except Exception:
            pass
        raise HTTPException(status_code=err.code, detail=detail)
    except Exception:
        raise HTTPException(
            status_code=503,
            detail="No se encontró el Servidor Principal activo en la red. Verifica que la PC Servidor esté encendida.",
        )

    if resp_data.get("status") == "pending" or "user" not in resp_data:
        return JSONResponse(
            {
                "ok": True,
                "status": "pending",
                "username": payload.username.strip().lower(),
                "message": resp_data.get(
                    "message",
                    "Solicitud enviada. Espera a que la PC Madre admita tu cuenta.",
                ),
            }
        )

    user = resp_data["user"]
    user["role"] = "client"
    token = resp_data.get("token", "")
    pc_name = cfg.get("pc_name") or socket.gethostname()

    if not dedicated:
        stop_local_server()
    cfg["saved_role"] = "client"
    cfg["saved_user"] = user["username"]
    cfg["server_ip"] = target_ip
    save_local_config(cfg)

    global explicit_logout
    explicit_logout = False
    current_local_session = {
        "token": token,
        "user": user,
        "password": payload.password,
        "server_ip": target_ip,
        "server_port": port,
    }

    start_client_agent(
        target_ip,
        port,
        pc_name,
        float(cfg.get("fps", 5.0)),
        int(cfg.get("max_width", 1920)),
        int(cfg.get("jpeg_quality", 95)),
        bool(cfg.get("lossless", True)),
        worker_user=str(user.get("username") or ""),
    )

    return JSONResponse(
        {
            "ok": True,
            "token": token,
            "user": user,
            "config": cfg,
            "pc_info": get_system_pc_info(),
            "lan_ips": get_lan_ips(),
        }
    )


def open_app_window(url: str) -> None:
    edge_paths = [
        r"C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe",
        r"C:\Program Files\Microsoft\Edge\Application\msedge.exe",
    ]
    is_master = "/master" in url
    w, h = (1200, 760) if is_master else (940, 550)
    try:
        sw = int(ctypes.windll.user32.GetSystemMetrics(0))
        sh = int(ctypes.windll.user32.GetSystemMetrics(1))
    except Exception:
        sw, sh = 1920, 1080
    x = max(0, (sw - w) // 2)
    y = max(0, (sh - h) // 2)

    profile_dir = USER_STATE_DIR / "edge_profile"
    profile_dir.mkdir(parents=True, exist_ok=True)
    pref_file = profile_dir / "Default" / "Preferences"
    if pref_file.exists():
        try:
            prefs = json.loads(pref_file.read_text(encoding="utf-8"))
            if isinstance(prefs.get("browser"), dict) and "window_placement" in prefs["browser"]:
                del prefs["browser"]["window_placement"]
                pref_file.write_text(json.dumps(prefs), encoding="utf-8")
        except Exception:
            pass

    for edge in edge_paths:
        if os.path.exists(edge):
            subprocess.Popen(
                [
                    edge,
                    f"--app={url}",
                    f"--user-data-dir={profile_dir}",
                    "--no-first-run",
                    "--no-default-browser-check",
                    f"--window-size={w},{h}",
                    f"--window-position={x},{y}",
                ]
            )
            return
    webbrowser.open(url)


def _resolve_valid_open_url() -> str:
    global current_local_session
    if current_local_session and current_local_session.get("user", {}).get("role") == "admin":
        ip = str(current_local_session.get("server_ip") or "127.0.0.1")
        port = int(current_local_session.get("server_port") or 8080)
        tok = str(current_local_session.get("token") or "")
        if tok:
            try:
                req = urllib.request.Request(
                    f"http://{ip}:{port}/api/me",
                    headers={"Cookie": f"thalix_session={tok}"},
                    method="GET",
                )
                with urllib.request.urlopen(req, timeout=2) as resp:
                    data = json.loads(resp.read().decode("utf-8"))
                    if resp.status == 200 and data.get("role") == "admin":
                        return f"http://{ip}:{port}/auth/sso?token={tok}&next_url=/master"
            except Exception:
                pass
        current_local_session = None
    return f"http://127.0.0.1:{LOCAL_PORT}"


def _get_open_url() -> str:
    return _resolve_valid_open_url()


def _tray_status_label(_item: Any = None) -> str:
    cfg = load_local_config()
    port = int(cfg.get("server_port", 8080))
    server_up = is_port_open("127.0.0.1", port) and (
        cfg.get("dedicated_server_host") or cfg.get("is_local_server")
    )
    if server_up and is_agent_active():
        return "Estado: Servidor + Compartiendo pantalla"
    if current_local_session:
        role = current_local_session.get("user", {}).get("role")
        if role == "admin":
            srv_ip = str(current_local_session.get("server_ip") or "127.0.0.1")
            srv_port = int(current_local_session.get("server_port") or port)
            if not _is_local_target_ip(srv_ip):
                return f"Estado: Admin en {srv_ip}:{srv_port}"
            return "Estado: Administrador (Segundo plano)"
        return "Estado: Cliente (Transmitiendo)" if is_agent_active() else "Estado: Cliente"
    if cfg.get("saved_role") == "client" and is_agent_active():
        return "Estado: Cliente (Transmitiendo)"
    if server_up:
        return "Estado: Servidor activo"
    return "Estado: En espera"


def start_tray_icon() -> None:
    global tray_icon
    if tray_icon is not None:
        return
    try:
        import pystray
        from PIL import Image

        png_logo = STATIC_DIR / "thalix-logo.png"
        if png_logo.exists():
            tray_img = Image.open(png_logo).convert("RGBA")
        elif ICON_PATH.exists():
            tray_img = Image.open(ICON_PATH).convert("RGBA")
        else:
            tray_img = Image.new("RGB", (64, 64), (17, 17, 17))

        def _on_open(icon: Any, item: Any) -> None:
            open_app_window(_get_open_url())

        def _on_exit(icon: Any, item: Any) -> None:
            stop_client_agent()
            stop_local_server()
            try:
                icon.stop()
            except Exception:
                pass
            os._exit(0)

        menu = pystray.Menu(
            pystray.MenuItem(_tray_status_label, None, enabled=False),
            pystray.Menu.SEPARATOR,
            pystray.MenuItem("Abrir Thalix Vision", _on_open, default=True),
            pystray.MenuItem("Salir completamente", _on_exit),
        )
        tray_icon = pystray.Icon("ThalixVision", tray_img, "Thalix Vision", menu)
        tray_icon.run_detached()
    except Exception:
        tray_icon = None


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--silent", action="store_true", help="Inicio automático en segundo plano")
    parser.add_argument("--no-tray", action="store_true", help="Desactivar icono en bandeja")
    args = parser.parse_args()

    if sys.stdout is None:
        log_file = open(USER_STATE_DIR / "app.log", "a", encoding="utf-8")
        sys.stdout = log_file  # type: ignore[assignment]
        sys.stderr = log_file  # type: ignore[assignment]

    if is_port_open("127.0.0.1", LOCAL_PORT):
        if not args.silent:
            open_url = f"http://127.0.0.1:{LOCAL_PORT}"
            try:
                with urllib.request.urlopen(f"http://127.0.0.1:{LOCAL_PORT}/api/local/open-url", timeout=2) as resp:
                    data = json.loads(resp.read().decode("utf-8"))
                    if data.get("url"):
                        open_url = str(data["url"])
            except Exception:
                pass
            open_app_window(open_url)
        return

    cfg = load_local_config()
    if not args.silent and not cfg.get("remember_credentials"):
        cfg["saved_role"] = ""
        cfg["saved_user"] = ""
        cfg["saved_password"] = ""
        save_local_config(cfg)
    port = int(cfg.get("server_port", 8080))
    wants_server = cfg.get("dedicated_server_host") or (
        cfg.get("remember_credentials") and cfg.get("is_local_server") and cfg.get("saved_role") == "admin"
    )
    if wants_server and cfg.get("server_enabled", True):
        start_local_server(port)

    if args.silent:
        from agent.agent import has_saved_device_token

        pc_id_local = socket.gethostname().lower()
        is_host_local = bool(cfg.get("dedicated_server_host") or cfg.get("is_local_server"))
        is_paired_client = bool(cfg.get("last_role_choice") == "client" and has_saved_device_token(pc_id_local))
        should_share_client = bool(
            (cfg.get("remember_credentials") and cfg.get("saved_role") == "client") or is_paired_client
        )
        should_share_admin = bool(
            cfg.get("share_server_screen")
            and (
                is_host_local
                or cfg.get("saved_role") == "admin"
                or cfg.get("last_role_choice") == "admin"
            )
        )
        if should_share_client or should_share_admin:
            agent_ip = "127.0.0.1" if is_host_local else str(cfg.get("server_ip", "127.0.0.1"))
            start_client_agent(
                agent_ip,
                port,
                str(cfg.get("pc_name", socket.gethostname())),
                float(cfg.get("fps", 18.0)),
                int(cfg.get("max_width", 1600)),
                int(cfg.get("jpeg_quality", 76)),
                bool(cfg.get("lossless", False)),
                worker_user=str(cfg.get("saved_user") or ""),
            )
    else:
        def _launch_ui() -> None:
            for _ in range(25):
                if is_port_open("127.0.0.1", LOCAL_PORT):
                    break
                time.sleep(0.15)
            open_app_window(f"http://127.0.0.1:{LOCAL_PORT}")

        threading.Thread(target=_launch_ui, daemon=True).start()

    if not args.no_tray:
        start_tray_icon()

    uvicorn.run(app, host="127.0.0.1", port=LOCAL_PORT, reload=False, log_config=None)


if __name__ == "__main__":
    main()
