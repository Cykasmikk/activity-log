// Finds the Chromium the tests drive. Uses the newest one Playwright has downloaded
// (npx playwright-core install chromium chromium-headless-shell), or AL_CHROMIUM / AL_HEADLESS.
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

const ROOT = process.env.PLAYWRIGHT_BROWSERS_PATH
  || (process.platform === 'win32' ? path.join(process.env.LOCALAPPDATA ?? '', 'ms-playwright') : path.join(os.homedir(), '.cache', 'ms-playwright'));
function newest(prefix, rels) {
  let dirs = [];
  try { dirs = fs.readdirSync(ROOT).filter((d) => new RegExp(`^${prefix}-\\d+$`).test(d)).sort((a, b) => b.split('-').pop() - a.split('-').pop()); } catch {}
  for (const d of dirs) for (const r of rels) { const p = path.join(ROOT, d, r); if (fs.existsSync(p)) return p; }
  return null;
}
const missing = () => { throw new Error(`No Chromium found in ${ROOT}. Run: npx playwright-core install chromium chromium-headless-shell`); };
// full browser: needed for extensions and for the cross-flavour comparison
export const fullChromium = () => process.env.AL_CHROMIUM
  || newest('chromium', ['chrome-linux64/chrome', 'chrome-linux/chrome', 'chrome-win64/chrome.exe', 'chrome-win/chrome.exe', 'chrome-mac/Chromium.app/Contents/MacOS/Chromium']) || missing();
// lighter headless build for the plain UI suites
export const headlessShell = () => process.env.AL_HEADLESS
  || newest('chromium_headless_shell', ['chrome-headless-shell-linux64/chrome-headless-shell', 'chrome-headless-shell-win64/chrome-headless-shell.exe', 'chrome-headless-shell-mac-arm64/chrome-headless-shell'])
  || fullChromium();
