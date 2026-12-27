/**
 * Universal WhatsApp Message Scheduler (Persistent + Monotonic NTP Sub-Millisecond Precision).
 *
 * Supports:
 * - One-shot & recurring (daily / weekly) scheduled messages
 * - Ultra-precision "War Mode":
 *   1. T-35s: Multi-sample burst NTP sync + WebSocket & Target E2EE Signal/USync pre-warm
 *   2. T-6s:  Second E2EE & connection hot-check so zero extra network round-trips occur at T=0
 *   3. T-2s:  Exact wake timeout -> 1ms high-resolution monotonic trigger loop
 *   4. T=0:   Zero-disk-blocking immediate packet launch with explicit atomic protobuf timestamp
 * - Smart recipient resolution: phone (`08...`, `+62...`), `saya`/`me`, JIDs, or contact names
 * - Flexible Indonesian/WIB time formats (`28-12-2026 07:00:00`, `besok 08:00`, `07:00`, `+10s`, ISO)
 * - Post-send confirmation receipt delivered to user's own WhatsApp self-chat
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import type { WaClient } from './client.js';
import { WaError } from './errors.js';
import { jidToNumber, normalizeJid } from './jid.js';
import { ClockSync, formatWib } from './ntp.js';

export const SCHEDULES_FILE = 'schedules.json';
const WIB_OFFSET_MS = 7 * 3600_000;
/**
 * Default +15ms atomic offset in War Mode:
 * - Packet launches at 07:00:00.015 ± 1ms atomic WIB
 * - Plus ~15-25ms one-way fiber latency -> arrives at Meta servers at ~07:00:00.035 WIB
 * - Zero risk of landing in 06:59:59 while staying at the very front of 07:00:00!
 * Users may also explicitly pass `offset_ms: 0` (exact .000) or any custom value [-2000..5000].
 */
export const DEFAULT_WAR_OFFSET_MS = 15;
export const DEFAULT_NORMAL_OFFSET_MS = 0;
const MIN_ALLOWED_OFFSET_MS = -2_000;
const MAX_ALLOWED_OFFSET_MS = 5_000;
const PREWARM_STAGE1_MS = 35_000;
const PREWARM_STAGE2_MS = 6_000;
const PRECISION_LEAD_MS = 2_000;
const SPIN_WINDOW_MS = 45;
const MISSED_GRACE_MS = 15 * 60_000; // 15 minutes grace if laptop woke up late

export type RepeatMode = 'none' | 'daily' | 'weekly';
export type JobStatus = 'pending' | 'sending' | 'sent' | 'failed' | 'cancelled';
export type JobSource = 'ai' | 'phone' | 'cli' | 'web';

export interface ScheduledJob {
  id: string;
  to: string;
  to_display: string;
  text: string;
  media_path?: string;
  fire_at_ms: number;
  fire_at_wib: string;
  offset_ms: number;
  war_mode: boolean;
  repeat: RepeatMode;
  label?: string;
  source: JobSource;
  notify_self: boolean;
  status: JobStatus;
  created_at_wib: string;
  sent_at_wib?: string;
  ack_at_wib?: string;
  sent_delta_ms?: number;
  ack_delta_ms?: number;
  message_ids?: string[];
  error?: string;
}

interface PersistedSchedules {
  nextSeq: number;
  jobs: ScheduledJob[];
}

export interface ScheduleInput {
  to: string;
  when: string | number;
  text: string;
  media_path?: string;
  war_mode?: boolean;
  offset_ms?: number;
  repeat?: RepeatMode;
  label?: string;
  source?: JobSource;
  notify_self?: boolean;
}

export interface UpdateScheduleInput {
  id: string;
  when?: string | number;
  to?: string;
  text?: string;
  offset_ms?: number;
  war_mode?: boolean;
  repeat?: RepeatMode;
  label?: string;
}

function clampOffsetMs(raw: number): number {
  if (!Number.isFinite(raw)) return DEFAULT_WAR_OFFSET_MS;
  return Math.max(MIN_ALLOWED_OFFSET_MS, Math.min(MAX_ALLOWED_OFFSET_MS, Math.round(raw)));
}

/**
 * Parse flexible WIB/Indonesian time expressions into an exact epoch timestamp (ms).
 * Timezone-less strings are always interpreted in Asia/Jakarta (UTC+07:00).
 */
export function parseWibTime(input: string | number, nowMs: number): number {
  if (typeof input === 'number') {
    if (!Number.isFinite(input) || input <= 0) {
      throw new WaError('INVALID_ARGUMENT', `Invalid timestamp: ${String(input)}`);
    }
    return input < 10_000_000_000 ? Math.round(input * 1000) : Math.round(input);
  }

  const raw = input.trim();
  if (!raw) throw new WaError('INVALID_ARGUMENT', 'Waktu jadwal tidak boleh kosong.');

  if (/^(sekarang|now)$/i.test(raw)) return nowMs + 1000;

  // 1. Relative durations: "+10s", "5m", "+2h", "30detik", "15menit", "2jam", "1hari"
  const rel = /^\+?(\d+(?:\.\d+)?)\s*(ms|s|sec|det|detik|m|min|menit|h|hr|jam|d|hari)$/i.exec(raw);
  if (rel?.[1] && rel[2]) {
    const val = Number(rel[1]);
    const unit = rel[2].toLowerCase();
    const mult =
      unit === 'ms'
        ? 1
        : unit === 's' || unit === 'sec' || unit === 'det' || unit === 'detik'
          ? 1000
          : unit === 'm' || unit === 'min' || unit === 'menit'
            ? 60_000
            : unit === 'h' || unit === 'hr' || unit === 'jam'
              ? 3_600_000
              : 86_400_000;
    return Math.round(nowMs + val * mult);
  }

  const wibNow = new Date(nowMs + WIB_OFFSET_MS);
  const curY = wibNow.getUTCFullYear();
  const curM = wibNow.getUTCMonth() + 1;
  const curD = wibNow.getUTCDate();

  const buildWibEpoch = (
    y: number,
    m: number,
    d: number,
    hh: number,
    mm: number,
    ss = 0,
    ms = 0,
  ): number => {
    if (m < 1 || m > 12 || d < 1 || d > 31 || hh < 0 || hh > 23 || mm < 0 || mm > 59 || ss < 0 || ss > 59) {
      throw new WaError('INVALID_ARGUMENT', `Format tanggal/jam tidak valid: "${raw}"`);
    }
    return Date.UTC(y, m - 1, d, hh, mm, ss, ms) - WIB_OFFSET_MS;
  };

  const parseMs = (frac: string | undefined): number =>
    frac ? Number(frac.padEnd(3, '0').slice(0, 3)) : 0;

  // 2. "hari ini HH:MM[:SS[.mmm]]" | "besok HH:MM[:SS[.mmm]]" | "lusa HH:MM[:SS[.mmm]]"
  const namedDay = /^(hari\s*ini|today|besok|tomorrow|lusa)\s+(\d{1,2})[:.](\d{2})(?:[:.](\d{2})(?:\.(\d{1,3}))?)?$/i.exec(raw);
  if (namedDay?.[1] && namedDay[2] && namedDay[3]) {
    const kw = namedDay[1].toLowerCase().replace(/\s+/g, '');
    const addDays = kw === 'besok' || kw === 'tomorrow' ? 1 : kw === 'lusa' ? 2 : 0;
    const base = buildWibEpoch(
      curY,
      curM,
      curD,
      Number(namedDay[2]),
      Number(namedDay[3]),
      namedDay[4] ? Number(namedDay[4]) : 0,
      parseMs(namedDay[5]),
    );
    return base + addDays * 86_400_000;
  }

  // 3. Time-only "HH:MM" or "HH:MM:SS" or "HH:MM:SS.mmm" -> today WIB (or tomorrow if passed)
  const timeOnly = /^(\d{1,2})[:.](\d{2})(?:[:.](\d{2})(?:\.(\d{1,3}))?)?$/.exec(raw);
  if (timeOnly?.[1] && timeOnly[2]) {
    const candidate = buildWibEpoch(
      curY,
      curM,
      curD,
      Number(timeOnly[1]),
      Number(timeOnly[2]),
      timeOnly[3] ? Number(timeOnly[3]) : 0,
      parseMs(timeOnly[4]),
    );
    return candidate > nowMs ? candidate : candidate + 86_400_000;
  }

  // 4. Indonesian date: "DD-MM-YYYY HH:MM[:SS[.mmm]]" or "DD/MM/YYYY HH:MM" or "DD-MM HH:MM"
  const idDate =
    /^(\d{1,2})[-/](\d{1,2})(?:[-/](\d{2,4}))?[T\s]+(\d{1,2})[:.](\d{2})(?:[:.](\d{2})(?:\.(\d{1,3}))?)?(?:\s*WIB)?$/i.exec(
      raw,
    );
  if (idDate?.[1] && idDate[2] && idDate[4] && idDate[5]) {
    const day = Number(idDate[1]);
    const month = Number(idDate[2]);
    let year = idDate[3] ? Number(idDate[3]) : curY;
    if (year < 100) year += 2000;
    return buildWibEpoch(
      year,
      month,
      day,
      Number(idDate[4]),
      Number(idDate[5]),
      idDate[6] ? Number(idDate[6]) : 0,
      parseMs(idDate[7]),
    );
  }

  // 5. ISO date WITHOUT explicit timezone offset -> interpret as WIB (+07:00)
  const isoLocal =
    /^(\d{4})-(\d{1,2})-(\d{1,2})[T\s]+(\d{1,2}):(\d{2})(?::(\d{2})(?:\.(\d{1,3}))?)?(?:\s*WIB)?$/i.exec(raw);
  if (isoLocal?.[1] && isoLocal[2] && isoLocal[3] && isoLocal[4] && isoLocal[5]) {
    return buildWibEpoch(
      Number(isoLocal[1]),
      Number(isoLocal[2]),
      Number(isoLocal[3]),
      Number(isoLocal[4]),
      Number(isoLocal[5]),
      isoLocal[6] ? Number(isoLocal[6]) : 0,
      parseMs(isoLocal[7]),
    );
  }

  // 6. Full ISO-8601 with explicit offset (e.g. "2026-12-28T07:00:00+07:00" or "...Z")
  const parsed = Date.parse(raw);
  if (!Number.isNaN(parsed)) return parsed;

  throw new WaError(
    'INVALID_ARGUMENT',
    `Format waktu "${raw}" tidak dikenali.`,
    'Contoh format: "28-12-2026 07:00:00", "besok 08:00", "07:00", "+10s", atau "2026-12-28T07:00:00+07:00"',
  );
}

/**
 * Resolve flexible Indonesian/phone/contact recipient string into `{ jid, display }`.
 */
export async function resolveRecipient(
  targetRaw: string,
  client: WaClient,
): Promise<{ jid: string; display: string }> {
  const raw = targetRaw.trim();
  if (!raw) throw new WaError('INVALID_RECIPIENT', 'Tujuan pesan tidak boleh kosong.');

  // Self keywords
  if (/^(me|saya|aku|self|sendiri)$/i.test(raw)) {
    const prof = client.getProfile();
    const jid = normalizeJid(prof.jid);
    const num = jidToNumber(jid) ?? jid;
    return { jid, display: `Saya Sendiri (${num})` };
  }

  // Explicit JID
  if (raw.includes('@')) {
    const jid = normalizeJid(raw);
    return { jid, display: jidToNumber(jid) ?? jid };
  }

  // Phone number (including local Indonesian 08xxxx or 628xxxx or +628xxxx)
  if (/^[+\d\s().-]+$/.test(raw)) {
    let digits = raw.replace(/\D/g, '');
    if (digits.startsWith('08')) digits = '62' + digits.slice(1);
    else if (digits.startsWith('00')) digits = digits.slice(2);
    else if (digits.startsWith('8') && digits.length >= 9 && digits.length <= 13) digits = '62' + digits;
    const jid = normalizeJid(`+${digits}`);
    const num = jidToNumber(jid) ?? `+${digits}`;
    try {
      const hits = await client.searchContacts(digits, 3);
      const exact = hits.find((h) => normalizeSafe(h.id) === jid);
      if (exact && exact.name && exact.name !== digits) {
        return { jid, display: `${exact.name} (${num})` };
      }
    } catch {
      /* cache lookup is optional */
    }
    return { jid, display: num };
  }

  // Contact or group name search!
  const hits = await client.searchContacts(raw, 8);
  const validHits = hits.filter((h) => {
    try {
      normalizeJid(h.id);
      return true;
    } catch {
      return false;
    }
  });

  if (validHits.length === 0) {
    throw new WaError(
      'INVALID_RECIPIENT',
      `Kontak atau grup "${raw}" tidak ditemukan di cache WA.`,
      'Gunakan nomor HP langsung (contoh: 081234567890) atau ketik !cari <nama> untuk melihat kontak.',
    );
  }

  const lower = raw.toLowerCase();
  const exact = validHits.filter((h) => h.name.trim().toLowerCase() === lower);
  const chosen = exact.length === 1 ? exact[0] : validHits.length === 1 ? validHits[0] : undefined;

  if (!chosen) {
    const options = validHits
      .slice(0, 5)
      .map((h) => `${h.name} (${h.number ?? h.id})`)
      .join(', ');
    throw new WaError(
      'INVALID_RECIPIENT',
      `Ada beberapa kontak cocok dengan "${raw}": ${options}`,
      'Sebutkan nama lebih spesifik atau gunakan nomornya langsung.',
    );
  }

  const jid = normalizeJid(chosen.id);
  const num = chosen.number ?? jidToNumber(jid) ?? jid;
  return { jid, display: `${chosen.name} (${num})` };
}

function normalizeSafe(id: string): string | null {
  try {
    return normalizeJid(id);
  } catch {
    return null;
  }
}

export interface SchedulerOptions {
  authDir: string;
  clock?: ClockSync;
  log?: (msg: string) => void;
  autoStart?: boolean;
  /** Optional extra dynamic offset (ms) resolver for multi-tenant anti-collision staggering. */
  extraOffsetFn?: (job: ScheduledJob) => number;
}

export class WaScheduler {
  readonly clock: ClockSync;
  private readonly authDir: string;
  private readonly filePath: string;
  private readonly log: (msg: string) => void;
  private readonly extraOffsetFn: ((job: ScheduledJob) => number) | undefined;
  private nextSeq = 1;
  private jobs: ScheduledJob[] = [];
  private coarseTimer: NodeJS.Timeout | null = null;
  private clockTimer: NodeJS.Timeout | null = null;
  private readonly wakeTimers = new Map<string, NodeJS.Timeout>();
  private readonly precisionTimers = new Map<string, NodeJS.Timeout>();
  private readonly prewarmedStage1 = new Set<string>();
  private readonly prewarmedStage2 = new Set<string>();
  /** In-memory hard locks guaranteeing a job can NEVER double-fire even under concurrent polling. */
  private readonly inFlightIds = new Set<string>();
  private readonly firedOnceIds = new Set<string>();
  private running = false;

  constructor(
    private readonly client: WaClient,
    opts: SchedulerOptions & { localNow?: () => number },
  ) {
    this.authDir = opts.authDir;
    this.filePath = path.join(opts.authDir, SCHEDULES_FILE);
    this.log = opts.log ?? (() => undefined);
    this.clock = opts.clock ?? new ClockSync({ log: this.log });
    this.extraOffsetFn = opts.extraOffsetFn;
    this.load(true);
    if (opts.autoStart) this.start();
  }

  private load(recoverStuckOnBoot: boolean): void {
    if (!existsSync(this.filePath)) return;
    try {
      const parsed = JSON.parse(readFileSync(this.filePath, 'utf8')) as Partial<PersistedSchedules>;
      if (typeof parsed.nextSeq === 'number' && parsed.nextSeq >= 1) this.nextSeq = parsed.nextSeq;
      if (Array.isArray(parsed.jobs)) {
        let migratedLegacyOffset = false;
        this.jobs = parsed.jobs.map((j) => {
          // NEVER reset 'sending' during runtime reloads — only recover once at cold boot!
          if (recoverStuckOnBoot && j.status === 'sending') {
            return { ...j, status: 'pending' as const };
          }
          // Migrate legacy hardcoded 300ms default offset on pending war jobs to ultra-precise 15ms!
          if (recoverStuckOnBoot && j.status === 'pending' && j.war_mode && j.offset_ms === 300) {
            migratedLegacyOffset = true;
            return { ...j, offset_ms: DEFAULT_WAR_OFFSET_MS };
          }
          if (j.status === 'sent' && j.repeat === 'none') {
            this.firedOnceIds.add(j.id);
          }
          return j;
        });
        if (migratedLegacyOffset) {
          this.save();
        }
      }
    } catch (err) {
      this.log(`failed to read schedules.json: ${String(err)}`);
    }
  }

  private save(): void {
    try {
      mkdirSync(this.authDir, { recursive: true });
      const data: PersistedSchedules = { nextSeq: this.nextSeq, jobs: this.jobs };
      const tmp = `${this.filePath}.${process.pid}.${Date.now()}.tmp`;
      writeFileSync(tmp, JSON.stringify(data, null, 2), 'utf8');
      renameSync(tmp, this.filePath);
    } catch (err) {
      this.log(`failed to save schedules.json: ${String(err)}`);
    }
  }

  /** Reload from disk ONLY when not actively running as the master daemon. */
  reload(): void {
    if (this.running || this.inFlightIds.size > 0) return;
    this.load(false);
  }

  hasPending(): boolean {
    return this.jobs.some((j) => j.status === 'pending' || j.status === 'sending');
  }

  /** True when any job is within 3.5s of firing or currently firing (event loop priority mode). */
  isInCriticalWindow(): boolean {
    if (this.inFlightIds.size > 0) return true;
    const now = this.clock.nowExact();
    return this.jobs.some((j) => {
      if (j.status !== 'pending') return false;
      const rem = this.effectiveTargetMs(j) - now;
      return rem >= -500 && rem <= 3_500;
    });
  }

  /** Peek raw pending jobs (used for cross-tenant anti-collision stagger checks). */
  peekPendingJobs(): readonly ScheduledJob[] {
    return this.jobs.filter((j) => j.status === 'pending');
  }

  start(): void {
    if (this.running) return;
    this.running = true;
    void this.clock.sync({ burst: true });
    // Periodic NTP refresh every 5 minutes
    this.clockTimer = setInterval(() => {
      if (!this.isInCriticalWindow()) {
        void this.clock.sync();
      }
    }, 5 * 60_000);
    this.clockTimer.unref?.();

    this.coarseTimer = setInterval(() => {
      this.tick();
    }, 250);
    this.tick();
  }

  stop(): void {
    this.running = false;
    if (this.coarseTimer) clearInterval(this.coarseTimer);
    this.coarseTimer = null;
    if (this.clockTimer) clearInterval(this.clockTimer);
    this.clockTimer = null;
    for (const t of this.wakeTimers.values()) clearTimeout(t);
    this.wakeTimers.clear();
    for (const t of this.precisionTimers.values()) clearInterval(t);
    this.precisionTimers.clear();
  }

  async schedule(input: ScheduleInput): Promise<ScheduledJob> {
    this.reload();
    const text = input.text.trim();
    if (!text && !input.media_path) {
      throw new WaError('INVALID_ARGUMENT', 'Isi pesan jadwal tidak boleh kosong.');
    }

    const nowMs = this.clock.now();
    const fireAtMs = parseWibTime(input.when, nowMs);
    if (fireAtMs < nowMs - 2000) {
      throw new WaError(
        'INVALID_ARGUMENT',
        `Waktu jadwal (${formatWib(fireAtMs)}) sudah lewat! Sekarang: ${formatWib(nowMs)}.`,
      );
    }

    const { jid, display } = await resolveRecipient(input.to, this.client);
    const warMode = input.war_mode ?? false;
    const defaultOffset = warMode ? DEFAULT_WAR_OFFSET_MS : DEFAULT_NORMAL_OFFSET_MS;
    const offsetMs = clampOffsetMs(input.offset_ms ?? defaultOffset);
    const id = `J${this.nextSeq++}`;

    const job: ScheduledJob = {
      id,
      to: jid,
      to_display: display,
      text,
      ...(input.media_path ? { media_path: input.media_path } : {}),
      fire_at_ms: fireAtMs,
      fire_at_wib: formatWib(fireAtMs),
      offset_ms: offsetMs,
      war_mode: warMode,
      repeat: input.repeat ?? 'none',
      ...(input.label ? { label: input.label } : {}),
      source: input.source ?? 'ai',
      notify_self: input.notify_self ?? true,
      status: 'pending',
      created_at_wib: formatWib(nowMs),
    };

    this.jobs.push(job);
    this.save();
    // If scheduled within 40 seconds of launch, immediately kick off target E2EE pre-warm!
    if (this.running) {
      if (fireAtMs - nowMs <= 40_000) {
        void this.client.preWarm(jid).catch(() => undefined);
      }
      this.tick();
    }
    return job;
  }

  list(filter: 'pending' | 'all' | 'history' = 'pending', limit = 50): {
    now_wib: string;
    clock_offset_ms: number;
    clock_source: string;
    pending_count: number;
    jobs: ScheduledJob[];
  } {
    this.reload();
    const pendingCount = this.jobs.filter((j) => j.status === 'pending' || j.status === 'sending').length;
    let filtered: ScheduledJob[];
    if (filter === 'pending') {
      filtered = this.jobs
        .filter((j) => j.status === 'pending' || j.status === 'sending')
        .sort((a, b) => a.fire_at_ms - b.fire_at_ms);
    } else if (filter === 'history') {
      filtered = this.jobs
        .filter((j) => j.status !== 'pending' && j.status !== 'sending')
        .slice(-limit)
        .reverse();
    } else {
      filtered = [...this.jobs].sort((a, b) => a.fire_at_ms - b.fire_at_ms).slice(-limit);
    }
    const clk = this.clock.status();
    return {
      now_wib: clk.now_wib,
      clock_offset_ms: clk.offset_ms,
      clock_source: clk.source,
      pending_count: pendingCount,
      jobs: filtered.slice(0, limit),
    };
  }

  async update(input: UpdateScheduleInput): Promise<ScheduledJob> {
    this.reload();
    const targetId = input.id.trim().toUpperCase();
    const job = this.jobs.find((j) => j.id.toUpperCase() === targetId);
    if (!job) throw new WaError('INVALID_ARGUMENT', `Jadwal dengan ID "${input.id}" tidak ditemukan.`);
    if (job.status !== 'pending') {
      throw new WaError('INVALID_ARGUMENT', `Jadwal ${job.id} sudah berstatus "${job.status}" dan tidak bisa diubah.`);
    }

    const nowMs = this.clock.now();
    if (input.when !== undefined) {
      const nextFire = parseWibTime(input.when, nowMs);
      if (nextFire < nowMs - 2000) {
        throw new WaError('INVALID_ARGUMENT', `Waktu baru (${formatWib(nextFire)}) sudah lewat.`);
      }
      job.fire_at_ms = nextFire;
      job.fire_at_wib = formatWib(nextFire);
      this.prewarmedStage1.delete(job.id);
      this.prewarmedStage2.delete(job.id);
      this.clearJobTimers(job.id);
    }
    if (input.to !== undefined) {
      const { jid, display } = await resolveRecipient(input.to, this.client);
      job.to = jid;
      job.to_display = display;
      this.prewarmedStage1.delete(job.id);
      this.prewarmedStage2.delete(job.id);
    }
    if (input.text !== undefined) {
      if (!input.text.trim()) throw new WaError('INVALID_ARGUMENT', 'Isi pesan tidak boleh kosong.');
      job.text = input.text.trim();
    }
    if (input.war_mode !== undefined) {
      const prevWar = job.war_mode;
      job.war_mode = input.war_mode;
      if (input.offset_ms === undefined && prevWar !== input.war_mode) {
        job.offset_ms = input.war_mode ? DEFAULT_WAR_OFFSET_MS : DEFAULT_NORMAL_OFFSET_MS;
      }
    }
    if (input.offset_ms !== undefined) {
      job.offset_ms = clampOffsetMs(input.offset_ms);
      this.clearJobTimers(job.id);
    }
    if (input.repeat !== undefined) job.repeat = input.repeat;
    if (input.label !== undefined) {
      if (input.label.trim()) job.label = input.label.trim();
      else delete job.label;
    }

    this.save();
    if (this.running) this.tick();
    return job;
  }

  cancel(idOrAll: string): { cancelled: string[]; count: number } {
    this.reload();
    const q = idOrAll.trim().toUpperCase();
    if (!q) throw new WaError('INVALID_ARGUMENT', 'Masukkan ID jadwal (contoh: J1) atau "semua".');

    const cancelled: string[] = [];
    if (q === 'ALL' || q === 'SEMUA') {
      for (const j of this.jobs) {
        if (j.status === 'pending') {
          j.status = 'cancelled';
          this.clearJobTimers(j.id);
          cancelled.push(j.id);
        }
      }
    } else {
      const job = this.jobs.find((j) => j.id.toUpperCase() === q);
      if (!job) throw new WaError('INVALID_ARGUMENT', `Jadwal "${idOrAll}" tidak ditemukan.`);
      if (job.status !== 'pending') {
        throw new WaError('INVALID_ARGUMENT', `Jadwal ${job.id} tidak aktif (status: ${job.status}).`);
      }
      job.status = 'cancelled';
      this.clearJobTimers(job.id);
      cancelled.push(job.id);
    }

    this.save();
    return { cancelled, count: cancelled.length };
  }

  private clearJobTimers(id: string): void {
    const w = this.wakeTimers.get(id);
    if (w) {
      clearTimeout(w);
      this.wakeTimers.delete(id);
    }
    const t = this.precisionTimers.get(id);
    if (t) {
      clearInterval(t);
      this.precisionTimers.delete(id);
    }
  }

  private effectiveTargetMs(job: ScheduledJob): number {
    const extra = this.extraOffsetFn ? this.extraOffsetFn(job) : 0;
    return job.fire_at_ms + job.offset_ms + extra;
  }

  /**
   * Pure Monotonic Atomic Clock Gate:
   * Fires the instant the NTP-anchored monotonic atomic clock reaches `fire_at_ms + offset_ms`.
   * Never waits on a lagging Windows OS clock (protobuf timestamp is injected explicitly!).
   */
  private isReadyToFire(job: ScheduledJob): boolean {
    return this.clock.nowExact() >= this.effectiveTargetMs(job);
  }

  private armHighResSpin(job: ScheduledJob): void {
    if (this.precisionTimers.has(job.id)) return;
    const spin = setInterval(() => {
      if (job.status !== 'pending' || this.inFlightIds.has(job.id)) {
        this.clearJobTimers(job.id);
        return;
      }
      if (this.isReadyToFire(job)) {
        this.clearJobTimers(job.id);
        void this.fireJob(job);
      }
    }, 1);
    this.precisionTimers.set(job.id, spin);
  }

  /** Periodic check for upcoming two-stage E2EE pre-warms, exact wake timers, and due jobs. */
  tick(): void {
    const nowExact = this.clock.nowExact();
    for (const job of this.jobs) {
      if (job.status !== 'pending') continue;
      if (this.inFlightIds.has(job.id) || (job.repeat === 'none' && this.firedOnceIds.has(job.id))) continue;

      const targetMs = this.effectiveTargetMs(job);
      const rem = targetMs - nowExact;

      // Missed by more than grace window (e.g., laptop was off for hours)
      if (rem < -MISSED_GRACE_MS) {
        job.status = 'failed';
        job.error = `Terlewat lebih dari 15 menit saat perangkat mati/offline (target ${job.fire_at_wib})`;
        this.save();
        void this.notifySelfAfter(
          `⚠️ *JADWAL TERLEWAT [${job.id}]*\nTujuan: ${job.to_display}\nTarget: ${job.fire_at_wib}\nAlasan: Laptop mati/offline melewati batas toleransi 15 menit.`,
        );
        continue;
      }

      // Stage 1 (T-35s): Burst NTP calibration + Target USync & Signal E2EE session pre-warm!
      if (rem <= PREWARM_STAGE1_MS && !this.prewarmedStage1.has(job.id)) {
        this.prewarmedStage1.add(job.id);
        this.log(`stage-1 E2EE & burst-NTP pre-warm for job ${job.id} (T-${Math.round(rem)}ms)`);
        void this.clock.sync({ burst: true });
        void this.client.preWarm(job.to).catch((err: unknown) => this.log(`preWarm stage-1 warning: ${String(err)}`));
      }

      // Stage 2 (T-6s): Final E2EE & socket hot-check (no heavy NTP burst close to T=0)
      if (rem <= PREWARM_STAGE2_MS && rem > 1_200 && !this.prewarmedStage2.has(job.id)) {
        this.prewarmedStage2.add(job.id);
        this.log(`stage-2 hot socket & E2EE check for job ${job.id} (T-${Math.round(rem)}ms)`);
        void this.client.preWarm(job.to).catch((err: unknown) => this.log(`preWarm stage-2 warning: ${String(err)}`));
      }

      // Immediate fire if atomic clock gate passes
      if (this.isReadyToFire(job)) {
        this.clearJobTimers(job.id);
        void this.fireJob(job);
        continue;
      }

      // Stage 3 (T-2.0s): Exact timeout into final 45ms 1ms-resolution trigger window
      if (rem <= SPIN_WINDOW_MS) {
        this.armHighResSpin(job);
      } else if (rem <= PRECISION_LEAD_MS && !this.wakeTimers.has(job.id) && !this.precisionTimers.has(job.id)) {
        const sleepMs = Math.max(1, Math.floor(rem - SPIN_WINDOW_MS));
        const wake = setTimeout(() => {
          this.wakeTimers.delete(job.id);
          if (job.status !== 'pending' || this.inFlightIds.has(job.id)) return;
          if (this.isReadyToFire(job)) {
            this.clearJobTimers(job.id);
            void this.fireJob(job);
          } else {
            this.armHighResSpin(job);
          }
        }, sleepMs);
        this.wakeTimers.set(job.id, wake);
      }
    }
  }

  private async fireJob(job: ScheduledJob): Promise<void> {
    // Hard single-fire atomic lock in RAM BEFORE any I/O!
    if (job.status !== 'pending' || this.inFlightIds.has(job.id)) return;
    if (job.repeat === 'none' && this.firedOnceIds.has(job.id)) return;

    this.inFlightIds.add(job.id);
    if (job.repeat === 'none') {
      this.firedOnceIds.add(job.id);
    }
    this.clearJobTimers(job.id);
    job.status = 'sending';

    const startExact = this.clock.nowExact();
    const startAtomic = Math.round(startExact);
    // Explicit protobuf timestamp guaranteed >= target second (07:00:00, NEVER 06:59:59!)
    const safeProtoTimestampMs = Math.max(startAtomic, job.fire_at_ms);
    const launchDeltaMs = Math.round(startExact - job.fire_at_ms);
    this.log(`FIRING ONCE job ${job.id} -> ${job.to} at ${formatWib(startAtomic)} (launch delta ${launchDeltaMs >= 0 ? '+' : ''}${launchDeltaMs}ms)`);

    try {
      // ZERO disk write before send! Launch encrypted packet over pre-warmed WebSocket immediately!
      const res = await this.client.send(job.to, {
        text: job.text,
        ...(job.media_path ? { mediaPath: job.media_path } : {}),
        timestampMs: safeProtoTimestampMs,
      });
      const doneAtomic = this.clock.now();
      const ackDeltaMs = doneAtomic - job.fire_at_ms;

      if (job.repeat === 'daily' || job.repeat === 'weekly') {
        const stepMs = job.repeat === 'daily' ? 86_400_000 : 7 * 86_400_000;
        let nextFire = job.fire_at_ms + stepMs;
        while (nextFire <= doneAtomic) nextFire += stepMs;
        job.sent_at_wib = formatWib(startAtomic);
        job.ack_at_wib = formatWib(doneAtomic);
        job.sent_delta_ms = launchDeltaMs;
        job.ack_delta_ms = ackDeltaMs;
        job.message_ids = res.message_ids;
        job.fire_at_ms = nextFire;
        job.fire_at_wib = formatWib(nextFire);
        job.status = 'pending';
        this.prewarmedStage1.delete(job.id);
        this.prewarmedStage2.delete(job.id);
      } else {
        job.status = 'sent';
        job.sent_at_wib = formatWib(startAtomic);
        job.ack_at_wib = formatWib(doneAtomic);
        job.sent_delta_ms = launchDeltaMs;
        job.ack_delta_ms = ackDeltaMs;
        job.message_ids = res.message_ids;
        delete job.error;
      }
      this.save();

      if (job.notify_self) {
        const sign = launchDeltaMs >= 0 ? `+${launchDeltaMs}` : `${launchDeltaMs}`;
        const ackSign = ackDeltaMs >= 0 ? `+${ackDeltaMs}` : `${ackDeltaMs}`;
        const repeatInfo =
          job.repeat !== 'none' ? `\n🔁 Jadwal berikutnya: ${job.fire_at_wib}` : '';
        void this.notifySelfAfter(
          `✅ *JADWAL TERKIRIM 1X [${job.id}]*${job.label ? ` — ${job.label}` : ''}\n` +
            `👤 Tujuan: ${job.to_display}\n` +
            `🎯 Target: ${job.fire_at_wib}\n` +
            `🚀 Tembak: ${formatWib(startAtomic)} (Δ ${sign}ms)\n` +
            `☑️ ACK Server WA: ${formatWib(doneAtomic)} (Δ ${ackSign}ms)${repeatInfo}`,
        );
      }
    } catch (err) {
      job.status = 'failed';
      job.error = err instanceof Error ? err.message : String(err);
      this.save();
      if (job.notify_self) {
        void this.notifySelfAfter(
          `❌ *JADWAL GAGAL [${job.id}]*\nTujuan: ${job.to_display}\nError: ${job.error}`,
        );
      }
    } finally {
      this.inFlightIds.delete(job.id);
    }
  }

  private async notifySelfAfter(text: string): Promise<void> {
    try {
      await this.client.sendToSelf(text);
    } catch (err) {
      this.log(`self receipt notification skipped: ${String(err)}`);
    }
  }
}
