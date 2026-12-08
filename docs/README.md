# GrabAll PC website

This folder is the GrabAll PC download site, served by GitHub Pages
(Settings → Pages → Deploy from a branch → `main` → `/docs`).

- `index.html` / `styles.css` / `app.js` — the page itself. Download
  buttons link straight to this repo's GitHub releases.
- `latest.json` — the current release's version, sizes, SHA-256 hashes
  and download URLs. The page reads it to fill in the buttons, and the
  PC app's updater uses it as a fallback update check
  (`daemon/updater.go`, `defaultUpdateManifestURL`).
- `assets/icon-512.png` — site icon.

`latest.json` updates itself: `.github/workflows/update-latest-json.yml`
regenerates it from the release assets every time a release is
published. No manual edits needed after a release.
