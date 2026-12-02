# macOS Intel (`x86_64`) Cloud Build Factory

Automated GitHub Actions (`macos-15-intel`) build pipeline and local `LaunchAgent` updater for desktop apps that dropped official Intel macOS release builds.

Currently supported:
- **Hermes Desktop** (`NousResearch/hermes-agent`, `stable` release channel + on-demand `main` snapshots, `bootstrap` shell matching `com.nousresearch.hermes`)

Planned:
- **DSH / DeepSeek Harness** (`deepseek-ai/deepseek-harness`)

---

## Architecture (Hermes Desktop)

1. **Cloud Builder ([`.github/workflows/build-hermes.yml`](.github/workflows/build-hermes.yml))**:
   - Checks `NousResearch/hermes-agent` latest stable release every 30 minutes (or via manual `workflow_dispatch` with optional `tag` or `ref=main`).
   - When a new `vX.Y.Z` stable tag appears without an existing `hermes-vX.Y.Z` release here (or when triggered manually with `ref=main`), runs on `macos-15-intel` (`x86_64`):
     - Installs the exact `darwin-x64` Node and pnpm toolchain pinned in upstream `pm/lock.json` via [`scripts/install-hermes-tools.py`](scripts/install-hermes-tools.py).
     - Builds `Hermes.app` (`x86_64`) via [`scripts/build-hermes-desktop.mjs`](scripts/build-hermes-desktop.mjs) with:
       - Exact upstream commit stamp (`GITHUB_SHA`), tag (`vX.Y.Z` for stable, unset for `main`), and real bundle version (`CFBundleShortVersionString = X.Y.Z` or `X.Y.Z-main.<sha7>`).
       - `updateMechanism: "external"` and `distribution: "intel-ci-release"` baked into both `electron-main.mjs` and `Contents/Resources/install-stamp.json`, so `hermes update` updates the backend/CLI/TUI/Web UI without recompiling Electron locally.
     - Publishes `Hermes-<version>-mac-x64.zip`, `.sha256`, and `manifest.json` under `hermes-vX.Y.Z` (or prerelease `hermes-main-<sha7>`), and updates `hermes-stable-mac-x64.json` (or `hermes-main-mac-x64.json`) in `hermes-latest` without overwriting the stable feed on `main` builds.

2. **Local Updater ([`local/hermes-intel-update`](local/hermes-intel-update))**:
   - Installed via [`local/install.sh`](local/install.sh) to `$HOME/.local/bin/hermes-intel-update` and scheduled every 30 minutes by `LaunchAgent` (`com.local.hermes-intel-update`, tracking `stable` by default).
   - Fetches `hermes-<channel>-mac-x64.json` from `hermes-latest` (with `gh` fallback).
   - Includes a **no-downgrade guard**: if you install a `main` snapshot manually via `--channel main`, background `stable` checks recognize the newer commit ancestry and will not downgrade back to `v0.23.6` — once a newer stable tag (`v0.23.7+`) is published, it seamlessly upgrades back to `stable`.
   - Checks whether Hermes is idle (`$HERMES_HOME/.hermes-update-in-progress`, `$HERMES_HOME/gateway_state.json`, and `$HERMES_HOME/gateway.sock` `active-work` probe):
     - If an active chat/cron/delegation turn is running, sends a macOS notification and defers without interrupting work.
     - If idle or not running, downloads and SHA-256 verifies the `x86_64` zip, re-signs inside-out (fixing `Electron Framework.framework` and keeping `desktop.macos_signing_identity` or identifier-pinned ad-hoc DR), swaps `/Applications/Hermes.app` atomically with rollback backup, clears local `apps/desktop/release`/`dist` so `hermes update` skips Electron compilation, syncs the local backend with `hermes update --yes --channel <channel>`, and reopens Hermes if it was running.

---

## Usage

### Local Installation

```bash
./local/install.sh
```

To use a custom fork/repo instead of `moboview/macos-intel-builds`, pass `HERMES_INTEL_REPO=owner/repo`.

### Manual Commands

```bash
# Check remote Intel feed vs local Hermes.app and backend
"$HOME/.local/bin/hermes-intel-update" --check

# Build a snapshot of upstream main on GitHub Actions, then install it locally
gh workflow run build-hermes.yml --repo moboview/macos-intel-builds -f ref=main
"$HOME/.local/bin/hermes-intel-update" --channel main

# Check whether local Hermes gateway has active turns
"$HOME/.local/bin/hermes-intel-update" --check-idle

# Force reinstall/update when idle (or pass --force-busy only if you intend to force)
"$HOME/.local/bin/hermes-intel-update" --force
```

### Persistent macOS Permissions (Recommended Once)

To prevent macOS TCC permissions (Screen Recording, Microphone, Accessibility, etc.) from resetting across updates, create a persistent local code-signing identity once:

```bash
hermes desktop --setup-tcc-identity
```

`hermes-intel-update` automatically reads `desktop.macos_signing_identity` from `$HERMES_HOME/config.yaml` and signs downloaded builds with it before swapping `/Applications/Hermes.app`.
