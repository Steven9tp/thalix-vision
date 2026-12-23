"""
Módulo de autenticación, sesiones y control de roles para Thalix Vision.
Roles soportados:
  - admin: Administrador (control total, gestión de equipos, vista TV y usuarios).
  - client: Cliente (solo transmite su propia pantalla y gestiona su perfil).
  - tv: Televisor / Pantalla (solo proyección en TV, sin acceso a administración ni captura).
"""

import hashlib
import hmac
import json
import secrets
import time
from pathlib import Path
from typing import Any

VALID_ROLES = {"admin", "client", "tv"}
SESSION_TTL_SECONDS = 8 * 3600  # 8 horas
TV_SESSION_TTL_SECONDS = 30 * 24 * 3600  # 30 días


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
        self._load_or_init()

    def _load_or_init(self) -> None:
        if self.users_file.exists():
            try:
                data = json.loads(self.users_file.read_text(encoding="utf-8"))
                if isinstance(data, dict) and data:
                    changed = False
                    for user in data.values():
                        if isinstance(user, dict):
                            norm = normalize_role(user.get("role"))
                            if user.get("role") != norm:
                                user["role"] = norm
                                changed = True
                    self.users = data
                    if changed:
                        self._save()
                    return
            except Exception:
                pass

        # Usuarios iniciales por defecto
        self.users = {
            "admin": {
                "username": "admin",
                "display_name": "Administrador Thalix",
                "role": "admin",
                "password_hash": _hash_password("thalix2026"),
                "is_default_password": True,
                "created_at": time.time(),
            },
            "cliente": {
                "username": "cliente",
                "display_name": "PC Cliente",
                "role": "client",
                "password_hash": _hash_password("thalix2026"),
                "is_default_password": True,
                "created_at": time.time(),
            },
            "tv": {
                "username": "tv",
                "display_name": "TV Principal",
                "role": "tv",
                "password_hash": _hash_password("thalix2026"),
                "is_default_password": True,
                "created_at": time.time(),
            },
        }
        self._save()

    def _save(self) -> None:
        self.users_file.write_text(
            json.dumps(self.users, indent=2, ensure_ascii=False),
            encoding="utf-8",
        )

    def _purge_expired_sessions(self) -> None:
        now = time.time()
        expired = [tok for tok, s in self.sessions.items() if now > float(s.get("expires_at", 0))]
        for tok in expired:
            self.sessions.pop(tok, None)

    def authenticate_strict(
        self,
        username: str,
        password: str,
        device_id: str = "",
        client_ip: str = "",
    ) -> tuple[dict[str, Any] | None, str | None, int]:
        self._purge_expired_sessions()
        uname = username.strip().lower()
        user = self.users.get(uname)
        if not user or not _verify_password(password, user["password_hash"]):
            return None, "Usuario o contraseña incorrectos.", 401

        clean_dev = device_id.strip().lower()
        clean_ip = client_ip.strip()

        token = secrets.token_urlsafe(32)
        role_val = normalize_role(user.get("role"))
        ttl = TV_SESSION_TTL_SECONDS if role_val == "tv" else SESSION_TTL_SECONDS
        session = {
            "token": token,
            "username": user["username"],
            "display_name": user.get("display_name", user["username"]),
            "role": role_val,
            "is_default_password": bool(user.get("is_default_password", False)),
            "device_id": clean_dev,
            "client_ip": clean_ip,
            "expires_at": time.time() + ttl,
        }
        self.sessions[token] = session
        return session, None, 200

    def authenticate(
        self,
        username: str,
        password: str,
        device_id: str = "",
        client_ip: str = "",
    ) -> dict[str, Any] | None:
        session, _, _ = self.authenticate_strict(
            username, password, device_id=device_id, client_ip=client_ip
        )
        return session

    def force_logout_user(self, username: str) -> int:
        uname = username.strip().lower()
        tokens = [tok for tok, s in self.sessions.items() if s.get("username") == uname]
        for tok in tokens:
            self.sessions.pop(tok, None)
        return len(tokens)

    def get_session(self, token: str | None) -> dict[str, Any] | None:
        if not token:
            return None
        session = self.sessions.get(token)
        if not session:
            return None
        if time.time() > session["expires_at"]:
            self.sessions.pop(token, None)
            return None
        # Refresca datos del usuario por si cambió su rol o nombre
        user = self.users.get(session["username"])
        if not user:
            self.sessions.pop(token, None)
            return None
        role_val = normalize_role(user.get("role"))
        ttl = TV_SESSION_TTL_SECONDS if role_val == "tv" else SESSION_TTL_SECONDS
        session["role"] = role_val
        session["display_name"] = user.get("display_name", user["username"])
        session["is_default_password"] = bool(user.get("is_default_password", False))
        session["expires_at"] = time.time() + ttl
        return session

    def logout(self, token: str | None) -> None:
        if token:
            self.sessions.pop(token, None)

    def list_users(self) -> list[dict[str, Any]]:
        self._purge_expired_sessions()
        active_devices: dict[str, str] = {}
        for s in self.sessions.values():
            uname = str(s.get("username") or "")
            if uname and uname not in active_devices:
                active_devices[uname] = str(s.get("device_id") or s.get("client_ip") or "activo")
        return [
            {
                "username": u["username"],
                "display_name": u.get("display_name", u["username"]),
                "role": normalize_role(u.get("role")),
                "created_at": u.get("created_at", 0),
                "active_session": u["username"] in active_devices,
                "active_device": active_devices.get(u["username"], ""),
            }
            for u in self.users.values()
        ]

    def create_user(self, username: str, password: str, display_name: str, role: str) -> tuple[bool, str]:
        uname = username.strip().lower()
        if not uname or len(uname) < 3 or not uname.isalnum():
            return False, "El usuario debe tener al menos 3 caracteres alfanuméricos."
        if len(password) < 4:
            return False, "La contraseña debe tener al menos 4 caracteres."
        if role not in VALID_ROLES:
            return False, "Rol inválido."
        if uname in self.users:
            return False, "Ese nombre de usuario ya existe."

        self.users[uname] = {
            "username": uname,
            "display_name": display_name.strip() or uname,
            "role": role,
            "password_hash": _hash_password(password),
            "is_default_password": False,
            "created_at": time.time(),
        }
        self._save()
        return True, "Usuario creado correctamente."

    def update_user(
        self,
        username: str,
        role: str | None = None,
        password: str | None = None,
        display_name: str | None = None,
    ) -> tuple[bool, str]:
        uname = username.strip().lower()
        user = self.users.get(uname)
        if not user:
            return False, "Usuario no encontrado."

        if role is not None:
            if role not in VALID_ROLES:
                return False, "Rol inválido."
            # Evitar dejar el sistema sin administradores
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
        uname = username.strip().lower()
        if uname == current_username:
            return False, "No puedes eliminar tu propio usuario activo."
        user = self.users.get(uname)
        if not user:
            return False, "Usuario no encontrado."
        if user["role"] == "admin":
            admin_count = sum(1 for u in self.users.values() if u["role"] == "admin")
            if admin_count <= 1:
                return False, "No se puede eliminar el único Administrador."
        self.users.pop(uname, None)
        self._save()
        return True, "Usuario eliminado."
