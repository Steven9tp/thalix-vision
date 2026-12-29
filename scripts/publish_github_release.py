"""
Publica un Release en GitHub (Steven9tp/thalix-vision) con los 3 instaladores de dist/.
Usa GITHUB_TOKEN o las credenciales guardadas en Git Credential Manager.
"""
import json
import os
import subprocess
import sys
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path

REPO = os.environ.get("THALIX_GITHUB_REPO", "Steven9tp/thalix-vision")
DIST_DIR = Path(__file__).resolve().parent.parent / "dist"
ASSETS = [
    ("Instalar_Thalix_Vision.exe", "application/octet-stream"),
    ("Thalix_Vision_TV.apk", "application/vnd.android.package-archive"),
    ("Thalix_Vision_Movil.apk", "application/vnd.android.package-archive"),
    ("Thalix_Vision_iPhone.ipa", "application/octet-stream"),
]


def get_token() -> str:
    tok = os.environ.get("GITHUB_TOKEN", "").strip()
    if tok:
        return tok
    try:
        proc = subprocess.run(
            ["git", "credential", "fill"],
            input="protocol=https\nhost=github.com\n\n",
            capture_output=True,
            text=True,
            timeout=10,
        )
        for line in proc.stdout.splitlines():
            if line.startswith("password="):
                return line.split("=", 1)[1].strip()
    except Exception:
        pass
    return ""


def gh_api(url: str, token: str, method: str = "GET", body: bytes | None = None, content_type: str = "application/json"):
    headers = {
        "Authorization": f"Bearer {token}",
        "Accept": "application/vnd.github+json",
        "User-Agent": "Thalix-Vision-Releaser/7.1",
    }
    if body is not None:
        headers["Content-Type"] = content_type
    req = urllib.request.Request(url, data=body, headers=headers, method=method)
    try:
        with urllib.request.urlopen(req, timeout=180) as r:
            raw = r.read().decode("utf-8", errors="ignore")
            return r.status, (json.loads(raw) if raw else {})
    except urllib.error.HTTPError as e:
        raw = e.read().decode("utf-8", errors="ignore")
        try:
            return e.code, json.loads(raw)
        except Exception:
            return e.code, {"raw": raw}


def main() -> int:
    ver = (sys.argv[1] if len(sys.argv) > 1 else "7.1.0").strip().lstrip("vV")
    tag = f"v{ver}"
    notes = sys.argv[2] if len(sys.argv) > 2 else f"Thalix Vision {tag} — Windows PC, Android TV y Android Celular."
    token = get_token()
    if not token:
        print("NO_GITHUB_TOKEN: No se obtuvo token de Git Credential Manager.")
        return 2

    # 1. Get or create release for tag
    code, rel = gh_api(f"https://api.github.com/repos/{REPO}/releases/tags/{tag}", token)
    if code != 200 or not rel.get("id"):
        payload = json.dumps({
            "tag_name": tag,
            "name": f"Thalix Vision {tag}",
            "body": notes,
            "draft": False,
            "prerelease": False,
        }).encode("utf-8")
        code, rel = gh_api(f"https://api.github.com/repos/{REPO}/releases", token, method="POST", body=payload)
        if code not in (200, 201):
            print(f"RELEASE_CREATE_FAILED ({code}): {rel}")
            return 1

    rel_id = rel["id"]
    upload_tmpl = str(rel.get("upload_url") or f"https://uploads.github.com/repos/{REPO}/releases/{rel_id}/assets{{?name,label}}")
    upload_base = upload_tmpl.split("{", 1)[0]

    # Delete existing assets with same name if re-uploading
    existing_assets = {a.get("name"): a.get("id") for a in (rel.get("assets") or [])}
    for fname, mime in ASSETS:
        fpath = DIST_DIR / fname
        if not fpath.exists():
            print(f"MISSING_ASSET: {fpath}")
            continue
        if fname in existing_assets:
            gh_api(f"https://api.github.com/repos/{REPO}/releases/assets/{existing_assets[fname]}", token, method="DELETE")
        data = fpath.read_bytes()
        u_url = f"{upload_base}?name={urllib.parse.quote(fname)}"
        ucode, ures = gh_api(u_url, token, method="POST", body=data, content_type=mime)
        if ucode not in (200, 201):
            print(f"UPLOAD_FAILED {fname} ({ucode}): {ures}")
            return 1
        print(f"UPLOADED {fname} ({len(data)} bytes) -> {ures.get('browser_download_url')}")

    print(f"RELEASE_OK: {rel.get('html_url')}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
