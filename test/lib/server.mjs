// The real web container (web/server.mjs) for a test: a free port, a throwaway data folder, a clean environment
// (no developer OIDC/AI settings leak in), waited for until /readyz answers, stopped and cleaned up by stop().
//   const srv = await startWebServer({ name: 'flush', env: { AI_VISION: '0' }, cleanups });
//   srv.url ('http://localhost:<port>/'), srv.port, srv.data, srv.log(), srv.stop()
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

// a TCP port nothing listens on right now (127.0.0.1)
export const freePort = () => new Promise((res) => { const s = net.createServer().listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => res(port)); }); });

// env: extra variables, or (port) => extra variables. cleanups: an array the suite empties at the end (stop() is pushed).
export async function startWebServer({ name = 'test', env = {}, cleanups = null, timeoutMs = 20_000 } = {}) {
  const port = await freePort();
  const data = fs.mkdtempSync(path.join(os.tmpdir(), `al-${name}-`));
  const child = spawn(process.execPath, ['web/server.mjs'], { cwd: ROOT,
    env: { PATH: process.env.PATH, HOME: process.env.HOME, NODE_NO_WARNINGS: '1', AL_DATA: data, AL_PORT: String(port), LOG_LEVEL: 'warn', ...(typeof env === 'function' ? env(port) : env) } });
  let log = ''; child.stdout.on('data', (d) => { log += d; }); child.stderr.on('data', (d) => { log += d; });
  const exited = () => new Promise((r) => { if (child.exitCode != null || child.signalCode != null) return r(); child.once('exit', r); child.kill('SIGTERM'); setTimeout(() => child.kill('SIGKILL'), 5000).unref(); });
  const stop = async () => { await exited(); fs.rmSync(data, { recursive: true, force: true }); };
  cleanups?.push(stop);
  for (const end = Date.now() + timeoutMs; Date.now() < end;) {
    try { if ((await fetch(`http://127.0.0.1:${port}/readyz`)).ok) return { port, data, url: `http://localhost:${port}/`, child, log: () => log, stop }; } catch { /* not up yet */ }
    await new Promise((r) => setTimeout(r, 200));
  }
  if (!cleanups) await stop();
  throw new Error(`web/server.mjs (${name}) didn't become ready:\n${log}`);
}
