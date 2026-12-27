import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import type http from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { ClockSync } from '../src/ntp.js';
import { WaScheduler } from '../src/scheduler.js';
import { executeSelfCommand } from '../src/selfcmd.js';
import { isDirectLocalhost, SESSION_COOKIE, TenantManager } from '../src/tenants.js';
import { TunnelManager } from '../src/tunnel.js';
import { FakeSocket, makeHarness } from './helpers.js';

function fakeReq(opts: {
  remoteAddress?: string;
  host?: string;
  headers?: Record<string, string>;
  cookie?: string;
}): http.IncomingMessage {
  return {
    socket: { remoteAddress: opts.remoteAddress ?? '127.0.0.1' },
    headers: {
      host: opts.host ?? '127.0.0.1:8765',
      ...(opts.cookie ? { cookie: opts.cookie } : {}),
      ...(opts.headers ?? {}),
    },
  } as unknown as http.IncomingMessage;
}

describe('Multi-user TenantManager security, PIN revocation, public gate & isolation', () => {
  it('distinguishes genuine localhost from Cloudflare / reverse-proxied requests', () => {
    expect(isDirectLocalhost(fakeReq({}))).toBe(true);
    expect(isDirectLocalhost(fakeReq({ host: 'localhost:8765' }))).toBe(true);
    expect(isDirectLocalhost(fakeReq({ headers: { 'cf-connecting-ip': '1.2.3.4' } }))).toBe(false);
    expect(isDirectLocalhost(fakeReq({ headers: { 'cf-ray': 'abc' } }))).toBe(false);
    expect(isDirectLocalhost(fakeReq({ headers: { 'x-forwarded-for': '1.2.3.4' } }))).toBe(false);
    expect(isDirectLocalhost(fakeReq({ host: 'demo-app.trycloudflare.com' }))).toBe(false);
  });

  it('enforces invite codes, revokes tokens on PIN change, blocks public traffic when disabled, and protects !link', async () => {
    const nowMs = Date.UTC(2026, 11, 26, 5, 0, 0, 0);
    const repoRoot = mkdtempSync(path.join(tmpdir(), 'wa-root-'));
    const ownerAuthDir = path.join(repoRoot, 'auth');
    const workspacesDir = path.join(repoRoot, 'workspaces');
    mkdirSync(ownerAuthDir, { recursive: true });

    const ownerH = makeHarness(true, { now: () => nowMs, authDir: ownerAuthDir });
    await ownerH.client.start();
    const clock = new ClockSync({ localNow: () => nowMs, disableNetwork: true });
    const ownerSched = new WaScheduler(ownerH.client, { authDir: ownerH.authDir, clock });

    const tm = new TenantManager({
      workspacesDir,
      ownerRuntime: { authDir: ownerH.authDir, client: ownerH.client, scheduler: ownerSched },
      factory: async () => ({ sock: new FakeSocket(), saveCreds: async () => undefined }),
      clock,
    });

    const cfg = tm.getShareConfig();
    writeFileSync(
      path.join(ownerAuthDir, 'public-url.json'),
      JSON.stringify({ url: 'https://war-demo.trycloudflare.com' }),
      'utf8',
    );

    // 1. Public visitor with no cookie is NOT auto-logged into Owner!
    const publicReq = fakeReq({ host: 'war-demo.trycloudflare.com', headers: { 'cf-ray': '999' } });
    expect(tm.resolveRequestTenant(publicReq)).toBeNull();

    // 2. Direct localhost auto-resolves to Owner
    expect(tm.resolveRequestTenant(fakeReq({}))?.isOwner).toBe(true);

    // 3. Registration with wrong invite code fails
    expect(() =>
      tm.register({ username: 'budi', pin: '1234', inviteCode: 'SALAH' }),
    ).toThrow(/Kode Undangan salah/);

    // 4. Registration with valid invite code creates isolated guest workspace
    const { runtime: budiRt, token: budiToken } = tm.register({
      username: 'budi',
      displayName: 'Budi Santoso',
      pin: '9876',
      inviteCode: cfg.inviteCode,
    });
    expect(budiRt.isOwner).toBe(false);
    expect(budiRt.authDir).not.toBe(ownerH.authDir);

    // 5. Forged cookie token is rejected; genuine signed token resolves to Budi
    const forged = budiToken.slice(0, -4) + 'ffff';
    expect(
      tm.resolveRequestTenant(
        fakeReq({ host: 'war-demo.trycloudflare.com', headers: { 'cf-ray': '999' }, cookie: `${SESSION_COOKIE}=${forged}` }),
      ),
    ).toBeNull();
    expect(
      tm.resolveRequestTenant(
        fakeReq({ host: 'war-demo.trycloudflare.com', headers: { 'cf-ray': '999' }, cookie: `${SESSION_COOKIE}=${budiToken}` }),
      )?.username,
    ).toBe('budi');

    // 6. Disabling public share immediately blocks authenticated external requests while keeping localhost Owner working
    tm.updateShareSettings({ publicEnabled: false });
    expect(
      tm.resolveRequestTenant(
        fakeReq({ host: 'war-demo.trycloudflare.com', headers: { 'cf-ray': '999' }, cookie: `${SESSION_COOKIE}=${budiToken}` }),
      ),
    ).toBeNull();
    expect(tm.resolveRequestTenant(fakeReq({}))?.isOwner).toBe(true);
    tm.updateShareSettings({ publicEnabled: true });

    // 7. Changing Owner PIN immediately revokes previously issued Owner tokens
    const ownerLogin1 = tm.login({ username: cfg.ownerUsername, pin: cfg.ownerPinDisplay });
    expect(tm.verifyToken(ownerLogin1.token)).toBe('owner');
    tm.updateShareSettings({ newOwnerPin: '654321' });
    expect(tm.verifyToken(ownerLogin1.token)).toBeNull();
    const ownerLogin2 = tm.login({ username: cfg.ownerUsername, pin: '654321' });
    expect(tm.verifyToken(ownerLogin2.token)).toBe('owner');

    // 8. !link command: Owner sees full invite link; Guest sees login URL WITHOUT leaking inviteCode!
    const ownerLinkMsg = await executeSelfCommand('!link', ownerH.client, ownerSched);
    expect(ownerLinkMsg).toContain(`?invite=${encodeURIComponent(cfg.inviteCode)}`);
    const guestLinkMsg = await executeSelfCommand('!link', budiRt.client, budiRt.scheduler);
    expect(guestLinkMsg).toContain('https://war-demo.trycloudflare.com');
    expect(guestLinkMsg).not.toContain(cfg.inviteCode);
    expect(guestLinkMsg).not.toContain('127.0.0.1');

    // 9. Schedule isolation & hasAnyPendingSchedules
    await budiRt.scheduler.schedule({ to: '081234567890', when: '28-12-2026 08:00:00', text: 'Pesan Budi' });
    expect(ownerSched.hasPending()).toBe(false);
    expect(tm.hasAnyPendingSchedules()).toBe(true);

    budiRt.scheduler.cancel('J1');
    expect(tm.hasAnyPendingSchedules()).toBe(false);

    await tm.stopAllGuests();
    ownerSched.stop();
  });

  it('supports 24/7 Cloud Mode: env Owner PIN bootstrap, permanent cloud URL detection, and prevents Owner self-lockout', async () => {
    const prevPin = process.env['WA_OWNER_PIN'];
    const prevUser = process.env['WA_OWNER_USERNAME'];
    const prevInv = process.env['WA_INVITE_CODE'];
    process.env['WA_OWNER_PIN'] = 'cloud999';
    process.env['WA_OWNER_USERNAME'] = 'raihan';
    process.env['WA_INVITE_CODE'] = 'WAR-CLOUD';

    const nowMs = Date.UTC(2026, 11, 27, 15, 0, 0, 0);
    const repoRoot = mkdtempSync(path.join(tmpdir(), 'wa-cloud-'));
    const ownerAuthDir = path.join(repoRoot, 'auth');
    const workspacesDir = path.join(repoRoot, 'workspaces');
    mkdirSync(ownerAuthDir, { recursive: true });

    try {
      const ownerH = makeHarness(true, { now: () => nowMs, authDir: ownerAuthDir });
      await ownerH.client.start();
      const clock = new ClockSync({ localNow: () => nowMs, disableNetwork: true });
      const ownerSched = new WaScheduler(ownerH.client, { authDir: ownerH.authDir, clock });

      const tm = new TenantManager({
        workspacesDir,
        ownerRuntime: { authDir: ownerH.authDir, client: ownerH.client, scheduler: ownerSched },
        factory: async () => ({ sock: new FakeSocket(), saveCreds: async () => undefined }),
        clock,
      });

      const cfg = tm.getShareConfig();
      expect(cfg.ownerUsername).toBe('raihan');
      expect(cfg.ownerPinDisplay).toBe('cloud999');
      expect(cfg.inviteCode).toBe('WAR-CLOUD');

      const { token: guestTok } = tm.register({
        username: 'lidya',
        pin: '4321',
        inviteCode: 'WAR-CLOUD',
        isExternal: true,
      });
      const { token: ownerTok } = tm.login({
        username: 'raihan',
        pin: 'cloud999',
        isExternal: true,
      });

      // Pausing public link on Cloud blocks external Guest sessions & login/register,
      // while NEVER locking out the Cloud Owner!
      tm.updateShareSettings({ publicEnabled: false });
      expect(
        tm.resolveRequestTenant(
          fakeReq({ host: 'wa-war.up.railway.app', headers: { 'x-forwarded-proto': 'https' }, cookie: `${SESSION_COOKIE}=${guestTok}` }),
        ),
      ).toBeNull();
      expect(
        tm.resolveRequestTenant(
          fakeReq({ host: 'wa-war.up.railway.app', headers: { 'x-forwarded-proto': 'https' }, cookie: `${SESSION_COOKIE}=${ownerTok}` }),
        )?.isOwner,
      ).toBe(true);
      expect(() =>
        tm.login({ username: 'lidya', pin: '4321', isExternal: true }),
      ).toThrow(/dinonaktifkan sementara/);
      expect(tm.login({ username: 'raihan', pin: 'cloud999', isExternal: true }).runtime.isOwner).toBe(true);

      // TunnelManager in Cloud Mode persists incoming cloud domain without needing cloudflared.exe
      const tun = new TunnelManager({ authDir: ownerAuthDir, cloudMode: true });
      await tun.start(8765);
      tun.noteExternalOrigin('https://wa-war.up.railway.app');
      expect(tun.status().cloud_mode).toBe(true);
      expect(tun.status().state).toBe('live');
      expect(tun.status().url).toBe('https://wa-war.up.railway.app');
      tun.stop();

      await tm.stopAllGuests();
      ownerSched.stop();
    } finally {
      if (prevPin === undefined) delete process.env['WA_OWNER_PIN'];
      else process.env['WA_OWNER_PIN'] = prevPin;
      if (prevUser === undefined) delete process.env['WA_OWNER_USERNAME'];
      else process.env['WA_OWNER_USERNAME'] = prevUser;
      if (prevInv === undefined) delete process.env['WA_INVITE_CODE'];
      else process.env['WA_INVITE_CODE'] = prevInv;
    }
  });
});
