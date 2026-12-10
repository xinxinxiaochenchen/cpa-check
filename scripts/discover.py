#!/usr/bin/env python3
"""Find CPAMP's published URL and existing key file; never print/read key contents."""
import json
import subprocess
from pathlib import Path


def discover():
    try:
        ids = subprocess.check_output(["docker", "ps", "-q"], stderr=subprocess.DEVNULL, timeout=15).decode().split()
        containers = json.loads(subprocess.check_output(
            ["docker", "inspect", *ids], stderr=subprocess.DEVNULL, timeout=15)) if ids else []
    except (OSError, ValueError, subprocess.SubprocessError):
        return []
    found = []
    for container in containers:
        identity = (container.get("Name", "") + " " + container.get("Config", {}).get("Image", "")).lower()
        if not any(name in identity for name in ("cpa-manager", "cpamp")) or any(name in identity for name in ("quota-viewer", "cpa-check")):
            continue
        keys = []
        for mount in container.get("Mounts", []):
            source = Path(mount.get("Source", "/nonexistent"))
            candidates = [source] if source.is_file() else [source / "admin.key", source / "data/admin.key"]
            keys.extend(str(p.resolve()) for p in candidates if p.is_file() and p.name == "admin.key")
        ports = container.get("NetworkSettings", {}).get("Ports", {}) or {}
        bindings = ports.get("18317/tcp") or next((v for k, v in ports.items() if k.endswith("/tcp") and v), [])
        binding = next((b for b in bindings if ":" not in b.get("HostIp", "")), bindings[0] if bindings else None)
        host = binding.get("HostIp", "127.0.0.1") if binding else "127.0.0.1"
        if host in ("", "0.0.0.0", "::"):
            host = "127.0.0.1"
        elif ":" in host:
            host = "[" + host + "]"
        port = binding.get("HostPort", "18317") if binding else "18317"
        found.append({"name": container.get("Name", "").lstrip("/"), "url": f"http://{host}:{port}", "key_files": sorted(set(keys))})
    return found


if __name__ == "__main__":
    print(json.dumps(discover()))
