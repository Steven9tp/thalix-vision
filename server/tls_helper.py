"""
Genera y mantiene un certificado TLS autofirmado local (con SAN de IPs LAN)
para habilitar HTTPS (:8443) y permitir getDisplayMedia / cámara en Modo Invitado.
"""
import datetime
import ipaddress
import json
from pathlib import Path


def ensure_local_tls_cert(cert_dir: Path, lan_ips: list[str]) -> tuple[Path, Path]:
    cert_dir.mkdir(parents=True, exist_ok=True)
    cert_path = cert_dir / "thalix_local.crt"
    key_path = cert_dir / "thalix_local.key"
    meta_path = cert_dir / "san_ips.json"

    clean_ips = sorted({ip.strip() for ip in lan_ips if ip and ip.strip()} | {"127.0.0.1"})
    if cert_path.exists() and key_path.exists() and meta_path.exists():
        try:
            saved = json.loads(meta_path.read_text(encoding="utf-8"))
            if saved == clean_ips:
                return cert_path, key_path
        except Exception:
            pass

    from cryptography import x509
    from cryptography.hazmat.primitives import hashes, serialization
    from cryptography.hazmat.primitives.asymmetric import rsa
    from cryptography.x509.oid import NameOID

    key = rsa.generate_private_key(public_exponent=65537, key_size=2048)
    subject = issuer = x509.Name([
        x509.NameAttribute(NameOID.COMMON_NAME, "Thalix Vision Local"),
        x509.NameAttribute(NameOID.ORGANIZATION_NAME, "Thalix Vision"),
    ])

    san_entries: list[x509.GeneralName] = [x509.DNSName("localhost")]
    for ip_str in clean_ips:
        try:
            san_entries.append(x509.IPAddress(ipaddress.ip_address(ip_str)))
        except ValueError:
            pass

    now = datetime.datetime.now(datetime.timezone.utc)
    cert = (
        x509.CertificateBuilder()
        .subject_name(subject)
        .issuer_name(issuer)
        .public_key(key.public_key())
        .serial_number(x509.random_serial_number())
        .not_valid_before(now - datetime.timedelta(days=1))
        .not_valid_after(now + datetime.timedelta(days=3650))
        .add_extension(x509.SubjectAlternativeName(san_entries), critical=False)
        .sign(key, hashes.SHA256())
    )

    key_path.write_bytes(
        key.private_bytes(
            encoding=serialization.Encoding.PEM,
            format=serialization.PrivateFormat.TraditionalOpenSSL,
            encryption_algorithm=serialization.NoEncryption(),
        )
    )
    cert_path.write_bytes(cert.public_bytes(serialization.Encoding.PEM))
    meta_path.write_text(json.dumps(clean_ips), encoding="utf-8")
    return cert_path, key_path
