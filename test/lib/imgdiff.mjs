// Pixel comparison of two PNGs, done in Chromium (no image libraries needed).
// Returns { same, size, changed, box } where box is the bounding box of differing pixels.
import { chromium } from 'playwright-core';
import fs from 'node:fs';
import { headlessShell } from './browser.mjs';

let browser = null;
// Gradients are dithered by Chromium, and the dither pattern depends on where the element sits on the
// page, so the same gradient a few pixels lower differs by 1-4 levels in scattered pixels. Differences up
// to TOLERANCE per channel are that noise; anything a person could see (text, colour, layout) is far larger,
// and the DOM + computed-style comparison next to this one stays exact.
export const TOLERANCE = 8;
export async function diffPng(a, b) {
  browser ??= await chromium.launch({ executablePath: headlessShell() });
  const page = await browser.newPage();
  const url = (f) => `data:image/png;base64,${fs.readFileSync(f).toString('base64')}`;
  const r = await page.evaluate(async ([ua, ub, tol]) => {
    const load = (u) => new Promise((res) => { const i = new Image(); i.onload = () => res(i); i.src = u; });
    const [ia, ib] = await Promise.all([load(ua), load(ub)]);
    if (ia.width !== ib.width || ia.height !== ib.height) return { same: false, size: `${ia.width}x${ia.height} vs ${ib.width}x${ib.height}` };
    const px = (img) => { const c = new OffscreenCanvas(img.width, img.height); const x = c.getContext('2d'); x.drawImage(img, 0, 0); return x.getImageData(0, 0, img.width, img.height).data; };
    const da = px(ia), db = px(ib);
    let changed = 0, x0 = 1e9, y0 = 1e9, x1 = -1, y1 = -1;
    for (let i = 0; i < da.length; i += 4) {
      if (Math.abs(da[i] - db[i]) > tol || Math.abs(da[i + 1] - db[i + 1]) > tol || Math.abs(da[i + 2] - db[i + 2]) > tol) {
        changed++; const p = i / 4, x = p % ia.width, y = (p / ia.width) | 0;
        x0 = Math.min(x0, x); y0 = Math.min(y0, y); x1 = Math.max(x1, x); y1 = Math.max(y1, y);
      }
    }
    return { same: !changed, changed, box: changed ? [x0, y0, x1 - x0 + 1, y1 - y0 + 1] : null };
  }, [url(a), url(b), TOLERANCE]);
  await page.close();
  return r;
}
export const closeDiff = () => browser?.close();
