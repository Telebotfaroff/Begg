#!/usr/bin/env python3
"""Botnext Python-runtime bootstrap for the Node.js BEGG application.

Botnext selects one runtime per service. This launcher keeps Python available for
WZGram/yt-dlp and downloads a portable Node.js 22 runtime for the main bot.
"""
from __future__ import annotations

import os
import platform
import shutil
import subprocess
import sys
import tarfile
import tempfile
import urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
RUNTIME_ROOT = Path(os.environ.get("BOTNEXT_RUNTIME_DIR", "/tmp/begg-node-runtime"))
NODE_MAJOR = 22
TIMEOUT = 60


def log(message: str) -> None:
    print(f"[BEGG bootstrap] {message}", flush=True)


def node_platform() -> str:
    machine = platform.machine().lower()
    if machine in ("x86_64", "amd64"):
        return "linux-x64"
    if machine in ("aarch64", "arm64"):
        return "linux-arm64"
    raise RuntimeError(f"Unsupported Botnext CPU architecture: {machine}")


def download(url: str, destination: Path) -> None:
    request = urllib.request.Request(url, headers={"User-Agent": "BEGG-Botnext-Bootstrap"})
    with urllib.request.urlopen(request, timeout=TIMEOUT) as response, destination.open("wb") as output:
        shutil.copyfileobj(response, output)


def ensure_node() -> tuple[Path, Path]:
    target = node_platform()
    RUNTIME_ROOT.mkdir(parents=True, exist_ok=True)
    node = RUNTIME_ROOT / "bin" / "node"
    npm = RUNTIME_ROOT / "bin" / "npm"
    if node.exists() and npm.exists():
        return node, npm

    base = f"https://nodejs.org/dist/latest-v{NODE_MAJOR}.x/"
    log(f"Resolving latest Node.js {NODE_MAJOR}.x for {target}.")
    with urllib.request.urlopen(base, timeout=TIMEOUT) as response:
        index = response.read().decode("utf-8", errors="replace")

    import re
    match = re.search(r'href="(node-v22\\.[^"]+-' + re.escape(target) + r'\\.tar\\.xz)"', index)
    if not match:
        # The Node distribution index may use single quotes or omit a trailing slash.
        match = re.search(r'(node-v22\\.[0-9.]+-' + re.escape(target) + r'\\.tar\\.xz)', index)
    if not match:
        raise RuntimeError("Could not find a Node.js 22 Linux archive on nodejs.org.")
    archive_name = match.group(1)
    archive_url = base + archive_name
    archive_path = RUNTIME_ROOT / archive_name
    log(f"Downloading {archive_name}.")
    download(archive_url, archive_path)

    with tarfile.open(archive_path, mode="r:xz") as archive:
        members = [m for m in archive.getmembers() if m.name.startswith(archive_name[:-7] + "/")]
        archive.extractall(RUNTIME_ROOT, members=members, filter="data")
    extracted = RUNTIME_ROOT / archive_name[:-7]
    source_bin = extracted / "bin"
    (RUNTIME_ROOT / "bin").mkdir(exist_ok=True)
    for name in ("node", "npm", "npx"):
        source = source_bin / name
        if source.exists():
            destination = RUNTIME_ROOT / "bin" / name
            if destination.exists() or destination.is_symlink():
                destination.unlink()
            destination.symlink_to(source)
    archive_path.unlink(missing_ok=True)
    if not node.exists() or not npm.exists():
        raise RuntimeError("Node.js archive extracted, but node/npm executables are missing.")
    log("Portable Node.js runtime is ready.")
    return node, npm


def main() -> None:
    os.chdir(ROOT)
    if not (ROOT / "package.json").is_file():
        raise RuntimeError("package.json was not found at the BEGG project root.")

    node, npm = ensure_node()
    env = os.environ.copy()
    env["PATH"] = str(RUNTIME_ROOT / "bin") + os.pathsep + env.get("PATH", "")
    env["PYTHON"] = sys.executable
    env.setdefault("NODE_ENV", "production")

    log("Installing Node.js production dependencies.")
    subprocess.run(
        [str(npm), "install", "--omit=dev", "--no-audit", "--no-fund"],
        cwd=ROOT, env=env, check=True
    )
    log(f"Starting BEGG with {subprocess.check_output([str(node), '--version'], text=True).strip()}.")
    os.execve(str(node), [str(node), "src/index.js"], env)


if __name__ == "__main__":
    try:
        main()
    except Exception as exc:
        log(f"FATAL: {exc}")
        raise
