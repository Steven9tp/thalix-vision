"""
Módulo de autenticación, sesiones multi-dispositivo y control de roles para Thalix Vision v6.0.0.
Delega al microservicio Rust `thalix_auth` (SQLite WAL) cuando está activo en THALIX_AUTH_PORT,
y mantiene un respaldo local 100% compatible si el microservicio no está iniciado.
"""

import hashlib
import hmac
import json
import os
import secrets
import time
import urllib.error
import urllib.request
from pathlib import Path
from typing import Any

VALID_ROLES = {"admin", "client", "tv"}
SESSION_TTL_SECONDS = 30 * 24 * 3600  # 30 días
TV_SESSION_TTL_SECONDS = 30 * 24 * 3600


def normalize_role(role: str | None) -> str:
    return role if role in VALID_ROLES else "client"


def _hash_password(password: str, salt: str | None = None) -> str:
    if salt is None:
        salt = secrets.token_hex(16)
    dk = hashlib.pbkdf2_hmac("sha256", password.encode("utf-8"), salt.encode("utf-8"), 120_000)
    return f"{salt}${dk.hex()}"


def _verify_password(password: str, stored_hash: str) -> bool:
    try:
        salt, expected_hex = stored_hash.split("$", 1)
    except ValueError:
        return False
    dk = hashlib.pbkdf2_hmac("sha256", password.encode("utf-8"), salt.encode("utf-8"), 120_000)
    return hmac.compare_digest(dk.hex(), expected_hex)


class AuthManager:
    def __init__(self, users_file: Path) -> None:
        self.users_file = users_file
        self.users_file.parent.mkdir(parents=True, exist_ok=True)
        self.users: dict[str, dict[str, Any]] = {}
        self.sessions: dict[str, dict[str, Any]] = {}
        self._verify_cache: dict[str, tuple[float, dict[str, Any]]] = {}
        self._load_or_init()

    def _auth_base_url(self) -> str:
        port = int(os.environ.get("THALIX_AUTH_PORT", "0") or 0)
        if port <= 0:
            return ""
        return f"http://127.0.0.1:{port}"

    def _auth_secret(self) -> str:
        return os.environ.get("THALIX_AUTH_SECRET", "thalix-dev-internal") or "thalix-dev-internal"

    def _rust_call(
        self, method: str, path: str, payload: dict[str, Any] | None = None, timeout: float = 2.5
    ) -> tuple[int, dict[str, Any]] | None:
        base = self._auth_base_url()
        if not base:
            return None
        url = f"{base}{path}"
        data = json.dumps(payload).encode("utf-8") if payload is not None else None
        headers = {
            "X-Thalix-Internal": self._auth_secret(),
            "Accept": "application/json",
        }
        if data is not None:
            headers["Content-Type"] = "application/json"
        req = urllib.request.Request(url, data=data, headers=headers, method=method)
        try:
            with urllib.request.urlopen(req, timeout=timeout) as resp:
                raw = resp.read().decode("utf-8", errors="ignore")
                return int(resp.status), (json.loads(raw) if raw else {})
        except urllib.error.HTTPError as he:
            try:
                raw = he.read().decode("utf-8", errors="ignore")
                return int(he.code), (json.loads(raw) if raw else {})
            except Exception:
                return int(he.code), {"ok": False}
        except Exception:
            return None

    def _load_or_init(self) -> None:
        if self.users_file.exists():
            try:
                data = json.loads(self.users_file.read_text(encoding="utf-8"))
                if isinstance(data, dict) and data:
                    changed = False
                    for uname, user in data.items():
                        if isinstance(user, dict):
                            norm = normalize_role(user.get("role"))
                            if user.get("role") != norm:
                                user["role"] = norm
                                changed = True
                            if "status" not in user:
                                user["status"] = "admitted"
                                changed = True
                            if "username" not in user:
                                user["username"] = uname
                                changed = True
                    self.users = data
                    if changed:
                        self._save()
                    return
            except Exception:
                pass

        self.users = {
            "admin": {
                "username": "admin",
                "display_name": "Administrador Thalix",
                "role": "admin",
                "status": "admitted",
                "password_hash": _hash_password("thalix2026"),
                "is_default_password": True,
                "created_at": time.time(),
            },
        }
        self._save()

    def _save(self) -> None:
        tmp = self.users_file.with_suffix(".tmp")
        tmp.write_text(json.dumps(self.users, indent=2, ensure_ascii=False), encoding="utf-8")
        os.replace(tmp, self.users_file)

    def _purge_expired_sessions(self) -> None:
        now = time.time()
        expired = [tok for tok, s in self.sessions.items() if now > float(s.get("expires_at", 0))]
        for tok in expired:
            self.sessions.pop(tok, None)

    def register_self(self, username: str, password: str, display_name: str = "") -> tuple[bool, str, int]:
        uname = username.strip().lower()
        res = self._rust_call(
            "POST",
            "/internal/register",
            {"username": uname, "password": password, "display_name": display_name.strip() or uname},
        )
        if res is not None:
            code, body = res
            if code == 200 and body.get("ok"):
                return True, "Solicitud enviada. Espera a que la PC Madre admita tu cuenta.", 200
            return False, str(body.get("detail") or body.get("error") or "No se pudo registrar."), code

        if len(uname) < 3 or len(uname) > 40 or not all(c.isalnum() or c in "_-." for c in uname):
            return False, "El usuario debe tener entre 3 y 40 caracteres válidos.", 400
        if len(password) < 4:
            return False, "La contraseña debe tener al menos 4 caracteres.", 400
        if uname in self.users:
            return False, "Ese nombre de usuario ya está registrado.", 409

        self.users[uname] = {
            "username": uname,
            "display_name": display_name.strip() or uname,
            "role": "client",
            "status": "pending",
            "password_hash": _hash_password(password),
            "is_default_password": False,
            "created_at": time.time(),
        }
        self._save()
        return True, "Solicitud enviada. Espera a que la PC Madre admita tu cuenta.", 200

    def authenticate_strict(
        self,
        username: str,
        password: str,
        device_id: str = "",
        client_ip: str = "",
        device_type: str = "web",
    ) -> tuple[dict[str, Any] | None, str | None, int]:
        uname = username.strip().lower()
        clean_dev = device_id.strip().lower() or f"dev-{secrets.token_hex(6)}"
        res = self._rust_call(
            "POST",
            "/internal/login",
            {
                "username": uname,
                "password": password,
                "device_id": clean_dev,
                "device_type": device_type or "web",
            },
        )
        if res is not None:
            code, body = res
            if code == 200 and body.get("ok"):
                u = body.get("user") or {}
                session = {
                    "token": str(body.get("token") or ""),
                    "username": str(u.get("username") or uname),
                    "display_name": str(u.get("display_name") or uname),
                    "role": normalize_role(u.get("role")),
                    "status": str(u.get("status") or "admitted"),
                    "is_default_password": False,
                    "device_id": str(body.get("device_id") or clean_dev),
                    "device_type": str(body.get("device_type") or device_type or "web"),
                    "client_ip": client_ip.strip(),
                    "expires_at": time.time() + SESSION_TTL_SECONDS,
                }
                self._verify_cache[session["token"]] = (time.time() + 2.0, session)
                return session, None, 200
            return None, str(body.get("detail") or "Usuario o contraseña incorrectos."), code

        self._purge_expired_sessions()
        user = self.users.get(uname)
        if not user or not _verify_password(password, user["password_hash"]):
            return None, "Usuario o contraseña incorrectos.", 401
        if str(user.get("status") or "admitted") != "admitted":
            return None, "Tu cuenta está pendiente de admisión en la PC Madre.", 403

        # Reemplaza solo la sesión anterior del MISMO (username, device_id)
        for tok in list(self.sessions.keys()):
            s = self.sessions.get(tok)
            if s and s.get("username") == uname and s.get("device_id") == clean_dev:
                self.sessions.pop(tok, None)

        token = secrets.token_urlsafe(32)
        role_val = normalize_role(user.get("role"))
        session = {
            "token": token,
            "username": user["username"],
            "display_name": user.get("display_name", user["username"]),
            "role": role_val,
            "status": "admitted",
            "is_default_password": bool(user.get("is_default_password", False)),
            "device_id": clean_dev,
            "device_type": device_type or "web",
            "client_ip": client_ip.strip(),
            "expires_at": time.time() + SESSION_TTL_SECONDS,
        }
        self.sessions[token] = session
        return session, None, 200

    def authenticate(
        self,
        username: str,
        password: str,
        device_id: str = "",
        client_ip: str = "",
        device_type: str = "web",
    ) -> dict[str, Any] | None:
        session, _, _ = self.authenticate_strict(
            username, password, device_id=device_id, client_ip=client_ip, device_type=device_type
        )
        return session

    def get_session(self, token: str | None) -> dict[str, Any] | None:
        if not token:
            return None
        now = time.time()
        if self._auth_base_url():
            cached = self._verify_cache.get(token)
            if cached and cached[0] > now:
                return cached[1]
            res = self._rust_call("POST", "/internal/verify", {"token": token})
            if res is not None:
                code, body = res
                if code == 200 and body.get("ok"):
                    u = body.get("user") or {}
                    session = {
                        "token": token,
                        "username": str(u.get("username") or ""),
                        "display_name": str(u.get("display_name") or ""),
                        "role": normalize_role(u.get("role")),
                        "status": str(u.get("status") or "admitted"),
                        "is_default_password": False,
                        "device_id": str(body.get("device_id") or ""),
                        "device_type": str(body.get("device_type") or "web"),
                        "expires_at": now + SESSION_TTL_SECONDS,
                    }
                    self._verify_cache[token] = (now + 2.0, session)
                    return session
                self._verify_cache.pop(token, None)
                return None

        session = self.sessions.get(token)
        if not session:
            return None
        if now > session["expires_at"]:
            self.sessions.pop(token, None)
            return None
        user = self.users.get(session["username"])
        if not user or str(user.get("status") or "admitted") != "admitted":
            self.sessions.pop(token, None)
            return None
        role_val = normalize_role(user.get("role"))
        session["role"] = role_val
        session["display_name"] = user.get("display_name", user["username"])
        session["is_default_password"] = bool(user.get("is_default_password", False))
        session["expires_at"] = now + SESSION_TTL_SECONDS
        return session

    def logout(self, token: str | None) -> None:
        if not token:
            return
        self._verify_cache.pop(token, None)
        res = self._rust_call("POST", "/internal/logout", {"token": token})
        if res is None:
            self.sessions.pop(token, None)

    def force_logout_user(self, username: str) -> int:
        uname = username.strip().lower()
        for tok in list(self._verify_cache.keys()):
            if self._verify_cache[tok][1].get("username") == uname:
                self._verify_cache.pop(tok, None)
        res = self._rust_call("POST", "/internal/force-logout", {"username": uname})
        if res is not None:
            return 1
        tokens = [tok for tok, s in self.sessions.items() if s.get("username") == uname]
        for tok in tokens:
            self.sessions.pop(tok, None)
        return len(tokens)

    def is_user_admitted(self, username: str) -> bool:
        uname = username.strip().lower()
        if not uname:
            return False
        res = self._rust_call("GET", f"/internal/is-admitted/{uname}")
        if res is not None:
            code, body = res
            return code == 200 and bool(body.get("admitted"))
        u = self.users.get(uname)
        return bool(u and str(u.get("status") or "admitted") == "admitted")

    def list_users(self) -> list[dict[str, Any]]:
        res = self._rust_call("GET", "/internal/users")
        if res is not None:
            code, body = res
            if code == 200 and isinstance(body.get("users"), list):
                out = []
                for u in body["users"]:
                    cnt = int(u.get("active_sessions", 0) or 0)
                    out.append({
                        "username": u["username"],
                        "display_name": u.get("display_name", u["username"]),
                        "role": normalize_role(u.get("role")),
                        "status": str(u.get("status") or "admitted"),
                        "created_at": u.get("created_at", 0),
                        "active_session": cnt > 0,
                        "active_sessions": cnt,
                    })
                return out

        self._purge_expired_sessions()
        counts: dict[str, int] = {}
        for s in self.sessions.values():
            un = str(s.get("username") or "")
            if un:
                counts[un] = counts.get(un, 0) + 1
        return [
            {
                "username": u["username"],
                "display_name": u.get("display_name", u["username"]),
                "role": normalize_role(u.get("role")),
                "status": str(u.get("status") or "admitted"),
                "created_at": u.get("created_at", 0),
                "active_session": counts.get(u["username"], 0) > 0,
                "active_sessions": counts.get(u["username"], 0),
            }
            for u in self.users.values()
        ]

    def admit_user(self, username: str, role: str = "client") -> tuple[bool, str]:
        uname = username.strip().lower()
        norm_role = normalize_role(role)
        res = self._rust_call("POST", f"/internal/users/{uname}/admit", {"role": norm_role})
        if res is not None:
            code, body = res
            if code == 200 and body.get("ok"):
                return True, "Usuario admitido."
            return False, str(body.get("detail") or body.get("error") or "No se pudo admitir.")

        user = self.users.get(uname)
        if not user:
            return False, "Usuario no encontrado."
        user["status"] = "admitted"
        user["role"] = norm_role
        self._save()
        return True, "Usuario admitido."

    def reject_user(self, username: str, current_username: str = "") -> tuple[bool, str]:
        uname = username.strip().lower()
        if current_username and uname == current_username.strip().lower():
            return False, "No puedes eliminar tu propio usuario activo."
        for tok in list(self._verify_cache.keys()):
            if self._verify_cache[tok][1].get("username") == uname:
                self._verify_cache.pop(tok, None)
        res = self._rust_call("POST", f"/internal/users/{uname}/reject")
        if res is not None:
            code, body = res
            if code == 200 and body.get("ok"):
                return True, "Usuario eliminado."
            return False, str(body.get("detail") or body.get("error") or "No se pudo eliminar.")

        user = self.users.get(uname)
        if not user:
            return False, "Usuario no encontrado."
        if user.get("role") == "admin" and user.get("status", "admitted") == "admitted":
            admin_count = sum(
                1 for u in self.users.values()
                if u.get("role") == "admin" and u.get("status", "admitted") == "admitted"
            )
            if admin_count <= 1:
                return False, "No se puede eliminar el único Administrador."
        self.force_logout_user(uname)
        self.users.pop(uname, None)
        self._save()
        return True, "Usuario eliminado."

    def update_user(
        self,
        username: str,
        role: str | None = None,
        password: str | None = None,
        display_name: str | None = None,
    ) -> tuple[bool, str]:
        uname = username.strip().lower()
        for tok in list(self._verify_cache.keys()):
            if self._verify_cache[tok][1].get("username") == uname:
                self._verify_cache.pop(tok, None)
        if self._auth_base_url():
            if role is not None:
                res = self._rust_call("POST", f"/internal/users/{uname}/role", {"role": role})
                if res is not None:
                    code, body = res
                    if code != 200 or not body.get("ok"):
                        return False, str(body.get("detail") or body.get("error") or "Error al cambiar rol.")
            if password:
                res = self._rust_call("POST", f"/internal/users/{uname}/password", {"password": password})
                if res is not None:
                    code, body = res
                    if code != 200 or not body.get("ok"):
                        return False, str(body.get("detail") or body.get("error") or "Error al cambiar contraseña.")
            return True, "Usuario actualizado."

        user = self.users.get(uname)
        if not user:
            return False, "Usuario no encontrado."
        if role is not None:
            if role not in VALID_ROLES:
                return False, "Rol inválido."
            if user["role"] == "admin" and role != "admin":
                admin_count = sum(1 for u in self.users.values() if u["role"] == "admin")
                if admin_count <= 1:
                    return False, "Debe existir al menos un usuario Administrador."
            user["role"] = role
        if display_name is not None and display_name.strip():
            user["display_name"] = display_name.strip()
        if password:
            if len(password) < 4:
                return False, "La contraseña debe tener al menos 4 caracteres."
            user["password_hash"] = _hash_password(password)
            user["is_default_password"] = False
        self._save()
        return True, "Usuario actualizado."

    def delete_user(self, username: str, current_username: str) -> tuple[bool, str]:
        return self.reject_user(username, current_username=current_username)
