// The one "present" cleaner (session-format.mjs present): what a model or the analyst gave, or null when it says
// nothing (empty, "null", "none", "N/A", "Unknown" in any case). Trimmed, control and bidi characters out, newlines kept
// unless { line: true }, capped; untrusted text is cut before any regular expression runs. engage.mjs, web/vision.mjs
// use it (no copies of their own).
//   node test/unit/present.mjs
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { present } from '../../session-format.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
let failed = 0;
const ok = (c, m) => { if (!c) failed++; console.log(`${c ? 'PASS' : 'FAIL'}  ${m}`); };
const J = JSON.stringify;

ok(typeof present === 'function', 'session-format.mjs exports present()');
if (typeof present === 'function') {
  for (const v of [undefined, null, 3, {}, [], '', '   ', '\n\t', 'null', 'NULL', 'None', 'none', 'n/a', 'N/A', ' N/A ', 'unknown', 'Unknown', 'UNKNOWN', '\u202eUnknown\u202c'])
    ok(present(v, 100) === null, `nothing: ${J(v)} → null`);
  ok(present('  Bob Smith  ', 100) === 'Bob Smith', 'trimmed');
  ok(present('Bob Smith', 3) === 'Bob', 'capped');
  ok(present('a\u202eb\u200bc\u0007d', 100) === 'abcd', `control and bidi characters out (${J(present('a\u202eb\u200bc\u0007d', 100))})`);
  ok(present('line one\nline two', 100) === 'line one\nline two', 'newlines kept by default');
  ok(present('line one\n\n  line   two', 100, { line: true }) === 'line one line two', 'line: whitespace runs become one space');
  ok(present('n/a and more', 100) === 'n/a and more' && present('unknown caller', 100) === 'unknown caller', 'only a whole "nothing" word counts');
  ok(present('Unknownx', 100) === 'Unknownx', 'a longer word is kept');
  const big = `${' '.repeat(500_000)}x${' '.repeat(500_000)}`;
  const t = Date.now(), r = present(big, 100);
  ok(Date.now() - t < 100 && r === null, `cut before any regex: 1 MB of spaces around one letter past the cap is nothing (${Date.now() - t} ms)`);
  ok(present(`  ${'y'.repeat(1_000_000)}`, 50) === 'y'.repeat(50), '1 MB answer: the first 50 characters');
}

// no copies left
const src = (f) => fs.readFileSync(path.join(ROOT, f), 'utf8');
for (const f of ['engage.mjs', 'web/vision.mjs'])
  ok(!/null\|none/.test(src(f).replace(/NOT_A_SENDER = .*/, '')), `${f}: no cleaner of its own for "null/none/n/a/unknown" (uses present)`);

console.log(failed ? `\n${failed} FAILED` : '\nall passed');
process.exit(failed ? 1 : 0);
