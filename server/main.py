"""
Servidor central de Thalix Vision.
Gestiona equipos (conectados y sin servicio), roles, sesiones y proyección en TV.
"""

import asyncio
import base64
import hashlib
import io
import hmac
import json
import os
import re
import secrets
import socket
import sys
import time
import urllib.parse
import urllib.request
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

from fastapi import Cookie, FastAPI, HTTPException, Request, WebSocket, WebSocketDisconnect
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse, JSONResponse, RedirectResponse, Response
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel

HERE = Path(__file__).resolve().parent
SERVER_CODE_DIR = HERE / "server" if (HERE / "server" / "static").exists() else HERE
STATIC_DIR = SERVER_CODE_DIR / "static"
DATA_DIR = Path(os.environ.get("THALIX_DATA_DIR", str(Path.home() / ".thalix_vision" / "data")))
DATA_DIR.mkdir(parents=True, exist_ok=True)

if str(SERVER_CODE_DIR) not in sys.path:
    sys.path.insert(0, str(SERVER_CODE_DIR))
if str(SERVER_CODE_DIR.parent) not in sys.path:
    sys.path.insert(0, str(SERVER_CODE_DIR.parent))

from auth import AuthManager  # noqa: E402
try:
    from version import APP_VERSION  # noqa: E402
except Exception:
    APP_VERSION = "7.2.1"

GITHUB_REPO = os.environ.get("THALIX_GITHUB_REPO", "Steven9tp/thalix-vision").strip() or "Steven9tp/thalix-vision"
_gh_release_cache: dict[str, Any] = {"ts": 0.0, "data": None}


def _ver_tuple(v: str) -> tuple[int, ...]:
    nums: list[int] = []
    for part in str(v or "").strip().lstrip("vV").split("."):
        digits = "".join(ch for ch in part if ch.isdigit())
        nums.append(int(digits) if digits else 0)
    return tuple(nums or [0])


def _fetch_github_release(force: bool = False) -> dict[str, Any] | None:
    now = time.time()
    if not force and (now - float(_gh_release_cache.get("ts") or 0.0)) < 300.0:
        return _gh_release_cache.get("data")
    url = f"https://api.github.com/repos/{GITHUB_REPO}/releases/latest"
    req = urllib.request.Request(
        url,
        headers={
            "Accept": "application/vnd.github+json",
            "User-Agent": "Thalix-Vision-Updater/7.1",
        },
        method="GET",
    )
    try:
        with urllib.request.urlopen(req, timeout=3.5) as resp:
            raw = json.loads(resp.read().decode("utf-8", errors="ignore"))
        tag = str(raw.get("tag_name") or "").strip().lstrip("vV")
        notes = str(raw.get("body") or "").strip()[:240]
        assets_map: dict[str, dict[str, Any]] = {}
        for a in raw.get("assets") or []:
            aname = str(a.get("name") or "").lower()
            dl = str(a.get("browser_download_url") or "").strip()
            sz = int(a.get("size") or 0)
            if not dl:
                continue
            if aname.endswith(".exe") and "pc" not in assets_map:
                assets_map["pc"] = {"version": tag, "size": sz, "download_url": dl, "notes": notes, "available": True, "source": "github", "sha256": ""}
            elif aname.endswith(".apk") and ("tv" in aname) and "tv" not in assets_map:
                assets_map["tv"] = {"version": tag, "size": sz, "download_url": dl, "notes": notes, "available": True, "source": "github", "sha256": ""}
            elif aname.endswith(".apk") and ("movil" in aname or "mobile" in aname) and "mobile" not in assets_map:
                assets_map["mobile"] = {"version": tag, "size": sz, "download_url": dl, "notes": notes, "available": True, "source": "github", "sha256": ""}
            elif aname.endswith(".ipa") and "ios" not in assets_map:
                assets_map["ios"] = {"version": tag, "size": sz, "download_url": dl, "notes": notes, "available": True, "source": "github", "sha256": ""}
        parsed = {"version": tag, "notes": notes, "assets": assets_map, "html_url": str(raw.get("html_url") or "")}
        _gh_release_cache["ts"] = now
        _gh_release_cache["data"] = parsed
        return parsed
    except Exception:
        _gh_release_cache["ts"] = now - 240.0
        return _gh_release_cache.get("data")

UPDATES_DIR = DATA_DIR / "updates"
UPDATES_DIR.mkdir(parents=True, exist_ok=True)
UPDATE_TARGETS: dict[str, tuple[str, bytes, str]] = {
    "pc": ("Instalar_Thalix_Vision.exe", b"MZ", "application/octet-stream"),
    "tv": ("Thalix_Vision_TV.apk", b"PK", "application/vnd.android.package-archive"),
    "mobile": ("Thalix_Vision_Movil.apk", b"PK", "application/vnd.android.package-archive"),
    "ios": ("Thalix_Vision_iPhone.ipa", b"PK", "application/octet-stream"),
}
_update_hash_cache: dict[str, tuple[float, int, str]] = {}


def _file_sha256_cached(path: Path) -> str:
    st = path.stat()
    key = str(path)
    cached = _update_hash_cache.get(key)
    if cached and cached[0] == st.st_mtime and cached[1] == st.st_size:
        return cached[2]
    h = hashlib.sha256()
    with path.open("rb") as fh:
        for chunk in iter(lambda: fh.read(1024 * 1024), b""):
            h.update(chunk)
    digest = h.hexdigest()
    _update_hash_cache[key] = (st.st_mtime, st.st_size, digest)
    return digest


def _resolve_installer(target: str) -> tuple[Path | None, dict[str, Any]]:
    spec = UPDATE_TARGETS.get(target)
    if not spec:
        return None, {"available": False, "version": APP_VERSION, "sha256": "", "size": 0, "download_url": "", "notes": ""}
    filename, _, _ = spec
    candidates: list[tuple[Path, Path]] = [
        (UPDATES_DIR / filename, UPDATES_DIR / f"meta_{target}.json"),
    ]
    if getattr(sys, "frozen", False):
        exe_upd = Path(sys.executable).resolve().parent / "updates"
        candidates.append((exe_upd / filename, exe_upd / f"meta_{target}.json"))
    else:
        candidates.append((SERVER_CODE_DIR.parent / "dist" / filename, UPDATES_DIR / f"meta_{target}.json"))

    for fpath, mpath in candidates:
        if fpath.exists() and fpath.is_file() and fpath.stat().st_size > 0:
            meta: dict[str, Any] = {}
            if mpath.exists():
                try:
                    meta = json.loads(mpath.read_text(encoding="utf-8"))
                except Exception:
                    meta = {}
            ver = str(meta.get("version") or APP_VERSION).strip() or APP_VERSION
            notes = str(meta.get("notes") or "").strip()
            sha = _file_sha256_cached(fpath)
            size = int(fpath.stat().st_size)
            return fpath, {
                "available": True,
                "version": ver,
                "sha256": sha,
                "size": size,
                "download_url": f"/api/update/download/{target}",
                "notes": notes,
            }
    return None, {
        "available": False,
        "version": APP_VERSION,
        "sha256": "",
        "size": 0,
        "download_url": f"/api/update/download/{target}",
        "notes": "",
    }


def _build_update_payload(force_github: bool = False) -> dict[str, Any]:
    lan_targets = {t: {**_resolve_installer(t)[1], "source": "lan"} for t in UPDATE_TARGETS}
    gh = _fetch_github_release(force=force_github)
    gh_assets = (gh or {}).get("assets") or {}
    targets: dict[str, dict[str, Any]] = {}
    for t in UPDATE_TARGETS:
        lan_i = lan_targets[t]
        gh_i = gh_assets.get(t)
        if gh_i and gh_i.get("available"):
            if (not lan_i.get("available")) or (_ver_tuple(gh_i.get("version", "")) > _ver_tuple(lan_i.get("version", ""))):
                targets[t] = gh_i
                continue
        targets[t] = lan_i
    pc_info = targets["pc"]
    return {
        "ok": True,
        "server_version": APP_VERSION,
        "github_available": bool(gh and gh_assets),
        "github_version": str((gh or {}).get("version") or ""),
        "available": pc_info["available"],
        "version": pc_info["version"],
        "source": pc_info.get("source", "lan"),
        "sha256": pc_info["sha256"],
        "size": pc_info["size"],
        "download_url": pc_info["download_url"],
        "notes": pc_info["notes"],
        "targets": targets,
    }

SESSION_COOKIE = "thalix_session"
TV_COOKIE = "thalix_tv_code"
TV_TOKEN_COOKIE = "thalix_tv_token"
TV_CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"
TV_AUTO_RETURN_SECONDS = 15
TV_KEY_TTL_SECONDS = 10 * 60
CURRENT_PORT = 8080

auth_manager = AuthManager(DATA_DIR / "users.json")
PCS_CONFIG_FILE = DATA_DIR / "pcs_config.json"
TV_CONFIG_FILE = DATA_DIR / "tv_config.json"
TV_PAIRING_FILE = DATA_DIR / "tv_pairing.json"
PNL_API_FILE = DATA_DIR / "pnl_api.json"
PNL_CACHE_FILE = DATA_DIR / "pnl_cache.json"
PNL_HISTORY_FILE = DATA_DIR / "pnl_history.json"
USER_PNL_APIS_FILE = DATA_DIR / "user_pnl_apis.json"

app = FastAPI(title="Thalix Vision", version="4.0.0")


def set_server_port(port: int) -> None:
    global CURRENT_PORT
    CURRENT_PORT = int(port)


def _hash_secret(raw: str) -> str:
    return hashlib.sha256(raw.encode("utf-8")).hexdigest()


def _normalize_tv_code(code: str | None) -> str:
    return re.sub(r"[^A-Z0-9]", "", (code or "").strip().upper())


def _generate_tv_code() -> str:
    raw = "".join(secrets.choice(TV_CODE_ALPHABET) for _ in range(8))
    return f"{raw[:4]}-{raw[4:]}"


app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)


@app.middleware("http")
async def disable_static_cache(request: Request, call_next: Any) -> Any:
    response = await call_next(request)
    if (
        request.url.path.startswith("/static/")
        or request.url.path in {"/", "/tv", "/login", "/master", "/mobile"}
        or request.url.path.startswith("/tv/")
    ):
        response.headers["Cache-Control"] = "no-store, no-cache, must-revalidate, max-age=0"
    return response


app.mount("/static", StaticFiles(directory=str(STATIC_DIR)), name="static")


def _load_json(path: Path, default: Any) -> Any:
    if path.exists():
        try:
            return json.loads(path.read_text(encoding="utf-8"))
        except Exception:
            pass
    return default


def _save_json(path: Path, data: Any) -> None:
    raw = json.dumps(data, indent=2, ensure_ascii=False)
    tmp = path.with_suffix(path.suffix + ".tmp")
    tmp.write_text(raw, encoding="utf-8")
    os.replace(tmp, path)
    try:
        if path.name in {"pcs_config.json", "tv_config.json"}:
            bdir = DATA_DIR / "backups"
            bdir.mkdir(parents=True, exist_ok=True)
            bfile = bdir / f"{path.stem}_{int(time.time())}.json"
            bfile.write_text(raw, encoding="utf-8")
            existing = sorted(bdir.glob(f"{path.stem}_*.json"))
            for old in existing[:-10]:
                try:
                    old.unlink()
                except Exception:
                    pass
    except Exception:
        pass


# Carga configuración persistente de PCs (apodos + estado aceptado/rechazado + token + pnl)
raw_pcs_cfg = _load_json(PCS_CONFIG_FILE, {})
saved_pcs_meta: dict[str, dict[str, Any]] = {}
if isinstance(raw_pcs_cfg, dict):
    for k, v in raw_pcs_cfg.items():
        if isinstance(v, str):
            saved_pcs_meta[k] = {
                "name": v,
                "ip": "",
                "hostname": k,
                "status": "accepted",
                "device_type": "pc",
                "device_token_hash": "",
                "worker_user": "",
                "pnl_url": "",
                "pnl_urls": {},
                "pnl_apis": [],
                "pnl_enabled": True,
            }
        elif isinstance(v, dict):
            raw_purls = v.get("pnl_urls") if isinstance(v.get("pnl_urls"), dict) else {}
            raw_papis = v.get("pnl_apis") if isinstance(v.get("pnl_apis"), list) else []
            saved_pcs_meta[k] = {
                "name": str(v.get("name") or k),
                "ip": str(v.get("ip") or ""),
                "hostname": str(v.get("hostname") or k),
                "status": str(v.get("status") or "accepted"),
                "device_type": str(v.get("device_type") or "pc"),
                "device_token_hash": str(v.get("device_token_hash") or ""),
                "worker_user": str(v.get("worker_user") or ""),
                "pnl_url": str(v.get("pnl_url") or ""),
                "pnl_urls": {str(ck): str(cv).strip() for ck, cv in raw_purls.items() if str(ck).strip() and str(cv).strip()},
                "pnl_apis": [
                    {
                        "id": str(it.get("id") or f"api-{i + 1}").strip()[:40],
                        "name": str(it.get("name") or f"Empresa {i + 1}").strip()[:30],
                        "api_url": str(it.get("api_url") or "").strip()[:400],
                        "api_key": str(it.get("api_key") or "").strip()[:250],
                    }
                    for i, it in enumerate(raw_papis[:8])
                    if isinstance(it, dict) and str(it.get("api_url") or "").strip()
                ],
                "pnl_enabled": bool(v.get("pnl_enabled", True)),
            }

user_pnl_apis: dict[str, dict[str, Any]] = _load_json(USER_PNL_APIS_FILE, {})
if not isinstance(user_pnl_apis, dict):
    user_pnl_apis = {}


def _sanitize_own_pnl_apis(raw_list: list[Any]) -> list[dict[str, str]]:
    out: list[dict[str, str]] = []
    for idx, item in enumerate((raw_list or [])[:8]):
        if isinstance(item, dict):
            cid = str(item.get("id") or "").strip()
            cname = str(item.get("name") or "").strip()
            url = str(item.get("api_url") or "").strip()
            key = str(item.get("api_key") or "").strip()
        else:
            cid = str(getattr(item, "id", "") or "").strip()
            cname = str(getattr(item, "name", "") or "").strip()
            url = str(getattr(item, "api_url", "") or "").strip()
            key = str(getattr(item, "api_key", "") or "").strip()
        if not url:
            continue
        out.append({
            "id": (cid or f"api-{idx + 1}")[:40],
            "name": (cname or f"Empresa {idx + 1}")[:30],
            "api_url": url[:400],
            "api_key": key[:250],
        })
    return out

tv_pairing_state: dict[str, Any] = _load_json(TV_PAIRING_FILE, {"keys": [], "tvs": {}})
if not isinstance(tv_pairing_state, dict):
    tv_pairing_state = {"keys": [], "tvs": {}}
tv_pairing_state.setdefault("keys", [])
tv_pairing_state.setdefault("tvs", {})


def _save_tv_pairing() -> None:
    _save_json(TV_PAIRING_FILE, tv_pairing_state)


def _format_tv_code(custom_code: str = "") -> str:
    if not custom_code.strip():
        return _generate_tv_code()
    clean = _normalize_tv_code(custom_code)
    if len(clean) < 6:
        raise ValueError("La clave debe tener al menos 6 caracteres alfanuméricos.")
    return f"{clean[:4]}-{clean[4:]}" if len(clean) == 8 else clean


def _create_one_time_tv_key(
    tv_label: str = "TV Principal",
    ttl_seconds: int = TV_KEY_TTL_SECONDS,
    reusable: bool = False,
    custom_code: str = "",
    screens_per_view: int = 0,
    pc_ids: list[str] | None = None,
) -> dict[str, Any]:
    now = time.time()
    code_fmt = _format_tv_code(custom_code)
    code_norm = _normalize_tv_code(code_fmt)
    clean_pcs = list(dict.fromkeys([str(x).strip().lower() for x in (pc_ids or []) if str(x).strip()]))
    entry = {
        "id": secrets.token_hex(6),
        "code": code_fmt,
        "code_hash": _hash_secret(code_norm),
        "label": tv_label.strip() or "TV",
        "port": int(CURRENT_PORT),
        "created_at": now,
        "expires_at": now + max(60, min(int(ttl_seconds), 30 * 24 * 3600)),
        "reusable": bool(reusable),
        "use_count": 0,
        "screens_per_view": max(0, min(int(screens_per_view or 0), 16)),
        "pc_ids": clean_pcs,
        "used": False,
        "used_at": None,
        "used_by_tv_id": None,
        "revoked": False,
    }
    tv_pairing_state["keys"].insert(0, entry)
    tv_pairing_state["keys"] = tv_pairing_state["keys"][:60]
    _save_tv_pairing()
    return entry


def _redeem_one_time_tv_key(code: str, tv_name: str = "", client_ip: str = "") -> tuple[dict[str, Any] | None, str | None, str | None]:
    norm = _normalize_tv_code(code)
    if len(norm) < 6:
        return None, None, "Clave de TV inválida."
    now = time.time()
    c_hash = _hash_secret(norm)
    matched = None
    for k in tv_pairing_state["keys"]:
        if k.get("code_hash") == c_hash:
            matched = k
            break
    if not matched:
        return None, None, "Clave de TV no encontrada o expirada."
    if matched.get("revoked"):
        return None, None, "Esta clave fue cancelada por el administrador."
    if not matched.get("reusable") and matched.get("used"):
        return None, None, "Esta clave ya fue usada (es de un solo uso). Solicita una nueva."
    if float(matched.get("expires_at") or 0) <= now:
        return None, None, "Esta clave expiró. Solicita una nueva al administrador."
    if int(matched.get("port") or CURRENT_PORT) != int(CURRENT_PORT):
        return None, None, f"Esta clave corresponde al puerto {matched.get('port')}."

    tv_id = f"tv-{secrets.token_hex(6)}"
    raw_token = secrets.token_urlsafe(32)
    matched["use_count"] = int(matched.get("use_count") or 0) + 1
    matched["last_used_at"] = now
    if not matched.get("reusable"):
        matched["used"] = True
        matched["used_at"] = now
        matched["used_by_tv_id"] = tv_id

    base_label = str(matched.get("label") or "TV")
    auto_name = f"{base_label} #{matched['use_count']}" if matched.get("reusable") else base_label
    tv_record = {
        "tv_id": tv_id,
        "name": tv_name.strip() or auto_name,
        "token_hash": _hash_secret(raw_token),
        "key_id": str(matched.get("id") or ""),
        "group_label": str(matched.get("label") or "TV"),
        "screens_per_view": int(matched.get("screens_per_view") or 0),
        "pc_ids": list(matched.get("pc_ids") or []),
        "fit_mode": "contain",
        "show_pnl": True,
        "focus_timeout_sec": 15,
        "port": int(CURRENT_PORT),
        "last_ip": client_ip,
        "paired_at": now,
        "revoked": False,
    }
    tv_pairing_state["tvs"][tv_id] = tv_record
    _save_tv_pairing()

    # Genera automáticamente la siguiente clave pendiente de 1 solo uso si no queda otra activa
    if not matched.get("reusable"):
        has_pending = any(
            (not k.get("used")) and (not k.get("revoked")) and float(k.get("expires_at") or 0) > now
            for k in tv_pairing_state["keys"]
        )
        if not has_pending:
            nxt = _create_one_time_tv_key("TV")
            tv_config["tv_code"] = nxt["code"]
            _save_json(TV_CONFIG_FILE, tv_config)
    return tv_record, raw_token, None


def _verify_tv_token(raw_token: str | None) -> dict[str, Any] | None:
    if not raw_token:
        return None
    t_hash = _hash_secret(raw_token)
    for tv in tv_pairing_state["tvs"].values():
        if not tv.get("revoked") and hmac.compare_digest(str(tv.get("token_hash") or ""), t_hash):
            return tv
    return None


tv_config: dict[str, Any] = _load_json(
    TV_CONFIG_FILE,
    {
        "mode": "grid",
        "focused_pc_id": None,
        "hidden_pcs": [],
        "fit_mode": "contain",
        "focus_until": None,
        "focus_pinned": False,
        "only_online": False,
        "audio_pc_id": None,
        "screen_order": [],
        "show_company_screens": True,
        "visible_companies": ["agencia", "backster"],
        "tv_overrides": {},
        "auto_return_seconds": TV_AUTO_RETURN_SECONDS,
        "tv_code": "",
    },
)
if not isinstance(tv_config, dict):
    tv_config = {"mode": "grid", "focused_pc_id": None, "hidden_pcs": [], "tv_overrides": {}}
tv_config.setdefault("fit_mode", "contain")
tv_config.setdefault("focus_pinned", False)
tv_config.setdefault("only_online", False)
tv_config.setdefault("screen_order", [])
if not isinstance(tv_config.get("screen_order"), list):
    tv_config["screen_order"] = []
tv_config.setdefault("show_company_screens", True)
if not isinstance(tv_config.get("visible_companies"), list):
    tv_config["visible_companies"] = (
        ["agencia", "backster"] if tv_config.get("show_company_screens", True) else []
    )
else:
    tv_config["visible_companies"] = [
        str(c).strip().lower()
        for c in tv_config["visible_companies"]
        if str(c).strip().lower() in {"agencia", "backster"}
    ]
tv_config["show_company_screens"] = len(tv_config["visible_companies"]) > 0
tv_config["audio_pc_id"] = None
if not isinstance(tv_config.get("tv_overrides"), dict):
    tv_config["tv_overrides"] = {}
tv_config["auto_return_seconds"] = TV_AUTO_RETURN_SECONDS
tv_config["focus_until"] = None
if tv_config.get("mode") == "focus" and not tv_config.get("focus_pinned"):
    tv_config["mode"] = "grid"
    tv_config["focused_pc_id"] = None
for _ov_tv_id in list(tv_config["tv_overrides"].keys()):
    _ov_val = tv_config["tv_overrides"].get(_ov_tv_id)
    if not isinstance(_ov_val, dict):
        tv_config["tv_overrides"].pop(_ov_tv_id, None)
    elif _ov_val.get("mode") == "focus" and not _ov_val.get("focus_pinned"):
        tv_config["tv_overrides"].pop(_ov_tv_id, None)
    else:
        _ov_val["focus_until"] = None

active_pending_keys = [
    k for k in tv_pairing_state["keys"]
    if (not k.get("used")) and (not k.get("revoked")) and float(k.get("expires_at") or 0) > time.time()
]
if active_pending_keys:
    tv_config["tv_code"] = active_pending_keys[0]["code"]
else:
    first_key = _create_one_time_tv_key("TV Principal")
    tv_config["tv_code"] = first_key["code"]
_save_json(TV_CONFIG_FILE, tv_config)


def _default_pnl_companies() -> list[dict[str, str]]:
    return [
        {"id": "agencia", "name": "Agencia Textil", "api_url": "http://{ip}:7878/api/metrics/agencia", "stock_api_url": "", "api_key": ""},
        {"id": "backster", "name": "BACKSTER", "api_url": "http://{ip}:7878/api/metrics/backster", "stock_api_url": "", "api_key": ""},
    ]


def _normalize_pnl_config(raw: Any) -> dict[str, Any]:
    if not isinstance(raw, dict):
        return {"poll_interval": 3, "companies": _default_pnl_companies()}
    poll_interval = max(2, min(int(raw.get("poll_interval") or 3), 300))
    raw_comps = raw.get("companies")
    companies: list[dict[str, str]] = []
    if isinstance(raw_comps, list) and raw_comps:
        for idx, c in enumerate(raw_comps[:12]):
            if not isinstance(c, dict):
                continue
            cid = str(c.get("id") or f"comp-{idx + 1}").strip() or f"comp-{idx + 1}"
            name = str(c.get("name") or f"Empresa {idx + 1}").strip()[:30] or f"Empresa {idx + 1}"
            companies.append({
                "id": cid,
                "name": name,
                "api_url": str(c.get("api_url") or "").strip()[:400],
                "stock_api_url": str(c.get("stock_api_url") or "").strip()[:400],
                "api_key": str(c.get("api_key") or "").strip()[:250],
            })
    if not companies:
        c1_name = str(raw.get("company1_name") or "").strip()[:30]
        c2_name = str(raw.get("company2_name") or "").strip()[:30]
        legacy_url = str(raw.get("api_url") or "").strip()[:400]
        legacy_key = str(raw.get("api_key") or "").strip()[:250]
        if c1_name or c2_name or legacy_url:
            companies = [
                {"id": "comp-1", "name": c1_name or "Empresa 1", "api_url": legacy_url, "stock_api_url": "", "api_key": legacy_key},
                {"id": "comp-2", "name": c2_name or "Empresa 2", "api_url": "", "stock_api_url": "", "api_key": ""},
            ]
        else:
            companies = _default_pnl_companies()
    return {"poll_interval": poll_interval, "companies": companies}


def _load_pnl_disk_cache() -> dict[str, dict[str, dict[str, Any]]]:
    raw = _load_json(PNL_CACHE_FILE, {})
    if not isinstance(raw, dict):
        return {}
    out: dict[str, dict[str, dict[str, Any]]] = {}
    for cid, entries in raw.items():
        if not isinstance(entries, dict):
            continue
        clean_entries: dict[str, dict[str, Any]] = {}
        for k, v in entries.items():
            if isinstance(v, dict):
                item = dict(v)
                item["source"] = "cached"
                clean_entries[str(k)] = item
        if clean_entries:
            out[str(cid)] = clean_entries
    return out


def _save_pnl_cache() -> None:
    try:
        _save_json(PNL_CACHE_FILE, pnl_company_cache)
        _save_json(PNL_HISTORY_FILE, pnl_series_history)
    except Exception:
        pass


def _load_pnl_history_disk() -> dict[str, dict[str, list[float]]]:
    raw = _load_json(PNL_HISTORY_FILE, {})
    if not isinstance(raw, dict):
        return {}
    out: dict[str, dict[str, list[float]]] = {}
    for cid, keys in raw.items():
        if not isinstance(keys, dict):
            continue
        clean_k: dict[str, list[float]] = {}
        for k, pts in keys.items():
            if isinstance(pts, list):
                nums = []
                for v in pts[-20:]:
                    try:
                        nums.append(round(float(v), 2))
                    except Exception:
                        pass
                if len(nums) >= 2:
                    clean_k[str(k)] = nums
        if clean_k:
            out[str(cid)] = clean_k
    return out


pnl_api_config: dict[str, Any] = _normalize_pnl_config(_load_json(PNL_API_FILE, {}))
pnl_company_cache: dict[str, dict[str, dict[str, Any]]] = _load_pnl_disk_cache()
pnl_series_history: dict[str, dict[str, list[float]]] = _load_pnl_history_disk()
pnl_company_errors: dict[str, str] = {}
pnl_last_fingerprints: dict[str, str] = {}
pnl_last_sync: float = 0.0
pnl_last_error: str = ""
pnl_poll_task: asyncio.Task[None] | None = None


def _neutral_company_pnl(company_name: str, source: str = "empty") -> dict[str, Any]:
    """Estado neutro inicial cuando un equipo aun no tiene datos o movimientos propios."""
    return {
        "name": company_name,
        "delta_pct": 0.0,
        "series": [],
        "neutral": True,
        "status": "neu",
        "source": source,
    }


def _resolve_pnl_status(
    delta_pct: float,
    series: list[float],
    tendencia: str = "estable",
    has_activity: bool = False,
) -> tuple[bool, str]:
    """Determina si el PnL va bien ('pos'), mal ('neg') o neutro ('neu')."""
    t_low = str(tendencia or "estable").strip().lower()
    has_drop = len(series) >= 2 and series[-1] < series[-2]
    has_gain = len(series) >= 2 and series[-1] > series[-2]

    if delta_pct < -0.05 or t_low == "bajando" or (has_drop and delta_pct <= 0.0):
        return False, "neg"
    if not has_activity and len(series) < 2 and abs(delta_pct) < 1e-6:
        return True, "neu"
    if delta_pct > 0.05 or t_low == "subiendo" or (has_activity and has_gain):
        return False, "pos"
    if has_activity:
        return False, "pos"
    return True, "neu"


def _apply_realtime_history(cid: str, key: str, raw_entry: dict[str, Any]) -> dict[str, Any]:
    """Mantiene historial de picos/valles acorde al PnL% en el tiempo (neutro si no hay movimientos)."""
    entry = dict(raw_entry)
    entry.pop("total", None)
    entry.pop("ordenes", None)
    entry.pop("moneda", None)

    raw_series = [round(float(x), 2) for x in (entry.get("series") or [])]
    delta_pct = round(float(entry.get("delta_pct") or 0.0), 1)
    tendencia = str(entry.get("tendencia") or "estable")
    has_activity = not bool(entry.get("neutral", False))

    hist_bucket = pnl_series_history.setdefault(cid, {})
    hist = hist_bucket.get(key)

    if len(raw_series) >= 2:
        # Si ya venia serie multidia en PnL%, la conservamos y vamos agregando cada nuevo cambio de PnL%
        if hist and len(hist) >= 2:
            final_series = list(hist)
            if abs(final_series[-1] - delta_pct) > 1e-6:
                final_series.append(delta_pct)
                final_series = final_series[-20:]
        else:
            final_series = raw_series[-20:]
        hist_bucket[key] = list(final_series)
    else:
        if not hist:
            if not has_activity and abs(delta_pct) < 1e-6:
                final_series = []
            else:
                final_series = [0.0, delta_pct]
                hist_bucket[key] = list(final_series)
        else:
            if abs(hist[-1] - delta_pct) > 1e-6:
                hist.append(delta_pct)
                if len(hist) > 20:
                    del hist[:-20]
            final_series = list(hist)

    if len(final_series) >= 2 and abs(delta_pct) < 1e-6 and abs(final_series[-1] - final_series[-2]) > 1e-6:
        delta_pct = round(final_series[-1] - final_series[-2], 1)

    is_neutral, status = _resolve_pnl_status(delta_pct, final_series, tendencia, has_activity or len(final_series) >= 2)
    entry["series"] = [] if is_neutral else final_series
    entry["delta_pct"] = delta_pct
    entry["neutral"] = is_neutral
    entry["status"] = status
    return entry


def _parse_agencia_textil_entry(data: dict[str, Any], comp_name: str) -> dict[str, Any]:
    resumen = data.get("resumen") if isinstance(data.get("resumen"), dict) else {}
    serie_diaria = data.get("serie_diaria") if isinstance(data.get("serie_diaria"), list) else []
    day_totals: list[float] = []
    for pt in serie_diaria[-20:]:
        if isinstance(pt, dict):
            val = pt.get("ingresos")
            if val is None:
                val = pt.get("pnl_acumulado", 0.0)
            try:
                day_totals.append(round(float(val), 2))
            except Exception:
                pass

    pnl_var_raw = resumen.get("pnl_variacion_pct")
    avance_raw = resumen.get("avance_meta_pct")
    try:
        pnl_var = float(pnl_var_raw) if pnl_var_raw is not None else 0.0
    except Exception:
        pnl_var = 0.0
    try:
        avance = float(avance_raw) if avance_raw is not None else 0.0
    except Exception:
        avance = 0.0

    try:
        total_ing = float(resumen.get("ingresos_totales", 0.0))
    except Exception:
        total_ing = 0.0
    try:
        ordenes = int(resumen.get("ordenes_totales", 0))
    except Exception:
        ordenes = 0

    has_activity = total_ing > 0.0 or ordenes > 0 or len(day_totals) > 0

    if len(day_totals) >= 2 or abs(pnl_var) > 1e-6:
        delta_pct = round(pnl_var, 1)
    elif has_activity:
        delta_pct = round(avance, 1)
    else:
        delta_pct = 0.0

    # Convierte la serie diaria en variaciones PnL% (nunca expone dinero en la serie)
    pnl_series: list[float] = []
    if len(day_totals) >= 2:
        pnl_series.append(0.0)
        for idx in range(1, len(day_totals)):
            prev_v = day_totals[idx - 1]
            cur_v = day_totals[idx]
            if prev_v > 0.0:
                step_pct = round(((cur_v - prev_v) / prev_v) * 100.0, 1)
            elif cur_v > 0.0:
                step_pct = 100.0
            else:
                step_pct = 0.0
            pnl_series.append(step_pct)
    elif has_activity:
        pnl_series = [0.0, delta_pct]

    tendencia = str(resumen.get("tendencia") or "estable")
    is_neutral, status = _resolve_pnl_status(delta_pct, pnl_series, tendencia, has_activity)

    return {
        "name": comp_name or str(data.get("nombre") or "Empresa"),
        "delta_pct": delta_pct,
        "series": [] if is_neutral else pnl_series,
        "tendencia": tendencia,
        "neutral": is_neutral,
        "status": status,
        "source": "live",
    }


def _normalize_company_entry(raw: Any, default_name: str) -> dict[str, Any]:
    if isinstance(raw, (int, float)):
        delta = round(float(raw), 1)
        if abs(delta) < 1e-6:
            return _neutral_company_pnl(default_name, source="live")
        series = [0.0, delta]
        is_neutral, status = _resolve_pnl_status(delta, series, "estable", True)
        return {
            "name": default_name,
            "delta_pct": delta,
            "series": series,
            "neutral": is_neutral,
            "status": status,
            "source": "live",
        }
    if not isinstance(raw, dict):
        return _neutral_company_pnl(default_name, source="empty")
    if "resumen" in raw or "serie_diaria" in raw:
        return _parse_agencia_textil_entry(raw, default_name)
    name = str(raw.get("name") or raw.get("company") or raw.get("empresa") or default_name).strip() or default_name
    raw_series = raw.get("series") or raw.get("history") or raw.get("points") or raw.get("values")
    series: list[float] = []
    if isinstance(raw_series, list):
        for v in raw_series[-20:]:
            try:
                series.append(round(float(v), 2))
            except Exception:
                pass
    delta_raw = raw.get("delta_pct")
    if delta_raw is None:
        delta_raw = raw.get("pnl_pct") if raw.get("pnl_pct") is not None else raw.get("pct")
    if delta_raw is None:
        delta_raw = raw.get("pnl")
    if delta_raw is not None:
        try:
            delta = round(float(delta_raw), 1)
        except Exception:
            delta = 0.0
    elif len(series) >= 2:
        delta = round(((series[-1] - series[0]) / max(1.0, abs(series[0]))) * 100.0, 1)
    else:
        delta = 0.0

    tendencia = str(raw.get("tendencia") or "estable")
    has_act = len(series) >= 2 or abs(delta) > 1e-6
    is_neutral, status = _resolve_pnl_status(delta, series, tendencia, has_act)
    return {
        "name": name,
        "delta_pct": delta,
        "series": [] if is_neutral else series,
        "neutral": is_neutral,
        "status": status,
        "source": "live",
    }


def _parse_single_company_payload(data: Any, comp_name: str) -> dict[str, dict[str, Any]]:
    if isinstance(data, dict):
        workers_raw = data.get("por_asesor") or data.get("workers") or data.get("trabajadores")
        if isinstance(workers_raw, dict):
            out_w: dict[str, dict[str, Any]] = {}
            for k, v in workers_raw.items():
                clean_k = str(k).strip().lower()
                if clean_k and isinstance(v, (dict, int, float)):
                    entry = _normalize_company_entry(v, comp_name)
                    entry["name"] = comp_name
                    out_w[clean_k] = entry
            if out_w:
                return out_w
        if isinstance(workers_raw, list):
            out_l: dict[str, dict[str, Any]] = {}
            for item in workers_raw:
                if isinstance(item, dict):
                    k = str(item.get("asesor") or item.get("pc_id") or item.get("username") or item.get("user") or item.get("name") or item.get("id") or "").strip().lower()
                    if k:
                        entry = _normalize_company_entry(item, comp_name)
                        entry["name"] = comp_name
                        out_l[k] = entry
            if out_l:
                return out_l
        if "resumen" in data or "serie_diaria" in data:
            return {"__single__": _parse_agencia_textil_entry(data, comp_name)}
    records: list[tuple[str, Any]] = []
    if isinstance(data, list):
        for item in data:
            if isinstance(item, dict):
                k = str(item.get("pc_id") or item.get("asesor") or item.get("username") or item.get("user") or item.get("name") or item.get("id") or "").strip().lower()
                if k:
                    records.append((k, item))
    elif isinstance(data, dict):
        seq = data.get("items") or data.get("users") or data.get("pcs") or data.get("data")
        if isinstance(seq, list):
            for item in seq:
                if isinstance(item, dict):
                    k = str(item.get("pc_id") or item.get("asesor") or item.get("username") or item.get("user") or item.get("name") or item.get("id") or "").strip().lower()
                    if k:
                        records.append((k, item))
        else:
            for k, v in data.items():
                if isinstance(v, (dict, int, float)):
                    records.append((str(k).strip().lower(), v))
    parsed: dict[str, dict[str, Any]] = {}
    for key, rec in records:
        entry = _normalize_company_entry(rec, comp_name)
        entry["name"] = comp_name
        parsed[key] = entry
    return parsed


def _extract_url_path(url: str) -> str:
    if url.startswith("/"):
        return url
    try:
        parsed = urllib.parse.urlparse(url)
        path = parsed.path or ""
        if parsed.query:
            path = f"{path}?{parsed.query}"
        return path
    except Exception:
        return ""


def _fetch_external_pnl_sync(url: str, api_key: str, timeout: float = 3.5) -> Any:
    headers = {"Accept": "application/json", "User-Agent": "ThalixVision/4.0"}
    if api_key.strip():
        headers["Authorization"] = f"Bearer {api_key.strip()}"
        headers["X-API-Key"] = api_key.strip()
    req = urllib.request.Request(url, headers=headers, method="GET")
    with urllib.request.urlopen(req, timeout=timeout) as resp:
        return json.loads(resp.read().decode("utf-8"))


def _url_uses_pc_template(url: str) -> bool:
    u = url.strip()
    return u.startswith("/") or any(tok in u for tok in ("{ip}", "{user}", "{usuario}", "{asesor}", "{pc}", "{pc_id}", "{name}", "{hostname}"))


def _resolve_pc_target_url(pc: "PCState", cid: str, global_url: str, first_cid: str) -> str:
    """Resuelve una URL exclusiva para esta PC y esta empresa sin mezclarla con otras."""
    per_comp = str((pc.pnl_urls or {}).get(cid) or "").strip()
    if per_comp.startswith(("http://", "https://")):
        return per_comp
    pc_ip = str(pc.ip or "").strip()
    if per_comp.startswith("/") and pc_ip:
        return f"http://{pc_ip}:7878{per_comp}"

    legacy = str(pc.pnl_url or "").strip()
    if legacy.startswith(("http://", "https://")):
        g_path = _extract_url_path(global_url.replace("{ip}", pc_ip or "127.0.0.1"))
        if "/api/" not in legacy:
            return legacy.rstrip("/") + (g_path if g_path.startswith("/") else "/api/metrics/agencia")
        if (not global_url) or cid == first_cid:
            return legacy
    elif legacy.startswith("/") and pc_ip:
        return f"http://{pc_ip}:7878{legacy}"

    if not global_url or not _url_uses_pc_template(global_url):
        return ""

    if ("{ip}" in global_url or global_url.startswith("/")) and not pc_ip:
        return ""
    if global_url.startswith("/"):
        return f"http://{pc_ip}:7878{global_url}"

    user_alias = str(pc.worker_user or "").strip()
    if not user_alias and legacy and not legacy.startswith(("http://", "https://", "/")):
        user_alias = legacy
    if not user_alias:
        user_alias = str(pc.name or pc.pc_id).strip()

    out = global_url.replace("{ip}", pc_ip)
    out = out.replace("{user}", urllib.parse.quote(user_alias, safe=""))
    out = out.replace("{usuario}", urllib.parse.quote(user_alias, safe=""))
    out = out.replace("{asesor}", urllib.parse.quote(user_alias, safe=""))
    out = out.replace("{pc}", urllib.parse.quote(pc.pc_id, safe=""))
    out = out.replace("{pc_id}", urllib.parse.quote(pc.pc_id, safe=""))
    out = out.replace("{name}", urllib.parse.quote(pc.name, safe=""))
    out = out.replace("{hostname}", urllib.parse.quote(pc.hostname, safe=""))
    return out


def _pick_worker_entry(parsed: dict[str, dict[str, Any]], pc: "PCState") -> dict[str, Any] | None:
    if "__single__" in parsed and len(parsed) == 1:
        return parsed["__single__"]
    legacy = str(pc.pnl_url or "").strip().lower()
    keys = [
        f"pc:{pc.pc_id.lower()}",
        str(pc.worker_user or "").strip().lower(),
        legacy if legacy and not legacy.startswith(("http://", "https://", "/")) else "",
        pc.pc_id.lower(),
        pc.name.strip().lower(),
        pc.hostname.strip().lower(),
        str(pc.ip or "").strip().lower(),
    ]
    for k in keys:
        if k and k in parsed:
            return parsed[k]
    return parsed.get("__single__")


def _mark_company_cache_stale(cid: str) -> None:
    existing = pnl_company_cache.get(cid)
    if not existing:
        return
    for entry in existing.values():
        if isinstance(entry, dict):
            entry["source"] = "cached"


async def _refresh_single_company(comp: dict[str, str]) -> bool:
    cid = comp["id"]
    cname = comp["name"]
    global_url = str(comp.get("api_url") or "").strip()
    api_key = str(comp.get("api_key") or "")
    comps_cfg = pnl_api_config.get("companies") or []
    first_cid = str(comps_cfg[0]["id"]) if comps_cfg else cid

    prev = pnl_company_cache.get(cid) or {}
    merged: dict[str, dict[str, Any]] = {
        k: {**v, "source": "cached"}
        for k, v in prev.items()
        if isinstance(v, dict) and k not in ("*", "__single__")
    }

    pc_targets: dict[str, list["PCState"]] = {}
    for pc in list(pcs.values()):
        t_url = _resolve_pc_target_url(pc, cid, global_url, first_cid)
        if t_url:
            pc_targets.setdefault(t_url, []).append(pc)

    if not global_url and not pc_targets:
        pnl_company_cache.pop(cid, None)
        pnl_company_errors.pop(cid, None)
        return False

    any_ok = False
    last_err = ""

    # 1) Consultar URLs exclusivas por PC (nunca comparte respuesta entre PCs diferentes)
    if pc_targets:
        async def _fetch_pc_target(t_url: str, target_pcs: list["PCState"]) -> tuple[list["PCState"], dict[str, dict[str, Any]] | None]:
            try:
                raw = await asyncio.to_thread(_fetch_external_pnl_sync, t_url, api_key, 2.2)
                return target_pcs, _parse_single_company_payload(raw, cname)
            except Exception:
                # Fallback offline a IP LAN local de esa misma PC si la URL era externa (https)
                path = _extract_url_path(t_url)
                if path.startswith("/api/"):
                    for tp in target_pcs:
                        if tp.ip:
                            fb_url = f"http://{tp.ip}:7878{path}"
                            if fb_url != t_url:
                                try:
                                    raw_fb = await asyncio.to_thread(_fetch_external_pnl_sync, fb_url, api_key, 1.8)
                                    return target_pcs, _parse_single_company_payload(raw_fb, cname)
                                except Exception:
                                    pass
                return target_pcs, None

        pc_results = await asyncio.gather(*(_fetch_pc_target(u, ps) for u, ps in pc_targets.items()))
        for target_pcs, parsed in pc_results:
            if not parsed:
                continue
            any_ok = True
            for tp in target_pcs:
                chosen = _pick_worker_entry(parsed, tp)
                if chosen:
                    k = f"pc:{tp.pc_id.lower()}"
                    merged[k] = _apply_realtime_history(cid, k, chosen)

    # 2) Si la URL global es fija (sin {ip}/{user}), consultar como API multi-trabajador o ligada solo al host exacto
    if global_url and not _url_uses_pc_template(global_url):
        parsed_global: dict[str, dict[str, Any]] | None = None
        used_url = global_url
        try:
            raw_g = await asyncio.to_thread(_fetch_external_pnl_sync, global_url, api_key, 3.5)
            parsed_global = _parse_single_company_payload(raw_g, cname)
        except Exception as exc:
            last_err = str(exc)[:100]
            path = _extract_url_path(global_url)
            if path.startswith("/api/") and "127.0.0.1" not in global_url and "localhost" not in global_url:
                try:
                    used_url = f"http://127.0.0.1:7878{path}"
                    raw_fb = await asyncio.to_thread(_fetch_external_pnl_sync, used_url, api_key, 2.0)
                    parsed_global = _parse_single_company_payload(raw_fb, cname)
                except Exception:
                    parsed_global = None

        if parsed_global:
            any_ok = True
            worker_keys = {k: v for k, v in parsed_global.items() if k != "__single__"}
            if worker_keys:
                for wk, wval in worker_keys.items():
                    merged[wk] = _apply_realtime_history(cid, wk, wval)
            elif "__single__" in parsed_global:
                host = (urllib.parse.urlparse(used_url).hostname or "").strip().lower()
                local_ips = {"127.0.0.1", "::1", "localhost"} | {ip.lower() for ip in get_lan_ips()}
                single_entry = parsed_global["__single__"]
                for tp in list(pcs.values()):
                    tp_ip = str(tp.ip or "").strip().lower()
                    pc_key = f"pc:{tp.pc_id.lower()}"
                    if pc_key in merged and merged[pc_key].get("source") == "live":
                        continue
                    is_host_match = (host in local_ips and tp_ip in local_ips) or (host and tp_ip == host)
                    if is_host_match:
                        merged[pc_key] = _apply_realtime_history(cid, pc_key, single_entry)

    if any_ok:
        pnl_company_cache[cid] = merged
        pnl_company_errors.pop(cid, None)
        return True

    if merged:
        pnl_company_cache[cid] = merged
    if pc_targets and not global_url:
        pnl_company_errors[cid] = f"{cname}: sin respuesta en equipos"
    elif last_err:
        pnl_company_errors[cid] = f"{cname}: {last_err}"
    else:
        pnl_company_errors[cid] = f"{cname}: sin respuesta en cada PC/LAN"
    return False


async def _refresh_pc_own_apis(pc: "PCState") -> bool:
    if not pc.pnl_apis or not pc.pnl_enabled:
        return False
    any_ok = False
    pc_ip = str(pc.ip or "").strip()
    user_alias = str(pc.worker_user or pc.name or pc.pc_id).strip()
    pc_key = f"pc:{pc.pc_id.lower()}"
    for item in pc.pnl_apis:
        raw_url = str(item.get("api_url") or "").strip()
        if not raw_url:
            continue
        cid = f"own:{pc.pc_id.lower()}:{item.get('id') or 'api'}"
        cname = str(item.get("name") or "Empresa")
        api_key = str(item.get("api_key") or "")

        if raw_url.startswith("/") and pc_ip:
            t_url = f"http://{pc_ip}:7878{raw_url}"
        else:
            t_url = (
                raw_url.replace("{ip}", pc_ip)
                .replace("{user}", urllib.parse.quote(user_alias, safe=""))
                .replace("{usuario}", urllib.parse.quote(user_alias, safe=""))
                .replace("{asesor}", urllib.parse.quote(user_alias, safe=""))
                .replace("{pc}", urllib.parse.quote(pc.pc_id, safe=""))
                .replace("{pc_id}", urllib.parse.quote(pc.pc_id, safe=""))
                .replace("{name}", urllib.parse.quote(pc.name, safe=""))
                .replace("{hostname}", urllib.parse.quote(pc.hostname, safe=""))
            )
        if not t_url.startswith(("http://", "https://")):
            continue

        parsed = None
        try:
            raw = await asyncio.to_thread(_fetch_external_pnl_sync, t_url, api_key, 2.2)
            parsed = _parse_single_company_payload(raw, cname)
        except Exception:
            path = _extract_url_path(t_url)
            if path.startswith("/api/") and pc_ip:
                fb_url = f"http://{pc_ip}:7878{path}"
                if fb_url != t_url:
                    try:
                        raw_fb = await asyncio.to_thread(_fetch_external_pnl_sync, fb_url, api_key, 1.8)
                        parsed = _parse_single_company_payload(raw_fb, cname)
                    except Exception:
                        parsed = None

        if parsed:
            chosen = _pick_worker_entry(parsed, pc)
            if chosen:
                pnl_company_cache.setdefault(cid, {})[pc_key] = _apply_realtime_history(cid, pc_key, chosen)
                any_ok = True
        else:
            _mark_company_cache_stale(cid)
    return any_ok


async def _refresh_external_pnl_once(force_broadcast: bool = False) -> bool:
    global pnl_last_sync, pnl_last_error
    comps = pnl_api_config.get("companies") or []
    has_pc_custom = any(
        bool(pc.pnl_url.strip()) or any(str(v).strip() for v in (pc.pnl_urls or {}).values()) or bool(pc.pnl_apis)
        for pc in pcs.values()
    )
    active_comps = [c for c in comps if str(c.get("api_url") or "").strip()]
    if not active_comps and not has_pc_custom:
        pnl_company_cache.clear()
        pnl_company_errors.clear()
        pnl_last_error = ""
        return False

    tasks: list[Any] = []
    if active_comps or any(bool(pc.pnl_url.strip()) or bool(pc.pnl_urls) for pc in pcs.values()):
        tasks.extend(_refresh_single_company(c) for c in comps)
    for pc in list(pcs.values()):
        if pc.pnl_apis:
            tasks.append(_refresh_pc_own_apis(pc))
    results = await asyncio.gather(*tasks) if tasks else []
    if any(results):
        _save_pnl_cache()
    pnl_last_sync = time.time()
    pnl_last_error = " | ".join(pnl_company_errors.values())[:200]
    for pc in list(pcs.values()):
        pc_dict = pc.to_public_dict(include_frame=False)
        fp = json.dumps(pc_dict.get("pnl"), sort_keys=True, separators=(",", ":"))
        if force_broadcast or pnl_last_fingerprints.get(pc.pc_id) != fp:
            pnl_last_fingerprints[pc.pc_id] = fp
            await broadcast_to_tvs({"type": "pc_status", "pc": pc_dict})
            await broadcast_to_masters({"type": "pc_status", "pc": pc_dict})
    await _refresh_company_stock_once(force_broadcast=force_broadcast)
    return not bool(pnl_company_errors)


async def _pnl_poll_loop() -> None:
    while True:
        interval = max(2, min(int(pnl_api_config.get("poll_interval") or 3), 300))
        has_any = any(str(c.get("api_url") or "").strip() for c in (pnl_api_config.get("companies") or [])) or any(
            bool(pc.pnl_url.strip()) or any(str(v).strip() for v in (pc.pnl_urls or {}).values()) or bool(pc.pnl_apis)
            for pc in pcs.values()
        )
        if has_any:
            await _refresh_external_pnl_once(force_broadcast=False)
        else:
            await _refresh_company_stock_once(force_broadcast=False)
        await asyncio.sleep(interval)


sfu_watch_task: asyncio.Task[None] | None = None


async def _sfu_watch_loop() -> None:
    while True:
        try:
            if _get_sfu_port() > 0:
                sessions = await asyncio.to_thread(_sfu_publishers_sync, True)
                for pc in list(pcs.values()):
                    if pc.status != "accepted" or not pc.online:
                        continue
                    cur_sess = int(sessions.get(pc.pc_id.lower(), 0))
                    if cur_sess != pc.last_sfu_session:
                        pc.last_sfu_session = cur_sess
                        pc.webrtc_announced = cur_sess > 0
                        pub_dict = pc.to_public_dict(include_frame=False)
                        payload = {"type": "pc_status", "pc": pub_dict}
                        await broadcast_to_tvs(payload)
                        await broadcast_to_masters(payload)
        except Exception:
            pass
        await asyncio.sleep(1.2)


class _UdpBeaconProtocol(asyncio.DatagramProtocol):
    def __init__(self, http_port: int) -> None:
        self.http_port = http_port
        self.transport: asyncio.DatagramTransport | None = None

    def connection_made(self, transport: asyncio.BaseTransport) -> None:
        self.transport = transport  # type: ignore[assignment]

    def datagram_received(self, data: bytes, addr: tuple[str, int]) -> None:
        try:
            msg = data.decode("utf-8", errors="ignore").strip()
            if msg.startswith("THALIX_DISCOVER"):
                reply = json.dumps(
                    {
                        "thalix": True,
                        "version": APP_VERSION,
                        "port": self.http_port,
                        "name": socket.gethostname(),
                    }
                ).encode("utf-8")
                if self.transport:
                    self.transport.sendto(reply, addr)
        except Exception:
            pass


udp_beacon_transport: asyncio.BaseTransport | None = None


@app.on_event("startup")
async def _start_pnl_poller() -> None:
    global pnl_poll_task, sfu_watch_task, udp_beacon_transport
    if pnl_poll_task is None or pnl_poll_task.done():
        pnl_poll_task = asyncio.create_task(_pnl_poll_loop())
    if sfu_watch_task is None or sfu_watch_task.done():
        sfu_watch_task = asyncio.create_task(_sfu_watch_loop())
    if udp_beacon_transport is None:
        try:
            loop = asyncio.get_running_loop()
            http_port = int(os.environ.get("THALIX_SERVER_PORT", "8080") or 8080)
            beacon_port = int(os.environ.get("THALIX_BEACON_PORT", "8084") or 8084)
            transport, _ = await loop.create_datagram_endpoint(
                lambda: _UdpBeaconProtocol(http_port),
                local_addr=("0.0.0.0", beacon_port),
                allow_broadcast=True,
            )
            udp_beacon_transport = transport
        except Exception:
            pass


def _build_pc_pnl(pc: "PCState") -> dict[str, Any]:
    """Estructura PnL estrictamente aislada por PC y usuario (nunca mezcla datos entre trabajadores)."""
    comps_cfg = pnl_api_config.get("companies") or _default_pnl_companies()
    pc_ip = str(getattr(pc, "ip", "") or "").strip().lower()
    pc_worker = str(getattr(pc, "worker_user", "") or "").strip().lower()
    legacy_raw = str(getattr(pc, "pnl_url", "") or "").strip().lower()
    legacy_alias = legacy_raw if legacy_raw and not legacy_raw.startswith(("http://", "https://", "/")) else ""

    candidates = [
        f"pc:{pc.pc_id.lower()}",
        pc_worker,
        legacy_alias,
        pc.pc_id.lower(),
        pc.name.strip().lower(),
        pc.hostname.strip().lower(),
        pc_ip,
    ]
    any_global_api = any(str(c.get("api_url") or "").strip() for c in comps_cfg)
    companies_out: list[dict[str, Any]] = []
    any_live = False
    any_cached = False
    own_apis = list(getattr(pc, "pnl_apis", None) or [])

    if own_apis:
        pc_key = f"pc:{pc.pc_id.lower()}"
        for item in own_apis:
            cid = f"own:{pc.pc_id.lower()}:{item.get('id') or 'api'}"
            cname = str(item.get("name") or "Empresa")
            comp_cache = pnl_company_cache.get(cid) or {}
            found = comp_cache.get(pc_key)
            if found:
                entry = dict(found)
                entry.pop("total", None)
                entry.pop("ordenes", None)
                entry.pop("moneda", None)
                entry["name"] = cname
                companies_out.append(entry)
                if entry.get("source") == "cached":
                    any_cached = True
                else:
                    any_live = True
            else:
                unlinked = _neutral_company_pnl(cname, source="unlinked")
                unlinked["waiting"] = True
                companies_out.append(unlinked)
    else:
        for comp in comps_cfg:
            cid = comp["id"]
            cname = comp["name"]
            comp_has_api = bool(str(comp.get("api_url") or "").strip()) or bool(str((pc.pnl_urls or {}).get(cid) or "").strip()) or bool(legacy_raw)
            comp_cache = pnl_company_cache.get(cid) or {}
            found = None
            for cand in candidates:
                if cand and cand in comp_cache:
                    found = comp_cache[cand]
                    break
            if found:
                entry = dict(found)
                entry.pop("total", None)
                entry.pop("ordenes", None)
                entry.pop("moneda", None)
                entry["name"] = cname
                companies_out.append(entry)
                if entry.get("source") == "cached":
                    any_cached = True
                else:
                    any_live = True
            elif comp_has_api or any_global_api:
                unlinked = _neutral_company_pnl(cname, source="unlinked")
                unlinked["waiting"] = True
                companies_out.append(unlinked)
            else:
                companies_out.append(_neutral_company_pnl(cname, source="empty"))

    primary = companies_out[0] if companies_out else _neutral_company_pnl("Empresa 1", source="empty")
    mode = "live" if any_live else ("cached" if any_cached else ("waiting" if (own_apis or any_global_api) else "neutral"))
    return {
        "enabled": bool(pc.pnl_enabled),
        "mode": mode,
        "worker_user": str(getattr(pc, "worker_user", "") or ""),
        "pnl_url": pc.pnl_url,
        "pnl_urls": dict(getattr(pc, "pnl_urls", None) or {}),
        "own_apis_count": len(own_apis),
        "delta_pct": primary["delta_pct"],
        "series": primary["series"],
        "companies": companies_out,
    }


STOCK_CACHE_FILE = DATA_DIR / "stock_cache.json"
stock_company_cache: dict[str, dict[str, Any]] = {}
stock_working_base: str = ""
stock_primary_base: str = ""
stock_failover_active: bool = False
stock_last_primary_probe: float = 0.0
stock_shared_state: dict[str, Any] = {}
stock_shared_ts: float = 0.0
last_company_boards_fp: str = ""


def _load_stock_disk_cache() -> dict[str, dict[str, Any]]:
    raw = _load_json(STOCK_CACHE_FILE, {})
    if not isinstance(raw, dict):
        return {}
    out: dict[str, dict[str, Any]] = {}
    for cid, entry in raw.items():
        if isinstance(entry, dict) and isinstance(entry.get("products"), list):
            out[str(cid)] = {
                "products": list(entry.get("products") or []),
                "source": "cached",
                "api_url": str(entry.get("api_url") or ""),
                "updated_at": float(entry.get("updated_at") or 0.0),
                "error": "",
            }
    return out


stock_company_cache = _load_stock_disk_cache()


def _save_stock_cache() -> None:
    try:
        _save_json(STOCK_CACHE_FILE, stock_company_cache)
    except Exception:
        pass


def _classify_stock_company(prod: dict[str, Any], shared_state: dict[str, Any]) -> str:
    explicit = str(prod.get("company") or prod.get("empresa") or "").strip().lower()
    if explicit:
        if "backster" in explicit or explicit.startswith("bk"):
            return "backster"
        if "agencia" in explicit or explicit.startswith("atx"):
            return "agencia"
    pid = str(prod.get("id") or "").strip()
    pid_u = pid.upper()
    bc = str(prod.get("barcode") or "").strip()
    if pid_u.startswith("BK-") or bc.startswith("786201"):
        return "backster"
    if pid_u.startswith("ATX-") or bc.startswith("786101"):
        return "agencia"
    if isinstance(shared_state, dict):
        vmap = shared_state.get("product_variants")
        if isinstance(vmap, dict) and isinstance(vmap.get(pid), dict):
            vc = str(vmap[pid].get("company") or "").strip().lower()
            if vc:
                return "backster" if "backster" in vc else "agencia"
        pmap = shared_state.get("prod_company_map")
        if isinstance(pmap, dict):
            prods_m = pmap.get("products")
            if isinstance(prods_m, dict) and pid in prods_m:
                pc_v = str(prods_m[pid] or "").strip().lower()
                if pc_v:
                    return "backster" if "backster" in pc_v else "agencia"
            cats_m = pmap.get("categories")
            cat = str(prod.get("category") or "Otros Insumos")
            if isinstance(cats_m, dict) and cat in cats_m:
                cc_v = str(cats_m[cat] or "").strip().lower()
                if cc_v:
                    return "backster" if "backster" in cc_v else "agencia"
    return "agencia"


BK_COLOR_PALETTE: dict[str, tuple[str, str]] = {
    "NEG": ("Negro", "#18181b"),
    "BLA": ("Blanco", "#ffffff"),
    "GRI": ("Gris", "#71717a"),
    "AZU": ("Azul", "#2563eb"),
    "ROJ": ("Rojo", "#dc2626"),
    "VER": ("Verde", "#16a34a"),
    "BEI": ("Beige", "#d6c7a9"),
    "CAF": ("Café", "#78350f"),
    "ROS": ("Rosa", "#ec4899"),
    "AMA": ("Amarillo", "#eab308"),
    "MOR": ("Morado", "#7c3aed"),
    "NAR": ("Naranja", "#ea580c"),
    "CEL": ("Celeste", "#38bdf8"),
    "VIN": ("Vino", "#881337"),
}

_SIZE_ORDER = {"XXXS": 1, "XXS": 2, "XS": 3, "S": 4, "M": 5, "L": 6, "XL": 7, "XXL": 8, "2XL": 8, "3XL": 9, "UNICA": 99, "ÚNICA": 99}


def _size_sort_key(sz: str) -> tuple[int, float, str]:
    s = sz.strip().upper()
    if s in _SIZE_ORDER:
        return (0, float(_SIZE_ORDER[s]), s)
    try:
        return (1, float(s), s)
    except Exception:
        return (2, 0.0, s)


def _resolve_color_meta(code: str, shared_state: dict[str, Any] | None) -> tuple[str, str]:
    cu = code.strip().upper()
    if not cu:
        return "", ""
    if isinstance(shared_state, dict):
        cc = shared_state.get("custom_colors")
        clist = cc if isinstance(cc, list) else (cc.get("custom") if isinstance(cc, dict) else [])
        if isinstance(clist, list):
            for item in clist:
                if isinstance(item, dict) and str(item.get("code") or "").strip().upper() == cu:
                    return str(item.get("name") or cu), str(item.get("hex") or "#71717a")
    if cu in BK_COLOR_PALETTE:
        return BK_COLOR_PALETTE[cu]
    return cu.title(), "#71717a"


stock_data_images: dict[str, tuple[str, bytes]] = {}


def _store_stock_data_image(data_uri: str) -> str:
    try:
        header, b64_part = data_uri.split(";base64,", 1)
        mime = header[5:].strip().lower() if header.startswith("data:") else "image/jpeg"
        if mime not in {"image/jpeg", "image/jpg", "image/png", "image/webp", "image/gif"}:
            mime = "image/jpeg"
        img_id = hashlib.sha1(data_uri.encode("utf-8")).hexdigest()[:16]
        if img_id not in stock_data_images:
            raw_bytes = base64.b64decode(b64_part, validate=False)
            if not raw_bytes:
                return ""
            out_mime = "image/jpeg" if mime == "image/jpg" else mime
            out_bytes = raw_bytes
            try:
                from PIL import Image as _PilImg
                im = _PilImg.open(io.BytesIO(raw_bytes))
                if im.width > 160 or im.height > 160:
                    im.thumbnail((160, 160))
                    if im.mode not in ("RGB", "L"):
                        im = im.convert("RGB")
                    buf = io.BytesIO()
                    im.save(buf, format="JPEG", quality=82, optimize=True)
                    out_bytes = buf.getvalue()
                    out_mime = "image/jpeg"
            except Exception:
                pass
            if len(stock_data_images) >= 500:
                oldest = next(iter(stock_data_images))
                stock_data_images.pop(oldest, None)
            stock_data_images[img_id] = (out_mime, out_bytes)
        return f"/api/stock/thumb/{img_id}"
    except Exception:
        return ""


def _normalize_stock_product(
    raw: dict[str, Any],
    base_origin: str = "",
    shared_state: dict[str, Any] | None = None,
    company_key: str = "agencia",
) -> dict[str, Any] | None:
    if not isinstance(raw, dict):
        return None
    name = str(raw.get("name") or raw.get("nombre") or raw.get("producto") or "").strip()
    pid = str(raw.get("id") or raw.get("code") or raw.get("codigo") or raw.get("sku") or "").strip()
    if not name and not pid:
        return None
    if not name:
        name = pid
    if not pid:
        pid = name[:14]
    category = str(raw.get("category") or raw.get("categoria") or "General").strip() or "General"
    barcode = str(raw.get("barcode") or raw.get("codigo_barra") or "").strip()
    try:
        stock_val = max(0, int(round(float(raw.get("stock") if raw.get("stock") is not None else (raw.get("cantidad") or 0)))))
    except Exception:
        stock_val = 0

    vmap = shared_state.get("product_variants") if isinstance(shared_state, dict) else {}
    vinfo = vmap.get(pid) if isinstance(vmap, dict) and isinstance(vmap.get(pid), dict) else {}

    model_code = str(vinfo.get("modelCode") or "").strip()
    model_name = str(vinfo.get("modelName") or "").strip()
    color_code = str(vinfo.get("colorCode") or "").strip().upper()
    color_name = str(vinfo.get("colorName") or "").strip()
    color_hex = str(vinfo.get("colorHex") or "").strip()
    size = str(vinfo.get("size") or raw.get("size") or raw.get("talla") or "").strip()

    # Fallback para formato BACKSTER: BK-FA-001-NEG-M o "Falda Plisada · Negro · M"
    if " · " in name:
        nparts = [x.strip() for x in name.split(" · ") if x.strip()]
        if not model_name and nparts:
            model_name = nparts[0]
        if not color_name and len(nparts) >= 2:
            color_name = nparts[1]
        if not size and len(nparts) >= 3:
            size = nparts[2]

    id_parts = pid.split("-")
    if pid.upper().startswith("BK-") and len(id_parts) >= 5:
        if not model_code:
            model_code = "-".join(id_parts[:3])
        if not color_code:
            color_code = id_parts[3].upper()
        if not size:
            size = id_parts[4].upper()

    if color_code and (not color_name or not color_hex):
        rn, rh = _resolve_color_meta(color_code, shared_state)
        if not color_name:
            color_name = rn
        if not color_hex:
            color_hex = rh
    elif color_name and not color_hex:
        for _, (pn, ph) in BK_COLOR_PALETTE.items():
            if pn.lower() == color_name.lower():
                color_hex = ph
                break

    if not model_code:
        model_code = pid
    if not model_name:
        model_name = name

    default_min = 3 if company_key == "backster" else 5
    try:
        min_stock = max(0, int(vinfo["minStock"])) if vinfo.get("minStock") not in (None, "") else default_min
    except Exception:
        min_stock = default_min

    if stock_val <= 0:
        status, status_label = "out", "Agotado"
    elif stock_val <= min_stock:
        status, status_label = "low", "Bajo"
    else:
        status, status_label = "ok", "En stock"
    words = [w for w in re.split(r"\s+", model_name) if w]
    initial = (words[0][0] + (words[1][0] if len(words) > 1 else (words[0][1] if len(words[0]) > 1 else ""))).upper() if words else "PR"
    img_raw = str(
        raw.get("image_url")
        or raw.get("imagen")
        or raw.get("image")
        or raw.get("photo")
        or raw.get("foto")
        or raw.get("thumbnail")
        or ""
    ).strip()
    img_out = ""
    if img_raw.startswith(("http://", "https://")):
        img_out = f"/api/stock/image?src={urllib.parse.quote(img_raw, safe='')}"
    elif img_raw.startswith("/") and base_origin:
        img_out = f"/api/stock/image?src={urllib.parse.quote(base_origin.rstrip('/') + img_raw, safe='')}"
    elif img_raw.startswith("data:image/") and ";base64," in img_raw:
        img_out = _store_stock_data_image(img_raw)
    return {
        "id": pid[:40],
        "barcode": barcode[:32],
        "name": name[:80],
        "model_code": model_code[:40],
        "model_name": model_name[:80],
        "category": category[:40],
        "color_code": color_code[:16],
        "color_name": color_name[:32],
        "color_hex": color_hex[:16],
        "size": size[:16],
        "min_stock": min_stock,
        "stock": stock_val,
        "status": status,
        "status_label": status_label,
        "initial": initial[:2],
        "image_url": img_out,
    }


def _extract_products_list(payload: Any) -> list[dict[str, Any]]:
    if isinstance(payload, list):
        return [x for x in payload if isinstance(x, dict)]
    if isinstance(payload, dict):
        for k in ("products", "productos", "items", "data"):
            val = payload.get(k)
            if isinstance(val, list):
                return [x for x in val if isinstance(x, dict)]
    return []


def _origin_of_url(url: str) -> str:
    try:
        p = urllib.parse.urlparse(url)
        if p.scheme in ("http", "https") and p.netloc:
            return f"{p.scheme}://{p.netloc}"
    except Exception:
        pass
    return ""


def _candidate_unified_stock_bases(comps: list[dict[str, Any]]) -> tuple[list[str], list[str]]:
    """Devuelve (primary_bases, backup_bases) para failover/failback automático entre PCs."""
    primaries: list[str] = []
    backups: list[str] = []

    def _add(target: list[str], b: str, exclude: list[str] | None = None) -> None:
        b = b.strip().rstrip("/")
        if b and b.startswith(("http://", "https://")) and b not in target and (not exclude or b not in exclude):
            target.append(b)

    global_stock = str(pnl_api_config.get("stock_api_url") or "").strip()
    if global_stock and "{ip}" not in global_stock:
        orig_g = _origin_of_url(global_stock)
        if orig_g:
            _add(primaries, orig_g)

    for c in comps:
        u = str(c.get("stock_api_url") or "").strip()
        if u and "{ip}" not in u:
            orig = _origin_of_url(u)
            if orig:
                _add(primaries, orig)
    for c in comps:
        u = str(c.get("api_url") or "").strip()
        if u and "{ip}" not in u:
            orig = _origin_of_url(u)
            if orig:
                _add(primaries, orig)

    if stock_primary_base:
        _add(primaries, stock_primary_base)

    # Respaldo: todas las PCs aceptadas y en línea en el puerto 7878 + localhost + IPs LAN
    for pc in list(pcs.values()):
        if pc.status == "accepted" and pc.online and pc.ip:
            _add(backups, f"http://{pc.ip}:7878", primaries)
    _add(backups, "http://127.0.0.1:7878", primaries)
    for ip in get_lan_ips():
        _add(backups, f"http://{ip}:7878", primaries)

    if not primaries and backups:
        primaries.append(backups.pop(0))
    return primaries, backups


def _boards_fingerprint(boards: list[dict[str, Any]]) -> str:
    stripped = [{k: v for k, v in b.items() if k != "updated_at"} for b in boards]
    return json.dumps(stripped, sort_keys=True, separators=(",", ":"))


async def _probe_stock_base(base: str, api_key: str, timeout: float = 1.2) -> tuple[str, list[dict[str, Any]] | None]:
    try:
        raw_json = await asyncio.to_thread(_fetch_external_pnl_sync, f"{base}/api/productos", api_key, timeout)
        return base, _extract_products_list(raw_json)
    except Exception:
        return base, None


async def _refresh_company_stock_once(force_broadcast: bool = False) -> bool:
    global stock_working_base, stock_primary_base, stock_failover_active, stock_last_primary_probe
    global stock_shared_state, stock_shared_ts, last_company_boards_fp
    comps_cfg = pnl_api_config.get("companies") or _default_pnl_companies()
    any_ok = False

    # Separar empresas con stock_api_url dedicada vs gateway unificado (/api/productos o {ip})
    unified_comps: list[dict[str, Any]] = []
    dedicated_comps: list[dict[str, Any]] = []
    for c in comps_cfg:
        s_url = str(c.get("stock_api_url") or "").strip()
        if s_url and "{ip}" not in s_url and not s_url.rstrip("/").endswith("/api/productos"):
            dedicated_comps.append(c)
        else:
            unified_comps.append(c)

    # 1) Gateway unificado (/api/productos) con failover paralelo y failback automático a PC Principal
    if unified_comps:
        primaries, backups = _candidate_unified_stock_bases(unified_comps)
        primary_set = set(primaries)
        api_key = str(pnl_api_config.get("stock_api_key") or unified_comps[0].get("api_key") or "")
        had_prev_products = any(bool((stock_company_cache.get(str(c.get("id") or "")) or {}).get("products")) for c in unified_comps)

        raw_prods: list[dict[str, Any]] | None = None
        used_base = ""
        used_is_backup = False
        prev_base = stock_working_base
        now_mono = time.monotonic()

        # A) Failback automático: si estamos en respaldo, re-sondear PC Principal cada 6s
        if stock_failover_active and primaries and (now_mono - stock_last_primary_probe) >= 6.0:
            stock_last_primary_probe = now_mono
            for pb in primaries:
                b_res, p_res = await _probe_stock_base(pb, api_key, 1.0)
                if p_res is not None and (len(p_res) > 0 or not had_prev_products):
                    raw_prods = p_res
                    used_base = b_res
                    used_is_backup = False
                    stock_failover_active = False
                    break

        # B) Probar nodo activo actual (o primarios si aún no hay nodo activo)
        if raw_prods is None:
            first_try: list[str] = []
            if stock_working_base and (stock_failover_active or stock_working_base in primary_set):
                first_try.append(stock_working_base)
            for pb in primaries:
                if pb not in first_try:
                    first_try.append(pb)
            for cand in first_try:
                b_res, p_res = await _probe_stock_base(cand, api_key, 1.3)
                if p_res is not None:
                    if len(p_res) > 0 or cand in primary_set or not had_prev_products:
                        raw_prods = p_res
                        used_base = b_res
                        used_is_backup = b_res not in primary_set
                        break

        # C) Failover paralelo a TODAS las PCs secundarias si la principal cayó o no respondió
        if raw_prods is None and backups:
            results = await asyncio.gather(*(_probe_stock_base(b, api_key, 1.2) for b in backups))
            best_non_empty = next(((b, p) for b, p in results if p is not None and len(p) > 0), None)
            if best_non_empty is not None:
                used_base, raw_prods = best_non_empty
                used_is_backup = used_base not in primary_set
                stock_failover_active = used_is_backup
                stock_last_primary_probe = now_mono
            elif not had_prev_products:
                first_ok = next(((b, p) for b, p in results if p is not None), None)
                if first_ok is not None:
                    used_base, raw_prods = first_ok
                    used_is_backup = used_base not in primary_set
                    stock_failover_active = used_is_backup
                    stock_last_primary_probe = now_mono

        if raw_prods is not None:
            any_ok = True
            stock_working_base = used_base
            if not stock_primary_base and primaries:
                stock_primary_base = primaries[0]
            if (used_base != prev_base) or (now_mono - stock_shared_ts) >= 15.0 or not stock_shared_state:
                try:
                    sh = await asyncio.to_thread(_fetch_external_pnl_sync, f"{used_base}/api/state/shared", api_key, 1.2)
                    if isinstance(sh, dict):
                        stock_shared_state = sh
                        stock_shared_ts = now_mono
                except Exception:
                    pass

            buckets: dict[str, list[dict[str, Any]]] = {"agencia": [], "backster": []}
            for rp in raw_prods:
                comp_key = _classify_stock_company(rp, stock_shared_state)
                norm = _normalize_stock_product(rp, used_base, stock_shared_state, comp_key)
                if not norm:
                    continue
                buckets.setdefault(comp_key, []).append(norm)

            now_ts = time.time()
            src_mode = "backup" if used_is_backup else "live"
            host_lbl = (urllib.parse.urlparse(used_base).netloc or used_base)
            for idx, c in enumerate(unified_comps):
                cid = str(c.get("id") or f"comp-{idx + 1}").strip()
                cname_l = str(c.get("name") or cid).lower()
                if "backster" in cid.lower() or "backster" in cname_l:
                    items = buckets.get("backster", [])
                elif "agencia" in cid.lower() or "agencia" in cname_l or idx == 0:
                    items = buckets.get("agencia", [])
                else:
                    items = buckets.get("backster", [])
                stock_company_cache[cid] = {
                    "products": items,
                    "source": src_mode,
                    "active_host": host_lbl,
                    "api_url": f"{used_base}/api/productos",
                    "updated_at": now_ts,
                    "error": "",
                }
        else:
            for c in unified_comps:
                cid = str(c.get("id") or "").strip()
                if cid in stock_company_cache:
                    stock_company_cache[cid]["source"] = "cached"

    # 2) Empresas con stock_api_url dedicada
    for c in dedicated_comps:
        cid = str(c.get("id") or "").strip()
        s_url = str(c.get("stock_api_url") or "").strip()
        api_key = str(c.get("api_key") or "")
        if not cid or not s_url:
            continue
        if "{ip}" in s_url:
            lan = get_lan_ips()
            s_url = s_url.replace("{ip}", lan[0] if lan else "127.0.0.1")
        try:
            raw_json = await asyncio.to_thread(_fetch_external_pnl_sync, s_url, api_key, 2.0)
            orig = _origin_of_url(s_url)
            ckey = "backster" if "backster" in cid.lower() else "agencia"
            items = [n for n in (_normalize_stock_product(rp, orig, stock_shared_state, ckey) for rp in _extract_products_list(raw_json)) if n]
            stock_company_cache[cid] = {
                "products": items,
                "source": "live",
                "api_url": s_url,
                "updated_at": time.time(),
                "error": "",
            }
            any_ok = True
        except Exception as exc:
            if cid in stock_company_cache:
                stock_company_cache[cid]["source"] = "cached"
                stock_company_cache[cid]["error"] = str(exc)[:100]

    boards = _build_company_boards()
    fp = _boards_fingerprint(boards)
    if fp != last_company_boards_fp or force_broadcast:
        last_company_boards_fp = fp
        if any_ok:
            _save_stock_cache()
        boards_payload = {"type": "company_boards", "company_boards": boards}
        await broadcast_to_tvs(boards_payload)
        await broadcast_to_masters(boards_payload)
    return any_ok


def _group_variant_rows(items: list[dict[str, Any]]) -> list[dict[str, Any]]:
    groups: dict[tuple[str, str], dict[str, Any]] = {}
    order: list[tuple[str, str]] = []
    for p in items:
        mcode = str(p.get("model_code") or p.get("id") or "")
        mname = str(p.get("model_name") or p.get("name") or mcode)
        cname = str(p.get("color_name") or "Único")
        chex = str(p.get("color_hex") or "#71717a")
        sz = str(p.get("size") or "Única")
        key = (mcode.upper(), cname.lower())
        if key not in groups:
            groups[key] = {
                "code": mcode,
                "name": mname,
                "category": str(p.get("category") or "General"),
                "initial": str(p.get("initial") or "PR"),
                "image_url": str(p.get("image_url") or ""),
                "color_name": cname,
                "color_hex": chex,
                "sizes": [],
                "total_stock": 0,
            }
            order.append(key)
        g = groups[key]
        stk = int(p.get("stock") or 0)
        g["sizes"].append({"size": sz, "stock": stk, "status": str(p.get("status") or "ok")})
        g["total_stock"] += stk
        if not g["image_url"] and p.get("image_url"):
            g["image_url"] = str(p.get("image_url") or "")

    out: list[dict[str, Any]] = []
    for k in order:
        g = groups[k]
        g["sizes"].sort(key=lambda x: _size_sort_key(str(x.get("size") or "")))
        tot = int(g["total_stock"])
        if tot <= 0:
            st, lbl = "out", "Agotado"
        elif any(x["status"] in ("low", "out") for x in g["sizes"]):
            st, lbl = "low", "Bajo"
        else:
            st, lbl = "ok", "En stock"
        g["status"] = st
        g["status_label"] = lbl
        out.append(g)
    return out


def _build_company_boards() -> list[dict[str, Any]]:
    """Construye las 2 pantallas de empresa como tableros de STOCK en tiempo real (sin PnL, sin graficas, sin precios)."""
    comps_cfg = pnl_api_config.get("companies") or _default_pnl_companies()
    now_str = time.strftime("%H:%M:%S")
    boards: list[dict[str, Any]] = []
    for comp in comps_cfg:
        cid = str(comp.get("id") or "").strip()
        cname = str(comp.get("name") or cid or "Empresa").strip()
        if not cid:
            continue
        cached = stock_company_cache.get(cid) or {}
        items = list(cached.get("products") or [])
        source = str(cached.get("source") or ("live" if items else "waiting"))
        is_variants = ("backster" in cid.lower() or "backster" in cname.lower()) or any(
            bool(p.get("size")) or bool(p.get("color_name")) for p in items
        )
        board: dict[str, Any] = {
            "screen_id": f"company:{cid}",
            "company_id": cid,
            "board_type": "stock",
            "has_variants": is_variants,
            "name": cname,
            "subtitle": "Stock por tallas y color" if is_variants else "Stock en tiempo real",
            "source": source,
            "active_host": str(cached.get("active_host") or ""),
            "updated_at": now_str,
            "total_products": len(items),
            "total_units": sum(int(p.get("stock") or 0) for p in items),
            "in_stock_count": sum(1 for p in items if p.get("status") == "ok"),
            "low_stock_count": sum(1 for p in items if p.get("status") == "low"),
            "out_stock_count": sum(1 for p in items if p.get("status") == "out"),
            "products": items,
        }
        if is_variants:
            board["variant_groups"] = _group_variant_rows(items)
        boards.append(board)
    return boards


_sfu_pub_cache: tuple[float, dict[str, int]] = (0.0, {})


def _get_sfu_port() -> int:
    try:
        return int(os.environ.get("THALIX_SFU_PORT", "0") or 0)
    except Exception:
        return 0


def _get_sfu_secret() -> str:
    return str(os.environ.get("THALIX_SFU_SECRET", "") or "")


def _sfu_token_for(pc_id: str) -> str:
    sec = _get_sfu_secret()
    if not sec:
        return ""
    return hmac.new(sec.encode("utf-8"), pc_id.strip().lower().encode("utf-8"), hashlib.sha256).hexdigest()


def _sfu_publishers_sync(force: bool = False) -> dict[str, int]:
    global _sfu_pub_cache
    sfu_port = _get_sfu_port()
    if sfu_port <= 0:
        return {}
    now = time.monotonic()
    if not force and (now - _sfu_pub_cache[0]) < 0.8:
        return _sfu_pub_cache[1]
    try:
        with urllib.request.urlopen(f"http://127.0.0.1:{sfu_port}/publishers", timeout=0.35) as resp:
            data = json.loads(resp.read().decode("utf-8"))
            sessions_raw = data.get("sessions")
            out: dict[str, int] = {}
            if isinstance(sessions_raw, dict):
                for k, v in sessions_raw.items():
                    ks = str(k).strip().lower()
                    if ks:
                        out[ks] = int(v or 1)
            for x in (data.get("publishers") or []):
                ks = str(x).strip().lower()
                if ks and ks not in out:
                    out[ks] = 1
            _sfu_pub_cache = (now, out)
            return out
    except Exception:
        _sfu_pub_cache = (now, {})
        return {}


def _sfu_post_sync(path: str, payload: dict[str, Any], timeout: float = 3.0) -> tuple[int, dict[str, Any]]:
    sfu_port = _get_sfu_port()
    if sfu_port <= 0:
        return 503, {"detail": "SFU no disponible"}
    req = urllib.request.Request(
        f"http://127.0.0.1:{sfu_port}{path}",
        data=json.dumps(payload).encode("utf-8"),
        headers={"Content-Type": "application/json"},
        method="POST",
    )
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            return resp.status, json.loads(resp.read().decode("utf-8"))
    except urllib.error.HTTPError as he:
        try:
            return he.code, json.loads(he.read().decode("utf-8"))
        except Exception:
            return he.code, {"detail": str(he)}
    except Exception as exc:
        return 503, {"detail": str(exc)}


@dataclass
class PCState:
    pc_id: str
    name: str
    hostname: str
    ip: str
    status: str = "pending"  # pending | accepted | rejected
    device_type: str = "pc"  # pc | mobile
    device_token_hash: str = ""
    worker_user: str = ""
    pnl_url: str = ""
    pnl_urls: dict[str, str] = field(default_factory=dict)
    pnl_apis: list[dict[str, str]] = field(default_factory=list)
    pnl_enabled: bool = True
    resolution: str = ""
    online: bool = False
    last_seen: float = 0.0
    last_frame: str = ""
    last_frame_format: str = "jpeg"
    webrtc_announced: bool = False
    last_sfu_session: int = 0
    is_guest: bool = False
    websocket: WebSocket | None = field(default=None, repr=False)

    def to_public_dict(self, include_frame: bool = True) -> dict[str, Any]:
        sfu_sessions = _sfu_publishers_sync()
        sfu_sess = int(sfu_sessions.get(self.pc_id.lower(), 0))
        payload: dict[str, Any] = {
            "pc_id": self.pc_id,
            "name": self.name,
            "hostname": self.hostname,
            "ip": self.ip,
            "status": self.status,
            "device_type": self.device_type,
            "worker_user": self.worker_user,
            "resolution": self.resolution,
            "online": self.online,
            "last_seen": self.last_seen,
            "webrtc_ready": sfu_sess > 0,
            "sfu_session": sfu_sess,
            "pnl": _build_pc_pnl(self),
        }
        if include_frame and self.last_frame:
            payload["frame"] = self.last_frame
            payload["frame_format"] = self.last_frame_format
        return payload


pcs: dict[str, PCState] = {
    pid: PCState(
        pc_id=pid,
        name=meta["name"],
        hostname=meta.get("hostname", pid),
        ip=meta.get("ip", ""),
        status=meta.get("status", "accepted"),
        device_type=meta.get("device_type", "pc"),
        device_token_hash=meta.get("device_token_hash", ""),
        worker_user=str(meta.get("worker_user") or ""),
        pnl_url=str(meta.get("pnl_url") or ""),
        pnl_urls=dict(meta.get("pnl_urls") or {}),
        pnl_apis=list(meta.get("pnl_apis") or []),
        pnl_enabled=bool(meta.get("pnl_enabled", True)),
        online=False,
    )
    for pid, meta in saved_pcs_meta.items()
}

class ViewerConnection:
    """Cola no bloqueante por visor: coalesce de frames por PC sin frenar al servidor."""

    def __init__(self, websocket: WebSocket, tv_id: str = "") -> None:
        self.websocket = websocket
        self.tv_id = tv_id
        self.control_queue: asyncio.Queue[str] = asyncio.Queue(maxsize=64)
        self.audio_queue: list[str] = []
        self.pending_frames: dict[str, str] = {}
        self.wake_event = asyncio.Event()
        self.closed = False

    def enqueue_audio(self, raw: str) -> None:
        if self.closed:
            return
        if len(self.audio_queue) >= 4:
            self.audio_queue.pop(0)
        self.audio_queue.append(raw)
        self.wake_event.set()

    def enqueue_control(self, raw: str) -> None:
        if self.closed:
            return
        if self.control_queue.full():
            try:
                self.control_queue.get_nowait()
            except asyncio.QueueEmpty:
                pass
        try:
            self.control_queue.put_nowait(raw)
        except asyncio.QueueFull:
            pass
        self.wake_event.set()

    def enqueue_frame(self, pc_id: str, raw: str) -> None:
        if self.closed:
            return
        self.pending_frames[pc_id] = raw
        self.wake_event.set()

    async def sender_loop(self) -> None:
        try:
            while not self.closed:
                await self.wake_event.wait()
                self.wake_event.clear()

                while not self.closed:
                    try:
                        msg = self.control_queue.get_nowait()
                    except asyncio.QueueEmpty:
                        break
                    await asyncio.wait_for(self.websocket.send_text(msg), timeout=15.0)

                while not self.closed and self.audio_queue:
                    raw_aud = self.audio_queue.pop(0)
                    await asyncio.wait_for(self.websocket.send_text(raw_aud), timeout=15.0)

                while not self.closed and self.pending_frames:
                    pc_id = next(iter(self.pending_frames))
                    raw = self.pending_frames.pop(pc_id)
                    await asyncio.wait_for(self.websocket.send_text(raw), timeout=15.0)
        except Exception:
            self.closed = True
            try:
                await self.websocket.close()
            except Exception:
                pass


tv_clients: set[ViewerConnection] = set()
master_clients: set[ViewerConnection] = set()
tv_focus_tasks: dict[str, asyncio.Task[None]] = {}


def _persist_pcs_meta() -> None:
    data = {
        pid: {
            "name": st.name,
            "ip": st.ip,
            "hostname": st.hostname,
            "status": st.status,
            "device_type": st.device_type,
            "device_token_hash": st.device_token_hash,
            "worker_user": st.worker_user,
            "pnl_url": st.pnl_url,
            "pnl_urls": st.pnl_urls,
            "pnl_apis": st.pnl_apis,
            "pnl_enabled": st.pnl_enabled,
        }
        for pid, st in pcs.items()
        if not getattr(st, "is_guest", False)
    }
    _save_json(PCS_CONFIG_FILE, data)


def get_lan_ips() -> list[str]:
    ips: list[str] = []
    # Priorizar la IP real de salida (Wi-Fi / Ethernet activo) antes que adaptadores virtuales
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


async def _broadcast_set(clients: set[ViewerConnection], message: dict[str, Any]) -> None:
    if not clients:
        return
    raw = json.dumps(message)
    msg_type = message.get("type")
    pc_id = str(message.get("pc_id") or "")
    for viewer in list(clients):
        if viewer.closed:
            clients.discard(viewer)
            continue
        if msg_type == "frame" and pc_id:
            viewer.enqueue_frame(pc_id, raw)
        else:
            viewer.enqueue_control(raw)


async def broadcast_to_tvs(message: dict[str, Any]) -> None:
    await _broadcast_set(tv_clients, message)


async def broadcast_to_masters(message: dict[str, Any]) -> None:
    await _broadcast_set(master_clients, message)


def _build_tvs_summary() -> list[dict[str, Any]]:
    active_ids = {v.tv_id for v in tv_clients if not v.closed and v.tv_id}
    overrides = tv_config.get("tv_overrides") or {}
    out: list[dict[str, Any]] = []
    for tv in tv_pairing_state["tvs"].values():
        tid = str(tv["tv_id"])
        ov = overrides.get(tid) if isinstance(overrides, dict) else None
        if isinstance(ov, dict):
            eff_mode = str(ov.get("mode") or "grid")
            eff_pc_id = ov.get("focused_pc_id") if eff_mode == "focus" else None
            eff_pinned = bool(ov.get("focus_pinned")) if eff_mode == "focus" else False
            has_override = True
        else:
            eff_mode = str(tv_config.get("mode") or "grid")
            eff_pc_id = tv_config.get("focused_pc_id") if eff_mode == "focus" else None
            eff_pinned = bool(tv_config.get("focus_pinned")) if eff_mode == "focus" else False
            has_override = False
        pc_obj = pcs.get(eff_pc_id) if eff_pc_id else None
        out.append({
            "tv_id": tid,
            "name": tv.get("name", "TV"),
            "port": int(tv.get("port") or CURRENT_PORT),
            "last_ip": tv.get("last_ip", ""),
            "paired_at": tv.get("paired_at", 0),
            "revoked": bool(tv.get("revoked", False)),
            "online": tid in active_ids,
            "active_mode": eff_mode,
            "active_pc_id": eff_pc_id,
            "active_pc_name": pc_obj.name if pc_obj else (eff_pc_id or ""),
            "active_pinned": eff_pinned,
            "has_override": has_override,
        })
    return out


async def broadcast_tv_status_to_masters() -> None:
    await broadcast_to_masters(
        {
            "type": "tv_status",
            "tv_connected": len(tv_clients),
            "tv_config": tv_config,
            "tvs": _build_tvs_summary(),
        }
    )


async def _notify_agent_status(pc_id: str, new_token: str | None = None) -> None:
    state = pcs.get(pc_id)
    if state and state.websocket:
        try:
            msg: dict[str, Any] = {
                "type": "agent_status",
                "status": state.status,
                "name": state.name,
            }
            if new_token:
                msg["device_token"] = new_token
            if state.status == "accepted":
                sfu_p = _get_sfu_port()
                if sfu_p > 0:
                    msg["sfu_port"] = sfu_p
                    msg["sfu_token"] = _sfu_token_for(pc_id)
            await state.websocket.send_text(json.dumps(msg))
        except Exception:
            pass


def _extract_tv_token(request: Request, cookie_token: str | None = None) -> str | None:
    return (
        cookie_token
        or request.cookies.get(TV_TOKEN_COOKIE)
        or request.headers.get("x-tv-token")
        or request.query_params.get("token")
    )


def _is_tv_authorized(
    session_token: str | None,
    tv_token_cookie: str | None,
) -> tuple[bool, str]:
    session = auth_manager.get_session(session_token)
    if session and session["role"] in {"admin", "tv"}:
        return True, f"{session['role']}:{session['username']}"
    tv_rec = _verify_tv_token(tv_token_cookie)
    if tv_rec:
        return True, str(tv_rec["tv_id"])
    return False, ""


async def _auto_return_tv_to_grid(expected_until: float, target_tv_id: str = "all") -> None:
    try:
        delay = max(0.5, expected_until - time.time())
        await asyncio.sleep(delay)
        changed = False
        if target_tv_id == "all":
            if tv_config.get("mode") == "focus" and not tv_config.get("focus_pinned") and tv_config.get("focus_until") == expected_until:
                tv_config["mode"] = "grid"
                tv_config["focused_pc_id"] = None
                tv_config["focus_until"] = None
                tv_config["focus_pinned"] = False
                changed = True
        else:
            overrides = tv_config.setdefault("tv_overrides", {})
            ov = overrides.get(target_tv_id)
            if isinstance(ov, dict) and not ov.get("focus_pinned") and ov.get("focus_until") == expected_until:
                if tv_config.get("mode") == "focus":
                    overrides[target_tv_id] = {
                        "mode": "grid",
                        "focused_pc_id": None,
                        "focus_pinned": False,
                        "focus_until": None,
                    }
                else:
                    overrides.pop(target_tv_id, None)
                changed = True
        if changed:
            _save_json(TV_CONFIG_FILE, tv_config)
            await broadcast_to_tvs({"type": "tv_config", "tv_config": tv_config})
            await broadcast_tv_status_to_masters()
    except asyncio.CancelledError:
        return


async def _sync_agent_audio_state() -> None:
    active_audio_pc = tv_config.get("audio_pc_id")
    if _get_sfu_port() > 0:
        await asyncio.to_thread(_sfu_post_sync, "/internal/audio-target", {"pc_id": active_audio_pc}, 1.0)
    for st in list(pcs.values()):
        if st.websocket:
            try:
                await st.websocket.send_text(
                    json.dumps(
                        {
                            "type": "audio_control",
                            "enabled": bool(active_audio_pc and st.pc_id == active_audio_pc and st.status == "accepted"),
                        }
                    )
                )
            except Exception:
                pass


async def _apply_tv_config(
    mode: str | None = None,
    focused_pc_id: str | None = None,
    hidden_pcs: list[str] | None = None,
    fit_mode: str | None = None,
    pinned: bool = False,
    target_tv_id: str = "all",
    only_online: bool | None = None,
    audio_pc_id: str | None = None,
    update_audio: bool = False,
    screen_order: list[str] | None = None,
    show_company_screens: bool | None = None,
    visible_companies: list[str] | None = None,
) -> None:
    tgt = (target_tv_id or "all").strip() or "all"
    if hidden_pcs is not None:
        tv_config["hidden_pcs"] = list(dict.fromkeys(hidden_pcs))
    if fit_mode in {"contain", "cover"}:
        tv_config["fit_mode"] = fit_mode
    if only_online is not None:
        tv_config["only_online"] = bool(only_online)
    if screen_order is not None:
        tv_config["screen_order"] = list(dict.fromkeys([str(x).strip() for x in screen_order if str(x).strip()]))
    if visible_companies is not None:
        cleaned = list(dict.fromkeys([str(c).strip().lower() for c in visible_companies if str(c).strip().lower() in {"agencia", "backster"}]))
        tv_config["visible_companies"] = cleaned
        tv_config["show_company_screens"] = len(cleaned) > 0
    elif show_company_screens is not None:
        tv_config["show_company_screens"] = bool(show_company_screens)
        tv_config["visible_companies"] = ["agencia", "backster"] if show_company_screens else []
    if update_audio:
        tv_config["audio_pc_id"] = (audio_pc_id or "").strip().lower() or None
        await _sync_agent_audio_state()

    if mode is not None:
        clean_mode = mode if mode in {"grid", "focus"} and focused_pc_id else "grid"
        overrides = tv_config.setdefault("tv_overrides", {})

        if tgt == "all":
            t_all = tv_focus_tasks.pop("all", None)
            if t_all and not t_all.done():
                t_all.cancel()
            if clean_mode == "focus":
                for k_t in list(tv_focus_tasks.keys()):
                    tsk = tv_focus_tasks.pop(k_t, None)
                    if tsk and not tsk.done():
                        tsk.cancel()
                overrides.clear()
                tv_config["mode"] = "focus"
                tv_config["focused_pc_id"] = focused_pc_id
                if pinned:
                    tv_config["focus_pinned"] = True
                    tv_config["focus_until"] = None
                else:
                    tv_config["focus_pinned"] = False
                    until = time.time() + TV_AUTO_RETURN_SECONDS
                    tv_config["focus_until"] = until
                    tv_focus_tasks["all"] = asyncio.create_task(_auto_return_tv_to_grid(until, "all"))
            else:
                tv_config["mode"] = "grid"
                tv_config["focused_pc_id"] = None
                tv_config["focus_pinned"] = False
                tv_config["focus_until"] = None
                if hidden_pcs is None and fit_mode is None:
                    for k_t in list(tv_focus_tasks.keys()):
                        tsk = tv_focus_tasks.pop(k_t, None)
                        if tsk and not tsk.done():
                            tsk.cancel()
                    overrides.clear()
        else:
            t_one = tv_focus_tasks.pop(tgt, None)
            if t_one and not t_one.done():
                t_one.cancel()
            if clean_mode == "focus":
                if pinned:
                    overrides[tgt] = {
                        "mode": "focus",
                        "focused_pc_id": focused_pc_id,
                        "focus_pinned": True,
                        "focus_until": None,
                    }
                else:
                    until = time.time() + TV_AUTO_RETURN_SECONDS
                    overrides[tgt] = {
                        "mode": "focus",
                        "focused_pc_id": focused_pc_id,
                        "focus_pinned": False,
                        "focus_until": until,
                    }
                    tv_focus_tasks[tgt] = asyncio.create_task(_auto_return_tv_to_grid(until, tgt))
            else:
                if tv_config.get("mode") == "focus":
                    overrides[tgt] = {
                        "mode": "grid",
                        "focused_pc_id": None,
                        "focus_pinned": False,
                        "focus_until": None,
                    }
                else:
                    overrides.pop(tgt, None)

    _save_json(TV_CONFIG_FILE, tv_config)
    await broadcast_to_tvs({"type": "tv_config", "tv_config": tv_config})
    await broadcast_tv_status_to_masters()


def require_session(request: Request, allowed_roles: set[str] | None = None) -> dict[str, Any]:
    token = request.cookies.get(SESSION_COOKIE)
    session = auth_manager.get_session(token)
    if not session:
        raise HTTPException(status_code=401, detail="Sesión no iniciada o expirada.")
    if allowed_roles and session["role"] not in allowed_roles:
        raise HTTPException(status_code=403, detail="No tienes permisos para esta acción.")
    return session


# ====== MODELOS ======
class LoginRequest(BaseModel):
    username: str
    password: str
    device_id: str = ""


class RegisterRequest(BaseModel):
    username: str
    password: str
    display_name: str = ""
    role: str = "client"


class TVVerifyRequest(BaseModel):
    code: str
    name: str = ""


class CreateTVKeyRequest(BaseModel):
    tv_label: str = "TV"
    label: str | None = None
    ttl_minutes: int = 10
    reusable: bool = False
    custom_code: str = ""
    screens_per_view: int = 0
    per_view: int | None = None
    pc_ids: list[str] = []


class UpdateTVKeyRequest(BaseModel):
    code: str | None = None
    label: str | None = None
    reusable: bool | None = None
    screens_per_view: int | None = None
    pc_ids: list[str] | None = None
    revoked: bool | None = None


class TVPreferencesRequest(BaseModel):
    screens_per_view: int | None = None
    fit_mode: str | None = None
    show_pnl: bool | None = None
    focus_timeout_sec: int | None = None


class PCPnlRequest(BaseModel):
    worker_user: str | None = None
    pnl_url: str | None = None
    pnl_urls: dict[str, str] | None = None
    pnl_apis: list["PnlCompanyConfig"] | None = None
    pnl_enabled: bool | None = None


class SelfPnlApisRequest(BaseModel):
    pc_id: str = ""
    worker_user: str | None = None
    pnl_enabled: bool = True
    apis: list["PnlCompanyConfig"] = []


class PnlCompanyConfig(BaseModel):
    id: str = ""
    name: str = "Empresa"
    api_url: str = ""
    stock_api_url: str = ""
    api_key: str = ""


class PnlApiConfigRequest(BaseModel):
    companies: list[PnlCompanyConfig] | None = None
    stock_api_url: str | None = None
    stock_api_key: str | None = None
    api_url: str = ""
    api_key: str = ""
    company1_name: str = "Empresa 1"
    company2_name: str = "Empresa 2"
    poll_interval: int = 15


class TVConfigRequest(BaseModel):
    mode: str | None = None
    focused_pc_id: str | None = None
    hidden_pcs: list[str] | None = None
    fit_mode: str | None = None
    pinned: bool = False
    target_tv_id: str = "all"
    only_online: bool | None = None
    audio_pc_id: str | None = None
    screen_order: list[str] | None = None
    show_company_screens: bool | None = None
    visible_companies: list[str] | None = None


class MobileRegisterRequest(BaseModel):
    pc_id: str
    name: str
    resolution: str = ""


class CreatePCRequest(BaseModel):
    name: str
    ip: str = ""
    pc_id: str = ""


class RenamePCRequest(BaseModel):
    name: str


class CreateUserRequest(BaseModel):
    username: str
    password: str
    display_name: str = ""
    role: str = "client"


class UpdateUserRequest(BaseModel):
    role: str | None = None
    password: str | None = None
    display_name: str | None = None


# ====== PÁGINAS HTML ======
@app.get("/")
async def home_page(thalix_session: str | None = Cookie(default=None)) -> Any:
    session = auth_manager.get_session(thalix_session)
    if session:
        if session["role"] == "admin":
            return RedirectResponse(url="/master", status_code=302)
        if session["role"] == "tv":
            return RedirectResponse(url="/tv", status_code=302)
    return RedirectResponse(url="/login", status_code=302)


@app.get("/tv")
async def tv_page(
    request: Request,
    code: str | None = None,
    token: str | None = None,
    thalix_session: str | None = Cookie(default=None),
    thalix_tv_token: str | None = Cookie(default=None),
) -> Any:
    eff_tv_token = thalix_tv_token or token
    ok, _ = _is_tv_authorized(thalix_session, eff_tv_token)
    if ok:
        resp = FileResponse(STATIC_DIR / "tv.html")
        if token and not thalix_tv_token and _verify_tv_token(token):
            resp.set_cookie(
                key=TV_TOKEN_COOKIE,
                value=token,
                httponly=True,
                samesite="lax",
                path="/",
                max_age=365 * 24 * 3600,
            )
        return resp
    clean_code = _normalize_tv_code(code)
    if clean_code:
        client_ip = request.client.host if request.client else ""
        tv_rec, raw_tok, _ = _redeem_one_time_tv_key(clean_code, client_ip=client_ip)
        if tv_rec and raw_tok:
            resp = RedirectResponse(url="/tv", status_code=302)
            resp.set_cookie(
                key=TV_TOKEN_COOKIE,
                value=raw_tok,
                httponly=True,
                samesite="lax",
                path="/",
                max_age=365 * 24 * 3600,
            )
            await broadcast_tv_status_to_masters()
            return resp
    return FileResponse(STATIC_DIR / "tv_gate.html")


@app.get("/tv/{code}")
async def tv_page_with_code(code: str, request: Request) -> Any:
    client_ip = request.client.host if request.client else ""
    tv_rec, raw_tok, _ = _redeem_one_time_tv_key(code, client_ip=client_ip)
    if tv_rec and raw_tok:
        resp = RedirectResponse(url="/tv", status_code=302)
        resp.set_cookie(
            key=TV_TOKEN_COOKIE,
            value=raw_tok,
            httponly=True,
            samesite="lax",
            path="/",
            max_age=365 * 24 * 3600,
        )
        await broadcast_tv_status_to_masters()
        return resp
    return FileResponse(STATIC_DIR / "tv_gate.html", status_code=403)


@app.get("/mobile")
async def mobile_page() -> Any:
    return FileResponse(STATIC_DIR / "mobile.html")


@app.get("/api/mobile/manifest.json")
async def mobile_manifest() -> Any:
    return FileResponse(STATIC_DIR / "mobile-manifest.json", media_type="application/manifest+json")


@app.get("/login")
async def login_page(thalix_session: str | None = Cookie(default=None)) -> Any:
    session = auth_manager.get_session(thalix_session)
    if session:
        if session["role"] == "admin":
            return RedirectResponse(url="/master", status_code=302)
        if session["role"] == "tv":
            return RedirectResponse(url="/tv", status_code=302)
        return FileResponse(STATIC_DIR / "client_only.html")
    return FileResponse(STATIC_DIR / "login.html")


@app.get("/master")
async def master_page(thalix_session: str | None = Cookie(default=None)) -> Any:
    session = auth_manager.get_session(thalix_session)
    if not session:
        return RedirectResponse(url="/login", status_code=302)
    if session["role"] != "admin":
        return FileResponse(STATIC_DIR / "client_only.html", status_code=403)
    return FileResponse(STATIC_DIR / "master.html")


# ====== API INFO Y AUTENTICACIÓN ======
@app.get("/api/health")
async def api_health() -> JSONResponse:
    return JSONResponse(
        {
            "ok": True,
            "service": "Thalix Vision",
            "version": APP_VERSION,
            "hostname": socket.gethostname(),
            "lan_ips": get_lan_ips(),
            "port": CURRENT_PORT,
        }
    )


# ====== ACTUALIZACIONES AUTOMÁTICAS EN RED LOCAL (PC, TV, MÓVIL) ======
@app.get("/api/update/latest")
async def api_update_latest(force: bool = False) -> JSONResponse:
    payload = await asyncio.to_thread(_build_update_payload, bool(force))
    return JSONResponse(payload)


@app.post("/api/update/sync-github")
async def api_update_sync_github(request: Request) -> JSONResponse:
    require_session(request, {"admin"})
    gh = await asyncio.to_thread(_fetch_github_release, True)
    if not gh or not gh.get("assets"):
        raise HTTPException(status_code=503, detail="No se encontró un Release publicado en GitHub.")
    ver = str(gh.get("version") or APP_VERSION).strip() or APP_VERSION
    notes = str(gh.get("notes") or "").strip()[:200]
    synced: list[str] = []

    def _download_asset(t: str, dl_url: str) -> bool:
        filename, magic, _ = UPDATE_TARGETS[t]
        req = urllib.request.Request(dl_url, headers={"User-Agent": "Thalix-Vision-Updater/7.1"})
        with urllib.request.urlopen(req, timeout=120) as resp:
            data = resp.read()
        if not data or len(data) < 16 or not data.startswith(magic):
            return False
        UPDATES_DIR.mkdir(parents=True, exist_ok=True)
        tmp_path = UPDATES_DIR / f"{filename}.tmp"
        dest_path = UPDATES_DIR / filename
        tmp_path.write_bytes(data)
        os.replace(tmp_path, dest_path)
        meta_path = UPDATES_DIR / f"meta_{t}.json"
        meta_path.write_text(json.dumps({"version": ver, "notes": notes, "updated_at": time.time()}, indent=2), encoding="utf-8")
        return True

    for t, info in (gh.get("assets") or {}).items():
        if t in UPDATE_TARGETS and info.get("download_url"):
            try:
                ok = await asyncio.to_thread(_download_asset, t, str(info["download_url"]))
                if ok:
                    synced.append(t)
            except Exception:
                pass

    if not synced:
        raise HTTPException(status_code=502, detail="No se pudieron descargar los instaladores desde GitHub.")
    notified_agents, notified_tvs = await _broadcast_update_notice("all")
    return JSONResponse({
        "ok": True,
        "version": ver,
        "synced": synced,
        "notified_agents": notified_agents,
        "notified_tvs": notified_tvs,
        "targets": _build_update_payload(False)["targets"],
    })


@app.get("/api/update/download/{target}")
async def api_update_download(target: str) -> Any:
    t = target.strip().lower()
    if t not in UPDATE_TARGETS:
        raise HTTPException(status_code=404, detail="Plataforma no válida.")
    fpath, _ = _resolve_installer(t)
    if not fpath:
        raise HTTPException(status_code=404, detail="Instalador no disponible en el servidor.")
    filename, _, mime = UPDATE_TARGETS[t]
    return FileResponse(fpath, filename=filename, media_type=mime)


async def _broadcast_update_notice(target: str = "all") -> tuple[int, int]:
    payload = {"type": "app_update", "target": target, **_build_update_payload()}
    raw = json.dumps(payload)
    notified_agents = 0
    for st in list(pcs.values()):
        if st.websocket:
            try:
                await st.websocket.send_text(raw)
                notified_agents += 1
            except Exception:
                pass
    await broadcast_to_masters(payload)
    await broadcast_to_tvs(payload)
    return notified_agents, len(tv_clients)


@app.post("/api/update/upload")
@app.post("/api/update/upload/{target}")
async def api_update_upload(request: Request, target: str = "pc") -> JSONResponse:
    require_session(request, {"admin"})
    t = target.strip().lower()
    if t not in UPDATE_TARGETS:
        raise HTTPException(status_code=400, detail="Destino inválido (usa pc, tv o mobile).")
    filename, magic, _ = UPDATE_TARGETS[t]
    body = await request.body()
    if not body or len(body) < 16 or not body.startswith(magic):
        raise HTTPException(status_code=400, detail=f"Archivo inválido para {t.upper()}.")
    UPDATES_DIR.mkdir(parents=True, exist_ok=True)
    tmp_path = UPDATES_DIR / f"{filename}.tmp"
    dest_path = UPDATES_DIR / filename
    tmp_path.write_bytes(body)
    os.replace(tmp_path, dest_path)

    ver = (request.headers.get("X-Update-Version") or "").strip()[:32] or APP_VERSION
    notes = (request.headers.get("X-Update-Notes") or "").strip()[:200]
    meta_path = UPDATES_DIR / f"meta_{t}.json"
    meta_path.write_text(json.dumps({"version": ver, "notes": notes, "updated_at": time.time()}, indent=2), encoding="utf-8")

    _, info = _resolve_installer(t)
    notified_agents, notified_tvs = await _broadcast_update_notice(t)
    return JSONResponse({
        "ok": True,
        "target": t,
        "notified_agents": notified_agents,
        "notified_tvs": notified_tvs,
        **info,
        "targets": _build_update_payload()["targets"],
    })


@app.post("/api/update/notify")
async def api_update_notify(request: Request) -> JSONResponse:
    require_session(request, {"admin"})
    notified_agents, notified_tvs = await _broadcast_update_notice("all")
    return JSONResponse({
        "ok": True,
        "notified_agents": notified_agents,
        "notified_tvs": notified_tvs,
        "targets": _build_update_payload()["targets"],
    })


def _ensure_guest_pin() -> str:
    pin = str(tv_config.get("guest_pin") or "").strip()
    if len(pin) != 4 or not pin.isdigit():
        pin = f"{secrets.randbelow(9000) + 1000}"
        tv_config["guest_pin"] = pin
        tv_config.setdefault("guest_enabled", True)
        _save_json(TV_CONFIG_FILE, tv_config)
    return pin


class GuestConfigRequest(BaseModel):
    enabled: bool | None = None
    regenerate_pin: bool = False


class GuestJoinRequest(BaseModel):
    name: str
    pin: str
    device_kind: str = "laptop"


@app.get("/invitado")
@app.get("/guest")
@app.get("/share")
async def page_guest() -> FileResponse:
    return FileResponse(STATIC_DIR / "guest.html")


@app.get("/api/guest/info")
async def api_guest_info() -> JSONResponse:
    _ensure_guest_pin()
    https_port = int(os.environ.get("THALIX_HTTPS_PORT", "8443") or 8443)
    return JSONResponse({
        "ok": True,
        "enabled": bool(tv_config.get("guest_enabled", True)),
        "https_port": https_port,
        "http_port": CURRENT_PORT,
    })


@app.post("/api/guest/config")
async def api_guest_config(payload: GuestConfigRequest, request: Request) -> JSONResponse:
    require_session(request, {"admin"})
    if payload.enabled is not None:
        tv_config["guest_enabled"] = bool(payload.enabled)
    if payload.regenerate_pin or not tv_config.get("guest_pin"):
        tv_config["guest_pin"] = f"{secrets.randbelow(9000) + 1000}"
    _save_json(TV_CONFIG_FILE, tv_config)
    ips = get_lan_ips()
    https_port = int(os.environ.get("THALIX_HTTPS_PORT", "8443") or 8443)
    pin = _ensure_guest_pin()
    return JSONResponse({
        "ok": True,
        "guest_enabled": bool(tv_config.get("guest_enabled", True)),
        "guest_pin": pin,
        "https_port": https_port,
        "guest_urls": [f"https://{ip}:{https_port}/invitado?pin={pin}" for ip in ips],
        "guest_http_urls": [f"http://{ip}:{CURRENT_PORT}/invitado?pin={pin}" for ip in ips],
    })


@app.post("/api/guest/join")
async def api_guest_join(payload: GuestJoinRequest, request: Request) -> JSONResponse:
    if not bool(tv_config.get("guest_enabled", True)):
        raise HTTPException(status_code=403, detail="El Modo Invitado está desactivado en la PC Madre.")
    expected_pin = _ensure_guest_pin()
    if payload.pin.strip() != expected_pin:
        raise HTTPException(status_code=403, detail="PIN de invitado incorrecto.")
    clean_name = payload.name.strip()[:36] or "Invitado"
    client_ip = request.client.host if request.client else ""
    pid = f"guest-{secrets.token_hex(3)}"
    raw_token = secrets.token_urlsafe(24)
    dev_type = "mobile" if payload.device_kind.strip().lower() in {"mobile", "tablet"} else "pc"
    pcs[pid] = PCState(
        pc_id=pid,
        name=f"{clean_name} (Invitado)",
        hostname=pid,
        ip=client_ip,
        status="accepted",
        device_type=dev_type,
        device_token_hash=_hash_secret(raw_token),
        worker_user="",
        pnl_enabled=False,
        online=False,
        is_guest=True,
    )
    pc_dict = pcs[pid].to_public_dict(include_frame=False)
    await broadcast_to_tvs({"type": "pc_status", "pc": pc_dict})
    await broadcast_to_masters({"type": "pc_status", "pc": pc_dict})
    return JSONResponse({
        "ok": True,
        "pc_id": pid,
        "name": pcs[pid].name,
        "device_token": raw_token,
    })


@app.get("/api/info")
async def api_info(request: Request) -> JSONResponse:
    require_session(request, {"admin"})
    ips = get_lan_ips()
    code = str(tv_config.get("tv_code") or "")
    pin = _ensure_guest_pin()
    https_port = int(os.environ.get("THALIX_HTTPS_PORT", "8443") or 8443)
    return JSONResponse(
        {
            "lan_ips": ips,
            "port": CURRENT_PORT,
            "https_port": https_port,
            "tv_code": code,
            "guest_enabled": bool(tv_config.get("guest_enabled", True)),
            "guest_pin": pin,
            "guest_urls": [f"https://{ip}:{https_port}/invitado?pin={pin}" for ip in ips],
            "guest_http_urls": [f"http://{ip}:{CURRENT_PORT}/invitado?pin={pin}" for ip in ips],
            "tv_urls": [f"http://{ip}:{CURRENT_PORT}/tv" for ip in ips],
            "tv_base_urls": [f"http://{ip}:{CURRENT_PORT}/tv" for ip in ips],
            "mobile_urls": [f"http://{ip}:{CURRENT_PORT}/mobile" for ip in ips],
            "master_urls": [f"http://{ip}:{CURRENT_PORT}/master" for ip in ips],
            "online_count": sum(1 for p in pcs.values() if p.online),
            "total_count": len(pcs),
            "tv_connected": len(tv_clients),
            "auto_return_seconds": TV_AUTO_RETURN_SECONDS,
        }
    )


@app.get("/api/pcs")
async def api_pcs(request: Request) -> JSONResponse:
    require_session(request, {"admin"})
    return JSONResponse(
        {
            "pcs": [p.to_public_dict(include_frame=False) for p in pcs.values()],
            "company_boards": _build_company_boards(),
        }
    )


@app.post("/api/login")
async def api_login(payload: LoginRequest, request: Request) -> JSONResponse:
    client_ip = request.client.host if request.client else ""
    session, err_msg, err_code = auth_manager.authenticate_strict(
        payload.username,
        payload.password,
        device_id=payload.device_id,
        client_ip=client_ip,
    )
    if not session:
        raise HTTPException(
            status_code=err_code,
            detail=err_msg or "Usuario o contraseña incorrectos.",
        )

    resp = JSONResponse(
        {
            "ok": True,
            "token": session["token"],
            "user": {
                "username": session["username"],
                "display_name": session["display_name"],
                "role": session["role"],
                "is_default_password": session["is_default_password"],
            },
        }
    )
    max_age_val = 30 * 24 * 3600 if session["role"] == "tv" else 8 * 3600
    resp.set_cookie(
        key=SESSION_COOKIE,
        value=session["token"],
        httponly=True,
        samesite="lax",
        path="/",
        max_age=max_age_val,
    )
    return resp


@app.get("/auth/sso")
async def auth_sso(token: str, next_url: str = "/master") -> RedirectResponse:
    session = auth_manager.get_session(token)
    if not session:
        return RedirectResponse(url="/login", status_code=302)
    if session["role"] == "tv":
        safe_next = "/tv"
    elif session["role"] != "admin":
        safe_next = "/login"
    else:
        safe_next = next_url if next_url.startswith("/") else "/master"
    resp = RedirectResponse(url=safe_next, status_code=302)
    max_age_val = 30 * 24 * 3600 if session["role"] == "tv" else 8 * 3600
    resp.set_cookie(
        key=SESSION_COOKIE,
        value=session["token"],
        httponly=True,
        samesite="lax",
        path="/",
        max_age=max_age_val,
    )
    return resp


@app.post("/api/register")
async def api_register(payload: RegisterRequest) -> JSONResponse:
    ok, msg, code = auth_manager.register_self(payload.username, payload.password, payload.display_name)
    if not ok:
        raise HTTPException(status_code=code if code >= 400 else 400, detail=msg)
    await broadcast_to_masters({"type": "users_updated", "users": auth_manager.list_users()})
    return JSONResponse(
        {
            "ok": True,
            "status": "pending",
            "username": payload.username.strip().lower(),
            "message": msg,
        }
    )


@app.post("/api/logout")
async def api_logout(request: Request) -> JSONResponse:
    auth_manager.logout(request.cookies.get(SESSION_COOKIE))
    resp = JSONResponse({"ok": True})
    resp.delete_cookie(SESSION_COOKIE, path="/")
    return resp


@app.get("/api/me")
async def api_me(request: Request) -> JSONResponse:
    session = require_session(request)
    return JSONResponse(
        {
            "username": session["username"],
            "display_name": session["display_name"],
            "role": session["role"],
            "is_default_password": session["is_default_password"],
        }
    )


@app.get("/api/admin/local-token")
async def api_admin_local_token(request: Request) -> JSONResponse:
    session = require_session(request, {"admin"})
    return JSONResponse({"ok": True, "token": session["token"]})


# ====== API CONTROL DE TV Y EQUIPOS ======
@app.post("/api/tv/verify")
@app.post("/api/tv/pair")
async def api_verify_tv_code(payload: TVVerifyRequest, request: Request) -> JSONResponse:
    client_ip = request.client.host if request.client else ""
    tv_rec, raw_tok, err = _redeem_one_time_tv_key(payload.code, tv_name=payload.name, client_ip=client_ip)
    if not tv_rec or not raw_tok:
        raise HTTPException(status_code=403, detail=err or "Clave de TV inválida o ya usada.")
    await broadcast_tv_status_to_masters()
    resp = JSONResponse({"ok": True, "tv_token": raw_tok, "tv": {"tv_id": tv_rec["tv_id"], "name": tv_rec["name"], "port": tv_rec["port"]}})
    resp.set_cookie(
        key=TV_TOKEN_COOKIE,
        value=raw_tok,
        httponly=True,
        samesite="lax",
        path="/",
        max_age=365 * 24 * 3600,
    )
    return resp


@app.get("/api/tv/keys")
async def api_list_tv_keys(request: Request) -> JSONResponse:
    require_session(request, {"admin"})
    now = time.time()
    out = []
    for k in tv_pairing_state["keys"]:
        st = "pending"
        if k.get("revoked"):
            st = "revoked"
        elif k.get("used") and not k.get("reusable"):
            st = "used"
        elif float(k.get("expires_at") or 0) <= now:
            st = "expired"
        elif k.get("reusable"):
            st = "active"
        out.append({
            "id": k["id"],
            "code": k["code"],
            "label": k.get("label", "TV"),
            "port": int(k.get("port") or CURRENT_PORT),
            "reusable": bool(k.get("reusable", False)),
            "use_count": int(k.get("use_count", 0)),
            "screens_per_view": int(k.get("screens_per_view", 0)),
            "pc_ids": list(k.get("pc_ids") or []),
            "created_at": k.get("created_at"),
            "expires_at": k.get("expires_at"),
            "status": st,
        })
    return JSONResponse({"keys": out, "port": CURRENT_PORT})


@app.post("/api/tv/keys")
async def api_create_tv_key(payload: CreateTVKeyRequest, request: Request) -> JSONResponse:
    require_session(request, {"admin"})
    eff_label = (payload.label or payload.tv_label or "TV").strip()
    eff_per_view = payload.per_view if payload.per_view is not None else payload.screens_per_view
    eff_ttl = max(int(payload.ttl_minutes or 10), 43200) if payload.reusable else int(payload.ttl_minutes or 10)
    try:
        entry = _create_one_time_tv_key(
            eff_label,
            ttl_seconds=eff_ttl * 60,
            reusable=payload.reusable,
            custom_code=payload.custom_code,
            screens_per_view=eff_per_view,
            pc_ids=payload.pc_ids,
        )
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc))
    tv_config["tv_code"] = entry["code"]
    _save_json(TV_CONFIG_FILE, tv_config)
    await broadcast_tv_status_to_masters()
    return JSONResponse(
        {
            "ok": True,
            "key": {
                "id": entry["id"],
                "code": entry["code"],
                "label": entry["label"],
                "port": entry["port"],
                "reusable": entry["reusable"],
                "screens_per_view": entry["screens_per_view"],
                "pc_ids": entry["pc_ids"],
                "expires_at": entry["expires_at"],
            },
            "port": CURRENT_PORT,
        }
    )


@app.patch("/api/tv/keys/{key_id}")
async def api_update_tv_key(key_id: str, payload: UpdateTVKeyRequest, request: Request) -> JSONResponse:
    require_session(request, {"admin"})
    target = next((k for k in tv_pairing_state["keys"] if k.get("id") == key_id), None)
    if not target:
        raise HTTPException(status_code=404, detail="Clave de TV no encontrada.")
    old_code = target.get("code")
    if payload.code is not None and payload.code.strip():
        try:
            code_fmt = _format_tv_code(payload.code)
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc))
        target["code"] = code_fmt
        target["code_hash"] = _hash_secret(_normalize_tv_code(code_fmt))
    if payload.label is not None and payload.label.strip():
        target["label"] = payload.label.strip()[:40]
    if payload.reusable is not None:
        target["reusable"] = bool(payload.reusable)
        if target["reusable"]:
            target["used"] = False
    if payload.screens_per_view is not None:
        target["screens_per_view"] = max(0, min(int(payload.screens_per_view), 16))
    if payload.pc_ids is not None:
        target["pc_ids"] = list(dict.fromkeys([str(x).strip().lower() for x in payload.pc_ids if str(x).strip()]))
    if payload.revoked is not None:
        target["revoked"] = bool(payload.revoked)

    for tv in tv_pairing_state["tvs"].values():
        if tv.get("key_id") == key_id:
            tv["group_label"] = str(target.get("label") or tv.get("name") or "TV")
            tv["screens_per_view"] = int(target.get("screens_per_view") or 0)
            tv["pc_ids"] = list(target.get("pc_ids") or [])

    if tv_config.get("tv_code") == old_code and target.get("code"):
        tv_config["tv_code"] = target["code"]
        _save_json(TV_CONFIG_FILE, tv_config)
    _save_tv_pairing()
    await broadcast_to_tvs({"type": "tv_session_sync"})
    await broadcast_tv_status_to_masters()
    return JSONResponse(
        {
            "ok": True,
            "key": {
                "id": target["id"],
                "code": target["code"],
                "label": target["label"],
                "reusable": bool(target.get("reusable", False)),
                "screens_per_view": int(target.get("screens_per_view", 0)),
                "pc_ids": list(target.get("pc_ids") or []),
                "revoked": bool(target.get("revoked", False)),
            },
        }
    )


@app.get("/api/tv/session")
async def api_tv_session(request: Request) -> JSONResponse:
    sess = auth_manager.get_session(request.cookies.get(SESSION_COOKIE))
    tv_rec = _verify_tv_token(_extract_tv_token(request))
    if tv_rec:
        return JSONResponse(
            {
                "paired": True,
                "tv_id": tv_rec["tv_id"],
                "name": tv_rec.get("name", "TV"),
                "port": CURRENT_PORT,
                "group_label": tv_rec.get("group_label", "TV"),
                "screens_per_view": int(tv_rec.get("screens_per_view") or 0),
                "pc_ids": list(tv_rec.get("pc_ids") or []),
                "fit_mode": str(tv_rec.get("fit_mode") or tv_config.get("fit_mode", "contain")),
                "show_pnl": bool(tv_rec.get("show_pnl", True)),
                "focus_timeout_sec": int(tv_rec.get("focus_timeout_sec") or 15),
                "key_id": str(tv_rec.get("key_id") or ""),
            }
        )
    if sess and sess.get("role") == "admin":
        return JSONResponse(
            {
                "paired": True,
                "tv_id": f"admin:{sess['username']}",
                "name": "Vista Admin",
                "port": CURRENT_PORT,
                "group_label": "Admin",
                "screens_per_view": 0,
                "pc_ids": [],
                "fit_mode": str(tv_config.get("fit_mode", "contain")),
                "show_pnl": True,
                "focus_timeout_sec": 15,
                "key_id": "",
            }
        )
    if sess and sess.get("role") == "tv":
        return JSONResponse(
            {
                "paired": False,
                "tv_id": "",
                "name": sess.get("display_name", "TV"),
                "port": CURRENT_PORT,
                "group_label": "Sin clave",
                "screens_per_view": 0,
                "pc_ids": [],
                "fit_mode": str(tv_config.get("fit_mode", "contain")),
                "show_pnl": True,
                "focus_timeout_sec": 15,
                "key_id": "",
            }
        )
    raise HTTPException(status_code=403, detail="TV no vinculada.")


@app.post("/api/tv/preferences")
async def api_tv_preferences(payload: TVPreferencesRequest, request: Request) -> JSONResponse:
    sess = auth_manager.get_session(request.cookies.get(SESSION_COOKIE))
    tv_rec = _verify_tv_token(_extract_tv_token(request))
    if not tv_rec and not (sess and sess.get("role") in {"admin", "tv"}):
        raise HTTPException(status_code=403, detail="TV no vinculada.")
    if tv_rec:
        if payload.screens_per_view is not None:
            tv_rec["screens_per_view"] = max(0, min(int(payload.screens_per_view), 16))
        if payload.fit_mode in {"contain", "cover"}:
            tv_rec["fit_mode"] = payload.fit_mode
        if payload.show_pnl is not None:
            tv_rec["show_pnl"] = bool(payload.show_pnl)
        if payload.focus_timeout_sec is not None:
            tv_rec["focus_timeout_sec"] = max(15, min(int(payload.focus_timeout_sec), 600))
        _save_tv_pairing()
        return JSONResponse(
            {
                "ok": True,
                "screens_per_view": int(tv_rec.get("screens_per_view") or 0),
                "fit_mode": str(tv_rec.get("fit_mode") or "contain"),
                "show_pnl": bool(tv_rec.get("show_pnl", True)),
                "focus_timeout_sec": int(tv_rec.get("focus_timeout_sec") or 15),
            }
        )
    return JSONResponse(
        {
            "ok": True,
            "screens_per_view": max(0, min(int(payload.screens_per_view or 0), 16)),
            "fit_mode": payload.fit_mode if payload.fit_mode in {"contain", "cover"} else tv_config.get("fit_mode", "contain"),
            "show_pnl": True if payload.show_pnl is None else bool(payload.show_pnl),
            "focus_timeout_sec": max(15, min(int(payload.focus_timeout_sec or 15), 600)),
        }
    )


@app.post("/api/tv/logout")
async def api_tv_logout() -> JSONResponse:
    resp = JSONResponse({"ok": True})
    resp.delete_cookie(TV_TOKEN_COOKIE, path="/")
    return resp


@app.delete("/api/tv/keys/{key_id}")
async def api_delete_tv_key(key_id: str, request: Request) -> JSONResponse:
    require_session(request, {"admin"})
    for k in tv_pairing_state["keys"]:
        if k.get("id") == key_id and not k.get("used"):
            k["revoked"] = True
            _save_tv_pairing()
            return JSONResponse({"ok": True})
    raise HTTPException(status_code=404, detail="Clave pendiente no encontrada.")


@app.get("/api/tvs")
async def api_list_tvs(request: Request) -> JSONResponse:
    require_session(request, {"admin"})
    return JSONResponse({"tvs": _build_tvs_summary(), "tv_config": tv_config})


@app.post("/api/tvs/{tv_id}/revoke")
async def api_revoke_tv_device(tv_id: str, request: Request) -> JSONResponse:
    require_session(request, {"admin"})
    tv = tv_pairing_state["tvs"].get(tv_id)
    if not tv:
        raise HTTPException(status_code=404, detail="TV no encontrada.")
    tv["revoked"] = True
    _save_tv_pairing()
    tsk = tv_focus_tasks.pop(tv_id, None)
    if tsk and not tsk.done():
        tsk.cancel()
    if isinstance(tv_config.get("tv_overrides"), dict):
        tv_config["tv_overrides"].pop(tv_id, None)
        _save_json(TV_CONFIG_FILE, tv_config)
    for viewer in list(tv_clients):
        if viewer.tv_id == tv_id:
            viewer.closed = True
            tv_clients.discard(viewer)
            try:
                await viewer.websocket.close(code=4403)
            except Exception:
                pass
    await broadcast_tv_status_to_masters()
    return JSONResponse({"ok": True})


@app.post("/api/tv/regenerate-code")
async def api_regenerate_tv_code(request: Request) -> JSONResponse:
    require_session(request, {"admin"})
    entry = _create_one_time_tv_key("TV Principal")
    tv_config["tv_code"] = entry["code"]
    _save_json(TV_CONFIG_FILE, tv_config)
    await broadcast_tv_status_to_masters()
    ips = get_lan_ips()
    return JSONResponse(
        {
            "ok": True,
            "tv_code": entry["code"],
            "tv_urls": [f"http://{ip}:{CURRENT_PORT}/tv" for ip in ips],
            "tv_base_urls": [f"http://{ip}:{CURRENT_PORT}/tv" for ip in ips],
        }
    )


@app.post("/api/tv/config")
async def api_update_tv_config(payload: TVConfigRequest, request: Request) -> JSONResponse:
    require_session(request, {"admin"})
    await _apply_tv_config(
        mode=payload.mode,
        focused_pc_id=payload.focused_pc_id,
        hidden_pcs=payload.hidden_pcs,
        fit_mode=payload.fit_mode,
        pinned=payload.pinned,
        target_tv_id=payload.target_tv_id,
        only_online=payload.only_online,
        audio_pc_id=payload.audio_pc_id,
        update_audio=("audio_pc_id" in payload.model_fields_set),
        screen_order=payload.screen_order,
        show_company_screens=payload.show_company_screens,
        visible_companies=payload.visible_companies,
    )
    return JSONResponse({"ok": True, "tv_config": tv_config, "tvs": _build_tvs_summary()})


@app.post("/api/pcs")
async def api_add_pc(payload: CreatePCRequest, request: Request) -> JSONResponse:
    require_session(request, {"admin"})
    name = payload.name.strip()
    if not name:
        raise HTTPException(status_code=400, detail="El nombre es obligatorio.")

    raw_id = payload.pc_id.strip().lower() or re.sub(r"[^a-z0-9_-]+", "-", name.lower()).strip("-")
    if not raw_id:
        raw_id = f"pc-{int(time.time())}"

    if raw_id not in pcs:
        pcs[raw_id] = PCState(
            pc_id=raw_id,
            name=name,
            hostname=raw_id,
            ip=payload.ip.strip(),
            status="accepted",
            online=False,
        )
    else:
        pcs[raw_id].name = name
        pcs[raw_id].status = "accepted"
        if payload.ip.strip():
            pcs[raw_id].ip = payload.ip.strip()

    _persist_pcs_meta()
    pc_dict = pcs[raw_id].to_public_dict(include_frame=False)
    await broadcast_to_tvs({"type": "pc_status", "pc": pc_dict})
    await broadcast_to_masters({"type": "pc_status", "pc": pc_dict})
    await _notify_agent_status(raw_id)
    return JSONResponse({"ok": True, "pc": pc_dict})


@app.post("/api/pcs/{pc_id}/rename")
async def api_rename_pc(pc_id: str, payload: RenamePCRequest, request: Request) -> JSONResponse:
    require_session(request, {"admin"})
    new_name = payload.name.strip()
    if not new_name:
        raise HTTPException(status_code=400, detail="El nombre no puede estar vacío.")

    if pc_id not in pcs:
        pcs[pc_id] = PCState(pc_id=pc_id, name=new_name, hostname=pc_id, ip="", online=False)
    else:
        pcs[pc_id].name = new_name

    _persist_pcs_meta()
    pc_dict = pcs[pc_id].to_public_dict(include_frame=False)
    await broadcast_to_tvs({"type": "pc_status", "pc": pc_dict})
    await broadcast_to_masters({"type": "pc_status", "pc": pc_dict})
    await _notify_agent_status(pc_id)
    return JSONResponse({"ok": True, "pc_id": pc_id, "name": new_name})


@app.get("/api/pcs/{pc_id}/pnl")
async def api_get_pc_pnl(pc_id: str, request: Request) -> JSONResponse:
    sess = auth_manager.get_session(request.cookies.get(SESSION_COOKIE))
    tv_rec = _verify_tv_token(request.cookies.get(TV_TOKEN_COOKIE))
    if not sess and not tv_rec:
        raise HTTPException(status_code=401, detail="Sesión requerida.")
    if pc_id not in pcs:
        raise HTTPException(status_code=404, detail="Equipo no encontrado.")
    return JSONResponse({"ok": True, "pc_id": pc_id, "pnl": _build_pc_pnl(pcs[pc_id])})


@app.patch("/api/pcs/{pc_id}/pnl")
async def api_update_pc_pnl(pc_id: str, payload: PCPnlRequest, request: Request) -> JSONResponse:
    require_session(request, {"admin"})
    if pc_id not in pcs:
        raise HTTPException(status_code=404, detail="Equipo no encontrado.")
    st = pcs[pc_id]
    if payload.worker_user is not None:
        st.worker_user = payload.worker_user.strip()[:60]
    if payload.pnl_url is not None:
        st.pnl_url = payload.pnl_url.strip()[:300]
    if payload.pnl_urls is not None:
        st.pnl_urls = {
            str(ck).strip(): str(cv).strip()[:400]
            for ck, cv in payload.pnl_urls.items()
            if str(ck).strip() and str(cv).strip()
        }
    if payload.pnl_apis is not None:
        st.pnl_apis = _sanitize_own_pnl_apis(payload.pnl_apis)
    if payload.pnl_enabled is not None:
        st.pnl_enabled = bool(payload.pnl_enabled)
    _persist_pcs_meta()
    if any(str(c.get("api_url") or "").strip() for c in (pnl_api_config.get("companies") or [])) or st.pnl_url or st.pnl_urls or st.pnl_apis:
        await _refresh_external_pnl_once(force_broadcast=True)
    pc_dict = st.to_public_dict(include_frame=False)
    await broadcast_to_tvs({"type": "pc_status", "pc": pc_dict})
    await broadcast_to_masters({"type": "pc_status", "pc": pc_dict})
    return JSONResponse({"ok": True, "pc_id": pc_id, "pnl": pc_dict["pnl"]})


def _can_access_own_pc(session: dict[str, Any], pc_id: str, client_ip: str) -> bool:
    if session.get("role") == "admin":
        return True
    pid = pc_id.strip().lower()
    if not pid or pid not in pcs:
        return True
    st = pcs[pid]
    sess_dev = str(session.get("device_id") or "").strip().lower()
    sess_user = str(session.get("username") or "").strip().lower()
    if sess_dev and pid == sess_dev:
        return True
    if sess_user and str(st.worker_user or "").strip().lower() == sess_user:
        return True
    if client_ip and str(st.ip or "").strip() == client_ip:
        return True
    return False


@app.get("/api/my-device/pnl-apis")
async def api_get_my_pnl_apis(request: Request, pc_id: str = "") -> JSONResponse:
    session = require_session(request, {"admin", "client"})
    client_ip = request.client.host if request.client else ""
    pid = (pc_id or str(session.get("device_id") or "")).strip().lower()
    if pid and not _can_access_own_pc(session, pid, client_ip):
        raise HTTPException(status_code=403, detail="No puedes consultar las APIs de otro equipo.")
    uname = str(session.get("username") or "").strip().lower()
    st = pcs.get(pid) if pid else None
    saved_u = user_pnl_apis.get(uname) if uname else None
    if st and st.pnl_apis:
        apis = list(st.pnl_apis)
    elif isinstance(saved_u, dict) and isinstance(saved_u.get("apis"), list):
        apis = list(saved_u["apis"])
    else:
        apis = []
    worker_user = (
        (st.worker_user if st and st.worker_user else "")
        or (str(saved_u.get("worker_user") or "") if isinstance(saved_u, dict) else "")
        or uname
    )
    pnl_enabled = (
        bool(st.pnl_enabled)
        if st is not None
        else (bool(saved_u.get("pnl_enabled", True)) if isinstance(saved_u, dict) else True)
    )
    return JSONResponse({
        "ok": True,
        "pc_id": pid,
        "worker_user": worker_user,
        "pnl_enabled": pnl_enabled,
        "apis": apis,
        "pnl": _build_pc_pnl(st) if st else None,
    })


@app.post("/api/my-device/pnl-apis")
async def api_set_my_pnl_apis(payload: SelfPnlApisRequest, request: Request) -> JSONResponse:
    session = require_session(request, {"admin", "client"})
    client_ip = request.client.host if request.client else ""
    pid = (payload.pc_id or str(session.get("device_id") or "")).strip().lower()
    if pid and not _can_access_own_pc(session, pid, client_ip):
        raise HTTPException(status_code=403, detail="No puedes modificar las APIs de otro equipo.")
    uname = str(session.get("username") or "").strip().lower()
    clean_apis = _sanitize_own_pnl_apis(payload.apis)
    w_user = (payload.worker_user if payload.worker_user is not None else uname).strip()[:60]
    pnl_en = bool(payload.pnl_enabled)

    if uname:
        user_pnl_apis[uname] = {
            "worker_user": w_user,
            "pnl_enabled": pnl_en,
            "apis": clean_apis,
        }
        _save_json(USER_PNL_APIS_FILE, user_pnl_apis)

    updated_pcs: list[PCState] = []
    if pid and pid in pcs:
        st = pcs[pid]
        st.pnl_apis = list(clean_apis)
        st.pnl_enabled = pnl_en
        if w_user:
            st.worker_user = w_user
        updated_pcs.append(st)
    for st_other in pcs.values():
        if st_other.pc_id != pid and uname and str(st_other.worker_user or "").strip().lower() == uname:
            st_other.pnl_apis = list(clean_apis)
            st_other.pnl_enabled = pnl_en
            updated_pcs.append(st_other)

    if updated_pcs:
        _persist_pcs_meta()
        await _refresh_external_pnl_once(force_broadcast=True)
        for st_u in updated_pcs:
            pc_dict = st_u.to_public_dict(include_frame=False)
            await broadcast_to_tvs({"type": "pc_status", "pc": pc_dict})
            await broadcast_to_masters({"type": "pc_status", "pc": pc_dict})

    cur_st = pcs.get(pid) if pid else None
    return JSONResponse({
        "ok": True,
        "pc_id": pid,
        "apis": clean_apis,
        "pnl": _build_pc_pnl(cur_st) if cur_st else None,
    })


@app.get("/api/stock/thumb/{img_id}")
async def api_stock_thumb(img_id: str) -> Response:
    entry = stock_data_images.get(img_id.strip())
    if not entry:
        raise HTTPException(status_code=404, detail="Miniatura no disponible.")
    mime, data = entry
    return Response(
        content=data,
        media_type=mime,
        headers={"Cache-Control": "public, max-age=86400, immutable"},
    )


@app.post("/api/stock/test")
async def api_test_stock(request: Request) -> JSONResponse:
    require_session(request, {"admin"})
    ok = await _refresh_company_stock_once(force_broadcast=True)
    ag = stock_company_cache.get("agencia") or {}
    bk = stock_company_cache.get("backster") or {}
    ag_cnt = len(ag.get("products") or [])
    bk_cnt = len(bk.get("variant_groups") or bk.get("products") or [])
    return JSONResponse({
        "ok": True,
        "connected": bool(ok),
        "agencia_count": ag_cnt,
        "backster_count": bk_cnt,
        "working_base": stock_working_base,
        "failover_active": stock_failover_active,
    })


@app.get("/api/pnl/config")
async def api_get_pnl_config(request: Request) -> JSONResponse:
    require_session(request, {"admin"})
    matched_total = sum(len(v) for v in pnl_company_cache.values())
    return JSONResponse(
        {
            "ok": True,
            "config": pnl_api_config,
            "last_sync": pnl_last_sync,
            "last_error": pnl_last_error,
            "matched_count": matched_total,
        }
    )


@app.post("/api/pnl/config")
async def api_set_pnl_config(payload: PnlApiConfigRequest, request: Request) -> JSONResponse:
    require_session(request, {"admin"})
    global pnl_api_config
    prev_stock_url = str(pnl_api_config.get("stock_api_url") or "")
    prev_stock_key = str(pnl_api_config.get("stock_api_key") or "")
    new_stock_url = prev_stock_url if payload.stock_api_url is None else payload.stock_api_url.strip()[:400]
    new_stock_key = prev_stock_key if payload.stock_api_key is None else payload.stock_api_key.strip()[:250]
    if payload.companies is not None and len(payload.companies) > 0:
        new_comps = []
        for idx, c in enumerate(payload.companies[:12]):
            cid = c.id.strip() or f"comp-{idx + 1}"
            new_comps.append({
                "id": cid,
                "name": (c.name.strip() or f"Empresa {idx + 1}")[:30],
                "api_url": c.api_url.strip()[:400],
                "stock_api_url": c.stock_api_url.strip()[:400],
                "api_key": c.api_key.strip()[:250],
            })
        pnl_api_config = {
            "poll_interval": max(2, min(int(payload.poll_interval or 3), 300)),
            "stock_api_url": new_stock_url,
            "stock_api_key": new_stock_key,
            "companies": new_comps,
        }
    elif payload.stock_api_url is not None or payload.stock_api_key is not None:
        pnl_api_config["stock_api_url"] = new_stock_url
        pnl_api_config["stock_api_key"] = new_stock_key
    else:
        pnl_api_config = {
            "poll_interval": max(2, min(int(payload.poll_interval or 3), 300)),
            "stock_api_url": new_stock_url,
            "stock_api_key": new_stock_key,
            "companies": [
                {"id": "comp-1", "name": (payload.company1_name.strip() or "Empresa 1")[:30], "api_url": payload.api_url.strip()[:400], "api_key": payload.api_key.strip()[:250]},
                {"id": "comp-2", "name": (payload.company2_name.strip() or "Empresa 2")[:30], "api_url": "", "api_key": ""},
            ],
        }
    _save_json(PNL_API_FILE, pnl_api_config)
    global stock_working_base, stock_primary_base, stock_failover_active
    stock_working_base = ""
    stock_primary_base = ""
    stock_failover_active = False
    await _refresh_company_stock_once(force_broadcast=True)

    if any(c.get("api_url") for c in pnl_api_config["companies"]):
        await _refresh_external_pnl_once(force_broadcast=True)
    else:
        pnl_company_cache.clear()
        pnl_company_errors.clear()
        _save_pnl_cache()
        for pc in list(pcs.values()):
            pc_dict = pc.to_public_dict(include_frame=False)
            await broadcast_to_tvs({"type": "pc_status", "pc": pc_dict})
            await broadcast_to_masters({"type": "pc_status", "pc": pc_dict})
        await _refresh_company_stock_once(force_broadcast=True)

    matched_total = sum(len(v) for v in pnl_company_cache.values())
    return JSONResponse(
        {
            "ok": True,
            "config": pnl_api_config,
            "last_sync": pnl_last_sync,
            "last_error": pnl_last_error,
            "matched_count": matched_total,
        }
    )


@app.post("/api/pnl/push")
async def api_push_pnl(request: Request) -> JSONResponse:
    """Permite que Agencia Textil u otra app local envie datos PnL en tiempo real (con o sin internet)."""
    client_host = request.client.host if request.client else ""
    is_local = client_host in ("127.0.0.1", "::1", "localhost", "testclient")
    if not is_local:
        api_key_hdr = (request.headers.get("X-API-Key") or "").strip()
        auth_hdr = (request.headers.get("Authorization") or "").strip()
        bearer = auth_hdr[7:].strip() if auth_hdr.lower().startswith("bearer ") else ""
        valid_keys = {str(c.get("api_key") or "").strip() for c in (pnl_api_config.get("companies") or []) if str(c.get("api_key") or "").strip()}
        if not ((api_key_hdr and api_key_hdr in valid_keys) or (bearer and bearer in valid_keys)):
            require_session(request, {"admin"})

    body = await request.json()
    if not isinstance(body, dict):
        raise HTTPException(status_code=400, detail="Payload JSON invalido.")

    raw_data = body.get("data") if isinstance(body.get("data"), (dict, list)) else body
    cid = str(body.get("company_id") or body.get("empresa") or "").strip()
    cname = str(body.get("company_name") or body.get("nombre") or "").strip()
    target_pc = str(body.get("pc_id") or "*").strip().lower() or "*"

    comps = pnl_api_config.get("companies") or []
    matched_comp = next((c for c in comps if c["id"].lower() == cid.lower() or (cname and c["name"].lower() == cname.lower())), None)
    if matched_comp:
        cid = matched_comp["id"]
        cname = matched_comp["name"]
    elif not cid:
        cid = comps[0]["id"] if comps else "agencia"
        cname = comps[0]["name"] if comps else "Agencia Textil"
    elif not cname:
        cname = cid

    parsed = _parse_single_company_payload(raw_data, cname)
    if not parsed:
        raise HTTPException(status_code=400, detail="No se encontraron metricas PnL validas.")

    bucket = pnl_company_cache.setdefault(cid, {})
    if "__single__" in parsed:
        single_val = parsed["__single__"]
        if target_pc != "*":
            k = f"pc:{target_pc}"
            bucket[k] = _apply_realtime_history(cid, k, single_val)
        elif pc_host_match := next((p for p in pcs.values() if (p.ip or "").strip() == client_host), None):
            k = f"pc:{pc_host_match.pc_id.lower()}"
            bucket[k] = _apply_realtime_history(cid, k, single_val)
        else:
            return JSONResponse({"ok": False, "detail": "Indica pc_id para aislar datos por trabajador."}, status_code=400)
    else:
        for wk, wval in parsed.items():
            bucket[wk] = _apply_realtime_history(cid, wk, wval)
    pnl_company_errors.pop(cid, None)
    _save_pnl_cache()

    for pc in list(pcs.values()):
        pc_dict = pc.to_public_dict(include_frame=False)
        pnl_last_fingerprints[pc.pc_id] = json.dumps(pc_dict.get("pnl"), sort_keys=True, separators=(",", ":"))
        await broadcast_to_tvs({"type": "pc_status", "pc": pc_dict})
        await broadcast_to_masters({"type": "pc_status", "pc": pc_dict})

    return JSONResponse({"ok": True, "company_id": cid, "updated_keys": list(parsed.keys())})


@app.post("/api/pcs/{pc_id}/accept")
async def api_accept_pc(pc_id: str, request: Request) -> JSONResponse:
    require_session(request, {"admin"})
    if pc_id not in pcs:
        raise HTTPException(status_code=404, detail="Equipo no encontrado.")
    raw_token = secrets.token_urlsafe(32)
    pcs[pc_id].status = "accepted"
    pcs[pc_id].device_token_hash = _hash_secret(raw_token)
    _persist_pcs_meta()
    pc_dict = pcs[pc_id].to_public_dict(include_frame=True)
    await broadcast_to_tvs({"type": "pc_status", "pc": pc_dict})
    await broadcast_to_masters({"type": "pc_status", "pc": pc_dict})
    await _notify_agent_status(pc_id, new_token=raw_token)
    return JSONResponse({"ok": True, "pc": pc_dict, "device_token": raw_token})


@app.post("/api/devices/register-mobile")
async def api_register_mobile_device(payload: MobileRegisterRequest, request: Request) -> JSONResponse:
    session = require_session(request)
    client_ip = request.client.host if request.client else ""
    pid = payload.pc_id.strip().lower()
    if not pid:
        raise HTTPException(status_code=400, detail="Identificador de dispositivo obligatorio.")
    existing = pcs.get(pid)
    is_admin = session["role"] == "admin"
    is_admitted_user = is_admin or auth_manager.is_user_admitted(str(session.get("username") or ""))
    raw_token: str | None = None
    if not existing:
        status = "accepted" if is_admitted_user else "pending"
        tok_hash = ""
        if status == "accepted":
            raw_token = secrets.token_urlsafe(32)
            tok_hash = _hash_secret(raw_token)
        u_saved = user_pnl_apis.get(str(session.get("username") or "").strip().lower())
        init_apis = list(u_saved.get("apis") or []) if isinstance(u_saved, dict) else []
        init_en = bool(u_saved.get("pnl_enabled", True)) if isinstance(u_saved, dict) else True
        pcs[pid] = PCState(
            pc_id=pid,
            name=payload.name.strip() or pid,
            hostname=payload.name.strip() or pid,
            ip=client_ip,
            status=status,
            device_type="mobile",
            device_token_hash=tok_hash,
            worker_user=str(session.get("username") or "").strip(),
            pnl_apis=init_apis,
            pnl_enabled=init_en,
            resolution=payload.resolution,
            online=False,
        )
    else:
        existing.device_type = "mobile"
        if client_ip:
            existing.ip = client_ip
        if not existing.worker_user:
            existing.worker_user = str(session.get("username") or "").strip()
        if payload.name.strip():
            existing.name = payload.name.strip()
        if is_admitted_user:
            existing.status = "accepted"
        if existing.status == "accepted":
            raw_token = secrets.token_urlsafe(32)
            existing.device_token_hash = _hash_secret(raw_token)
    _persist_pcs_meta()
    pc_dict = pcs[pid].to_public_dict(include_frame=False)
    await broadcast_to_masters({"type": "pc_status", "pc": pc_dict})
    return JSONResponse({"ok": True, "status": pcs[pid].status, "pc": pc_dict, "device_token": raw_token})


@app.post("/api/pcs/{pc_id}/reject")
async def api_reject_pc(pc_id: str, request: Request) -> JSONResponse:
    require_session(request, {"admin"})
    if pc_id not in pcs:
        raise HTTPException(status_code=404, detail="Equipo no encontrado.")
    st = pcs.pop(pc_id)
    if st.websocket:
        try:
            await st.websocket.close(code=4403)
        except Exception:
            pass
    _persist_pcs_meta()
    await broadcast_to_tvs({"type": "pc_removed", "pc_id": pc_id, "tv_config": tv_config})
    await broadcast_to_masters({"type": "pc_removed", "pc_id": pc_id, "tv_config": tv_config})
    return JSONResponse({"ok": True})


@app.delete("/api/pcs/{pc_id}")
async def api_delete_pc(pc_id: str, request: Request) -> JSONResponse:
    require_session(request, {"admin"})
    if pc_id not in pcs:
        raise HTTPException(status_code=404, detail="Equipo no encontrado.")
    st = pcs.pop(pc_id)
    if st.websocket:
        try:
            await st.websocket.close()
        except Exception:
            pass
    if tv_config.get("focused_pc_id") == pc_id:
        await _apply_tv_config("grid", None)
    if tv_config.get("audio_pc_id") == pc_id:
        tv_config["audio_pc_id"] = None
        await _sync_agent_audio_state()
    if isinstance(tv_config.get("tv_overrides"), dict):
        for tid_ov in list(tv_config["tv_overrides"].keys()):
            ov = tv_config["tv_overrides"].get(tid_ov)
            if isinstance(ov, dict) and ov.get("focused_pc_id") == pc_id:
                tv_config["tv_overrides"].pop(tid_ov, None)
                tsk = tv_focus_tasks.pop(tid_ov, None)
                if tsk and not tsk.done():
                    tsk.cancel()
    if pc_id in tv_config.get("hidden_pcs", []):
        tv_config["hidden_pcs"] = [x for x in tv_config["hidden_pcs"] if x != pc_id]
    _save_json(TV_CONFIG_FILE, tv_config)
    _persist_pcs_meta()

    await broadcast_to_tvs({"type": "pc_removed", "pc_id": pc_id, "tv_config": tv_config})
    await broadcast_to_masters({"type": "pc_removed", "pc_id": pc_id, "tv_config": tv_config})
    return JSONResponse({"ok": True})


@app.post("/api/webrtc/subscribe/{pc_id}")
async def api_webrtc_subscribe(
    pc_id: str,
    request: Request,
    thalix_session: str | None = Cookie(default=None),
    thalix_tv_token: str | None = Cookie(default=None),
) -> JSONResponse:
    sess = auth_manager.get_session(thalix_session)
    is_admin = bool(sess and sess.get("role") == "admin")
    tv_ok, _ = _is_tv_authorized(thalix_session, thalix_tv_token)
    if not is_admin and not tv_ok:
        raise HTTPException(status_code=401, detail="Sesión requerida.")
    try:
        body = await request.json()
    except Exception:
        raise HTTPException(status_code=400, detail="Oferta SDP inválida.")
    code, data = await asyncio.to_thread(
        _sfu_post_sync, f"/subscribe/{urllib.parse.quote(pc_id.strip().lower(), safe='')}", body, 4.0
    )
    if code >= 400:
        raise HTTPException(status_code=code, detail=str(data.get("detail") or "Stream WebRTC no disponible."))
    return JSONResponse(data)


@app.post("/api/webrtc/keyframe/{pc_id}")
async def api_webrtc_keyframe(
    pc_id: str,
    thalix_session: str | None = Cookie(default=None),
    thalix_tv_token: str | None = Cookie(default=None),
) -> JSONResponse:
    sess = auth_manager.get_session(thalix_session)
    is_admin = bool(sess and sess.get("role") == "admin")
    tv_ok, _ = _is_tv_authorized(thalix_session, thalix_tv_token)
    if not is_admin and not tv_ok:
        raise HTTPException(status_code=401, detail="Sesión requerida.")
    code, data = await asyncio.to_thread(
        _sfu_post_sync, f"/internal/keyframe/{urllib.parse.quote(pc_id.strip().lower(), safe='')}", {}, 1.0
    )
    if code >= 400:
        return JSONResponse({"ok": False}, status_code=code)
    return JSONResponse(data)


@app.get("/api/company-boards")
async def api_get_company_boards(
    request: Request,
    refresh: bool = False,
    thalix_session: str | None = Cookie(default=None),
    thalix_tv_token: str | None = Cookie(default=None),
) -> JSONResponse:
    sess = auth_manager.get_session(thalix_session)
    is_admin = bool(sess and sess.get("role") == "admin")
    tv_ok, _ = _is_tv_authorized(thalix_session, _extract_tv_token(request, thalix_tv_token))
    if not is_admin and not tv_ok:
        raise HTTPException(status_code=401, detail="Sesión requerida.")
    if refresh:
        await _refresh_company_stock_once(force_broadcast=False)
    return JSONResponse({"ok": True, "company_boards": _build_company_boards()})


@app.get("/api/stock/image")
async def api_stock_image(
    request: Request,
    src: str = "",
    thalix_session: str | None = Cookie(default=None),
    thalix_tv_token: str | None = Cookie(default=None),
) -> Any:
    from fastapi import Response as FastAPIResponse
    sess = auth_manager.get_session(thalix_session)
    is_admin = bool(sess and sess.get("role") == "admin")
    tv_ok, _ = _is_tv_authorized(thalix_session, _extract_tv_token(request, thalix_tv_token))
    if not is_admin and not tv_ok:
        raise HTTPException(status_code=401, detail="Sesión requerida.")
    clean = src.strip()
    if not clean.startswith(("http://", "https://")):
        raise HTTPException(status_code=400, detail="URL inválida.")
    parsed = urllib.parse.urlparse(clean)
    host = (parsed.hostname or "").lower()
    allowed_hosts = {"127.0.0.1", "localhost"} | {ip.lower() for ip in get_lan_ips()}
    if stock_working_base:
        wb_host = (urllib.parse.urlparse(stock_working_base).hostname or "").lower()
        if wb_host:
            allowed_hosts.add(wb_host)
    if host not in allowed_hosts and not host.startswith(("192.168.", "10.")):
        raise HTTPException(status_code=403, detail="Origen no permitido.")
    try:
        def _fetch_img() -> tuple[bytes, str]:
            req = urllib.request.Request(clean, headers={"User-Agent": "ThalixVision/5.3"})
            with urllib.request.urlopen(req, timeout=2.0) as r:
                ctype = r.headers.get("Content-Type") or "image/jpeg"
                return r.read(1_500_000), ctype
        raw_bytes, ctype = await asyncio.to_thread(_fetch_img)
        return FastAPIResponse(content=raw_bytes, media_type=ctype, headers={"Cache-Control": "public, max-age=120"})
    except Exception:
        raise HTTPException(status_code=404, detail="Imagen no disponible.")


# ====== API GESTIÓN DE USUARIOS Y ROLES ======
@app.get("/api/users")
async def api_list_users(request: Request) -> JSONResponse:
    require_session(request, {"admin"})
    return JSONResponse({"users": auth_manager.list_users()})


class AdmitUserRequest(BaseModel):
    role: str = "client"


@app.post("/api/users/{username}/admit")
async def api_admit_user(username: str, payload: AdmitUserRequest, request: Request) -> JSONResponse:
    require_session(request, {"admin"})
    ok, msg = auth_manager.admit_user(username, role=payload.role)
    if not ok:
        raise HTTPException(status_code=400, detail=msg)
    users = auth_manager.list_users()
    await broadcast_to_masters({"type": "users_updated", "users": users})
    return JSONResponse({"ok": True, "message": msg, "users": users})


@app.post("/api/users/{username}/reject")
async def api_reject_user(username: str, request: Request) -> JSONResponse:
    session = require_session(request, {"admin"})
    ok, msg = auth_manager.reject_user(username, current_username=session["username"])
    if not ok:
        raise HTTPException(status_code=400, detail=msg)
    users = auth_manager.list_users()
    await broadcast_to_masters({"type": "users_updated", "users": users})
    return JSONResponse({"ok": True, "message": msg, "users": users})


@app.patch("/api/users/{username}")
async def api_update_user(username: str, payload: UpdateUserRequest, request: Request) -> JSONResponse:
    session = require_session(request)
    is_admin = session["role"] == "admin"
    is_self = session["username"] == username.strip().lower()

    if not is_admin and not is_self:
        raise HTTPException(status_code=403, detail="Solo el administrador puede editar otros usuarios.")
    if not is_admin and payload.role is not None:
        raise HTTPException(status_code=403, detail="No puedes cambiar tu propio rol.")

    ok, msg = auth_manager.update_user(
        username,
        role=payload.role if is_admin else None,
        password=payload.password,
        display_name=payload.display_name,
    )
    if not ok:
        raise HTTPException(status_code=400, detail=msg)
    return JSONResponse({"ok": True, "message": msg})


@app.delete("/api/users/{username}")
async def api_delete_user(username: str, request: Request) -> JSONResponse:
    session = require_session(request, {"admin"})
    ok, msg = auth_manager.delete_user(username, session["username"])
    if not ok:
        raise HTTPException(status_code=400, detail=msg)
    return JSONResponse({"ok": True, "message": msg, "users": auth_manager.list_users()})


@app.post("/api/users/{username}/force-logout")
async def api_force_logout_user(username: str, request: Request) -> JSONResponse:
    require_session(request, {"admin"})
    removed = auth_manager.force_logout_user(username)
    return JSONResponse({"ok": True, "removed": removed, "users": auth_manager.list_users()})


# ====== WEBSOCKETS ======
@app.websocket("/ws/tv")
async def ws_tv(websocket: WebSocket) -> None:
    session_token = websocket.cookies.get(SESSION_COOKIE)
    tv_token_cookie = websocket.cookies.get(TV_TOKEN_COOKIE) or websocket.query_params.get("token")
    tv_rec = _verify_tv_token(tv_token_cookie)
    sess = auth_manager.get_session(session_token)

    if tv_rec:
        paired = True
        tv_id = str(tv_rec["tv_id"])
    elif sess and sess["role"] == "admin":
        paired = True
        tv_id = f"admin:{sess['username']}"
    elif sess and sess["role"] == "tv":
        paired = False
        tv_id = ""
    else:
        await websocket.accept()
        await websocket.close(code=4403)
        return

    await websocket.accept()
    if not paired:
        try:
            await websocket.send_text(
                json.dumps(
                    {
                        "type": "init",
                        "paired": False,
                        "tv_id": "",
                        "pcs": [],
                        "tv_config": tv_config,
                    }
                )
            )
            while True:
                raw_tv = await websocket.receive_text()
                if raw_tv == "ping":
                    await websocket.send_text(json.dumps({"type": "pong"}))
        except (WebSocketDisconnect, Exception):
            pass
        return

    viewer = ViewerConnection(websocket, tv_id=tv_id)
    tv_clients.add(viewer)
    await broadcast_tv_status_to_masters()
    sender_task = asyncio.create_task(viewer.sender_loop())
    try:
        accepted_pcs = [p for p in pcs.values() if p.status == "accepted"]
        init_payload = {
            "type": "init",
            "paired": True,
            "tv_id": tv_id,
            "pcs": [p.to_public_dict(include_frame=False) for p in accepted_pcs],
            "company_boards": _build_company_boards(),
            "tv_config": tv_config,
        }
        viewer.enqueue_control(json.dumps(init_payload))
        for p in accepted_pcs:
            if p.online and p.last_frame:
                viewer.enqueue_frame(
                    p.pc_id,
                    json.dumps(
                        {
                            "type": "frame",
                            "pc_id": p.pc_id,
                            "data": p.last_frame,
                            "format": p.last_frame_format,
                            "timestamp": p.last_seen,
                        }
                    ),
                )

        # Canal ESTRICTAMENTE DE SOLO LECTURA: ignoramos cualquier comando de control desde la TV
        while True:
            raw_tv = await websocket.receive_text()
            if raw_tv == "ping":
                viewer.enqueue_control(json.dumps({"type": "pong"}))
    except (WebSocketDisconnect, Exception):
        pass
    finally:
        viewer.closed = True
        sender_task.cancel()
        tv_clients.discard(viewer)
        await broadcast_tv_status_to_masters()


@app.websocket("/ws/master")
async def ws_master(websocket: WebSocket) -> None:
    token = websocket.cookies.get(SESSION_COOKIE)
    session = auth_manager.get_session(token)
    if not session:
        await websocket.accept()
        await websocket.close(code=4401)
        return
    if session["role"] != "admin":
        await websocket.accept()
        await websocket.close(code=4403)
        return

    await websocket.accept()
    viewer = ViewerConnection(websocket)
    master_clients.add(viewer)
    sender_task = asyncio.create_task(viewer.sender_loop())
    try:
        all_pcs_list = list(pcs.values())
        init_payload = {
            "type": "init",
            "pcs": [p.to_public_dict(include_frame=False) for p in all_pcs_list],
            "company_boards": _build_company_boards(),
            "tv_connected": len(tv_clients),
            "tv_config": tv_config,
            "tvs": _build_tvs_summary(),
        }
        viewer.enqueue_control(json.dumps(init_payload))
        for p in all_pcs_list:
            if p.online and p.last_frame:
                viewer.enqueue_frame(
                    p.pc_id,
                    json.dumps(
                        {
                            "type": "frame",
                            "pc_id": p.pc_id,
                            "data": p.last_frame,
                            "format": p.last_frame_format,
                            "timestamp": p.last_seen,
                        }
                    ),
                )

        while True:
            raw_tv = await websocket.receive_text()
            if raw_tv and raw_tv != "ping":
                try:
                    tv_msg = json.loads(raw_tv)
                    if tv_msg.get("type") == "set_tv_config":
                        await _apply_tv_config(
                            mode=tv_msg.get("mode"),
                            focused_pc_id=tv_msg.get("focused_pc_id"),
                            hidden_pcs=tv_msg.get("hidden_pcs"),
                            fit_mode=tv_msg.get("fit_mode"),
                            pinned=bool(tv_msg.get("pinned", False)),
                            target_tv_id=str(tv_msg.get("target_tv_id") or "all"),
                            only_online=tv_msg.get("only_online"),
                        )
                except Exception:
                    pass
    except (WebSocketDisconnect, Exception):
        pass
    finally:
        viewer.closed = True
        sender_task.cancel()
        master_clients.discard(viewer)


@app.websocket("/ws/agent")
async def ws_agent(websocket: WebSocket) -> None:
    await websocket.accept()
    pc_id: str | None = None
    client_ip = websocket.client.host if websocket.client else ""

    try:
        while True:
            raw_msg = await websocket.receive_text()
            data = json.loads(raw_msg)
            msg_type = data.get("type")

            if msg_type == "register":
                pc_id = str(data.get("pc_id") or data.get("hostname") or client_ip).lower()
                default_name = str(data.get("name") or pc_id)
                req_dev_type = "mobile" if data.get("device_type") == "mobile" else "pc"
                supplied_token = str(data.get("device_token") or "")
                existing = pcs.get(pc_id)
                req_worker_init = str(data.get("worker_user") or "").strip()
                status = existing.status if existing else "pending"
                if status == "pending" and req_worker_init and auth_manager.is_user_admitted(req_worker_init):
                    status = "accepted"
                    if existing:
                        existing.status = "accepted"
                if status == "rejected":
                    if bool(data.get("re_request")):
                        status = "pending"
                        if existing:
                            existing.status = "pending"
                            existing.device_token_hash = ""
                    else:
                        try:
                            await websocket.send_text(
                                json.dumps(
                                    {
                                        "type": "agent_status",
                                        "status": "rejected",
                                        "name": existing.name if existing and existing.name else default_name,
                                    }
                                )
                            )
                        except Exception:
                            pass
                        await websocket.close(code=4403)
                        return

                # Si este equipo ya tiene device_token_hash asignado, validar token para evitar suplantación
                if existing and existing.device_token_hash:
                    if not supplied_token or not hmac.compare_digest(existing.device_token_hash, _hash_secret(supplied_token)):
                        try:
                            await websocket.send_text(
                                json.dumps(
                                    {
                                        "type": "agent_status",
                                        "status": "token_required",
                                        "name": existing.name,
                                    }
                                )
                            )
                        except Exception:
                            pass
                        await websocket.close(code=4403)
                        return

                name = existing.name if existing and existing.name else default_name
                hostname = str(data.get("hostname") or pc_id)
                resolution = str(data.get("resolution") or "")
                req_worker = str(data.get("worker_user") or "").strip()
                worker_user = (existing.worker_user if existing and existing.worker_user else req_worker)
                ex_pnl_url = existing.pnl_url if existing else ""
                ex_pnl_urls = dict(existing.pnl_urls or {}) if existing else {}
                ex_pnl_apis = list(existing.pnl_apis or []) if existing else []
                ex_pnl_enabled = existing.pnl_enabled if existing else True
                if not ex_pnl_apis and worker_user:
                    u_saved = user_pnl_apis.get(worker_user.lower())
                    if isinstance(u_saved, dict) and u_saved.get("apis"):
                        ex_pnl_apis = list(u_saved.get("apis") or [])
                        ex_pnl_enabled = bool(u_saved.get("pnl_enabled", True))

                if existing and existing.websocket and existing.websocket is not websocket:
                    try:
                        await existing.websocket.close()
                    except Exception:
                        pass

                state = PCState(
                    pc_id=pc_id,
                    name=name,
                    hostname=hostname,
                    ip=client_ip,
                    status=status,
                    device_type=existing.device_type if existing else req_dev_type,
                    device_token_hash=existing.device_token_hash if existing else "",
                    worker_user=worker_user,
                    pnl_url=ex_pnl_url,
                    pnl_urls=ex_pnl_urls,
                    pnl_apis=ex_pnl_apis,
                    pnl_enabled=ex_pnl_enabled,
                    resolution=resolution,
                    online=True,
                    last_seen=time.time(),
                    last_frame=existing.last_frame if existing else "",
                    last_frame_format=existing.last_frame_format if existing else "jpeg",
                    websocket=websocket,
                )
                pcs[pc_id] = state
                _persist_pcs_meta()

                await _notify_agent_status(pc_id)
                if status == "accepted" and tv_config.get("audio_pc_id") == pc_id:
                    try:
                        await websocket.send_text(json.dumps({"type": "audio_control", "enabled": True}))
                    except Exception:
                        pass

                payload = {"type": "pc_status", "pc": state.to_public_dict(include_frame=True)}
                if status == "accepted":
                    await broadcast_to_tvs(payload)
                await broadcast_to_masters(payload)

            elif msg_type == "rename_self" and pc_id and pc_id in pcs:
                new_name = str(data.get("name") or "").strip()
                if new_name:
                    pcs[pc_id].name = new_name
                    _persist_pcs_meta()
                    payload = {
                        "type": "pc_status",
                        "pc": pcs[pc_id].to_public_dict(include_frame=False),
                    }
                    if pcs[pc_id].status == "accepted":
                        await broadcast_to_tvs(payload)
                    await broadcast_to_masters(payload)
                    await _notify_agent_status(pc_id)
                if status == "accepted" and tv_config.get("audio_pc_id") == pc_id:
                    try:
                        await websocket.send_text(json.dumps({"type": "audio_control", "enabled": True}))
                    except Exception:
                        pass

            elif msg_type == "webrtc_ready" and pc_id and pc_id in pcs:
                global _sfu_pub_cache
                is_ready = bool(data.get("ready", True))
                state = pcs[pc_id]
                state.last_seen = time.time()
                if not is_ready:
                    _sfu_pub_cache = (0.0, {})
                    state.webrtc_announced = False
                    state.last_sfu_session = 0
                else:
                    await asyncio.sleep(0.15)
                    sessions = _sfu_publishers_sync(force=True)
                    sess_id = int(sessions.get(pc_id.lower(), 0))
                    state.last_sfu_session = sess_id
                    state.webrtc_announced = sess_id > 0
                pub_dict = state.to_public_dict(include_frame=False)
                payload = {"type": "pc_status", "pc": pub_dict}
                if state.status == "accepted":
                    await broadcast_to_tvs(payload)
                await broadcast_to_masters(payload)

            elif msg_type == "frame" and pc_id and pc_id in pcs:
                frame_b64 = data.get("data", "")
                if not frame_b64:
                    continue
                raw_fmt = str(data.get("format") or "jpeg").lower()
                fmt = raw_fmt if raw_fmt in {"webp", "png", "jpeg"} else "jpeg"
                state = pcs[pc_id]
                state.last_frame = frame_b64
                state.last_frame_format = fmt
                state.last_seen = time.time()
                state.online = True

                payload = {
                    "type": "frame",
                    "pc_id": pc_id,
                    "data": frame_b64,
                    "format": fmt,
                    "timestamp": state.last_seen,
                }
                if state.status == "accepted":
                    await broadcast_to_tvs(payload)
                await broadcast_to_masters(payload)

            elif msg_type == "audio" and pc_id and pc_id in pcs:
                aud_b64 = data.get("data", "")
                state = pcs[pc_id]
                if aud_b64 and state.status == "accepted" and tv_config.get("audio_pc_id") == pc_id:
                    raw_aud = json.dumps(
                        {
                            "type": "audio",
                            "pc_id": pc_id,
                            "sample_rate": int(data.get("sample_rate") or 16000),
                            "channels": int(data.get("channels") or 1),
                            "data": aud_b64,
                        }
                    )
                    for viewer in list(tv_clients):
                        if not viewer.closed:
                            viewer.enqueue_audio(raw_aud)

            elif msg_type == "heartbeat" and pc_id and pc_id in pcs:
                st_hb = pcs[pc_id]
                st_hb.last_seen = time.time()
                st_hb.online = True
                if st_hb.status == "accepted":
                    sfu_sessions = _sfu_publishers_sync()
                    cur_sess = int(sfu_sessions.get(pc_id.lower(), 0))
                    if cur_sess != st_hb.last_sfu_session:
                        st_hb.last_sfu_session = cur_sess
                        st_hb.webrtc_announced = cur_sess > 0
                        hb_payload = {"type": "pc_status", "pc": st_hb.to_public_dict(include_frame=False)}
                        await broadcast_to_tvs(hb_payload)
                        await broadcast_to_masters(hb_payload)
    except (WebSocketDisconnect, Exception):
        pass
    finally:
        if pc_id and pc_id in pcs and pcs[pc_id].websocket is websocket:
            if getattr(pcs[pc_id], "is_guest", False):
                pcs.pop(pc_id, None)
                rm_payload = {"type": "pc_removed", "pc_id": pc_id, "tv_config": tv_config}
                await broadcast_to_tvs(rm_payload)
                await broadcast_to_masters(rm_payload)
            else:
                pcs[pc_id].online = False
                pcs[pc_id].webrtc_announced = False
                pcs[pc_id].last_sfu_session = 0
                pcs[pc_id].websocket = None
                payload = {
                    "type": "pc_status",
                    "pc": pcs[pc_id].to_public_dict(include_frame=False),
                }
                await broadcast_to_tvs(payload)
                await broadcast_to_masters(payload)


if __name__ == "__main__":
    import argparse
    import os
    import uvicorn

    parser = argparse.ArgumentParser()
    parser.add_argument("--port", type=int, default=int(os.environ.get("THALIX_PORT", "8080")))
    args, _ = parser.parse_known_args()

    set_server_port(args.port)

    if sys.stdout is None:
        log_file = open(DATA_DIR / "server.log", "a", encoding="utf-8")
        sys.stdout = log_file  # type: ignore[assignment]
        sys.stderr = log_file  # type: ignore[assignment]

    uvicorn.run(app, host="0.0.0.0", port=args.port, reload=False, log_config=None)
