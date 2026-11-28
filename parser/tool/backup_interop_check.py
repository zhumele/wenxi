#!/usr/bin/env python3
"""Independent cross-check of the account backup envelope against the App's
backup format (wenxi/lib/data/backup.dart, lines 24-126).

This is deliberately NOT Dart: it re-implements the format spec from the app's
source using python-cryptography, so a pass means the exported bytes really are
the app's `asterlink-backup-v1/v2` format and not just self-consistent.

Usage:  python3 tool/backup_interop_check.py <export-plain.json> <export-enc.json> <password>
"""
import base64
import hashlib
import json
import sys

from cryptography.hazmat.primitives.ciphers.aead import AESGCM
from cryptography.hazmat.primitives.kdf.pbkdf2 import PBKDF2HMAC
from cryptography.hazmat.primitives import hashes


def dart_json_encode(obj) -> str:
    """Dart's jsonEncode: compact separators, no ASCII escaping."""
    return json.dumps(obj, separators=(",", ":"), ensure_ascii=False)


def check_plain(path: str) -> dict:
    envelope = json.load(open(path, encoding="utf-8"))
    assert envelope["format"] == "asterlink-backup-v2", envelope["format"]
    payload = envelope["data"]
    digest = hashlib.sha256(dart_json_encode(payload).encode("utf-8")).hexdigest()
    assert digest == envelope["sha256"], "v2 sha256 integrity mismatch"
    assert payload["package"] in ("com.asterlink.app", "com.wenxi.app")
    assert payload.get("schema", 1) == 1
    print(f"  v2 sha256 integrity OK ({digest[:16]}…)")
    return payload


def decrypt_v1(path: str, password: str) -> dict:
    envelope = json.load(open(path, encoding="utf-8"))
    assert envelope["format"] in ("asterlink-backup-v1", "wenxi-backup-v1")
    assert envelope["kdf"] == "PBKDF2WithHmacSHA1"
    salt = base64.b64decode(envelope["salt"])
    iv = base64.b64decode(envelope["iv"])
    data = base64.b64decode(envelope["data"])
    assert len(iv) == 12 and len(data) >= 16
    kdf = PBKDF2HMAC(
        algorithm=hashes.SHA1(),
        length=32,
        salt=salt,
        iterations=envelope.get("iterations", 210000),
    )
    key = kdf.derive(password.encode("utf-8"))
    # Envelope layout (app's CryptoBox.seal): packed = nonce(12) || ct || tag(16);
    # the envelope splits off the nonce into `iv`, so `data` is ct||tag only.
    plain = AESGCM(key).decrypt(iv, data, None)
    payload = json.loads(plain.decode("utf-8"))
    assert payload["package"] in ("com.asterlink.app", "com.wenxi.app")
    assert payload.get("schema", 1) == 1
    print(f"  v1 AES-GCM decrypt OK (salt {base64.b64encode(salt).decode()[:12]}…)")
    return payload


def main() -> int:
    plain_path, enc_path, password = sys.argv[1], sys.argv[2], sys.argv[3]
    print("== plain v2 ==")
    plain = check_plain(plain_path)
    print("== encrypted v1 ==")
    enc = decrypt_v1(enc_path, password)
    # createdAt is export-time; everything else must match.
    left = {k: v for k, v in plain.items() if k != "createdAt"}
    right = {k: v for k, v in enc.items() if k != "createdAt"}
    assert left == right, "plain and encrypted exports carry different payloads"
    print("  payloads identical between plain and encrypted exports (createdAt ignored)")
    print("== account payload shape (app's legacy restore contract) ==")
    for item in plain["cloudAccounts"]:
        assert item["id"].isascii() and all(
            c.isalnum() or c in "-_" for c in item["id"]
        ), f"id not [a-zA-Z0-9_-]: {item['id']}"
        assert isinstance(item["credential"]["fields"], dict)
        print(
            f"  {item['platform']:8s} id={item['id'][:16]}… "
            f"name={item['name']!r} fields={sorted(item['credential']['fields'])}"
        )
    for key, value in plain["activeCloudAccounts"].items():
        assert any(
            a["platform"] == key and a["id"] == value for a in plain["cloudAccounts"]
        ), f"activeCloudAccounts dangling: {key} -> {value}"
    print("  activeCloudAccounts all reference exported accounts")
    print("ALL INTEROP CHECKS PASSED")
    return 0


if __name__ == "__main__":
    sys.exit(main())
