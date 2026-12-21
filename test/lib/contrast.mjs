// One WCAG 2.x contrast calculation for every suite. wcag() is self-contained, so it runs in Node and, as source, in the
// page: `await installContrast(page)` defines window.WCAG there (again after each navigation).
//   rgb('rgba(1, 2, 3, 0.5)') → [1, 2, 3, 0.5] (null if not rgb/rgba)   hex('#0a0b0c') → [10, 11, 12, 1]
//   lum([r, g, b]) relative luminance          ratio(a, b) contrast of two [r, g, b] colours (1–21)
//   cssRatio('rgb(…)', 'rgb(…)') the same for two computed colours (alpha ignored)
//   over(fg, bg) fg (with alpha) laid over bg   bgOf(el) the solid colour behind el (its and its ancestors' backgrounds)
export function wcag() {
  const rgb = (s) => { const m = String(s).match(/rgba?\(([\d.]+),\s*([\d.]+),\s*([\d.]+)(?:,\s*([\d.]+))?\)/); return m ? [+m[1], +m[2], +m[3], m[4] == null ? 1 : +m[4]] : null; };
  const hex = (h) => [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16)).concat(1);
  const lum = ([r, g, b]) => [r, g, b].map((v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; }).reduce((a, v, i) => a + v * [0.2126, 0.7152, 0.0722][i], 0);
  const ratio = (a, b) => { const x = lum(a), y = lum(b); return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05); };
  const cssRatio = (a, b) => ratio(rgb(a), rgb(b));
  const over = (f, b) => [f[0] * f[3] + b[0] * (1 - f[3]), f[1] * f[3] + b[1] * (1 - f[3]), f[2] * f[3] + b[2] * (1 - f[3]), 1];
  const bgOf = (el) => { const cs = []; for (let n = el; n && n.nodeType === 1; n = n.parentElement) { const c = rgb(getComputedStyle(n).backgroundColor); if (c && c[3] > 0) cs.push(c); } return cs.reverse().reduce((a, c) => over(c, a), [0, 0, 0, 1]); };
  return { rgb, hex, lum, ratio, cssRatio, over, bgOf };
}
export const installContrast = (page) => page.evaluate(`window.WCAG = (${wcag.toString()})()`);
