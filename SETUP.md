# Nari's Shelf: how it's set up

## What lives where
- **Your site** (GitHub Pages): `index.html`, `manifest.webmanifest`, `sw.js` and the four icon files, all in the main folder.
- **Your data**: saved to your account (Firebase project `nari-s-shelf`) when you're logged in. Each account only sees its own shelf.
- **The update checker**: `checker/check.mjs`, started every hour by `.github/workflows/check-updates.yml`. It saves chapter counts to `data/latest.json`, which the site reads.

## Repository layout
```
.github/workflows/check-updates.yml   ← must be in exactly this folder, or GitHub won't run it
checker/check.mjs
data/latest.json                       ← made by the checker
index.html, manifest.webmanifest, sw.js
icon-192.png, icon-512.png, icon-maskable-512.png, apple-touch-icon.png
```

## One-time settings
1. **Settings → Pages**: deploy from the `main` branch, root folder.
2. **Settings → Actions → General → Workflow permissions**: Read and write. The checker needs this to save its results.
3. **Firebase**: Authentication (Email/Password and Google turned on, your `github.io` address under Authorized domains), Firestore with the rules in `firestore.rules`.

## How the checker finds chapter counts
For each title you're reading, marinating or have on hold:
1. The page you saved for it (Comix, Atsumaru, Violet Scans, TheBlank, MangaFire, Mangago), counting only that title's own chapter links.
2. If there's no link or the site blocks it: your linked MangaUpdates page, then MangaDex by name (same name and original language), then MangaUpdates by name (same type only, never the light novel).

To pin a title to the right entry, paste its MangaUpdates page under "Wrong count?" on the card.

## When something's off
- **A count is wrong**: "Wrong count?" on the card, or Select → Redo chapter counts.
- **The checker fails**: Actions → the red run → the failed step. The usual fix is the Workflow permissions setting above.
