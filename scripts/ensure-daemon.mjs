#!/usr/bin/env node
import { spawn } from 'node:child_process';
import { openSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const httpScript = path.join(root, 'dist', 'http.js');
const authDir = path.join(root, 'auth');
const logFile = path.join(authDir, 'daemon.log');
const healthUrl = 'http://127.0.0.1:8765/health';

async function checkHealth() {
  try {
    const res = await fetch(healthUrl, { signal: AbortSignal.timeout(1500) });
    if (res.ok) return await res.json();
  } catch {}
  return null;
}

const existing = await checkHealth();
if (existing) {
  console.log(JSON.stringify({ status: 'already_running', ...existing }));
  process.exit(0);
}

mkdirSync(authDir, { recursive: true });
const logFd = openSync(logFile, 'a');
const child = spawn(process.execPath, [httpScript, '--port', '8765', '--always-on'], {
  cwd: root,
  detached: true,
  stdio: ['ignore', logFd, logFd],
  windowsHide: true,
});
child.unref();

for (let i = 0; i < 40; i++) {
  await new Promise((r) => setTimeout(r, 200));
  const up = await checkHealth();
  if (up) {
    console.log(JSON.stringify({ status: 'started', ...up }));
    process.exit(0);
  }
}

console.error('Failed to start wa-mcp daemon within 8s. Check auth/daemon.log');
process.exit(1);
