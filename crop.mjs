// Cut a profile picture out of a screenshot: crop a box (fractions of the picture) and scale it to
// a small square JPEG. Pure JavaScript (vendored jpeg-js, BSD licence), so the web container needs no
// image tools. Node-only (createRequire): web/server.mjs passes it to the shared API as `crop`.
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const decode = require('./vendor/jpeg-js/decoder.js');
const encode = require('./vendor/jpeg-js/encoder.js');

export const AVATAR_PX = 96;

export async function cropJpeg(buf, { l, t, r, b }, size = AVATAR_PX) {
  const img = decode(buf, { useTArray: true, maxMemoryUsageInMB: 256, formatAsRGBA: true });
  // a little margin, then make it square around the centre
  const bx0 = l * img.width, by0 = t * img.height, bx1 = r * img.width, by1 = b * img.height;
  // a square around the box, a little larger; near an edge it is shifted inside the picture rather than cut off, so
  // the face stays undistorted (as the extension's canvas crop does). Only a picture smaller than the square limits it.
  const side = Math.round(Math.min(Math.max(bx1 - bx0, by1 - by0) * 1.1, img.width, img.height));
  const cx = (bx0 + bx1) / 2, cy = (by0 + by1) / 2;
  const x0 = Math.max(0, Math.min(img.width - side, Math.round(cx - side / 2))), y0 = Math.max(0, Math.min(img.height - side, Math.round(cy - side / 2)));
  const w = side, h = side;
  if (w < 8 || h < 8) throw new Error('box too small');
  const out = new Uint8Array(size * size * 4);
  // box-filter downscale (averages the source pixels behind each output pixel)
  for (let oy = 0; oy < size; oy++) {
    const sy0 = y0 + Math.floor(oy * h / size), sy1 = Math.max(sy0 + 1, y0 + Math.floor((oy + 1) * h / size));
    for (let ox = 0; ox < size; ox++) {
      const sx0 = x0 + Math.floor(ox * w / size), sx1 = Math.max(sx0 + 1, x0 + Math.floor((ox + 1) * w / size));
      let rr = 0, gg = 0, bb = 0, n = 0;
      for (let y = sy0; y < sy1; y++) for (let x = sx0; x < sx1; x++) {
        const i = (y * img.width + x) * 4; rr += img.data[i]; gg += img.data[i + 1]; bb += img.data[i + 2]; n++;
      }
      const o = (oy * size + ox) * 4;
      out[o] = rr / n; out[o + 1] = gg / n; out[o + 2] = bb / n; out[o + 3] = 255;
    }
  }
  return encode({ data: out, width: size, height: size }, 85).data;
}
