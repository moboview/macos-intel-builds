#!/usr/bin/env python3
"""Install pinned Node.js and pnpm toolchains from upstream pm/lock.json."""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import shutil
import stat
import subprocess
import sys
import tarfile
import tempfile
import time
import urllib.error
import urllib.request
import zipfile
from pathlib import Path
from typing import Any


def parse_lockfile(lock_path: Path, target: str) -> dict[str, Any]:
    data = json.loads(lock_path.read_text(encoding="utf-8"))
    packages = data.get("packages") or {}

    def _pkg_spec(name: str) -> dict[str, Any]:
        pkg = packages.get(name)
        if not isinstance(pkg, dict):
            raise ValueError(f"Lockfile {lock_path} missing package {name!r}")
        version = pkg.get("version")
        artifacts = (pkg.get("artifacts") or {}).get(target)
        if not version or not artifacts:
            raise ValueError(f"Lockfile {lock_path} missing {name!r} artifact for {target!r}")
        if isinstance(artifacts, dict):
            items = [artifacts]
        elif isinstance(artifacts, list):
            items = artifacts
        else:
            raise ValueError(f"Unexpected artifact format for {name!r} ({target!r})")
        for idx, item in enumerate(items):
            if not isinstance(item, dict) or not item.get("url") or not item.get("sha256"):
                raise ValueError(f"Invalid artifact entry #{idx} for {name!r} ({target!r})")
        return {"version": str(version), "artifacts": items}

    return {
        "target": target,
        "node": _pkg_spec("node"),
        "pnpm": _pkg_spec("pnpm"),
    }


def sha256_file(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as fh:
        while chunk := fh.read(1024 * 1024):
            digest.update(chunk)
    return digest.hexdigest()


def download_verified(url: str, expected_sha256: str, dest: Path) -> None:
    expected = expected_sha256.lower()
    last_err: Exception | None = None
    for attempt in range(1, 4):
        try:
            req = urllib.request.Request(url, headers={"User-Agent": "macos-intel-builds/1.0"})
            with urllib.request.urlopen(req, timeout=180) as resp, dest.open("wb") as out:
                shutil.copyfileobj(resp, out)
            actual = sha256_file(dest)
            if actual != expected:
                raise ValueError(f"SHA-256 mismatch for {url}: expected {expected}, got {actual}")
            return
        except Exception as exc:  # noqa: BLE001
            last_err = exc
            dest.unlink(missing_ok=True)
            if attempt < 3:
                time.sleep(attempt * 2)

    # Final fallback via curl for environments with proxy/TLS differences.
    if shutil.which("curl"):
        subprocess.run(
            ["curl", "-fsSL", "--retry", "3", "--max-time", "300", "-o", str(dest), url],
            check=True,
        )
        actual = sha256_file(dest)
        if actual != expected:
            dest.unlink(missing_ok=True)
            raise ValueError(f"SHA-256 mismatch for {url}: expected {expected}, got {actual}")
        return

    raise RuntimeError(f"Failed to download {url}: {last_err}")


def extract_archive(archive: Path, dest: Path) -> None:
    dest.mkdir(parents=True, exist_ok=True)
    name = archive.name.lower()
    if name.endswith(".zip"):
        with zipfile.ZipFile(archive) as zf:
            zf.extractall(dest)
    else:
        with tarfile.open(archive, mode="r:*") as tf:
            try:
                tf.extractall(dest, filter="tar")
            except TypeError:
                tf.extractall(dest)


def install_node(node_spec: dict[str, Any], node_dir: Path, tmp_root: Path) -> None:
    artifact = node_spec["artifacts"][0]
    url = artifact["url"]
    filename = url.rsplit("/", 1)[-1]
    archive = tmp_root / filename
    download_verified(url, artifact["sha256"], archive)

    unpacked = tmp_root / "node-unpacked"
    extract_archive(archive, unpacked)
    entries = [p for p in unpacked.iterdir()]
    if len(entries) == 1 and entries[0].is_dir():
        root_dir = entries[0]
    else:
        root_dir = unpacked

    stage = node_dir.with_name(node_dir.name + ".stage")
    shutil.rmtree(stage, ignore_errors=True)
    shutil.move(str(root_dir), str(stage))
    shutil.rmtree(node_dir, ignore_errors=True)
    stage.rename(node_dir)

    node_bin = node_dir / "bin" / "node"
    if not node_bin.is_file():
        raise FileNotFoundError(f"Extracted Node binary missing at {node_bin}")
    node_bin.chmod(node_bin.stat().st_mode | stat.S_IXUSR | stat.S_IXGRP | stat.S_IXOTH)


def install_pnpm(pnpm_spec: dict[str, Any], pnpm_dir: Path, node_dir: Path, tmp_root: Path) -> None:
    stage = pnpm_dir.with_name(pnpm_dir.name + ".stage")
    shutil.rmtree(stage, ignore_errors=True)
    stage.mkdir(parents=True, exist_ok=True)

    # Order so @pnpm/exe.<platform> extracts first and the launcher package's dist/ overlays cleanly.
    artifacts = sorted(
        pnpm_spec["artifacts"],
        key=lambda item: 0 if "@pnpm/exe." in item["url"] else 1,
    )

    for idx, artifact in enumerate(artifacts):
        url = artifact["url"]
        filename = url.rsplit("/", 1)[-1]
        archive = tmp_root / f"pnpm-{idx}-{filename}"
        download_verified(url, artifact["sha256"], archive)

        unpacked = tmp_root / f"pnpm-unpacked-{idx}"
        extract_archive(archive, unpacked)
        pkg_dir = unpacked / "package"
        if not pkg_dir.is_dir():
            raise FileNotFoundError(f"Expected package/ inside {filename}")

        dist_dir = pkg_dir / "dist"
        if "@pnpm/exe." not in url and dist_dir.is_dir():
            # Launcher package contributes dist/ (bundled node-gyp beside the exe).
            target_dist = stage / "dist"
            shutil.rmtree(target_dist, ignore_errors=True)
            shutil.move(str(dist_dir), str(target_dist))
        else:
            for item in pkg_dir.iterdir():
                dest_item = stage / item.name
                if dest_item.exists():
                    if dest_item.is_dir():
                        shutil.rmtree(dest_item)
                    else:
                        dest_item.unlink()
                shutil.move(str(item), str(dest_item))

    pnpm_bin = stage / "pnpm"
    if not pnpm_bin.is_file():
        cjs = stage / "bin" / "pnpm.cjs"
        if cjs.is_file():
            node_bin = node_dir / "bin" / "node"
            pnpm_bin.write_text(f"#!/usr/bin/env bash\nexec \"{node_bin}\" \"{cjs}\" \"$@\"\n", encoding="utf-8")
        else:
            raise FileNotFoundError(f"pnpm binary missing after extraction under {stage}")

    pnpm_bin.chmod(pnpm_bin.stat().st_mode | stat.S_IXUSR | stat.S_IXGRP | stat.S_IXOTH)
    shutil.rmtree(pnpm_dir, ignore_errors=True)
    stage.rename(pnpm_dir)


def cache_is_valid(stamp_path: Path, spec: dict[str, Any], node_dir: Path, pnpm_dir: Path) -> bool:
    if not stamp_path.is_file():
        return False
    node_bin = node_dir / "bin" / "node"
    pnpm_bin = pnpm_dir / "pnpm"
    if not (node_bin.is_file() and os.access(node_bin, os.X_OK)):
        return False
    if not (pnpm_bin.is_file() and os.access(pnpm_bin, os.X_OK)):
        return False
    try:
        stamp = json.loads(stamp_path.read_text(encoding="utf-8"))
    except Exception:  # noqa: BLE001
        return False
    expected_node = spec["node"]["artifacts"][0]["sha256"].lower()
    expected_pnpm = [item["sha256"].lower() for item in spec["pnpm"]["artifacts"]]
    return (
        stamp.get("target") == spec["target"]
        and stamp.get("node_version") == spec["node"]["version"]
        and stamp.get("node_sha256") == expected_node
        and stamp.get("pnpm_version") == spec["pnpm"]["version"]
        and stamp.get("pnpm_sha256s") == expected_pnpm
    )


def verify_versions(spec: dict[str, Any], node_dir: Path, pnpm_dir: Path) -> None:
    node_bin = str(node_dir / "bin" / "node")
    pnpm_bin = str(pnpm_dir / "pnpm")
    env = {**os.environ, "PATH": f"{node_dir / 'bin'}:{pnpm_dir}:{os.environ.get('PATH', '')}"}

    node_out = subprocess.check_output([node_bin, "-v"], text=True, env=env).strip()
    expected_node = f"v{spec['node']['version']}"
    if node_out != expected_node:
        raise RuntimeError(f"Expected node {expected_node}, got {node_out}")

    pnpm_out = subprocess.check_output([pnpm_bin, "--version"], text=True, env=env).strip()
    expected_pnpm = spec["pnpm"]["version"]
    if pnpm_out != expected_pnpm:
        raise RuntimeError(f"Expected pnpm {expected_pnpm}, got {pnpm_out}")

    print(f"[install-hermes-tools] verified node={node_out} pnpm={pnpm_out}")


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Install pinned Node and pnpm from Hermes pm/lock.json")
    parser.add_argument("--lock", required=True, type=Path, help="Path to upstream pm/lock.json")
    parser.add_argument("--tools-dir", type=Path, default=Path(".tools"), help="Directory to install toolchains into")
    parser.add_argument("--platform", default="darwin-x64", help="Target platform key in pm/lock.json")
    parser.add_argument("--github-path", type=Path, default=None, help="Optional GITHUB_PATH file to append tool bin dirs")
    parser.add_argument("--dry-run", action="store_true", help="Parse lockfile and print resolved toolchains without downloading")
    args = parser.parse_args(argv)

    spec = parse_lockfile(args.lock.resolve(), args.platform)
    if args.dry_run:
        print(json.dumps(spec, indent=2))
        return 0

    tools_dir = args.tools_dir.resolve()
    tools_dir.mkdir(parents=True, exist_ok=True)
    node_dir = tools_dir / "node"
    pnpm_dir = tools_dir / "pnpm-bin"
    stamp_path = tools_dir / ".stamp.json"

    if cache_is_valid(stamp_path, spec, node_dir, pnpm_dir):
        print(f"[install-hermes-tools] cache hit at {tools_dir}")
        verify_versions(spec, node_dir, pnpm_dir)
    else:
        with tempfile.TemporaryDirectory(prefix="hermes-tools-") as tmp:
            tmp_root = Path(tmp)
            print(f"[install-hermes-tools] installing node {spec['node']['version']} ({args.platform})...")
            install_node(spec["node"], node_dir, tmp_root)
            print(f"[install-hermes-tools] installing pnpm {spec['pnpm']['version']} ({args.platform})...")
            install_pnpm(spec["pnpm"], pnpm_dir, node_dir, tmp_root)

        verify_versions(spec, node_dir, pnpm_dir)
        stamp = {
            "target": spec["target"],
            "node_version": spec["node"]["version"],
            "node_sha256": spec["node"]["artifacts"][0]["sha256"].lower(),
            "pnpm_version": spec["pnpm"]["version"],
            "pnpm_sha256s": [item["sha256"].lower() for item in spec["pnpm"]["artifacts"]],
        }
        stamp_path.write_text(json.dumps(stamp, indent=2) + "\n", encoding="utf-8")

    if args.github_path is not None:
        args.github_path.parent.mkdir(parents=True, exist_ok=True)
        with args.github_path.open("a", encoding="utf-8") as fh:
            fh.write(f"{node_dir / 'bin'}\n")
            fh.write(f"{pnpm_dir}\n")
        print(f"[install-hermes-tools] appended tool bins to {args.github_path}")

    return 0


if __name__ == "__main__":
    raise SystemExit(main())
