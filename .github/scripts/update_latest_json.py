#!/usr/bin/env python3
"""Regenerate docs/latest.json from a published GitHub release.

Runs from .github/workflows/update-latest-json.yml on every release
publish. docs/latest.json feeds two things:

  1. The website download buttons (docs/app.js reads it).
  2. The PC app updater's fallback manifest check
     (daemon/updater.go defaultUpdateManifestURL).

Downloads point straight at this repo's own release assets.
"""

import json
import os
import re
import sys
from datetime import datetime, timezone

# Release asset file name -> key in latest.json pc.downloads
ASSET_KEYS = {
    "graball-windows-amd64.zip": "windows",
    "GrabAll-Setup-windows-amd64.exe": "windows_installer",
    "graball-linux-amd64.tar.gz": "linux_amd64",
    "graball-linux-arm64.tar.gz": "linux_arm64",
    "graball-darwin-amd64.tar.gz": "macos_amd64",
    "graball-darwin-arm64.tar.gz": "macos_arm64",
    "graball-extension.zip": "extension",
}


def main() -> int:
    event_path = os.environ.get("GITHUB_EVENT_PATH")
    if not event_path:
        print("GITHUB_EVENT_PATH not set", file=sys.stderr)
        return 1

    with open(event_path, encoding="utf-8") as f:
        event = json.load(f)

    release = event.get("release") or {}
    tag = release.get("tag_name") or ""
    if not tag:
        print("No release tag in event payload", file=sys.stderr)
        return 1

    version = re.sub(r"^v(?=\d)", "", tag)

    downloads = {}
    for asset in release.get("assets") or []:
        key = ASSET_KEYS.get(asset.get("name"))
        if not key:
            continue
        digest = asset.get("digest") or ""
        downloads[key] = {
            "file": asset["name"],
            "sha256": digest.removeprefix("sha256:"),
            "size_bytes": asset.get("size"),
            "url": asset.get("browser_download_url"),
        }

    if not downloads:
        print(f"No known assets on release {tag}; leaving latest.json alone")
        return 0

    manifest = {
        "pc": {
            "downloads": downloads,
            "published_at": release.get("published_at"),
            "tag": tag,
            "version": version,
        },
        "updated_at": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
    }

    out_path = os.path.join("docs", "latest.json")
    with open(out_path, "w", encoding="utf-8") as f:
        json.dump(manifest, f, indent=2, sort_keys=True)
        f.write("\n")

    print(f"Wrote {out_path} for {tag} ({len(downloads)} downloads)")
    return 0


if __name__ == "__main__":
    sys.exit(main())
