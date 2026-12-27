/**
 * Atomic clock synchronization (SNTP UDP multi-sample burst + Cloudflare HTTPS fallback)
 * anchored to a monotonic high-resolution timer (`performance.now()`).
 *
 * Why monotonic anchoring matters:
 * 1. Windows system clocks routinely drift by 300-2000 ms (on this laptop ~1590 ms!).
 * 2. Even worse, Windows Time (`w32time`) can suddenly step `Date.now()` mid-countdown.
 * By anchoring the best low-RTT SNTP atomic timestamp to `performance.now()`, `clock.now()`
 * runs with sub-millisecond monotonic stability immune to sudden OS clock jumps.
 */
import dgram from 'node:dgram';
import { performance } from 'node:perf_hooks';

const NTP_EPOCH_OFFSET_SEC = 2_208_988_800; // 1900-01-01 -> 1970-01-01
const WIB_OFFSET_MS = 7 * 3600_000;
const DEFAULT_SERVERS = ['time.cloudflare.com', 'time.google.com', 'time.windows.com', 'pool.ntp.org'];

export interface ClockStatus {
  offset_ms: number;
  rtt_ms: number | null;
  source: 'ntp' | 'https-trace' | 'local';
  server: string | null;
  synced_at_wib: string | null;
  now_ms: number;
  now_wib: string;
}

/** Deterministic Asia/Jakarta (UTC+7) formatter with optional milliseconds. */
export function formatWib(epochMs: number, includeMs = true): string {
  const rounded = Math.round(epochMs);
  const d = new Date(rounded + WIB_OFFSET_MS);
  const pad2 = (n: number): string => String(n).padStart(2, '0');
  const pad3 = (n: number): string => String(n).padStart(3, '0');
  const datePart = `${d.getUTCFullYear()}-${pad2(d.getUTCMonth() + 1)}-${pad2(d.getUTCDate())}`;
  const hhmmss = `${pad2(d.getUTCHours())}:${pad2(d.getUTCMinutes())}:${pad2(d.getUTCSeconds())}`;
  return includeMs ? `${datePart} ${hhmmss}.${pad3(d.getUTCMilliseconds())} WIB` : `${datePart} ${hhmmss} WIB`;
}

interface NtpSample {
  atomicAtPerfAnchorMs: number;
  perfAnchorMs: number;
  offsetMs: number;
  rttMs: number;
  server: string;
  source: 'ntp' | 'https-trace';
}

function readNtpTimestampMs(buf: Buffer, offset: number): number | null {
  const seconds = buf.readUInt32BE(offset);
  const fraction = buf.readUInt32BE(offset + 4);
  if (seconds === 0) return null;
  const unixSec = seconds - NTP_EPOCH_OFFSET_SEC;
  return unixSec * 1000 + (fraction * 1000) / 0x1_0000_0000;
}

/** Single UDP SNTPv4 probe against `host:123` using monotonic RTT measurement. */
export function querySntpOnce(host: string, timeoutMs = 1400): Promise<NtpSample> {
  return new Promise((resolve, reject) => {
    const sock = dgram.createSocket('udp4');
    let settled = false;
    const done = (err?: Error, sample?: NtpSample): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        sock.close();
      } catch {
        /* ignore */
      }
      if (err || !sample) reject(err ?? new Error('empty SNTP sample'));
      else resolve(sample);
    };

    const timer = setTimeout(() => done(new Error(`SNTP timeout (${host})`)), timeoutMs);
    sock.once('error', (err) => done(err));

    const req = Buffer.alloc(48);
    req[0] = 0x23; // LI=0, VN=4, Mode=3 (client)
    let t0Wall = Date.now();
    let p0 = performance.now();

    sock.once('message', (msg) => {
      const p3 = performance.now();
      const t3Wall = Date.now();
      if (msg.length < 48) {
        done(new Error('short SNTP packet'));
        return;
      }
      const stratum = msg[1] ?? 0;
      if (stratum === 0 || stratum > 15) {
        done(new Error(`unsynchronized SNTP stratum ${stratum}`));
        return;
      }
      const t1 = readNtpTimestampMs(msg, 32);
      const t2 = readNtpTimestampMs(msg, 40);
      if (t1 === null || t2 === null) {
        done(new Error('zero SNTP timestamp'));
        return;
      }
      const elapsedPerf = Math.max(0, p3 - p0);
      const serverProc = Math.max(0, t2 - t1);
      const rttMs = Math.max(0, elapsedPerf - serverProc);
      // Server transmit time t2 + half one-way path delay = exact atomic time at p3!
      const atomicAtP3 = t2 + rttMs / 2;
      const offsetMs = Math.round(atomicAtP3 - t3Wall);
      // Also sanity check against standard symmetric formula
      const symOffset = ((t1 - t0Wall) + (t2 - t3Wall)) / 2;
      if (Math.abs(offsetMs) > 86_400_000 || Math.abs(symOffset) > 86_400_000) {
        done(new Error(`implausible SNTP offset ${offsetMs}ms`));
        return;
      }
      done(undefined, {
        atomicAtPerfAnchorMs: atomicAtP3,
        perfAnchorMs: p3,
        offsetMs,
        rttMs: Math.round(rttMs * 10) / 10,
        server: host,
        source: 'ntp',
      });
    });

    t0Wall = Date.now();
    p0 = performance.now();
    sock.send(req, 0, req.length, 123, host, (err) => {
      if (err) done(err);
    });
  });
}

/** HTTPS fallback when UDP/123 is blocked (Cloudflare trace carries ms epoch). */
async function queryHttpsTrace(timeoutMs = 2000): Promise<NtpSample> {
  const p0 = performance.now();
  const res = await fetch('https://cloudflare.com/cdn-cgi/trace', {
    signal: AbortSignal.timeout(timeoutMs),
    headers: { 'cache-control': 'no-cache' },
  });
  const text = await res.text();
  const p3 = performance.now();
  const t3Wall = Date.now();
  const match = /^ts=(\d+(?:\.\d+)?)$/m.exec(text);
  if (!match?.[1]) throw new Error('missing ts in cloudflare trace');
  const serverMs = Number(match[1]) * 1000;
  if (!Number.isFinite(serverMs)) throw new Error('invalid ts in cloudflare trace');
  const rttMs = Math.max(0, p3 - p0);
  const atomicAtP3 = serverMs + rttMs / 2;
  const offsetMs = Math.round(atomicAtP3 - t3Wall);
  if (Math.abs(offsetMs) > 86_400_000) throw new Error(`implausible HTTPS offset ${offsetMs}ms`);
  return {
    atomicAtPerfAnchorMs: atomicAtP3,
    perfAnchorMs: p3,
    offsetMs,
    rttMs: Math.round(rttMs),
    server: 'cloudflare.com',
    source: 'https-trace',
  };
}

export interface ClockOptions {
  /** Base local clock (override in deterministic unit tests). */
  localNow?: () => number;
  /** Disable network probes (for unit tests). */
  disableNetwork?: boolean;
  log?: (msg: string) => void;
}

export class ClockSync {
  private offsetMs = 0;
  private rttMs: number | null = null;
  private source: 'ntp' | 'https-trace' | 'local' = 'local';
  private server: string | null = null;
  private syncedAtAtomicMs: number | null = null;
  /** Monotonic anchor (used only when `localNow` is the real system `Date.now`). */
  private atomicAnchorMs: number | null = null;
  private perfAnchorMs: number | null = null;
  private readonly usesCustomClock: boolean;
  private readonly localNow: () => number;
  private readonly disableNetwork: boolean;
  private readonly log: (msg: string) => void;
  private inflight: Promise<ClockStatus> | null = null;
  private lastSyncWallMs = 0;

  constructor(opts: ClockOptions = {}) {
    this.usesCustomClock = opts.localNow !== undefined;
    this.localNow = opts.localNow ?? Date.now;
    this.disableNetwork = opts.disableNetwork ?? false;
    this.log = opts.log ?? (() => undefined);
  }

  /** High-resolution current atomic epoch timestamp in milliseconds (fractional capable). */
  nowExact(): number {
    if (!this.usesCustomClock && this.atomicAnchorMs !== null && this.perfAnchorMs !== null) {
      return this.atomicAnchorMs + (performance.now() - this.perfAnchorMs);
    }
    return this.localNow() + this.offsetMs;
  }

  /** Current atomic epoch timestamp in integer milliseconds. */
  now(): number {
    return Math.round(this.nowExact());
  }

  /** Milliseconds elapsed since last network sync. */
  ageMs(): number {
    return this.lastSyncWallMs > 0 ? Date.now() - this.lastSyncWallMs : Infinity;
  }

  /** Manually set clock offset (for testing). */
  setOffsetForTest(offsetMs: number): void {
    this.offsetMs = offsetMs;
    this.atomicAnchorMs = null;
    this.perfAnchorMs = null;
    this.source = 'ntp';
    this.server = 'test-clock';
    this.rttMs = 1;
    this.syncedAtAtomicMs = this.localNow() + offsetMs;
  }

  status(): ClockStatus {
    const cur = this.now();
    // Recompute live offset against current OS wall clock so UI always sees real drift
    const currentDrift = this.usesCustomClock ? this.offsetMs : Math.round(cur - Date.now());
    return {
      offset_ms: currentDrift,
      rtt_ms: this.rttMs,
      source: this.source,
      server: this.server,
      synced_at_wib: this.syncedAtAtomicMs !== null ? formatWib(this.syncedAtAtomicMs) : null,
      now_ms: cur,
      now_wib: formatWib(cur),
    };
  }

  /**
   * Refresh offset from NTP pools (or HTTPS fallback). Never throws.
   * Pass `{ burst: true }` before an imminent War drop to run a 2-round multi-sample
   * probe and pick the lowest-RTT sample for sub-10ms accuracy.
   */
  async sync(opts?: { burst?: boolean; minAgeMs?: number }): Promise<ClockStatus> {
    if (this.disableNetwork) return this.status();
    if (opts?.minAgeMs && this.ageMs() < opts.minAgeMs && this.source !== 'local') {
      return this.status();
    }
    if (this.inflight) return this.inflight;
    this.inflight = this.doSync(Boolean(opts?.burst)).finally(() => {
      this.inflight = null;
    });
    return this.inflight;
  }

  private applySample(best: NtpSample): void {
    this.atomicAnchorMs = best.atomicAtPerfAnchorMs;
    this.perfAnchorMs = best.perfAnchorMs;
    this.offsetMs = best.offsetMs;
    this.rttMs = best.rttMs;
    this.source = best.source;
    this.server = best.server;
    this.syncedAtAtomicMs = Math.round(best.atomicAtPerfAnchorMs);
    this.lastSyncWallMs = Date.now();
  }

  private async doSync(burst: boolean): Promise<ClockStatus> {
    const probes: Promise<NtpSample>[] = DEFAULT_SERVERS.map((host) => querySntpOnce(host, 1300));
    if (burst) {
      // Second staggered wave (+60ms) across fastest anycast servers to beat single-packet jitter
      probes.push(
        new Promise<NtpSample>((resolve, reject) => {
          setTimeout(() => {
            querySntpOnce('time.cloudflare.com', 1200).then(resolve, reject);
          }, 60);
        }),
        new Promise<NtpSample>((resolve, reject) => {
          setTimeout(() => {
            querySntpOnce('time.google.com', 1200).then(resolve, reject);
          }, 60);
        }),
      );
    }

    const results = await Promise.allSettled(probes);
    const good: NtpSample[] = [];
    for (const r of results) {
      if (r.status === 'fulfilled') good.push(r.value);
    }

    if (good.length > 0) {
      // Filter outliers if >= 3 samples exist (discard samples > 250ms away from median offset)
      let pool = good;
      if (good.length >= 3) {
        const sortedOffsets = [...good].map((s) => s.offsetMs).sort((a, b) => a - b);
        const median = sortedOffsets[Math.floor(sortedOffsets.length / 2)]!;
        const inliers = good.filter((s) => Math.abs(s.offsetMs - median) <= 250);
        if (inliers.length > 0) pool = inliers;
      }
      // Lowest RTT sample has the tightest upper bound on network asymmetry error (±RTT/2)
      pool.sort((a, b) => a.rttMs - b.rttMs);
      const best = pool[0]!;
      this.applySample(best);
      this.log(
        `clock synced via NTP${burst ? ' [BURST]' : ''} (${best.server}, ${pool.length} samples): offset=${best.offsetMs}ms rtt=${best.rttMs}ms`,
      );
      return this.status();
    }

    try {
      const fallback = await queryHttpsTrace(2000);
      this.applySample(fallback);
      this.log(`clock synced via HTTPS (${fallback.server}): offset=${fallback.offsetMs}ms rtt=${fallback.rttMs}ms`);
    } catch (err) {
      this.log(`clock sync fallback to local system time: ${String(err)}`);
    }
    return this.status();
  }
}
