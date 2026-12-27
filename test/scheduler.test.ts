import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import type { WAMessage } from '@whiskeysockets/baileys';
import { ClockSync, formatWib } from '../src/ntp.js';
import { DEFAULT_WAR_OFFSET_MS, parseWibTime, resolveRecipient, WaScheduler } from '../src/scheduler.js';
import { attachSelfCommands, executeSelfCommand, parseScheduleCommandBody } from '../src/selfcmd.js';
import { makeHarness } from './helpers.js';

describe('WIB time parser & formatter', () => {
  // Base: 2026-12-26 10:00:00.000 WIB -> 2026-12-26 03:00:00.000 UTC
  const baseMs = Date.UTC(2026, 11, 26, 3, 0, 0, 0);

  it('formats deterministic WIB strings', () => {
    expect(formatWib(baseMs)).toBe('2026-12-26 10:00:00.000 WIB');
  });

  it('parses Indonesian dates, ISO WIB, relative offsets, and named days', () => {
    expect(formatWib(parseWibTime('28-12-2026 07:00:00', baseMs))).toBe('2026-12-28 07:00:00.000 WIB');
    expect(formatWib(parseWibTime('28/12/2026 07:00:00.050', baseMs))).toBe('2026-12-28 07:00:00.050 WIB');
    expect(formatWib(parseWibTime('2026-12-28 07:00:00', baseMs))).toBe('2026-12-28 07:00:00.000 WIB');
    expect(formatWib(parseWibTime('2026-12-28T07:00:00+07:00', baseMs))).toBe('2026-12-28 07:00:00.000 WIB');
    expect(formatWib(parseWibTime('besok 08:30', baseMs))).toBe('2026-12-27 08:30:00.000 WIB');
    expect(formatWib(parseWibTime('+15s', baseMs))).toBe('2026-12-26 10:00:15.000 WIB');
    // Time-only already passed today (07:00 < 10:00) -> rolls to tomorrow!
    expect(formatWib(parseWibTime('07:00', baseMs))).toBe('2026-12-27 07:00:00.000 WIB');
    // Time-only still ahead today (19:45 > 10:00) -> stays today!
    expect(formatWib(parseWibTime('19:45', baseMs))).toBe('2026-12-26 19:45:00.000 WIB');
  });
});

describe('Flexible recipient resolution', () => {
  it('resolves local Indonesian 08xx numbers, self keywords, and cached contact names', async () => {
    const h = makeHarness(true);
    await h.client.start();
    const sock = h.sockets[0]!;
    sock.emit('connection.update', { connection: 'open' });
    sock.emit('contacts.upsert', [
      { id: '6281234567890@s.whatsapp.net', name: 'Miss June English' },
    ]);

    const r1 = await resolveRecipient('0812-3456-7890', h.client);
    expect(r1.jid).toBe('6281234567890@s.whatsapp.net');
    expect(r1.display).toContain('Miss June English');

    const rSelf = await resolveRecipient('saya', h.client);
    expect(rSelf.jid).toBe('911234567890@s.whatsapp.net');

    const rName = await resolveRecipient('Miss June', h.client);
    expect(rName.jid).toBe('6281234567890@s.whatsapp.net');
  });
});

describe('WaScheduler sub-millisecond atomic war precision, E2EE target pre-warm & single-fire lock', () => {
  it('fires right at 07:00:00.015 atomic WIB EVEN when Windows OS clock lags by -1589ms, pre-warms E2EE target, and sends strictly 1x', async () => {
    const targetEpoch = Date.UTC(2026, 11, 28, 0, 0, 0, 0); // 2026-12-28 07:00:00.000 WIB
    let atomicMs = targetEpoch - 25_000;
    // Simulate Raihan's real laptop Windows clock lag (-1589ms behind atomic NTP!)
    let localWindowsMs = atomicMs - 1589;

    const h = makeHarness(true, { now: () => localWindowsMs });
    await h.client.start();
    const sock = h.sockets[0]!;
    sock.emit('connection.update', { connection: 'open' });

    // Track E2EE target pre-warm calls (USync device enumeration + Signal pre-key session assertion)
    const usyncTargets: string[][] = [];
    const assertedSessions: string[][] = [];
    (sock as unknown as { getUSyncDevices: (jids: string[]) => Promise<{ user: string; jid: string }[]> }).getUSyncDevices =
      async (jids: string[]) => {
        usyncTargets.push(jids);
        return [{ user: '6281234567890', jid: '6281234567890:0@s.whatsapp.net' }];
      };
    (sock as unknown as { assertSessions: (jids: string[]) => Promise<boolean> }).assertSessions = async (
      jids: string[],
    ) => {
      assertedSessions.push(jids);
      return true;
    };

    // Fast pre-warmed socket send (45ms network ACK) while dashboard polls concurrently
    sock.sendImpl = async () => {
      await new Promise((r) => setTimeout(r, 45));
      return {
        key: { id: `MSG${sock.sent.length}`, remoteJid: 'x@s.whatsapp.net', fromMe: true },
        message: { conversation: 'sent' },
        messageTimestamp: Math.floor(atomicMs / 1000),
      };
    };

    const clock = new ClockSync({ localNow: () => atomicMs, disableNetwork: true });
    const sched = new WaScheduler(h.client, { authDir: h.authDir, clock });

    const job = await sched.schedule({
      to: '081234567890',
      when: '28-12-2026 07:00:00',
      text: '- Nama Lengkap : Raihan\n- Kelas : Grammar',
      war_mode: true,
      label: 'War Miss June',
    });

    expect(job.id).toBe('J1');
    expect(job.offset_ms).toBe(DEFAULT_WAR_OFFSET_MS); // +15ms (no longer +300ms!)
    expect(job.fire_at_wib).toBe('2026-12-28 07:00:00.000 WIB');

    // Explicit 0ms offset must also be respected without secret clamping!
    const exactZeroJob = await sched.schedule({
      to: '081234567890',
      when: '28-12-2026 08:00:00',
      text: 'Exact zero ms test',
      war_mode: true,
      offset_ms: 0,
    });
    expect(exactZeroJob.offset_ms).toBe(0);
    sched.cancel(exactZeroJob.id);

    // Reload from disk in master daemon scheduler instance
    const sched2 = new WaScheduler(h.client, { authDir: h.authDir, clock });
    sched2.start();
    await new Promise((r) => setTimeout(r, 25));

    // At T-25s, Stage-1 E2EE Pre-Warm MUST have already cached recipient devices & Signal sessions!
    expect(usyncTargets.length).toBeGreaterThanOrEqual(1);
    expect(usyncTargets[0]).toContain('6281234567890@s.whatsapp.net');
    expect(assertedSessions).toEqual([['6281234567890:0@s.whatsapp.net']]);

    // 1. At atomic 06:59:59.999 WIB (1ms BEFORE 07:00:00.000), MUST NOT FIRE!
    atomicMs = targetEpoch - 1;
    localWindowsMs = atomicMs - 1589;
    sched2.tick();
    expect(sock.sent).toHaveLength(0);

    // 2. At atomic 07:00:00.015 WIB — EVEN THOUGH Windows clock is still at 06:59:58.426 (-1589ms!),
    // IT MUST FIRE IMMEDIATELY (0ms wasted waiting for Windows' wrong clock!)
    atomicMs = targetEpoch + 15;
    localWindowsMs = atomicMs - 1589; // 06:59:58.426 local Windows time!
    for (let i = 0; i < 15; i++) {
      sched2.tick();
      sched2.list('pending');
      await new Promise((r) => setTimeout(r, 5));
    }
    await new Promise((r) => setTimeout(r, 80));

    const toTarget = sock.sent.filter((s) => s.jid === '6281234567890@s.whatsapp.net');
    expect(toTarget).toHaveLength(1);
    expect(toTarget[0]?.content).toEqual({ text: '- Nama Lengkap : Raihan\n- Kelas : Grammar' });
    // Protobuf timestamp passed to Baileys is guaranteed >= 07:00:00.000 (NEVER 06:59:59!)
    expect(toTarget[0]?.options?.timestamp?.getTime()).toBe(targetEpoch + 15);

    const hist = sched2.list('history').jobs.find((j) => j.id === 'J1');
    expect(hist?.sent_delta_ms).toBe(15);
    expect(hist?.sent_at_wib).toBe('2026-12-28 07:00:00.015 WIB');

    const toSelf = sock.sent.filter((s) => s.jid === '911234567890@s.whatsapp.net');
    expect(toSelf).toHaveLength(1);
    expect((toSelf[0]?.content as { text: string }).text).toContain('Δ +15ms');
    sched2.stop();
  });

  it('auto-migrates legacy pending 300ms war jobs to 15ms on boot', () => {
    const targetEpoch = Date.UTC(2026, 11, 28, 0, 0, 0, 0);
    const h = makeHarness(true);
    writeFileSync(
      path.join(h.authDir, 'schedules.json'),
      JSON.stringify({
        nextSeq: 2,
        jobs: [
          {
            id: 'J1',
            to: '6281234567890@s.whatsapp.net',
            to_display: '+6281234567890',
            text: 'Legacy War Job',
            fire_at_ms: targetEpoch,
            fire_at_wib: '2026-12-28 07:00:00.000 WIB',
            offset_ms: 300,
            war_mode: true,
            repeat: 'none',
            source: 'cli',
            notify_self: true,
            status: 'pending',
            created_at_wib: '2026-12-26 05:14:14.734 WIB',
          },
        ],
      }),
      'utf8',
    );
    const clock = new ClockSync({ localNow: () => targetEpoch - 60_000, disableNetwork: true });
    const sched = new WaScheduler(h.client, { authDir: h.authDir, clock });
    expect(sched.list('pending').jobs[0]?.offset_ms).toBe(15);
  });
});

describe('Phone Self-Chat (!command) controller', () => {
  it('parses both pipe-separated and space-separated multi-line schedule commands', () => {
    const p1 = parseScheduleCommandBody('28-12-2026 07:00:00 | 081234567890 | Baris 1\nBaris 2');
    expect(p1).toEqual({ when: '28-12-2026 07:00:00', to: '081234567890', text: 'Baris 1\nBaris 2' });

    const p2 = parseScheduleCommandBody('besok 08:00 081234567890 Halo Pak\nIzin kuliah');
    expect(p2).toEqual({ when: 'besok 08:00', to: '081234567890', text: 'Halo Pak\nIzin kuliah' });
  });

  it('triggers on self-chat (phone JID & LID), supports !ubah offset ms, ignores friend chats, and never loops', async () => {
    const nowMs = Date.UTC(2026, 11, 26, 3, 0, 0, 0);
    const h = makeHarness(true, { now: () => nowMs });
    await h.client.start();
    const sock = h.sockets[0]!;
    sock.emit('connection.update', { connection: 'open' });

    const clock = new ClockSync({ localNow: () => nowMs, disableNetwork: true });
    const sched = new WaScheduler(h.client, { authDir: h.authDir, clock });
    const detach = attachSelfCommands(h.client, sched);

    // 1. Typing !menu in someone ELSE's chat must be completely ignored!
    const friendMsg: WAMessage = {
      key: { id: 'EXT1', remoteJid: '628111111111@s.whatsapp.net', fromMe: true },
      message: { conversation: '!menu' },
      messageTimestamp: Math.floor(nowMs / 1000),
    };
    sock.emit('messages.upsert', { messages: [friendMsg], type: 'append' });
    await new Promise((r) => setTimeout(r, 30));
    expect(sock.sent).toHaveLength(0);

    // 2. Typing !war in SELF-CHAT via LID must schedule with +15ms default & reply!
    const selfLidMsg: WAMessage = {
      key: { id: 'SELF1', remoteJid: '1234@lid', fromMe: true },
      message: { conversation: '!war 28-12-2026 07:00:00 | 081234567890 | Halo Miss June\nBaris 2' },
      messageTimestamp: Math.floor(nowMs / 1000),
    };
    sock.emit('messages.upsert', { messages: [selfLidMsg], type: 'append' });
    await new Promise((r) => setTimeout(r, 40));

    expect(sched.list('pending').jobs).toHaveLength(1);
    expect(sched.list('pending').jobs[0]?.war_mode).toBe(true);
    expect(sched.list('pending').jobs[0]?.offset_ms).toBe(15);

    // 3. Updating millisecond offset directly via !ubah J1 | +0ms
    const editOffsetReply = await executeSelfCommand('!ubah J1 | +0ms', h.client, sched);
    expect(editOffsetReply).toContain('offset +0ms');
    expect(sched.list('pending').jobs[0]?.offset_ms).toBe(0);

    // 4. Cancellation via executeSelfCommand
    const cancelReply = await executeSelfCommand('!batal J1', h.client, sched);
    expect(cancelReply).toContain('Berhasil membatalkan');
    expect(sched.list('pending').jobs).toHaveLength(0);

    detach();
    sched.stop();
  });
});
