use axum::{
    extract::{Path, State},
    http::{HeaderMap, StatusCode},
    response::IntoResponse,
    routing::{delete, get, post},
    Json, Router,
};
use hmac::Hmac;
use pbkdf2::pbkdf2;
use rand::RngCore;
use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use sha2::Sha256;
use std::{
    fs,
    net::SocketAddr,
    path::{Path as StdPath, PathBuf},
    sync::{Arc, Mutex},
    time::{SystemTime, UNIX_EPOCH},
};

const PBKDF2_ITERATIONS: u32 = 120_000;
const SESSION_TTL_SECS: i64 = 30 * 24 * 3600; // 30 days

#[derive(Clone)]
struct AppState {
    db: Arc<Mutex<Connection>>,
    internal_secret: String,
    data_dir: PathBuf,
}

#[derive(Serialize, Deserialize, Clone, Debug)]
struct UserRecord {
    username: String,
    role: String,
    status: String,
    display_name: String,
    created_at: i64,
    #[serde(default)]
    active_sessions: i64,
}

#[derive(Deserialize)]
struct RegisterReq {
    username: String,
    password: String,
    #[serde(default)]
    display_name: String,
}

#[derive(Deserialize)]
struct LoginReq {
    username: String,
    password: String,
    #[serde(default)]
    device_id: String,
    #[serde(default)]
    device_type: String,
}

#[derive(Deserialize)]
struct TokenReq {
    token: String,
}

#[derive(Deserialize)]
struct UsernameReq {
    username: String,
}

#[derive(Deserialize)]
struct RoleReq {
    role: String,
}

#[derive(Deserialize)]
struct AdmitReq {
    #[serde(default)]
    role: String,
}

#[derive(Deserialize)]
struct PasswordReq {
    password: String,
}

fn now_ts() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs() as i64
}

fn random_hex(bytes_len: usize) -> String {
    let mut buf = vec![0u8; bytes_len];
    rand::thread_rng().fill_bytes(&mut buf);
    hex::encode(buf)
}

fn hash_password(password: &str) -> String {
    let salt = random_hex(16);
    let mut dk = [0u8; 32];
    let _ = pbkdf2::<Hmac<Sha256>>(password.as_bytes(), salt.as_bytes(), PBKDF2_ITERATIONS, &mut dk);
    format!("{}${}", salt, hex::encode(dk))
}

fn verify_password(password: &str, stored: &str) -> bool {
    let Some((salt, expected_hex)) = stored.split_once('$') else {
        return false;
    };
    let mut dk = [0u8; 32];
    let _ = pbkdf2::<Hmac<Sha256>>(password.as_bytes(), salt.as_bytes(), PBKDF2_ITERATIONS, &mut dk);
    let computed = hex::encode(dk);
    constant_time_eq(computed.as_bytes(), expected_hex.as_bytes())
}

fn constant_time_eq(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    let mut diff = 0u8;
    for (&x, &y) in a.iter().zip(b.iter()) {
        diff |= x ^ y;
    }
    diff == 0
}

fn check_internal(headers: &HeaderMap, secret: &str) -> Result<(), (StatusCode, Json<serde_json::Value>)> {
    let provided = headers
        .get("x-thalix-internal")
        .and_then(|v| v.to_str().ok())
        .unwrap_or("");
    if !constant_time_eq(provided.as_bytes(), secret.as_bytes()) {
        return Err((
            StatusCode::UNAUTHORIZED,
            Json(serde_json::json!({"ok": false, "error": "unauthorized_internal"})),
        ));
    }
    Ok(())
}

fn normalize_username(raw: &str) -> String {
    raw.trim().to_lowercase()
}

fn valid_role(r: &str) -> Option<&'static str> {
    match r.trim().to_lowercase().as_str() {
        "admin" => Some("admin"),
        "client" | "cliente" => Some("client"),
        "tv" => Some("tv"),
        _ => None,
    }
}

fn init_db(data_dir: &StdPath) -> Result<Connection, rusqlite::Error> {
    let _ = fs::create_dir_all(data_dir);
    let db_path = data_dir.join("thalix_auth.db");
    let conn = Connection::open(&db_path)?;
    conn.execute_batch(
        "
        PRAGMA journal_mode = WAL;
        PRAGMA synchronous = NORMAL;
        PRAGMA busy_timeout = 5000;
        CREATE TABLE IF NOT EXISTS users (
            username TEXT PRIMARY KEY,
            password_hash TEXT NOT NULL,
            role TEXT NOT NULL DEFAULT 'client',
            status TEXT NOT NULL DEFAULT 'admitted',
            display_name TEXT NOT NULL DEFAULT '',
            created_at INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS sessions (
            token TEXT PRIMARY KEY,
            username TEXT NOT NULL,
            device_id TEXT NOT NULL,
            device_type TEXT NOT NULL DEFAULT 'web',
            created_at INTEGER NOT NULL,
            last_seen INTEGER NOT NULL,
            expires_at INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_sessions_user_dev ON sessions(username, device_id);
        ",
    )?;

    let count: i64 = conn.query_row("SELECT COUNT(*) FROM users", [], |r| r.get(0))?;
    if count == 0 {
        let legacy_path = data_dir.join("users.json");
        let mut migrated = 0usize;
        if legacy_path.exists() {
            if let Ok(raw) = fs::read_to_string(&legacy_path) {
                if let Ok(val) = serde_json::from_str::<serde_json::Value>(&raw) {
                    if let Some(obj) = val.as_object() {
                        let ts = now_ts();
                        for (uname, entry) in obj {
                            let u = normalize_username(uname);
                            if u.is_empty() {
                                continue;
                            }
                            let pw_hash = entry
                                .get("password_hash")
                                .and_then(|v| v.as_str())
                                .unwrap_or("");
                            if pw_hash.is_empty() {
                                continue;
                            }
                            let role = entry
                                .get("role")
                                .and_then(|v| v.as_str())
                                .and_then(valid_role)
                                .unwrap_or("client");
                            let status = entry
                                .get("status")
                                .and_then(|v| v.as_str())
                                .map(|s| if s == "pending" { "pending" } else { "admitted" })
                                .unwrap_or("admitted");
                            let display_name = entry
                                .get("display_name")
                                .and_then(|v| v.as_str())
                                .unwrap_or(uname);
                            let _ = conn.execute(
                                "INSERT OR IGNORE INTO users (username, password_hash, role, status, display_name, created_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
                                params![u, pw_hash, role, status, display_name, ts],
                            );
                            migrated += 1;
                        }
                    }
                }
            }
        }
        if migrated == 0 {
            let ts = now_ts();
            let admin_hash = hash_password("thalix2026");
            conn.execute(
                "INSERT OR IGNORE INTO users (username, password_hash, role, status, display_name, created_at) VALUES (?1, ?2, 'admin', 'admitted', 'Administrador', ?3)",
                params!["admin", admin_hash, ts],
            )?;
        }
    }
    Ok(conn)
}

fn write_rotating_backup(data_dir: &StdPath, conn: &Connection) {
    let backups_dir = data_dir.join("backups");
    if fs::create_dir_all(&backups_dir).is_err() {
        return;
    }
    let mut stmt = match conn.prepare(
        "SELECT username, password_hash, role, status, display_name, created_at FROM users ORDER BY username ASC",
    ) {
        Ok(s) => s,
        Err(_) => return,
    };
    let rows = stmt
        .query_map([], |r| {
            Ok((
                r.get::<_, String>(0)?,
                serde_json::json!({
                    "password_hash": r.get::<_, String>(1)?,
                    "role": r.get::<_, String>(2)?,
                    "status": r.get::<_, String>(3)?,
                    "display_name": r.get::<_, String>(4)?,
                    "created_at": r.get::<_, i64>(5)?,
                }),
            ))
        })
        .ok();
    let Some(rows) = rows else { return };
    let mut map = serde_json::Map::new();
    for item in rows.flatten() {
        map.insert(item.0, item.1);
    }
    let json_bytes = match serde_json::to_vec_pretty(&serde_json::Value::Object(map)) {
        Ok(b) => b,
        Err(_) => return,
    };
    let ts = now_ts();
    let tmp_path = backups_dir.join(format!("users_backup_{}.tmp", ts));
    let final_path = backups_dir.join(format!("users_backup_{}.json", ts));
    if fs::write(&tmp_path, &json_bytes).is_ok() {
        let _ = fs::rename(&tmp_path, &final_path);
    }
    // Keep only the last 10 rotating backups
    if let Ok(entries) = fs::read_dir(&backups_dir) {
        let mut files: Vec<PathBuf> = entries
            .flatten()
            .map(|e| e.path())
            .filter(|p| {
                p.file_name()
                    .and_then(|n| n.to_str())
                    .map(|n| n.starts_with("users_backup_") && n.ends_with(".json"))
                    .unwrap_or(false)
            })
            .collect();
        files.sort();
        if files.len() > 10 {
            for old in &files[..files.len() - 10] {
                let _ = fs::remove_file(old);
            }
        }
    }
}

async fn health() -> impl IntoResponse {
    Json(serde_json::json!({
        "ok": true,
        "service": "thalix_auth",
        "version": "6.0.0"
    }))
}

async fn register_user(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(req): Json<RegisterReq>,
) -> impl IntoResponse {
    if let Err(e) = check_internal(&headers, &state.internal_secret) {
        return e;
    }
    let username = normalize_username(&req.username);
    if username.len() < 3 || username.len() > 40 || !username.chars().all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-' || c == '.') {
        return (
            StatusCode::BAD_REQUEST,
            Json(serde_json::json!({"ok": false, "error": "invalid_username", "detail": "El usuario debe tener entre 3 y 40 caracteres (letras, números, _, -, .)."})),
        );
    }
    if req.password.len() < 4 {
        return (
            StatusCode::BAD_REQUEST,
            Json(serde_json::json!({"ok": false, "error": "invalid_password", "detail": "La contraseña debe tener al menos 4 caracteres."})),
        );
    }
    let display_name = if req.display_name.trim().is_empty() {
        username.clone()
    } else {
        req.display_name.trim().to_string()
    };

    let pw_hash = hash_password(&req.password);
    let ts = now_ts();
    let conn = state.db.lock().unwrap();
    let exists: Option<String> = conn
        .query_row(
            "SELECT username FROM users WHERE username = ?1",
            params![username],
            |r| r.get(0),
        )
        .optional()
        .unwrap_or(None);
    if exists.is_some() {
        return (
            StatusCode::CONFLICT,
            Json(serde_json::json!({"ok": false, "error": "user_exists", "detail": "Ese nombre de usuario ya está registrado."})),
        );
    }
    if let Err(e) = conn.execute(
        "INSERT INTO users (username, password_hash, role, status, display_name, created_at) VALUES (?1, ?2, 'client', 'pending', ?3, ?4)",
        params![username, pw_hash, display_name, ts],
    ) {
        return (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(serde_json::json!({"ok": false, "error": format!("db_error: {}", e)})),
        );
    }
    write_rotating_backup(&state.data_dir, &conn);
    (
        StatusCode::OK,
        Json(serde_json::json!({
            "ok": true,
            "username": username,
            "display_name": display_name,
            "status": "pending",
            "role": "client"
        })),
    )
}

async fn login_user(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(req): Json<LoginReq>,
) -> impl IntoResponse {
    if let Err(e) = check_internal(&headers, &state.internal_secret) {
        return e;
    }
    let username = normalize_username(&req.username);
    let device_id = if req.device_id.trim().is_empty() {
        format!("dev-{}", random_hex(8))
    } else {
        req.device_id.trim().to_string()
    };
    let device_type = if req.device_type.trim().is_empty() {
        "web".to_string()
    } else {
        req.device_type.trim().to_lowercase()
    };

    let conn = state.db.lock().unwrap();
    let row: Option<(String, String, String, String, i64)> = conn
        .query_row(
            "SELECT password_hash, role, status, display_name, created_at FROM users WHERE username = ?1",
            params![username],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?)),
        )
        .optional()
        .unwrap_or(None);

    let Some((pw_hash, role, status, display_name, created_at)) = row else {
        return (
            StatusCode::UNAUTHORIZED,
            Json(serde_json::json!({"ok": false, "error": "invalid_credentials", "detail": "Usuario o contraseña incorrectos."})),
        );
    };

    if !verify_password(&req.password, &pw_hash) {
        return (
            StatusCode::UNAUTHORIZED,
            Json(serde_json::json!({"ok": false, "error": "invalid_credentials", "detail": "Usuario o contraseña incorrectos."})),
        );
    }

    if status != "admitted" {
        return (
            StatusCode::FORBIDDEN,
            Json(serde_json::json!({
                "ok": false,
                "error": "pending_approval",
                "detail": "Tu cuenta está pendiente de admisión en la PC Madre."
            })),
        );
    }

    let ts = now_ts();
    let expires_at = ts + SESSION_TTL_SECS;
    let token = random_hex(32);

    // Replace only previous session for the SAME (username, device_id) so other devices stay active
    let _ = conn.execute(
        "DELETE FROM sessions WHERE username = ?1 AND device_id = ?2",
        params![username, device_id],
    );
    let _ = conn.execute(
        "DELETE FROM sessions WHERE expires_at < ?1",
        params![ts],
    );
    if let Err(e) = conn.execute(
        "INSERT INTO sessions (token, username, device_id, device_type, created_at, last_seen, expires_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
        params![token, username, device_id, device_type, ts, ts, expires_at],
    ) {
        return (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(serde_json::json!({"ok": false, "error": format!("db_error: {}", e)})),
        );
    }

    (
        StatusCode::OK,
        Json(serde_json::json!({
            "ok": true,
            "token": token,
            "device_id": device_id,
            "device_type": device_type,
            "user": {
                "username": username,
                "role": role,
                "status": status,
                "display_name": display_name,
                "created_at": created_at
            }
        })),
    )
}

async fn verify_token(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(req): Json<TokenReq>,
) -> impl IntoResponse {
    if let Err(e) = check_internal(&headers, &state.internal_secret) {
        return e;
    }
    let ts = now_ts();
    let conn = state.db.lock().unwrap();
    let row: Option<(String, String, String, i64, String, String, String, i64)> = conn
        .query_row(
            "SELECT s.username, s.device_id, s.device_type, s.expires_at, u.role, u.status, u.display_name, u.created_at
             FROM sessions s
             JOIN users u ON u.username = s.username
             WHERE s.token = ?1",
            params![req.token],
            |r| {
                Ok((
                    r.get(0)?,
                    r.get(1)?,
                    r.get(2)?,
                    r.get(3)?,
                    r.get(4)?,
                    r.get(5)?,
                    r.get(6)?,
                    r.get(7)?,
                ))
            },
        )
        .optional()
        .unwrap_or(None);

    let Some((username, device_id, device_type, expires_at, role, status, display_name, created_at)) = row else {
        return (
            StatusCode::UNAUTHORIZED,
            Json(serde_json::json!({"ok": false, "error": "invalid_session"})),
        );
    };

    if expires_at < ts || status != "admitted" {
        let _ = conn.execute("DELETE FROM sessions WHERE token = ?1", params![req.token]);
        return (
            StatusCode::UNAUTHORIZED,
            Json(serde_json::json!({"ok": false, "error": "session_expired"})),
        );
    }

    let _ = conn.execute(
        "UPDATE sessions SET last_seen = ?1 WHERE token = ?2",
        params![ts, req.token],
    );

    (
        StatusCode::OK,
        Json(serde_json::json!({
            "ok": true,
            "device_id": device_id,
            "device_type": device_type,
            "user": {
                "username": username,
                "role": role,
                "status": status,
                "display_name": display_name,
                "created_at": created_at
            }
        })),
    )
}

async fn logout_token(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(req): Json<TokenReq>,
) -> impl IntoResponse {
    if let Err(e) = check_internal(&headers, &state.internal_secret) {
        return e;
    }
    let conn = state.db.lock().unwrap();
    let _ = conn.execute("DELETE FROM sessions WHERE token = ?1", params![req.token]);
    (StatusCode::OK, Json(serde_json::json!({"ok": true})))
}

async fn force_logout(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(req): Json<UsernameReq>,
) -> impl IntoResponse {
    if let Err(e) = check_internal(&headers, &state.internal_secret) {
        return e;
    }
    let username = normalize_username(&req.username);
    let conn = state.db.lock().unwrap();
    let _ = conn.execute("DELETE FROM sessions WHERE username = ?1", params![username]);
    (StatusCode::OK, Json(serde_json::json!({"ok": true})))
}

async fn list_users(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> impl IntoResponse {
    if let Err(e) = check_internal(&headers, &state.internal_secret) {
        return e;
    }
    let ts = now_ts();
    let conn = state.db.lock().unwrap();
    let mut stmt = conn
        .prepare(
            "SELECT u.username, u.role, u.status, u.display_name, u.created_at,
                    (SELECT COUNT(*) FROM sessions s WHERE s.username = u.username AND s.expires_at >= ?1) AS active_sessions
             FROM users u
             ORDER BY CASE WHEN u.status = 'pending' THEN 0 ELSE 1 END, u.username ASC",
        )
        .unwrap();
    let list: Vec<UserRecord> = stmt
        .query_map(params![ts], |r| {
            Ok(UserRecord {
                username: r.get(0)?,
                role: r.get(1)?,
                status: r.get(2)?,
                display_name: r.get(3)?,
                created_at: r.get(4)?,
                active_sessions: r.get(5)?,
            })
        })
        .unwrap()
        .flatten()
        .collect();

    let pending: Vec<&UserRecord> = list.iter().filter(|u| u.status == "pending").collect();
    let admitted: Vec<&UserRecord> = list.iter().filter(|u| u.status == "admitted").collect();

    (
        StatusCode::OK,
        Json(serde_json::json!({
            "ok": true,
            "users": list,
            "pending": pending,
            "admitted": admitted
        })),
    )
}

async fn is_admitted(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(username): Path<String>,
) -> impl IntoResponse {
    if let Err(e) = check_internal(&headers, &state.internal_secret) {
        return e;
    }
    let u = normalize_username(&username);
    let conn = state.db.lock().unwrap();
    let row: Option<(String, String, String)> = conn
        .query_row(
            "SELECT role, status, display_name FROM users WHERE username = ?1",
            params![u],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
        )
        .optional()
        .unwrap_or(None);

    match row {
        Some((role, status, display_name)) => (
            StatusCode::OK,
            Json(serde_json::json!({
                "ok": true,
                "admitted": status == "admitted",
                "role": role,
                "status": status,
                "display_name": display_name
            })),
        ),
        None => (
            StatusCode::OK,
            Json(serde_json::json!({
                "ok": true,
                "admitted": false
            })),
        ),
    }
}

async fn admit_user(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(username): Path<String>,
    Json(req): Json<AdmitReq>,
) -> impl IntoResponse {
    if let Err(e) = check_internal(&headers, &state.internal_secret) {
        return e;
    }
    let u = normalize_username(&username);
    let role = if req.role.trim().is_empty() {
        "client"
    } else {
        match valid_role(&req.role) {
            Some(r) => r,
            None => {
                return (
                    StatusCode::BAD_REQUEST,
                    Json(serde_json::json!({"ok": false, "error": "invalid_role"})),
                );
            }
        }
    };
    let conn = state.db.lock().unwrap();
    let changed = conn
        .execute(
            "UPDATE users SET status = 'admitted', role = ?1 WHERE username = ?2",
            params![role, u],
        )
        .unwrap_or(0);
    if changed == 0 {
        return (
            StatusCode::NOT_FOUND,
            Json(serde_json::json!({"ok": false, "error": "user_not_found"})),
        );
    }
    write_rotating_backup(&state.data_dir, &conn);
    (
        StatusCode::OK,
        Json(serde_json::json!({"ok": true, "username": u, "role": role, "status": "admitted"})),
    )
}

async fn reject_user(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(username): Path<String>,
) -> impl IntoResponse {
    if let Err(e) = check_internal(&headers, &state.internal_secret) {
        return e;
    }
    let u = normalize_username(&username);
    let conn = state.db.lock().unwrap();
    let role: Option<String> = conn
        .query_row("SELECT role FROM users WHERE username = ?1", params![u], |r| r.get(0))
        .optional()
        .unwrap_or(None);
    if role.as_deref() == Some("admin") {
        let admin_count: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM users WHERE role = 'admin' AND status = 'admitted'",
                [],
                |r| r.get(0),
            )
            .unwrap_or(0);
        if admin_count <= 1 {
            return (
                StatusCode::BAD_REQUEST,
                Json(serde_json::json!({"ok": false, "error": "last_admin"})),
            );
        }
    }
    let _ = conn.execute("DELETE FROM sessions WHERE username = ?1", params![u]);
    let changed = conn
        .execute("DELETE FROM users WHERE username = ?1", params![u])
        .unwrap_or(0);
    if changed == 0 {
        return (
            StatusCode::NOT_FOUND,
            Json(serde_json::json!({"ok": false, "error": "user_not_found"})),
        );
    }
    write_rotating_backup(&state.data_dir, &conn);
    (StatusCode::OK, Json(serde_json::json!({"ok": true, "username": u})))
}

async fn update_role(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(username): Path<String>,
    Json(req): Json<RoleReq>,
) -> impl IntoResponse {
    if let Err(e) = check_internal(&headers, &state.internal_secret) {
        return e;
    }
    let u = normalize_username(&username);
    let Some(new_role) = valid_role(&req.role) else {
        return (
            StatusCode::BAD_REQUEST,
            Json(serde_json::json!({"ok": false, "error": "invalid_role"})),
        );
    };
    let conn = state.db.lock().unwrap();
    let current_role: Option<String> = conn
        .query_row("SELECT role FROM users WHERE username = ?1", params![u], |r| r.get(0))
        .optional()
        .unwrap_or(None);
    let Some(cur) = current_role else {
        return (
            StatusCode::NOT_FOUND,
            Json(serde_json::json!({"ok": false, "error": "user_not_found"})),
        );
    };
    if cur == "admin" && new_role != "admin" {
        let admin_count: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM users WHERE role = 'admin' AND status = 'admitted'",
                [],
                |r| r.get(0),
            )
            .unwrap_or(0);
        if admin_count <= 1 {
            return (
                StatusCode::BAD_REQUEST,
                Json(serde_json::json!({"ok": false, "error": "last_admin", "detail": "Debe quedar al menos un administrador."})),
            );
        }
    }
    let _ = conn.execute(
        "UPDATE users SET role = ?1 WHERE username = ?2",
        params![new_role, u],
    );
    write_rotating_backup(&state.data_dir, &conn);
    (
        StatusCode::OK,
        Json(serde_json::json!({"ok": true, "username": u, "role": new_role})),
    )
}

async fn update_password(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(username): Path<String>,
    Json(req): Json<PasswordReq>,
) -> impl IntoResponse {
    if let Err(e) = check_internal(&headers, &state.internal_secret) {
        return e;
    }
    if req.password.len() < 4 {
        return (
            StatusCode::BAD_REQUEST,
            Json(serde_json::json!({"ok": false, "error": "invalid_password"})),
        );
    }
    let u = normalize_username(&username);
    let pw_hash = hash_password(&req.password);
    let conn = state.db.lock().unwrap();
    let changed = conn
        .execute(
            "UPDATE users SET password_hash = ?1 WHERE username = ?2",
            params![pw_hash, u],
        )
        .unwrap_or(0);
    if changed == 0 {
        return (
            StatusCode::NOT_FOUND,
            Json(serde_json::json!({"ok": false, "error": "user_not_found"})),
        );
    }
    write_rotating_backup(&state.data_dir, &conn);
    (StatusCode::OK, Json(serde_json::json!({"ok": true, "username": u})))
}

fn build_router(state: AppState) -> Router {
    Router::new()
        .route("/health", get(health))
        .route("/internal/register", post(register_user))
        .route("/internal/login", post(login_user))
        .route("/internal/verify", post(verify_token))
        .route("/internal/logout", post(logout_token))
        .route("/internal/force-logout", post(force_logout))
        .route("/internal/users", get(list_users))
        .route("/internal/is-admitted/:username", get(is_admitted))
        .route("/internal/users/:username/admit", post(admit_user))
        .route("/internal/users/:username/reject", post(reject_user))
        .route("/internal/users/:username/role", post(update_role))
        .route("/internal/users/:username/password", post(update_password))
        .route("/internal/users/:username", delete(reject_user))
        .with_state(state)
}

#[tokio::main]
async fn main() {
    let port: u16 = std::env::var("THALIX_AUTH_PORT")
        .ok()
        .and_then(|v| v.parse().ok())
        .unwrap_or(8083);
    let data_dir = std::env::var("THALIX_DATA_DIR")
        .map(PathBuf::from)
        .unwrap_or_else(|_| PathBuf::from("data"));
    let internal_secret = std::env::var("THALIX_AUTH_SECRET")
        .ok()
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| "thalix-dev-internal".to_string());

    let conn = init_db(&data_dir).expect("Failed to initialize thalix_auth SQLite DB");
    let state = AppState {
        db: Arc::new(Mutex::new(conn)),
        internal_secret,
        data_dir,
    };

    let app = build_router(state);
    let addr = SocketAddr::from(([127, 0, 0, 1], port));
    println!("thalix_auth v6.0.0 listening on http://{}", addr);
    let listener = tokio::net::TcpListener::bind(addr)
        .await
        .expect("Failed to bind thalix_auth port");
    axum::serve(listener, app).await.expect("thalix_auth server error");
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_pbkdf2_roundtrip() {
        let h = hash_password("secret123");
        assert!(h.contains('$'));
        assert!(verify_password("secret123", &h));
        assert!(!verify_password("wrong", &h));
    }

    #[test]
    fn test_multidevice_sessions_and_pending_flow() {
        let tmp = std::env::temp_dir().join(format!("thalix_auth_test_{}", random_hex(6)));
        let conn = init_db(&tmp).unwrap();
        // Default admin seeded
        let role: String = conn
            .query_row("SELECT role FROM users WHERE username = 'admin'", [], |r| r.get(0))
            .unwrap();
        assert_eq!(role, "admin");

        // Self-register karen as pending
        let h = hash_password("karen123");
        conn.execute(
            "INSERT INTO users (username, password_hash, role, status, display_name, created_at) VALUES ('karen', ?1, 'client', 'pending', 'Karen', 1)",
            params![h],
        )
        .unwrap();
        let st: String = conn
            .query_row("SELECT status FROM users WHERE username = 'karen'", [], |r| r.get(0))
            .unwrap();
        assert_eq!(st, "pending");

        // Admit karen
        conn.execute("UPDATE users SET status = 'admitted' WHERE username = 'karen'", [])
            .unwrap();

        // Multi-device sessions (PC + Mobile)
        let ts = now_ts();
        conn.execute(
            "INSERT INTO sessions (token, username, device_id, device_type, created_at, last_seen, expires_at) VALUES ('tok_pc', 'karen', 'pc-1', 'pc', ?1, ?1, ?2)",
            params![ts, ts + 3600],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO sessions (token, username, device_id, device_type, created_at, last_seen, expires_at) VALUES ('tok_mob', 'karen', 'mob-1', 'mobile', ?1, ?1, ?2)",
            params![ts, ts + 3600],
        )
        .unwrap();

        // Logout mobile only -> PC remains valid
        conn.execute("DELETE FROM sessions WHERE token = 'tok_mob'", []).unwrap();
        let pc_count: i64 = conn
            .query_row("SELECT COUNT(*) FROM sessions WHERE token = 'tok_pc'", [], |r| r.get(0))
            .unwrap();
        assert_eq!(pc_count, 1);

        let _ = fs::remove_dir_all(&tmp);
    }
}
