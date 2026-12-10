#!/usr/bin/env python3
"""Write local deployment configuration without evaluating shell/Compose expressions."""
import argparse
import getpass
import ipaddress
import json
import os
import re
import sys
from pathlib import Path
from urllib.parse import urlsplit
from discover import discover


def read_env(path):
    values = {}
    if not path.exists():
        return values
    for line in path.read_text().splitlines():
        line = line.strip()
        if not line or line.startswith("#"):
            continue
        key, sep, value = line.partition("=")
        if not sep or not re.fullmatch(r"[A-Z_][A-Z0-9_]*", key):
            raise ValueError("Unsupported .env syntax; use literal KEY=value entries")
        if value.startswith("'") and value.endswith("'"):
            value = value[1:-1].replace("\\'", "'")
        elif value.startswith('"'):
            value = json.loads(value)
        values[key] = value
    return values


def write_env(path, values):
    lines = []
    for key, value in values.items():
        if any(c in value for c in "\n\r\0"):
            raise ValueError("Configuration must use single-line values")
        lines.append(key + "='" + value.replace("'", "\\'") + "'")
    temporary = path.with_name(path.name + ".new")
    temporary.write_text("\n".join(lines) + "\n")
    temporary.chmod(0o600)
    temporary.replace(path)


def configure(args):
    directory = Path(args.directory).resolve()
    old = read_env(directory / ".env")
    candidates = discover() if not (args.cpamp_url and args.key_file) else []
    if len(candidates) > 1 and not old and not (args.cpamp_url and args.key_file):
        raise ValueError("Multiple CPAMP containers found; specify --cpamp-url and --key-file")
    detected = candidates[0] if len(candidates) == 1 else {}
    url = args.cpamp_url or old.get("CPAMP_BASE_URL") or detected.get("url") or "http://127.0.0.1:18317"
    parsed = urlsplit(url)
    if parsed.scheme not in ("http", "https") or not parsed.hostname or parsed.username or parsed.password or parsed.path not in ("", "/") or parsed.query or parsed.fragment:
        raise ValueError("CPAMP URL must be an HTTP(S) origin, such as http://127.0.0.1:18317")
    port = args.port or old.get("PORT", "18318")
    if not port.isdigit() or not 1 <= int(port) <= 65535:
        raise ValueError("Port must be between 1 and 65535")
    bind = args.bind or old.get("HOST", "0.0.0.0")
    ipaddress.ip_address(bind)
    key_file = args.key_file or old.get("CPAMP_ADMIN_KEY_FILE")
    if not key_file and len(detected.get("key_files", [])) == 1:
        key_file = detected["key_files"][0]
    if not key_file:
        secret = os.environ.get("CPAMP_ADMIN_KEY", "").strip()
        if not secret:
            try:
                with open("/dev/tty", "r+") as tty:
                    secret = getpass.getpass("CPAMP administrator key: ", stream=tty).strip()
            except OSError:
                raise ValueError("No CPAMP key detected. Specify --key-file, or set CPAMP_ADMIN_KEY") from None
        if not secret or "\n" in secret or "\r" in secret:
            raise ValueError("A non-empty single-line CPAMP administrator key is required")
        secrets = directory / "secrets"
        secrets.mkdir(mode=0o700, exist_ok=True)
        target = secrets / "cpamp-admin.key"
        fd = os.open(target, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
        with os.fdopen(fd, "w") as output:
            output.write(secret + "\n")
        target.chmod(0o600)
        key_file = str(target)
    path = Path(key_file).expanduser().resolve()
    if not path.is_file() or not os.access(path, os.R_OK):
        raise ValueError("CPAMP key file does not exist or is not readable")
    if path.stat().st_size == 0:
        raise ValueError("CPAMP key file is empty")
    values = {"CPAMP_BASE_URL": url.rstrip("/"), "CPAMP_ADMIN_KEY_FILE": str(path), "PORT": port,
              "HOST": bind, "CACHE_TTL_MS": old.get("CACHE_TTL_MS", "1500"),
              "CPAMP_TIMEOUT_MS": old.get("CPAMP_TIMEOUT_MS", "8000")}
    if "CPA_CHECK_IMAGE" in old:
        values["CPA_CHECK_IMAGE"] = old["CPA_CHECK_IMAGE"]
    write_env(directory / ".env", values)
    print(f"CPAMP: {values['CPAMP_BASE_URL']}; cpa-check port: {port}")


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--directory", required=True)
    parser.add_argument("--cpamp-url")
    parser.add_argument("--key-file")
    parser.add_argument("--port")
    parser.add_argument("--bind")
    try:
        configure(parser.parse_args())
    except (ValueError, OSError, json.JSONDecodeError) as error:
        # Only our validation messages are useful; don't print raw external errors or secrets.
        print(str(error) if isinstance(error, ValueError) and not isinstance(error, json.JSONDecodeError)
              else "Cannot read/write configuration; check file paths and permissions", file=sys.stderr)
        sys.exit(1)
