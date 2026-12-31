"""Run the stock 2002 race and the public directory on loopback. Requires Node 24 and a web build."""
import json
import os
from pathlib import Path
import secrets
import shutil
import subprocess
import sys
import tempfile
import time
import urllib.request

ROOT = Path(__file__).resolve().parents[1]
RELAY = ROOT / "cloud/relay"
PORT = 18991
URL = f"ws://127.0.0.1:{PORT}/F1%20Challenge%2024h?public=1&action=host"


def stage(game, dest):
    # The game rewrites profile files while loading. Give each process a disposable copy.
    for path in ("SeasonData", "Options", "Audio"):
        shutil.copytree(game / path, dest / path)
    for path in ("Config.ini", "F1 Challenge 99-02.exe", "Save/GMS/GMS.PLR",
                 "Save/GMS/GMS.gal", "Save/GMS/F1_2002.bch"):
        (dest / path).parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(game / path, dest / path)
    config = (dest / "Config.ini").read_bytes()
    if b"VIDEOMODE=0" not in config.splitlines():
        raise ValueError("Use the stock 640x480 configuration for automatic circuit selection.")


def main(game, scratch):
    token = secrets.token_hex(32)
    config = scratch / "wrangler.json"
    config.write_text(json.dumps({
        "name": "relay-local", "main": str(RELAY / "src/index.ts"), "compatibility_date": "2026-10-06",
        "durable_objects": {"bindings": [{"name": "ROOM", "class_name": "Room"}]},
        "migrations": [{"tag": "v1", "new_sqlite_classes": ["Room"]}],
        "vars": {"RACE_TOKEN": token},
    }))
    relay = subprocess.Popen([RELAY / "node_modules/.bin/wrangler", "dev", "-c", config, "--local",
                              "--ip", "127.0.0.1", "--port", str(PORT), "--log-level", "error"],
                             cwd=scratch, stdin=subprocess.DEVNULL)
    try:
        for _ in range(60):
            if relay.poll() is not None:
                raise SystemExit("Local relay exited")
            try:
                with urllib.request.urlopen(f"http://127.0.0.1:{PORT}/rooms", timeout=1) as response:
                    if isinstance(json.load(response), list):
                        break
            except OSError:
                time.sleep(.25)
        else:
            raise SystemExit("Local relay did not start")
        while relay.poll() is None:
            with tempfile.TemporaryDirectory(dir=scratch) as folder:
                stage(game, Path(folder))
                host = subprocess.Popen(["node", ROOT / "build_web/node/recomp.js", folder],
                                        env=dict(os.environ, RC_RACE_HOST="1", RC_LAN_URL=URL, RACE_TOKEN=token))
                try:
                    host.wait()
                finally:
                    if host.poll() is None:
                        host.terminate()
                        host.wait()
            print("Race stopped. Retrying in 10 seconds.", flush=True)
            time.sleep(10)
    finally:
        relay.terminate()
        relay.wait()


if __name__ == "__main__":
    try:
        with tempfile.TemporaryDirectory() as scratch:
            main(Path(sys.argv[1]) if len(sys.argv) > 1 else ROOT / "work/run_web", Path(scratch))
    except KeyboardInterrupt:
        pass
