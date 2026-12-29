// Copies static runtime assets that TypeScript does NOT compile into the dist/
// output so that __dirname-relative paths in the compiled main process resolve
// identically to the original src/ layout.
//
// TypeScript (tsconfig.json) compiles the Node-side code (src/Modules, src/main,
// the preloads) into dist/. The renderer UI and image/icon assets are
// intentionally excluded from compilation and must be copied verbatim so the
// packaged app keeps working exactly as before - see the __dirname lookups in
// src/main.ts (window icon, tray image, UI/index.html) and the overlay modules.
//
// The one change made on the way: a stylesheet's rounded corners become
// squircles, as in every ShowTrak desktop app (shared/scripts/lib/squircle-css.js).
// In a beta build the pictures in src/beta/ then take the place of the usual ones
// (shared/scripts/lib/beta-art.js).
const fs = require('node:fs');
const path = require('node:path');
const { squircleCss } = require('../shared/scripts/lib/squircle-css');
const { artFile } = require('../shared/scripts/lib/beta-art');

const ROOT = path.resolve(__dirname, '..');
const DIST_ROOT = path.join(ROOT, 'dist');

// Exactly what ships, relative to src/. This used to copy src/UI and src/images
// wholesale, which put 7.4 MB of vendored jQuery and Bootstrap (every build of
// both, source maps and RTL variants included) into every install for a window
// that used one stylesheet. A file missing from here is missing from the app, so
// a new asset must be listed - and the build fails loudly if one listed is gone.
const ASSET_FILES = [
  // The config window.
  'UI/index.html',
  'UI/index.css',
  'UI/remote-desktop-setup.css',
  // The overlays carry their styles inline.
  'UI/identify-overlay.html',
  'UI/launch-countdown-overlay.html',
  // The page that captures the screen, which is never shown.
  'UI/remote-desktop-capture.html',
  // Window and tray icons (src/main/app-window.ts, src/main/tray.ts) and the
  // logo the windows show. icon.icns is read from src/ by the packager.
  'images/footer-logo.png',
  'images/icon.ico',
  'images/icon.png',
  'images/trayTemplate.png',
  'images/ui-icon.png',
];

function main() {
  for (const relative of ASSET_FILES) {
    const source = path.join(ROOT, artFile(ROOT, relative));
    const destination = path.join(DIST_ROOT, relative);
    if (!fs.existsSync(source)) {
      throw new Error(`[copy-assets] Listed asset is missing: src/${relative}`);
    }
    fs.mkdirSync(path.dirname(destination), { recursive: true });
    if (relative.endsWith('.css')) {
      fs.writeFileSync(destination, squircleCss(fs.readFileSync(source, 'utf8')));
    } else {
      fs.copyFileSync(source, destination);
    }
  }
  console.log(`[copy-assets] Copied ${ASSET_FILES.length} static assets into dist/`);
}

main();
