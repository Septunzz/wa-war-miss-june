/**
 * Multi-User Workspace & Auth Manager (`TenantManager`).
 *
 * Allows the owner to safely share the Web Dashboard URL with friends:
 * - Every friend registers/logs in with Username + PIN (scrypt hashed, HMAC-signed cookie with PIN-version revocation)
 * - Every friend gets an isolated `workspaces/<username>/auth` directory with their OWN
 *   WhatsApp pairing, contacts store, Millisecond War Scheduler, and Self-Chat `!menu` bot
 * - Smart cross-tenant micro-staggering (+25ms steps ONLY when multiple guests target the exact
 *   same recipient in the same second; Owner always fires first with +0ms extra!)
 * - Nobody can ever see or send from the Owner's WhatsApp or another user's workspace
 * - Localhost MCP (`/mcp`, `/mcp-tools`) remains strictly locked to 127.0.0.1
 */
import { createHmac, randomBytes, scryptSync, timingSafeEqual } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import type http from 'node:http';
import path from 'node:path';
import { clearSession, isRegistered } from './auth.js';
import { WaClient } from './client.js';
import type { SocketFactory } from './client.js';
import { WaError } from './errors.js';
import type { ClockSync } from './ntp.js';
import { WaScheduler } from './scheduler.js';
import type { ScheduledJob } from './scheduler.js';
import { attachSelfCommands } from './selfcmd.js';
import { openStore } from './sqlstore.js';

export const SESSION_COOKIE = 'wa_sched_sess';
const SESSION_TTL_MS = 7 * 86_400_000; // 7 days
const USERNAME_RE = /^[a-z0-9_-]{3,24}$/;

export interface ShareConfig {
  secretHex: string;
  inviteCode: string;
  requireInvite: boolean;
  publicEnabled: boolean;
  ownerUsername: string;
  ownerSaltHex: string;
  ownerPinHashHex: string;
  ownerPinDisplay: string;
  ownerPinVersion?: number;
  maxGuests: number;
}

export interface GuestRecord {
  id: string;
  displayName: string;
  saltHex: string;
  pinHashHex: string;
  pinVersion?: number;
  createdAt: string;
}

export interface TenantRuntime {
  id: string;
  username: string;
  displayName: string;
  isOwner: boolean;
  authDir: string;
  client: WaClient;
  scheduler: WaScheduler;
  detachSelfCmd?: () => void;
}

function hashPin(pin: string, saltHex: string): string {
  return scryptSync(pin, Buffer.from(saltHex, 'hex'), 32).toString('hex');
}

function verifyPin(pin: string, saltHex: string, expectedHashHex: string): boolean {
  const actual = Buffer.from(hashPin(pin, saltHex), 'hex');
  const expected = Buffer.from(expectedHashHex, 'hex');
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

function generateShortCode(len = 6): string {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  const bytes = randomBytes(len);
  let out = '';
  for (let i = 0; i < len; i++) {
    out += alphabet[(bytes[i] ?? 0) % alphabet.length];
  }
  return out;
}

function generateNumericPin(len = 6): string {
  const bytes = randomBytes(len);
  let out = '';
  for (let i = 0; i < len; i++) {
    out += String((bytes[i] ?? 0) % 10);
  }
  return out;
}

/**
 * True ONLY when the HTTP request arrived directly from the local machine
 * without passing through Cloudflare Tunnel or any reverse proxy.
 */
export function isDirectLocalhost(req: http.IncomingMessage): boolean {
  const remote = req.socket?.remoteAddress ?? '';
  const isLoopback = remote === '127.0.0.1' || remote === '::1' || remote === '::ffff:127.0.0.1';
  if (!isLoopback) return false;

  // Cloudflare Quick Tunnel & standard reverse proxies always inject these headers
  const proxyHeaders = [
    'cf-connecting-ip',
    'cf-ray',
    'cf-visitor',
    'x-forwarded-for',
    'x-forwarded-host',
    'x-forwarded-proto',
    'forwarded',
  ];
  for (const h of proxyHeaders) {
    if (req.headers[h] !== undefined) return false;
  }

  const host = String(req.headers.host ?? '');
  if (host && !/^(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/i.test(host)) {
    return false;
  }
  return true;
}

export function parseCookies(cookieHeader: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!cookieHeader) return out;
  for (const part of cookieHeader.split(';')) {
    const eq = part.indexOf('=');
    if (eq < 0) continue;
    const k = part.slice(0, eq).trim();
    const v = part.slice(eq + 1).trim();
    if (k) out[k] = decodeURIComponent(v);
  }
  return out;
}

export interface TenantManagerOptions {
  workspacesDir: string;
  ownerRuntime: {
    authDir: string;
    client: WaClient;
    scheduler: WaScheduler;
  };
  factory: SocketFactory;
  clock: ClockSync;
  log?: (msg: string) => void;
}

export class TenantManager {
  private readonly workspacesDir: string;
  private readonly configPath: string;
  private readonly usersPath: string;
  private readonly factory: SocketFactory;
  private readonly clock: ClockSync;
  private readonly log: (msg: string) => void;
  private config: ShareConfig;
  private guests: GuestRecord[] = [];
  private readonly runtimes = new Map<string, TenantRuntime>();
  private readonly loginFailures = new Map<string, { count: number; resetAt: number }>();

  constructor(opts: TenantManagerOptions) {
    this.workspacesDir = path.resolve(opts.workspacesDir);
    mkdirSync(this.workspacesDir, { recursive: true });
    this.configPath = path.join(this.workspacesDir, 'config.json');
    this.usersPath = path.join(this.workspacesDir, 'users.json');
    this.factory = opts.factory;
    this.clock = opts.clock;
    this.log = opts.log ?? (() => undefined);

    this.config = this.loadOrInitConfig();
    this.guests = this.loadGuests();

    this.runtimes.set('owner', {
      id: 'owner',
      username: this.config.ownerUsername,
      displayName: 'Raihan (Owner)',
      isOwner: true,
      authDir: opts.ownerRuntime.authDir,
      client: opts.ownerRuntime.client,
      scheduler: opts.ownerRuntime.scheduler,
    });
  }

  private loadOrInitConfig(): ShareConfig {
    const envUserRaw = (process.env['WA_OWNER_USERNAME'] ?? '').trim().toLowerCase();
    const envOwnerUser = USERNAME_RE.test(envUserRaw) && envUserRaw !== 'owner' ? envUserRaw : undefined;
    const envPinRaw = (process.env['WA_OWNER_PIN'] ?? '').trim();
    const envOwnerPin = envPinRaw.length >= 4 && envPinRaw.length <= 32 ? envPinRaw : undefined;
    const envInviteRaw = (process.env['WA_INVITE_CODE'] ?? '').trim();
    const envInvite = envInviteRaw.length >= 3 ? envInviteRaw : undefined;

    if (existsSync(this.configPath)) {
      try {
        const parsed = JSON.parse(readFileSync(this.configPath, 'utf8')) as ShareConfig;
        let dirty = false;
        if (!parsed.ownerPinVersion) {
          parsed.ownerPinVersion = 1;
          dirty = true;
        }
        if (envOwnerUser && parsed.ownerUsername !== envOwnerUser) {
          parsed.ownerUsername = envOwnerUser;
          dirty = true;
        }
        if (envOwnerPin && !verifyPin(envOwnerPin, parsed.ownerSaltHex, parsed.ownerPinHashHex)) {
          const salt = randomBytes(16).toString('hex');
          parsed.ownerSaltHex = salt;
          parsed.ownerPinHashHex = hashPin(envOwnerPin, salt);
          parsed.ownerPinDisplay = envOwnerPin;
          parsed.ownerPinVersion = (parsed.ownerPinVersion ?? 1) + 1;
          dirty = true;
        }
        if (envInvite && parsed.inviteCode !== envInvite) {
          parsed.inviteCode = envInvite;
          dirty = true;
        }
        if (dirty) this.atomicWrite(this.configPath, parsed);
        return parsed;
      } catch {
        /* regenerate if corrupt */
      }
    }
    const ownerSaltHex = randomBytes(16).toString('hex');
    const ownerPin = envOwnerPin ?? generateNumericPin(6);
    const cfg: ShareConfig = {
      secretHex: randomBytes(32).toString('hex'),
      inviteCode: envInvite ?? `WAR-${generateShortCode(4)}`,
      requireInvite: true,
      publicEnabled: true,
      ownerUsername: envOwnerUser ?? 'raihan',
      ownerSaltHex,
      ownerPinHashHex: hashPin(ownerPin, ownerSaltHex),
      ownerPinDisplay: ownerPin,
      ownerPinVersion: 1,
      maxGuests: 25,
    };
    this.atomicWrite(this.configPath, cfg);
    return cfg;
  }

  private loadGuests(): GuestRecord[] {
    if (!existsSync(this.usersPath)) return [];
    try {
      const raw = JSON.parse(readFileSync(this.usersPath, 'utf8')) as unknown;
      return Array.isArray(raw) ? (raw as GuestRecord[]) : [];
    } catch {
      return [];
    }
  }

  private saveConfig(): void {
    this.atomicWrite(this.configPath, this.config);
  }

  private saveGuests(): void {
    this.atomicWrite(this.usersPath, this.guests);
  }

  private atomicWrite(file: string, data: unknown): void {
    mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
    writeFileSync(tmp, JSON.stringify(data, null, 2), 'utf8');
    renameSync(tmp, file);
  }

  /** Boot already-paired or pending-schedule guest workspaces when daemon starts. */
  restoreActiveGuests(): void {
    for (const g of this.guests) {
      const authDir = this.guestAuthDir(g.id);
      const schedFile = path.join(authDir, 'schedules.json');
      if (isRegistered(authDir) || existsSync(schedFile)) {
        try {
          const rt = this.ensureGuestRuntime(g);
          if (isRegistered(authDir)) {
            rt.client.start().catch((err: unknown) => this.log(`guest ${g.id} start failed: ${String(err)}`));
          }
        } catch (err) {
          this.log(`failed restoring guest ${g.id}: ${String(err)}`);
        }
      }
    }
  }

  /** True if Owner OR any active Guest workspace has a pending/sending job. */
  hasAnyPendingSchedules(): boolean {
    for (const rt of this.runtimes.values()) {
      if (rt.scheduler.hasPending()) return true;
    }
    return false;
  }

  /** True if Owner OR any active Guest workspace is within 3.5s of firing a job. */
  isAnyInCriticalWindow(): boolean {
    for (const rt of this.runtimes.values()) {
      if (rt.scheduler.isInCriticalWindow()) return true;
    }
    return false;
  }

  /**
   * Anti-spam / anti-TCP-collision micro-stagger for Guest accounts ONLY:
   * - Owner ALWAYS gets 0ms extra stagger (priority #1).
   * - If a Guest targets a recipient that NOBODY else is targeting within ±1000ms, extra = 0ms!
   * - If multiple accounts (Owner + Guests or multiple Guests) target the EXACT SAME recipient
   *   within ±1000ms from this single home IP, Guests are staggered by +25ms slots (+25ms, +50ms...)
   *   so Meta does not flag identical-millisecond burst automation while everyone still lands in :00!
   */
  private computeGuestStaggerMs(guestId: string, job: ScheduledJob): number {
    const collidingTenants: string[] = [];
    const ownerRt = this.runtimes.get('owner');
    if (
      ownerRt &&
      ownerRt.scheduler
        .peekPendingJobs()
        .some((j) => j.to === job.to && Math.abs(j.fire_at_ms - job.fire_at_ms) <= 1000)
    ) {
      collidingTenants.push('owner');
    }
    for (const g of this.guests) {
      const rt = this.runtimes.get(g.id);
      if (!rt) continue;
      if (
        rt.scheduler
          .peekPendingJobs()
          .some((j) => j.to === job.to && Math.abs(j.fire_at_ms - job.fire_at_ms) <= 1000)
      ) {
        collidingTenants.push(g.id);
      }
    }
    if (collidingTenants.length <= 1) return 0;
    const rank = collidingTenants.indexOf(guestId);
    return rank <= 0 ? 0 : Math.min(250, rank * 25);
  }

  async stopAllGuests(): Promise<void> {
    for (const [id, rt] of this.runtimes) {
      if (id === 'owner') continue;
      rt.detachSelfCmd?.();
      rt.scheduler.stop();
      await rt.client.stop().catch(() => undefined);
    }
  }

  getShareConfig(): {
    inviteCode: string;
    requireInvite: boolean;
    publicEnabled: boolean;
    ownerUsername: string;
    ownerPinDisplay: string;
    guestCount: number;
    maxGuests: number;
  } {
    return {
      inviteCode: this.config.inviteCode,
      requireInvite: this.config.requireInvite,
      publicEnabled: this.config.publicEnabled,
      ownerUsername: this.config.ownerUsername,
      ownerPinDisplay: this.config.ownerPinDisplay,
      guestCount: this.guests.length,
      maxGuests: this.config.maxGuests,
    };
  }

  updateShareSettings(patch: {
    inviteCode?: string;
    regenerateInvite?: boolean;
    requireInvite?: boolean;
    publicEnabled?: boolean;
    newOwnerPin?: string;
  }): ReturnType<TenantManager['getShareConfig']> {
    if (patch.regenerateInvite) {
      this.config.inviteCode = `WAR-${generateShortCode(4)}`;
    } else if (typeof patch.inviteCode === 'string' && patch.inviteCode.trim().length >= 3) {
      this.config.inviteCode = patch.inviteCode.trim();
    }
    if (typeof patch.requireInvite === 'boolean') {
      this.config.requireInvite = patch.requireInvite;
    }
    if (typeof patch.publicEnabled === 'boolean') {
      this.config.publicEnabled = patch.publicEnabled;
    }
    if (typeof patch.newOwnerPin === 'string' && patch.newOwnerPin.trim().length >= 4) {
      const pin = patch.newOwnerPin.trim();
      const salt = randomBytes(16).toString('hex');
      this.config.ownerSaltHex = salt;
      this.config.ownerPinHashHex = hashPin(pin, salt);
      this.config.ownerPinDisplay = pin;
      this.config.ownerPinVersion = (this.config.ownerPinVersion ?? 1) + 1;
    }
    this.saveConfig();
    return this.getShareConfig();
  }

  private guestAuthDir(guestId: string): string {
    if (!USERNAME_RE.test(guestId) || guestId === 'owner') {
      throw new WaError('INVALID_ARGUMENT', 'Username tidak valid.');
    }
    const resolved = path.resolve(this.workspacesDir, guestId, 'auth');
    if (!resolved.startsWith(this.workspacesDir + path.sep)) {
      throw new WaError('INVALID_ARGUMENT', 'Path workspace tidak valid.');
    }
    return resolved;
  }

  private ensureGuestRuntime(guest: GuestRecord): TenantRuntime {
    const existing = this.runtimes.get(guest.id);
    if (existing) return existing;

    const authDir = this.guestAuthDir(guest.id);
    mkdirSync(authDir, { recursive: true });
    const guestLog = (msg: string): void => this.log(`[guest:${guest.id}] ${msg}`);
    const client = new WaClient({
      authDir,
      factory: this.factory,
      store: openStore(authDir),
      log: guestLog,
      publishRuntime: false,
    });
    const scheduler = new WaScheduler(client, {
      authDir,
      clock: this.clock,
      log: guestLog,
      autoStart: true,
      extraOffsetFn: (job) => this.computeGuestStaggerMs(guest.id, job),
    });
    const detachSelfCmd = attachSelfCommands(client, scheduler, guestLog);
    const rt: TenantRuntime = {
      id: guest.id,
      username: guest.id,
      displayName: guest.displayName,
      isOwner: false,
      authDir,
      client,
      scheduler,
      detachSelfCmd,
    };
    this.runtimes.set(guest.id, rt);
    return rt;
  }

  // ---- Tokens & Request Resolution -----------------------------------------

  private currentPinVersion(tenantId: string): number {
    if (tenantId === 'owner') return this.config.ownerPinVersion ?? 1;
    const guest = this.guests.find((g) => g.id === tenantId);
    return guest?.pinVersion ?? 1;
  }

  issueToken(tenantId: string): string {
    const exp = Date.now() + SESSION_TTL_MS;
    const ver = this.currentPinVersion(tenantId);
    const payload = `${tenantId}.${ver}.${exp}`;
    const sig = createHmac('sha256', Buffer.from(this.config.secretHex, 'hex')).update(payload).digest('hex');
    return `${payload}.${sig}`;
  }

  verifyToken(token: string | undefined): string | null {
    if (!token) return null;
    const parts = token.split('.');
    // Support both v2 4-part tokens (`id.ver.exp.sig`) and legacy 3-part tokens (`id.exp.sig`, ver=1)
    let tenantId: string | undefined;
    let verNum = 1;
    let expStr: string | undefined;
    let sigHex: string | undefined;
    let payload: string;

    if (parts.length === 4) {
      [tenantId, , expStr, sigHex] = parts;
      verNum = Number(parts[1]);
      if (!Number.isInteger(verNum) || verNum < 1) return null;
      payload = `${tenantId}.${parts[1]}.${expStr}`;
    } else if (parts.length === 3) {
      [tenantId, expStr, sigHex] = parts;
      payload = `${tenantId}.${expStr}`;
    } else {
      return null;
    }

    if (!tenantId || !expStr || !sigHex) return null;
    const exp = Number(expStr);
    if (!Number.isFinite(exp) || Date.now() > exp) return null;

    const expected = createHmac('sha256', Buffer.from(this.config.secretHex, 'hex')).update(payload).digest();
    let actual: Buffer;
    try {
      actual = Buffer.from(sigHex, 'hex');
    } catch {
      return null;
    }
    if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) return null;
    if (verNum !== this.currentPinVersion(tenantId)) return null;
    return tenantId;
  }

  buildSetCookie(token: string, isHttps: boolean): string {
    const maxAge = Math.floor(SESSION_TTL_MS / 1000);
    return `${SESSION_COOKIE}=${encodeURIComponent(token)}; Path=/; Max-Age=${maxAge}; HttpOnly; SameSite=Lax${isHttps ? '; Secure' : ''}`;
  }

  buildClearCookie(): string {
    return `${SESSION_COOKIE}=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax`;
  }

  /**
   * Resolve which tenant owns an incoming HTTP request:
   * 1. If request is NOT direct localhost and `publicEnabled === false`, block immediately (`null`).
   * 2. Valid signed cookie (`wa_sched_sess`) -> that tenant (`owner` or guest `<id>`).
   *    (Exception: cookie `"logged_out"` forces login screen even on localhost so owner can preview/switch accounts!).
   * 3. Direct localhost (`http://127.0.0.1:8765` on owner's own PC, no proxy headers) -> auto-resolves to `owner`!
   * 4. Public tunnel without valid cookie -> `null` (must login or register!).
   */
  resolveRequestTenant(req: http.IncomingMessage): TenantRuntime | null {
    const directLocal = isDirectLocalhost(req);
    const cookies = parseCookies(req.headers.cookie);
    const rawCookie = cookies[SESSION_COOKIE];
    if (rawCookie === 'logged_out') return null;

    const tenantId = this.verifyToken(rawCookie);
    // Authenticated Owner is NEVER locked out even when pausing public guest access on a Cloud Server
    if (tenantId === 'owner') return this.runtimes.get('owner') ?? null;

    if (!directLocal && !this.config.publicEnabled) {
      return null;
    }

    if (tenantId) {
      const guest = this.guests.find((g) => g.id === tenantId);
      if (guest) return this.ensureGuestRuntime(guest);
    }

    if (directLocal) {
      return this.runtimes.get('owner') ?? null;
    }
    return null;
  }

  // ---- Auth Operations (Register / Login / Admin) --------------------------

  private checkRateLimit(ipKey: string): void {
    const now = Date.now();
    const rec = this.loginFailures.get(ipKey);
    if (rec && now < rec.resetAt && rec.count >= 10) {
      throw new WaError('INVALID_ARGUMENT', 'Terlalu banyak percobaan gagal. Tunggu 1 menit lalu coba lagi.');
    }
  }

  private recordFailure(ipKey: string): void {
    const now = Date.now();
    const rec = this.loginFailures.get(ipKey);
    if (!rec || now >= rec.resetAt) {
      this.loginFailures.set(ipKey, { count: 1, resetAt: now + 60_000 });
    } else {
      rec.count++;
    }
  }

  register(input: {
    username: string;
    displayName?: string;
    pin: string;
    inviteCode?: string;
    ipKey?: string;
    isExternal?: boolean;
  }): { runtime: TenantRuntime; token: string } {
    if (input.isExternal && !this.config.publicEnabled) {
      throw new WaError('INVALID_ARGUMENT', 'Pendaftaran tamu sedang dinonaktifkan sementara oleh pemilik server.');
    }
    const ipKey = input.ipKey ?? 'unknown';
    this.checkRateLimit(ipKey);

    const username = input.username.trim().toLowerCase();
    if (!USERNAME_RE.test(username)) {
      throw new WaError(
        'INVALID_ARGUMENT',
        'Username harus 3-24 karakter (huruf kecil, angka, tanda - atau _ tanpa spasi).',
      );
    }
    if (username === 'owner' || username === this.config.ownerUsername.toLowerCase()) {
      throw new WaError('INVALID_ARGUMENT', 'Username ini sudah dipakai pemilik server. Pilih username lain.');
    }
    if (this.guests.some((g) => g.id === username)) {
      throw new WaError('INVALID_ARGUMENT', `Username "${username}" sudah terdaftar. Silakan masuk di tab Login!`);
    }
    if (this.guests.length >= this.config.maxGuests) {
      throw new WaError('INVALID_ARGUMENT', `Kapasitas pengguna penuh (maksimal ${this.config.maxGuests} user).`);
    }

    const pin = input.pin.trim();
    if (pin.length < 4 || pin.length > 32) {
      throw new WaError('INVALID_ARGUMENT', 'PIN / Password minimal 4 karakter.');
    }

    if (this.config.requireInvite) {
      const provided = (input.inviteCode ?? '').trim();
      if (provided.toUpperCase() !== this.config.inviteCode.toUpperCase()) {
        this.recordFailure(ipKey);
        throw new WaError('INVALID_ARGUMENT', 'Kode Undangan salah! Minta link undangan resmi dari Raihan.');
      }
    }

    const saltHex = randomBytes(16).toString('hex');
    const guest: GuestRecord = {
      id: username,
      displayName: (input.displayName?.trim() || username).slice(0, 40),
      saltHex,
      pinHashHex: hashPin(pin, saltHex),
      pinVersion: 1,
      createdAt: new Date().toISOString(),
    };
    this.guests.push(guest);
    this.saveGuests();

    const runtime = this.ensureGuestRuntime(guest);
    const token = this.issueToken(guest.id);
    this.log(`registered new guest workspace: ${guest.id}`);
    return { runtime, token };
  }

  login(input: { username: string; pin: string; ipKey?: string; isExternal?: boolean }): {
    runtime: TenantRuntime;
    token: string;
  } {
    const ipKey = input.ipKey ?? 'unknown';
    this.checkRateLimit(ipKey);

    const username = input.username.trim().toLowerCase();
    const pin = input.pin.trim();

    if (username === this.config.ownerUsername.toLowerCase() || username === 'owner') {
      if (!verifyPin(pin, this.config.ownerSaltHex, this.config.ownerPinHashHex)) {
        this.recordFailure(ipKey);
        throw new WaError('INVALID_ARGUMENT', 'Username atau PIN salah.');
      }
      const ownerRt = this.runtimes.get('owner')!;
      return { runtime: ownerRt, token: this.issueToken('owner') };
    }

    if (input.isExternal && !this.config.publicEnabled) {
      throw new WaError('INVALID_ARGUMENT', 'Akses link publik tamu sedang dinonaktifkan sementara oleh pemilik server.');
    }

    const guest = this.guests.find((g) => g.id === username);
    if (!guest || !verifyPin(pin, guest.saltHex, guest.pinHashHex)) {
      this.recordFailure(ipKey);
      throw new WaError('INVALID_ARGUMENT', 'Username atau PIN salah.');
    }

    const runtime = this.ensureGuestRuntime(guest);
    return { runtime, token: this.issueToken(guest.id) };
  }

  async unlinkTenantWhatsapp(runtime: TenantRuntime): Promise<{ unlinked: true }> {
    try {
      await runtime.client.logout();
    } catch {
      /* ignore if already disconnected */
    }
    await runtime.client.stop().catch(() => undefined);
    clearSession(runtime.authDir);
    const logFn = (msg: string): void =>
      this.log(`${runtime.isOwner ? '[owner]' : `[guest:${runtime.id}]`} ${msg}`);
    const freshClient = new WaClient({
      authDir: runtime.authDir,
      factory: this.factory,
      store: openStore(runtime.authDir),
      log: logFn,
      publishRuntime: runtime.isOwner,
    });
    runtime.detachSelfCmd?.();
    runtime.scheduler.stop();
    const freshScheduler = new WaScheduler(freshClient, {
      authDir: runtime.authDir,
      clock: this.clock,
      log: logFn,
      autoStart: true,
      ...(runtime.isOwner ? {} : { extraOffsetFn: (job: ScheduledJob) => this.computeGuestStaggerMs(runtime.id, job) }),
    });
    runtime.client = freshClient;
    runtime.scheduler = freshScheduler;
    runtime.detachSelfCmd = attachSelfCommands(freshClient, freshScheduler, logFn);
    return { unlinked: true };
  }

  async deleteGuest(guestId: string): Promise<{ deleted: string }> {
    const clean = guestId.trim().toLowerCase();
    const idx = this.guests.findIndex((g) => g.id === clean);
    if (idx < 0) throw new WaError('INVALID_ARGUMENT', `User "${guestId}" tidak ditemukan.`);

    const rt = this.runtimes.get(clean);
    if (rt) {
      rt.detachSelfCmd?.();
      rt.scheduler.stop();
      await rt.client.stop().catch(() => undefined);
      this.runtimes.delete(clean);
    }
    const dir = path.resolve(this.workspacesDir, clean);
    if (dir.startsWith(this.workspacesDir + path.sep)) {
      rmSync(dir, { recursive: true, force: true });
    }
    this.guests.splice(idx, 1);
    this.saveGuests();
    return { deleted: clean };
  }

  listGuestsForAdmin(): {
    id: string;
    displayName: string;
    createdAt: string;
    waConnected: boolean;
    waStatus: string;
    waNumber: string | null;
    pendingSchedules: number;
  }[] {
    return this.guests.map((g) => {
      const rt = this.runtimes.get(g.id);
      const authDir = this.guestAuthDir(g.id);
      const st = rt ? rt.client.status() : null;
      const pending = rt ? rt.scheduler.list('pending').pending_count : 0;
      return {
        id: g.id,
        displayName: g.displayName,
        createdAt: g.createdAt,
        waConnected: st?.connected ?? false,
        waStatus: st?.status ?? (isRegistered(authDir) ? 'paired' : 'not_paired'),
        waNumber: st?.me?.number ?? null,
        pendingSchedules: pending,
      };
    });
  }
}
