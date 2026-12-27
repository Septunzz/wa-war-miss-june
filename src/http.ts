#!/usr/bin/env node
/**
 * HTTP transport for wa-mcp: one daemon owns the WhatsApp session, many MCP
 * clients share it.
 *
 * Why this exists: a Baileys session is one WhatsApp device link, and WhatsApp
 * allows one live connection per linked device. Over stdio every agent spawns
 * its own server, so only the first one holds the session and the rest fall
 * back to read-only. Here a single process holds the session and serves every
 * agent over http://127.0.0.1:<port>/mcp.
 *
 * The daemon exits once the last client disconnects, unless a live listener
 * keeps it alive (webhook mode) or --always-on is passed.
 */
import http from 'node:http';
import { randomUUID } from 'node:crypto';
import { rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { AddressInfo } from 'node:net';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { defaultAuthDir, liveRuntime } from './auth.js';
import { baileysFactory } from './baileys.js';
import { WaClient } from './client.js';
import { createCodeModeServer } from './codemode.js';
import { DASHBOARD_HTML } from './dashboard.js';
import { WaError, fail, ok, toEnvelope } from './errors.js';
import { resolveRecipient, WaScheduler } from './scheduler.js';
import type { RepeatMode } from './scheduler.js';
import { attachSelfCommands } from './selfcmd.js';
import { createServer } from './server.js';
import { openStore } from './sqlstore.js';
import { isDirectLocalhost, SESSION_COOKIE, TenantManager } from './tenants.js';
import { isCloudHostingEnv, TunnelManager } from './tunnel.js';
import { WebhookSink } from './webhook.js';

export const DEFAULT_PORT = 8765;
export const DEFAULT_IDLE_MS = 60_000;
const SWEEP_MS = 5_000;
/**
 * A session with no traffic for this long is treated as dead and dropped.
 * Bridges send a ping every 30 s, so 90 s means three missed beats.
 */
const DEFAULT_STALE_MS = 90_000;
export const PID_FILE = 'httpd.pid';

/**
 * The daemon's lifecycle in one place, because it has three independent exit
 * conditions and they interact:
 *
 *   1. A session is stale  — no traffic for `staleMs`. Dropped by the sweep.
 *   2. The daemon is idle  — zero sessions for `idleMs`. Triggers shutdown.
 *   3. A signal arrives    — SIGINT/SIGTERM/stdin close. Immediate shutdown.
 *
 * Two things override (2): `--always-on`, and a configured webhook URL (a live
 * push target needs the daemon up even when no agent is attached). Without those
 * overrides the daemon is a short-lived sidecar that costs nothing when unused.
 */

export interface HttpOptions {
  host: string;
  port: number;
  idleMs: number;
  staleMs: number;
  authDir: string;
  alwaysOn: boolean;
  cloudMode: boolean;
}

export function parseArgs(argv: string[]): HttpOptions {
  const cloudMode = isCloudHostingEnv() || Boolean(process.env['PORT']?.trim());
  const envPort = Number(process.env['PORT']);
  const opts: HttpOptions = {
    host: (process.env['HOST'] ?? '').trim() || (cloudMode ? '0.0.0.0' : '127.0.0.1'),
    port: Number.isFinite(envPort) && envPort > 0 ? envPort : DEFAULT_PORT,
    idleMs: DEFAULT_IDLE_MS,
    staleMs: DEFAULT_STALE_MS,
    authDir: defaultAuthDir(),
    alwaysOn: cloudMode,
    cloudMode,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const next = argv[i + 1];
    if (arg === '--host' && next !== undefined) {
      opts.host = next.trim() || opts.host;
      if (opts.host === '0.0.0.0' || opts.host === '::') opts.cloudMode = true;
      i++;
    } else if (arg === '--port' && next !== undefined) {
      opts.port = Number(next);
      i++;
    } else if (arg === '--idle-ms' && next !== undefined) {
      opts.idleMs = Number(next);
      i++;
    } else if (arg === '--stale-ms' && next !== undefined) {
      opts.staleMs = Number(next);
      i++;
    } else if (arg === '--auth-dir' && next !== undefined) {
      opts.authDir = path.resolve(next);
      i++;
    } else if (arg === '--always-on') {
      opts.alwaysOn = true;
    } else if (arg === '--cloud') {
      opts.cloudMode = true;
      opts.alwaysOn = true;
      if (opts.host === '127.0.0.1') opts.host = '0.0.0.0';
    }
  }
  if (!Number.isFinite(opts.port) || opts.port <= 0) opts.port = DEFAULT_PORT;
  if (!Number.isFinite(opts.idleMs) || opts.idleMs < 0) opts.idleMs = DEFAULT_IDLE_MS;
  if (!Number.isFinite(opts.staleMs) || opts.staleMs < 0) opts.staleMs = DEFAULT_STALE_MS;
  return opts;
}

interface Session {
  transport: StreamableHTTPServerTransport;
  server: McpServer;
  id: string | undefined;
  lastSeen: number;
}

const log = (msg: string): void => {
  process.stderr.write('[wa-mcp-http] ' + msg + String.fromCharCode(10));
};

// Never let a transient Baileys or network rejection bring down the 24/7 daemon.
process.on('uncaughtException', (err) => log('uncaughtException: ' + (err.stack ?? err.message)));
process.on('unhandledRejection', (reason) => log('unhandledRejection: ' + String(reason)));

const MAX_BODY_BYTES = 64 * 1024;

async function readBody(req: http.IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const b = chunk as Buffer;
    total += b.length;
    if (total > MAX_BODY_BYTES) return undefined;
    chunks.push(b);
  }
  if (chunks.length === 0) return undefined;
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    return undefined;
  }
}

function isInitialize(body: unknown): boolean {
  if (typeof body !== 'object' || body === null) return false;
  return (body as { method?: unknown }).method === 'initialize';
}

export async function startHttpServer(opts: HttpOptions): Promise<void> {
  const { authDir } = opts;
  // A live session holder means another server already owns the device link.
  const other = liveRuntime(authDir);
  if (other) {
    log('another server (pid ' + other.pid + ') holds this session; refusing to start');
    process.exit(1);
  }

  const client = new WaClient({
    authDir,
    factory: baileysFactory,
    store: openStore(authDir),
    log,
    publishRuntime: true,
    webhook: new WebhookSink({ log }),
  });
  const scheduler = new WaScheduler(client, { authDir, log, autoStart: true });
  const detachSelfCmd = attachSelfCommands(client, scheduler, log);

  const workspacesDir = path.resolve(authDir, '..', 'workspaces');
  const tenants = new TenantManager({
    workspacesDir,
    ownerRuntime: { authDir, client, scheduler },
    factory: baileysFactory,
    clock: scheduler.clock,
    log,
  });
  tenants.restoreActiveGuests();
  const tunnel = new TunnelManager({ authDir, cloudMode: opts.cloudMode, log });

  const sessions = new Map<string, Session>();
  let idleSince: number | undefined;
  let closing = false;

  const shutdown = async (reason: string): Promise<void> => {
    if (closing) return;
    closing = true;
    log('stopping: ' + reason);
    tunnel.stop();
    detachSelfCmd();
    scheduler.stop();
    await tenants.stopAllGuests();
    for (const session of sessions.values()) {
      try {
        await session.transport.close();
        await session.server.close();
      } catch {
        /* best effort */
      }
    }
    sessions.clear();
    try {
      rmSync(path.join(authDir, PID_FILE), { force: true });
    } catch {
      /* best effort */
    }
    await client.stop().catch(() => undefined);
    process.exit(0);
  };

  const sendJson = (res: http.ServerResponse, code: number, payload: unknown): void => {
    res.writeHead(code, { 'content-type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify(payload));
  };

  const renderQrDataUrl = async (qrText: string | null): Promise<string | null> => {
    if (!qrText) return null;
    try {
      const mod = (await import('qrcode' as string)) as {
        toDataURL?: (t: string, o?: unknown) => Promise<string>;
        default?: { toDataURL?: (t: string, o?: unknown) => Promise<string> };
      };
      const fn = mod.toDataURL ?? mod.default?.toDataURL;
      if (typeof fn !== 'function') return null;
      return await fn(qrText, { margin: 2, width: 260 });
    } catch {
      return null;
    }
  };

  const clientIpKey = (req: http.IncomingMessage): string => {
    const cf = req.headers['cf-connecting-ip'];
    if (typeof cf === 'string' && cf) return cf;
    const xff = req.headers['x-forwarded-for'];
    if (typeof xff === 'string' && xff) return xff.split(',')[0]?.trim() ?? 'unknown';
    return req.socket?.remoteAddress ?? 'local';
  };

  const isSameOriginWrite = (req: http.IncomingMessage): boolean => {
    const fetchSite = req.headers['sec-fetch-site'];
    if (fetchSite === 'cross-site') return false;
    const origin = req.headers['origin'];
    if (typeof origin === 'string' && origin && origin !== 'null') {
      try {
        const originHost = new URL(origin).host.toLowerCase();
        const reqHost = String(req.headers.host ?? '').toLowerCase();
        if (reqHost && originHost !== reqHost) return false;
      } catch {
        return false;
      }
    }
    return true;
  };

  const server = http.createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    const directLocal = isDirectLocalhost(req);
    const isHttps = req.headers['x-forwarded-proto'] === 'https' || Boolean(req.headers['cf-ray']);
    if (opts.cloudMode && req.headers.host) {
      tunnel.noteExternalOrigin(`${isHttps ? 'https' : 'http'}://${req.headers.host}`);
    }
    const publicEnabled = tenants.getShareConfig().publicEnabled;
    const isOwnerAuthed = tenants.resolveRequestTenant(req)?.isOwner === true;
    const allowCloudOwnerRecovery =
      opts.cloudMode &&
      (url.pathname === '/health' ||
        (url.pathname === '/' && req.method === 'GET') ||
        (url.pathname === '/api/auth/login' && req.method === 'POST') ||
        (url.pathname === '/api/auth/logout' && req.method === 'POST'));

    // Hard HTTP gate when Owner disables the public share link (never locks out authenticated Owner or cloud Owner login)
    if (!directLocal && !publicEnabled && !isOwnerAuthed && !allowCloudOwnerRecovery) {
      if (url.pathname === '/' && req.method === 'GET') {
        res.writeHead(503, { 'content-type': 'text/html; charset=utf-8' });
        res.end(
          '<!DOCTYPE html><html lang="id"><head><meta charset="UTF-8"/><meta name="viewport" content="width=device-width,initial-scale=1"/><title>Link Publik Nonaktif</title></head>' +
            '<body style="background:#070d19;color:#f1f5f9;font-family:system-ui,sans-serif;display:grid;place-items:center;min-height:90vh;margin:0;padding:20px;text-align:center;">' +
            '<div style="max-width:420px;background:#111a2e;border:1px solid #1f2e4d;border-radius:14px;padding:24px;">' +
            '<h2 style="margin-top:0;">⏸️ Link Publik Sedang Dinonaktifkan</h2>' +
            '<p style="color:#94a3b8;line-height:1.5;">Pemilik server sedang mematikan akses publik sementara. Hubungi pemilik link jika ingin mengakses ruang jadwal WA kamu.</p>' +
            '</div></body></html>',
        );
        return;
      }
      sendJson(res, 503, fail(new WaError('INVALID_ARGUMENT', 'Link publik sedang dinonaktifkan oleh pemilik server.')));
      return;
    }

    // CSRF protection for state-mutating browser API requests
    if (
      url.pathname.startsWith('/api/') &&
      (req.method === 'POST' || req.method === 'PATCH' || req.method === 'PUT' || req.method === 'DELETE') &&
      !isSameOriginWrite(req)
    ) {
      sendJson(res, 403, fail(new WaError('INVALID_ARGUMENT', 'Cross-origin request ditolak (CSRF protection).')));
      return;
    }

    if (url.pathname === '/' && req.method === 'GET') {
      res.writeHead(200, {
        'content-type': 'text/html; charset=utf-8',
        'x-frame-options': 'DENY',
        'x-content-type-options': 'nosniff',
      });
      res.end(DASHBOARD_HTML);
      return;
    }

    if (url.pathname === '/health') {
      sendJson(res, 200, {
        ok: true,
        pid: process.pid,
        sessions: sessions.size,
        pendingSchedules: scheduler.list('pending').pending_count,
        publicUrl: directLocal ? tunnel.status().url : undefined,
      });
      return;
    }

    if (url.pathname === '/api/internal/ensure-link' && req.method === 'POST') {
      if (!directLocal) {
        sendJson(res, 403, fail(new WaError('INVALID_ARGUMENT', 'Localhost only.')));
        return;
      }
      void (async () => {
        const shareCfg = tenants.getShareConfig();
        const tun = shareCfg.publicEnabled ? await tunnel.ensureReachable(14_000) : tunnel.status();
        sendJson(res, 200, ok({ url: tun.url, publicEnabled: shareCfg.publicEnabled, inviteCode: shareCfg.inviteCode }));
      })();
      return;
    }

    // ---- Auth Endpoints (Public & Local) -----------------------------------
    if (url.pathname === '/api/auth/register' && req.method === 'POST') {
      void (async () => {
        const body = ((await readBody(req)) ?? {}) as Record<string, unknown>;
        const env = await toEnvelope(async () => {
          const { runtime, token } = tenants.register({
            username: String(body['username'] ?? ''),
            ...(typeof body['displayName'] === 'string' ? { displayName: body['displayName'] } : {}),
            pin: String(body['pin'] ?? ''),
            ...(typeof body['inviteCode'] === 'string' ? { inviteCode: body['inviteCode'] } : {}),
            ipKey: clientIpKey(req),
            isExternal: !directLocal,
          });
          res.setHeader('Set-Cookie', tenants.buildSetCookie(token, isHttps));
          return { username: runtime.username, displayName: runtime.displayName, isOwner: runtime.isOwner };
        });
        sendJson(res, env.ok ? 200 : 400, env);
      })();
      return;
    }

    if (url.pathname === '/api/auth/login' && req.method === 'POST') {
      void (async () => {
        const body = ((await readBody(req)) ?? {}) as Record<string, unknown>;
        const env = await toEnvelope(async () => {
          const { runtime, token } = tenants.login({
            username: String(body['username'] ?? ''),
            pin: String(body['pin'] ?? ''),
            ipKey: clientIpKey(req),
            isExternal: !directLocal,
          });
          res.setHeader('Set-Cookie', tenants.buildSetCookie(token, isHttps));
          return { username: runtime.username, displayName: runtime.displayName, isOwner: runtime.isOwner };
        });
        sendJson(res, env.ok ? 200 : 400, env);
      })();
      return;
    }

    if (url.pathname === '/api/auth/logout' && req.method === 'POST') {
      res.setHeader(
        'Set-Cookie',
        `${SESSION_COOKIE}=logged_out; Path=/; Max-Age=86400; HttpOnly; SameSite=Lax${isHttps ? '; Secure' : ''}`,
      );
      sendJson(res, 200, ok({ loggedOut: true }));
      return;
    }

    // ---- Localhost-ONLY MCP Protocol Endpoints -----------------------------
    if (url.pathname === '/mcp' || url.pathname === '/mcp-tools') {
      if (!directLocal) {
        sendJson(res, 403, fail(new WaError('INVALID_ARGUMENT', 'MCP endpoints are restricted to localhost.')));
        return;
      }
      void handleMcp(req, res, url.pathname === '/mcp-tools');
      return;
    }

    // ---- Tenant-Scoped Dashboard & API Endpoints ---------------------------
    const tenant = tenants.resolveRequestTenant(req);
    if (!tenant) {
      sendJson(res, 401, fail(new WaError('INVALID_ARGUMENT', 'Silakan login atau daftar terlebih dahulu.')));
      return;
    }

    if (url.pathname === '/api/state' && req.method === 'GET') {
      void (async () => {
        // Skip expensive PNG QR encoding if any war job is in its final 3.5s launch window
        const qrDataUrl = tenants.isAnyInCriticalWindow()
          ? null
          : await renderQrDataUrl(tenant.client.currentQr);
        const shareCfg = tenants.getShareConfig();
        sendJson(res, 200, {
          ok: true,
          user: {
            id: tenant.id,
            username: tenant.username,
            displayName: tenant.displayName,
            isOwner: tenant.isOwner,
          },
          wa: tenant.client.status(),
          qr_data_url: qrDataUrl,
          pairing_code: tenant.client.currentPairingCode,
          clock: tenant.scheduler.clock.status(),
          pending: tenant.scheduler.list('pending', 50).jobs,
          history: tenant.scheduler.list('history', 10).jobs,
          ...(tenant.isOwner
            ? {
                admin: {
                  tunnel: tunnel.status(),
                  share: {
                    inviteCode: shareCfg.inviteCode,
                    requireInvite: shareCfg.requireInvite,
                    publicEnabled: shareCfg.publicEnabled,
                    ownerUsername: shareCfg.ownerUsername,
                    guestCount: shareCfg.guestCount,
                    maxGuests: shareCfg.maxGuests,
                  },
                  // Reveal Owner PIN to already-authenticated Owner (on direct localhost or Cloud Mode admin panel)
                  ownerPin: directLocal || opts.cloudMode ? shareCfg.ownerPinDisplay : null,
                  guests: tenants.listGuestsForAdmin(),
                },
              }
            : {}),
        });
      })();
      return;
    }

    if (url.pathname === '/api/clock' && req.method === 'GET') {
      void tenant.scheduler.clock
        .sync({ burst: directLocal, minAgeMs: directLocal ? 500 : 5_000 })
        .then((clk) => sendJson(res, 200, { ok: true, data: clk, error: null }));
      return;
    }

    if (url.pathname === '/api/pair' && req.method === 'POST') {
      void (async () => {
        const body = ((await readBody(req)) ?? {}) as Record<string, unknown>;
        const phone = typeof body['phone'] === 'string' && body['phone'].trim() ? body['phone'].trim() : undefined;
        const env = await toEnvelope(async () => {
          const r = await tenant.client.startPairing(phone);
          const qrDataUrl = r.qr ? await renderQrDataUrl(r.qr) : null;
          return { ...r, ...(qrDataUrl ? { qr_data_url: qrDataUrl } : {}) };
        });
        sendJson(res, env.ok ? 200 : 400, env);
      })();
      return;
    }

    if (url.pathname === '/api/unlink' && req.method === 'POST') {
      void toEnvelope(() => tenants.unlinkTenantWhatsapp(tenant)).then((env) =>
        sendJson(res, env.ok ? 200 : 400, env),
      );
      return;
    }

    if (url.pathname === '/api/schedules' && req.method === 'GET') {
      const filterParam = url.searchParams.get('filter');
      const filter = filterParam === 'history' || filterParam === 'all' ? filterParam : 'pending';
      sendJson(res, 200, { ok: true, data: tenant.scheduler.list(filter, 50), error: null });
      return;
    }

    if (url.pathname === '/api/schedules' && req.method === 'POST') {
      void (async () => {
        const body = ((await readBody(req)) ?? {}) as Record<string, unknown>;
        const env = await toEnvelope(async () => {
          if (!tenant.isOwner && tenant.scheduler.list('pending').pending_count >= 20) {
            throw new WaError('INVALID_ARGUMENT', 'Batas maksimal 20 jadwal aktif per akun.');
          }
          // Block arbitrary server-disk media_path on web requests outside direct localhost!
          const allowLocalMedia = directLocal && tenant.isOwner;
          return tenant.scheduler.schedule({
            to: String(body['to'] ?? ''),
            when: typeof body['when'] === 'number' ? body['when'] : String(body['when'] ?? ''),
            text: String(body['text'] ?? ''),
            war_mode: Boolean(body['war_mode']),
            ...(typeof body['offset_ms'] === 'number' ? { offset_ms: body['offset_ms'] } : {}),
            repeat:
              body['repeat'] === 'daily' || body['repeat'] === 'weekly'
                ? (body['repeat'] as RepeatMode)
                : 'none',
            ...(typeof body['label'] === 'string' && body['label'] ? { label: body['label'] } : {}),
            ...(allowLocalMedia && typeof body['media_path'] === 'string' && body['media_path']
              ? { media_path: body['media_path'] }
              : {}),
            source:
              directLocal && (body['source'] === 'ai' || body['source'] === 'phone' || body['source'] === 'cli')
                ? body['source']
                : 'web',
          });
        });
        sendJson(res, env.ok ? 200 : 400, env);
      })();
      return;
    }

    if (url.pathname.startsWith('/api/schedules/') && (req.method === 'PATCH' || req.method === 'PUT')) {
      const id = decodeURIComponent(url.pathname.slice('/api/schedules/'.length));
      void (async () => {
        const body = ((await readBody(req)) ?? {}) as Record<string, unknown>;
        const env = await toEnvelope(async () =>
          tenant.scheduler.update({
            id,
            ...(typeof body['to'] === 'string' && body['to'].trim() ? { to: body['to'] } : {}),
            ...(typeof body['when'] === 'number' || (typeof body['when'] === 'string' && body['when'].trim())
              ? { when: body['when'] as string | number }
              : {}),
            ...(typeof body['text'] === 'string' ? { text: body['text'] } : {}),
            ...(typeof body['war_mode'] === 'boolean' ? { war_mode: body['war_mode'] } : {}),
            ...(typeof body['offset_ms'] === 'number' && Number.isFinite(body['offset_ms'])
              ? { offset_ms: body['offset_ms'] }
              : {}),
            ...(body['repeat'] === 'none' || body['repeat'] === 'daily' || body['repeat'] === 'weekly'
              ? { repeat: body['repeat'] as RepeatMode }
              : {}),
            ...(typeof body['label'] === 'string' ? { label: body['label'] } : {}),
          }),
        );
        sendJson(res, env.ok ? 200 : 400, env);
      })();
      return;
    }

    if (url.pathname.startsWith('/api/schedules/') && req.method === 'DELETE') {
      const id = decodeURIComponent(url.pathname.slice('/api/schedules/'.length));
      void toEnvelope(async () => tenant.scheduler.cancel(id)).then((env) =>
        sendJson(res, env.ok ? 200 : 400, env),
      );
      return;
    }

    if (url.pathname === '/api/send' && req.method === 'POST') {
      void (async () => {
        const body = ((await readBody(req)) ?? {}) as Record<string, unknown>;
        const env = await toEnvelope(async () => {
          const allowLocalMedia = directLocal && tenant.isOwner;
          const { jid } = await resolveRecipient(String(body['to'] ?? ''), tenant.client);
          const input: { text?: string; mediaPath?: string; caption?: string; replyTo?: string; mentions?: string[] } =
            {};
          if (typeof body['text'] === 'string' && body['text']) input.text = body['text'];
          if (allowLocalMedia && typeof body['media_path'] === 'string' && body['media_path']) {
            input.mediaPath = body['media_path'];
          }
          if (typeof body['caption'] === 'string' && body['caption']) input.caption = body['caption'];
          if (typeof body['reply_to'] === 'string' && body['reply_to']) input.replyTo = body['reply_to'];
          if (Array.isArray(body['mentions'])) input.mentions = body['mentions'].map(String);
          return tenant.client.send(jid, input);
        });
        sendJson(res, env.ok ? 200 : 400, env);
      })();
      return;
    }

    // ---- Owner Admin Endpoints ---------------------------------------------
    if (url.pathname === '/api/admin/share' && req.method === 'POST') {
      if (!tenant.isOwner) {
        sendJson(res, 403, fail(new WaError('INVALID_ARGUMENT', 'Khusus Owner.')));
        return;
      }
      void (async () => {
        const body = ((await readBody(req)) ?? {}) as Record<string, unknown>;
        const env = await toEnvelope(async () => {
          const updated = tenants.updateShareSettings({
            ...(typeof body['inviteCode'] === 'string' ? { inviteCode: body['inviteCode'] } : {}),
            ...(typeof body['regenerateInvite'] === 'boolean' ? { regenerateInvite: body['regenerateInvite'] } : {}),
            ...(typeof body['requireInvite'] === 'boolean' ? { requireInvite: body['requireInvite'] } : {}),
            ...(typeof body['publicEnabled'] === 'boolean' ? { publicEnabled: body['publicEnabled'] } : {}),
            ...(typeof body['newOwnerPin'] === 'string' ? { newOwnerPin: body['newOwnerPin'] } : {}),
          });
          if (body['restartTunnel'] === true && updated.publicEnabled) {
            await tunnel.restart(12_000);
          } else if (updated.publicEnabled) {
            const addr = server.address() as AddressInfo | null;
            await tunnel.start(addr ? addr.port : opts.port, 8_000);
            void tunnel.ensureReachable(12_000);
          } else {
            tunnel.stop();
          }
          return { share: updated, tunnel: tunnel.status() };
        });
        sendJson(res, env.ok ? 200 : 400, env);
      })();
      return;
    }

    if (url.pathname.startsWith('/api/admin/guests/') && req.method === 'DELETE') {
      if (!tenant.isOwner) {
        sendJson(res, 403, fail(new WaError('INVALID_ARGUMENT', 'Khusus Owner.')));
        return;
      }
      const guestId = decodeURIComponent(url.pathname.slice('/api/admin/guests/'.length));
      void toEnvelope(() => tenants.deleteGuest(guestId)).then((env) =>
        sendJson(res, env.ok ? 200 : 400, env),
      );
      return;
    }

    sendJson(res, 404, { error: 'not found' });
  });

  async function handleMcp(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    fullTools: boolean,
  ): Promise<void> {
    // Session routing: the SDK sends its session id as a header on every request
    // after the first. A known id goes straight to its transport. An unknown or
    // absent id must be an `initialize` — anything else is a client that lost
    // its session (typically a daemon restart), so answer 400 and let it retry
    // rather than silently opening a second transport.
    const sessionId = req.headers['mcp-session-id'];
    if (typeof sessionId === 'string') {
      const existing = sessions.get(sessionId);
      if (existing) {
        existing.lastSeen = Date.now();
        await existing.transport.handleRequest(req, res);
        return;
      }
    }

    const body = await readBody(req);
    if (!isInitialize(body)) {
      res.writeHead(400, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'unknown session; send initialize first' }));
      return;
    }

    const mcpServer = fullTools
      ? createServer(client, scheduler)
      : createCodeModeServer(client, { authDir, scheduler });
    let entry: Session | undefined;
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: () => randomUUID(),
      enableJsonResponse: true,
      onsessioninitialized: (id: string) => {
        if (!entry) return;
        entry.id = id;
        sessions.set(id, entry);
        idleSince = undefined;
        log('client connected: ' + id + ' (sessions ' + sessions.size + ')');
      },
    });
    entry = { transport, server: mcpServer, id: undefined, lastSeen: Date.now() };

    transport.onclose = () => {
      if (entry && entry.id) sessions.delete(entry.id);
      log('client disconnected' + (entry && entry.id ? ': ' + entry.id : '') + ' (sessions ' + sessions.size + ')');
    };

    await mcpServer.connect(transport);
    await transport.handleRequest(req, res, body);
  }

  await new Promise<void>((resolve, reject) => {
    server.once('error', (err: NodeJS.ErrnoException) => {
      // Two agents starting at once can race to spawn the daemon. The loser
      // exits quietly; the winner keeps serving.
      if (err.code === 'EADDRINUSE') {
        log('port ' + opts.port + ' is already in use, another daemon is serving it');
        process.exit(0);
      }
      reject(err);
    });
    server.listen(opts.port, opts.host, () => {
      resolve();
    });
  });

  const address = server.address() as AddressInfo | null;
  const port = address ? address.port : opts.port;
  try {
    writeFileSync(path.join(authDir, PID_FILE), String(process.pid));
  } catch {
    /* best effort */
  }
  log('listening on http://' + opts.host + ':' + port + ' (pid ' + process.pid + ')');
  log('auth dir: ' + authDir);
  if (opts.cloudMode) {
    const shareCfg = tenants.getShareConfig();
    const pinFromEnv = Boolean(process.env['WA_OWNER_PIN']?.trim());
    log(
      `CLOUD 24/7 MODE ACTIVE | Owner Username: "${shareCfg.ownerUsername}" | ` +
        (pinFromEnv ? 'Owner PIN: (from WA_OWNER_PIN env)' : `Initial Owner PIN: "${shareCfg.ownerPinDisplay}"`) +
        ` | Invite Code: "${shareCfg.inviteCode}"`,
    );
  }
  if (opts.alwaysOn) log('always-on: the daemon will not exit on idle');

  // The WhatsApp socket connects lazily on the first wa.* call, so the daemon
  // is ready for clients before WhatsApp is.
  client.start().catch((err: unknown) => log('start failed: ' + String(err)));

  if (opts.alwaysOn && tenants.getShareConfig().publicEnabled) {
    void tunnel.start(port, 500);
  }

  const sweep = setInterval(() => {
    const now = Date.now();
    for (const [id, session] of sessions) {
      if (now - session.lastSeen > opts.staleMs) {
        log('dropping stale session ' + id);
        sessions.delete(id);
        void session.transport.close().catch(() => undefined);
      }
    }
    if (opts.alwaysOn || tenants.hasAnyPendingSchedules()) return;
    if (sessions.size > 0) {
      idleSince = undefined;
      return;
    }
    if (idleSince === undefined) {
      idleSince = now;
      return;
    }
    if (now - idleSince >= opts.idleMs) {
      clearInterval(sweep);
      void shutdown('idle for ' + opts.idleMs + 'ms with no clients');
    }
  }, SWEEP_MS);

  const stop = (): void => {
    clearInterval(sweep);
    void shutdown('signal');
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
}

async function main(): Promise<void> {
  const opts = parseArgs(process.argv.slice(2));
  if (process.env['WA_MCP_WEBHOOK_URL']) {
    // A live webhook target needs the daemon up even with no clients.
    opts.alwaysOn = true;
  }
  await startHttpServer(opts);
}

const entry = process.argv[1] ? path.resolve(process.argv[1]) : '';
if (entry === path.resolve(fileURLToPath(import.meta.url))) {
  main().catch((err: unknown) => {
    process.stderr.write('[wa-mcp-http] fatal: ' + String(err) + String.fromCharCode(10));
    process.exit(1);
  });
}
