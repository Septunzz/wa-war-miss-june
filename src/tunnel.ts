/**
 * Supervised & Self-Healing Cloudflare Quick Tunnel (`trycloudflare.com`) manager.
 *
 * Why self-healing is critical:
 * When a Windows laptop goes to Sleep or loses Wi-Fi for >15 minutes, Cloudflare's edge
 * deletes the ephemeral `*.trycloudflare.com` DNS record (`NXDOMAIN` / "Server tidak terjangkau"),
 * while `cloudflared.exe` often remains running locally as a zombie process!
 *
 * Protections built into `TunnelManager`:
 * 1. Forces `--protocol http2` (TCP/443) instead of UDP QUIC so NAT/ISP drops don't hang silently.
 * 2. Active HTTPS Watchdog every 45s + OS Sleep-Wake detector: probes `https://<url>/health`
 *    from the outside; if DNS/HTTPS dies twice in a row (or right after laptop wakes from sleep),
 *    automatically kills the stale process and provisions a fresh working URL!
 * 3. `restart()` method for instant 1-click manual link refresh from Dashboard or `!link`.
 */
import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { existsSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export interface TunnelStatus {
  enabled: boolean;
  state: 'stopped' | 'starting' | 'live' | 'error';
  url: string | null;
  error: string | null;
  binary_found: boolean;
  cloud_mode?: boolean;
  last_verified_at?: string | null;
}

const TRYCLOUDFLARE_RE = /https:\/\/[a-z0-9-]+\.trycloudflare\.com/i;
const WATCHDOG_INTERVAL_MS = 45_000;
const SLEEP_JUMP_THRESHOLD_MS = 120_000; // >2m gap on a 45s timer means Windows slept!

function normalizePublicOrigin(raw: string | undefined): string | null {
  const trimmed = (raw ?? '').trim().replace(/\/+$/, '');
  if (!trimmed) return null;
  const withProto = /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
  try {
    const u = new URL(withProto);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
    return `${u.protocol}//${u.host}`;
  } catch {
    return null;
  }
}

/** True when running inside a 24/7 Cloud Hosting container / PaaS rather than a local PC. */
export function isCloudHostingEnv(): boolean {
  if (process.env['WA_CLOUD_MODE'] === '1' || process.env['WA_CLOUD_MODE'] === 'true') return true;
  const markers = [
    'WA_PUBLIC_URL',
    'RAILWAY_ENVIRONMENT',
    'RAILWAY_PUBLIC_DOMAIN',
    'RENDER',
    'RENDER_EXTERNAL_URL',
    'FLY_APP_NAME',
    'KOYEB_SERVICE_NAME',
    'KOYEB_PUBLIC_DOMAIN',
    'SPACE_ID',
    'SPACE_HOST',
  ];
  return markers.some((k) => Boolean(process.env[k]?.trim()));
}

/** Resolve permanent public HTTPS URL provided by Cloud Hosting platforms, if available. */
export function resolveEnvPublicUrl(): string | null {
  const direct = normalizePublicOrigin(process.env['WA_PUBLIC_URL']);
  if (direct) return direct;
  const railway = normalizePublicOrigin(process.env['RAILWAY_PUBLIC_DOMAIN']);
  if (railway) return railway;
  const render = normalizePublicOrigin(process.env['RENDER_EXTERNAL_URL']);
  if (render) return render;
  const koyeb = normalizePublicOrigin(process.env['KOYEB_PUBLIC_DOMAIN']);
  if (koyeb) return koyeb;
  const hfSpace = normalizePublicOrigin(process.env['SPACE_HOST']);
  if (hfSpace) return hfSpace;
  const flyApp = (process.env['FLY_APP_NAME'] ?? '').trim();
  if (flyApp) return normalizePublicOrigin(`https://${flyApp}.fly.dev`);
  return null;
}

export function resolveCloudflaredBin(): string | null {
  const envBin = process.env['WA_CLOUDFLARED_PATH'];
  if (envBin && existsSync(envBin)) return envBin;

  const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const bundledWin = path.join(repoRoot, 'bin', 'cloudflared.exe');
  if (existsSync(bundledWin)) return bundledWin;
  const bundledPosix = path.join(repoRoot, 'bin', 'cloudflared');
  if (existsSync(bundledPosix)) return bundledPosix;

  return null;
}

export class TunnelManager {
  private enabled = false;
  private state: 'stopped' | 'starting' | 'live' | 'error' = 'stopped';
  private url: string | null = null;
  private lastError: string | null = null;
  private lastVerifiedAt: string | null = null;
  private proc: ChildProcess | null = null;
  private restartTimer: NodeJS.Timeout | null = null;
  private watchdogTimer: NodeJS.Timeout | null = null;
  private lastWatchdogWallMs = Date.now();
  private consecutiveProbeFailures = 0;
  private tunnelStartedAtMs = 0;
  private healing = false;
  private readonly cloudMode: boolean;
  private readonly log: (msg: string) => void;
  private readonly authDir: string;
  private port = 8765;

  constructor(opts: { authDir: string; cloudMode?: boolean; log?: (msg: string) => void }) {
    this.authDir = opts.authDir;
    this.cloudMode = opts.cloudMode ?? isCloudHostingEnv();
    this.log = opts.log ?? (() => undefined);
    if (this.cloudMode) {
      const envUrl = resolveEnvPublicUrl();
      if (envUrl) {
        this.url = envUrl;
      }
    }
  }

  /** Record external public origin from incoming cloud proxy Host header if env var wasn't explicitly set. */
  noteExternalOrigin(rawOrigin: string): void {
    if (!this.cloudMode) return;
    const norm = normalizePublicOrigin(rawOrigin);
    if (!norm) return;
    try {
      const host = new URL(norm).hostname.toLowerCase();
      if (
        host === '127.0.0.1' ||
        host === 'localhost' ||
        host === '::1' ||
        host.endsWith('.trycloudflare.com')
      ) {
        return;
      }
    } catch {
      return;
    }
    if (!resolveEnvPublicUrl() && this.url !== norm) {
      this.url = norm;
      if (this.enabled) {
        this.state = 'live';
        this.persistUrl(norm);
        this.log(`detected cloud public URL: ${norm}`);
      }
    }
  }

  status(): TunnelStatus {
    return {
      enabled: this.enabled,
      state: this.state,
      url: this.url,
      error: this.lastError,
      binary_found: resolveCloudflaredBin() !== null,
      cloud_mode: this.cloudMode,
      last_verified_at: this.lastVerifiedAt,
    };
  }

  async start(port: number, waitMs = 15_000): Promise<TunnelStatus> {
    this.port = port;
    this.enabled = true;
    if (this.cloudMode) {
      const envUrl = resolveEnvPublicUrl();
      if (envUrl) this.url = envUrl;
      this.state = 'live';
      this.lastError = null;
      if (this.url) this.persistUrl(this.url);
      this.ensureWatchdog();
      return this.status();
    }

    this.ensureWatchdog();
    if (this.state === 'live' && this.url && this.proc) return this.status();
    if (this.proc) return this.waitForLive(waitMs);

    const bin = resolveCloudflaredBin();
    if (!bin) {
      this.state = 'error';
      this.lastError = 'Binary cloudflared.exe belum ditemukan di folder bin/.';
      return this.status();
    }

    this.spawnTunnel(bin);
    return this.waitForLive(waitMs);
  }

  /** Force-recycle `cloudflared` to mint a brand-new working `trycloudflare.com` URL. */
  async restart(waitMs = 15_000): Promise<TunnelStatus> {
    if (this.cloudMode) {
      return this.start(this.port, waitMs);
    }
    const p = this.port;
    this.killCurrentProc();
    this.enabled = true;
    this.state = 'starting';
    this.url = null;
    this.persistUrl(null);
    return this.start(p, waitMs);
  }

  /**
   * Verify right now that the current public URL actually resolves over HTTPS;
   * if dead (`NXDOMAIN` / 530 / timeout), automatically mints a fresh tunnel and waits for it!
   */
  async ensureReachable(waitMs = 15_000): Promise<TunnelStatus> {
    if (!this.enabled) return this.status();
    if (this.cloudMode) {
      const envUrl = resolveEnvPublicUrl();
      if (envUrl && this.url !== envUrl) {
        this.url = envUrl;
        this.persistUrl(envUrl);
      }
      this.state = 'live';
      if (this.url) {
        const ok = await this.probePublicHealth(this.url);
        if (ok) this.lastVerifiedAt = new Date().toISOString();
      }
      return this.status();
    }
    if (!this.url || !this.proc || this.state !== 'live') {
      return this.start(this.port, waitMs);
    }
    // Give newly minted URLs 12s for Cloudflare DNS edge propagation before declaring dead
    if (Date.now() - this.tunnelStartedAtMs < 12_000) {
      return this.status();
    }
    const alive = await this.probePublicHealth(this.url);
    if (alive) return this.status();

    this.log(`public URL ${this.url} unreachable (stale DNS/tunnel); auto-healing fresh link...`);
    return this.restart(waitMs);
  }

  stop(): TunnelStatus {
    this.enabled = false;
    if (this.watchdogTimer) {
      clearInterval(this.watchdogTimer);
      this.watchdogTimer = null;
    }
    if (this.restartTimer) {
      clearTimeout(this.restartTimer);
      this.restartTimer = null;
    }
    this.killCurrentProc();
    this.state = 'stopped';
    if (!this.cloudMode) {
      this.url = null;
    }
    this.persistUrl(null);
    return this.status();
  }

  private killCurrentProc(): void {
    if (this.restartTimer) {
      clearTimeout(this.restartTimer);
      this.restartTimer = null;
    }
    if (this.proc) {
      const p = this.proc;
      this.proc = null;
      try {
        p.kill();
      } catch {
        /* ignore */
      }
    }
  }

  private ensureWatchdog(): void {
    if (this.watchdogTimer) return;
    this.lastWatchdogWallMs = Date.now();
    this.watchdogTimer = setInterval(() => {
      void this.runWatchdogTick();
    }, WATCHDOG_INTERVAL_MS);
    this.watchdogTimer.unref?.();
  }

  private async runWatchdogTick(): Promise<void> {
    if (!this.enabled || this.healing) return;
    if (this.cloudMode) {
      if (!this.url) return;
      this.healing = true;
      try {
        const ok = await this.probePublicHealth(this.url);
        if (ok) this.lastVerifiedAt = new Date().toISOString();
      } finally {
        this.healing = false;
      }
      return;
    }
    const now = Date.now();
    const elapsed = now - this.lastWatchdogWallMs;
    this.lastWatchdogWallMs = now;
    const wokeFromSleep = elapsed > SLEEP_JUMP_THRESHOLD_MS;

    if (!this.url || this.state !== 'live' || !this.proc) return;
    // Allow 15s initial DNS propagation for a freshly created tunnel
    if (!wokeFromSleep && now - this.tunnelStartedAtMs < 15_000) return;

    this.healing = true;
    try {
      const ok = await this.probePublicHealth(this.url);
      if (ok) {
        this.consecutiveProbeFailures = 0;
        this.lastVerifiedAt = new Date().toISOString();
        return;
      }
      this.consecutiveProbeFailures++;
      this.log(
        `tunnel health probe failed (${this.consecutiveProbeFailures}x${wokeFromSleep ? ', post-sleep' : ''}) for ${this.url}`,
      );
      if (wokeFromSleep || this.consecutiveProbeFailures >= 2) {
        this.consecutiveProbeFailures = 0;
        this.log('recycling dead cloudflared tunnel to obtain a fresh live URL...');
        await this.restart(15_000);
      }
    } finally {
      this.healing = false;
    }
  }

  private async probePublicHealth(baseUrl: string): Promise<boolean> {
    try {
      const res = await fetch(`${baseUrl}/health`, {
        signal: AbortSignal.timeout(6_000),
        headers: { 'cache-control': 'no-cache' },
      });
      return res.status === 200;
    } catch {
      return false;
    }
  }

  private waitForLive(waitMs: number): Promise<TunnelStatus> {
    const deadline = Date.now() + waitMs;
    return new Promise((resolve) => {
      const iv = setInterval(() => {
        if (this.state === 'live' || this.state === 'error' || !this.enabled || Date.now() >= deadline) {
          clearInterval(iv);
          resolve(this.status());
        }
      }, 150);
    });
  }

  private spawnTunnel(bin: string): void {
    this.state = 'starting';
    this.url = null;
    this.lastError = null;
    this.consecutiveProbeFailures = 0;

    const child = spawn(
      bin,
      [
        'tunnel',
        '--url',
        `http://127.0.0.1:${this.port}`,
        '--protocol',
        'http2',
        '--no-autoupdate',
      ],
      {
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      },
    );
    this.proc = child;

    const onChunk = (buf: Buffer): void => {
      const text = buf.toString('utf8');
      const m = TRYCLOUDFLARE_RE.exec(text);
      if (m?.[0] && this.url !== m[0]) {
        this.url = m[0];
        this.state = 'live';
        this.tunnelStartedAtMs = Date.now();
        this.lastVerifiedAt = new Date().toISOString();
        this.lastError = null;
        this.persistUrl(this.url);
        this.log(`public share URL ready: ${this.url}`);
      }
    };

    child.stdout?.on('data', onChunk);
    child.stderr?.on('data', onChunk);

    child.once('error', (err) => {
      this.lastError = err.message;
      this.state = 'error';
      if (this.proc === child) this.proc = null;
      this.log(`cloudflared error: ${err.message}`);
    });

    child.once('exit', (code) => {
      if (this.proc !== child) return;
      this.proc = null;
      if (!this.enabled) {
        this.state = 'stopped';
        this.url = null;
        return;
      }
      this.log(`cloudflared exited (code ${String(code)}), reconnecting in 3s...`);
      this.state = 'starting';
      this.url = null;
      this.restartTimer = setTimeout(() => {
        this.restartTimer = null;
        const b = resolveCloudflaredBin();
        if (this.enabled && b) this.spawnTunnel(b);
      }, 3000);
      this.restartTimer.unref?.();
    });
  }

  private persistUrl(url: string | null): void {
    try {
      writeFileSync(
        path.join(this.authDir, 'public-url.json'),
        JSON.stringify({ url, updatedAt: new Date().toISOString() }, null, 2),
        'utf8',
      );
    } catch {
      /* best effort */
    }
  }
}
