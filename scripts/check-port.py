#!/usr/bin/env python3
import socket
import sys
from pathlib import Path
from configure import read_env

values = read_env(Path(sys.argv[1]))
host, port = values["HOST"], int(values["PORT"])
try:
    with socket.socket(socket.AF_INET6 if ":" in host else socket.AF_INET, socket.SOCK_STREAM) as listener:
        listener.bind((host, port))
except OSError:
    print(f"Dashboard port {port} is unavailable. Select another port with --port.", file=sys.stderr)
    sys.exit(1)
