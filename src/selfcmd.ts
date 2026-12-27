/**
 * Control WA Scheduler & Bot directly from the user's phone via WhatsApp Self-Chat
 * ("Message Yourself" / Chat ke Nomor Sendiri).
 *
 * Safety guarantees:
 * 1. Commands ONLY trigger in Self-Chat (`fromMe === true` AND `remoteJid` is own phone/LID).
 *    Typing `!` in a friend's chat or group NEVER triggers anything.
 * 2. Loop-proof: `WaClient` tracks its own outbound `botSentIds` and all bot replies
 *    begin with emojis, never `!`.
 */
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import type { WaClient } from './client.js';
import type { RepeatMode, ScheduledJob, WaScheduler } from './scheduler.js';
import { resolveRecipient } from './scheduler.js';

const NO_PIPE_SCHEDULE_RE =
  /^((?:hari\s+ini|today|besok|tomorrow|lusa)\s+\S+|\d{1,4}[-/]\d{1,2}(?:[-/]\d{2,4})?\s+\S+|\+?\d+(?:\.\d+)?\s*(?:ms|s|sec|det|detik|m|min|menit|h|hr|jam|d|hari)|\d{1,2}[:.]\d{2}(?:[:.]\d{2}(?:\.\d{1,3})?)?|sekarang|now)\s+(\S+)\s+([\s\S]+)$/i;

export function parseScheduleCommandBody(body: string): { when: string; to: string; text: string } | null {
  const firstPipe = body.indexOf('|');
  if (firstPipe >= 0) {
    const secondPipe = body.indexOf('|', firstPipe + 1);
    if (secondPipe < 0) return null;
    const when = body.slice(0, firstPipe).trim();
    const to = body.slice(firstPipe + 1, secondPipe).trim();
    const text = body.slice(secondPipe + 1).trim();
    if (!when || !to || !text) return null;
    return { when, to, text };
  }

  const m = NO_PIPE_SCHEDULE_RE.exec(body.trim());
  if (!m?.[1] || !m[2] || !m[3]) return null;
  return { when: m[1].trim(), to: m[2].trim(), text: m[3].trim() };
}

function formatJobSummary(j: ScheduledJob): string {
  const offSign = j.offset_ms >= 0 ? `+${j.offset_ms}` : `${j.offset_ms}`;
  const modeTag = j.war_mode ? `🎯 WAR (${offSign}ms)` : j.repeat !== 'none' ? `🔁 ${j.repeat}` : '⏰ Biasa';
  const preview = j.text.length > 70 ? `${j.text.slice(0, 70)}…` : j.text;
  return (
    `*[${j.id}]* ${j.label ? `(${j.label}) ` : ''}${modeTag}\n` +
    `   👤 ${j.to_display}\n` +
    `   🕒 ${j.fire_at_wib}\n` +
    `   💬 ${preview.replace(/\n/g, ' ↵ ')}`
  );
}

const MENU_TEXT =
  `🤖 *WA BOT & SCHEDULER — MENU KONTROL HP*\n` +
  `_(Ketik perintah ini di chat nomor sendiri kapan saja)_\n\n` +
  `1️⃣ *Jadwal Pesan Biasa*\n` +
  `\`!jadwal <waktu> | <tujuan> | <pesan>\`\n` +
  `_Contoh:_ \`!jadwal besok 08:00 | Pak Budi | Pagi Pak, izin...\`\n` +
  `_Contoh tes:_ \`!jadwal +10s | saya | Tes kirim otomatis!\`\n\n` +
  `2️⃣ *Jadwal WAR Presisi Milidetik (Jam Atom NTP)*\n` +
  `\`!war <waktu> | <tujuan> | <pesan>\`\n` +
  `_Contoh:_ \`!war 28-12-2026 07:00:00 | 081234567890 | Halo...\`\n\n` +
  `3️⃣ *Jadwal Rutin Harian / Mingguan*\n` +
  `\`!harian 07:30 | saya | Jangan lupa absen!\`\n\n` +
  `4️⃣ *Kelola Jadwal & Kontak*\n` +
  `• \`!list\` — Lihat semua jadwal aktif\n` +
  `• \`!riwayat\` — Lihat riwayat pesan terkirim\n` +
  `• \`!ubah J1 | 07:15\` — Geser jam jadwal J1\n` +
  `• \`!batal J1\` (atau \`!batal semua\`) — Batalkan jadwal\n` +
  `• \`!kirim <tujuan> | <pesan>\` — Kirim langsung detik ini\n` +
  `• \`!cari <nama>\` — Cari nomor kontak/grup WA\n` +
  `• \`!link\` — Ambil link website publik untuk di-share ke teman\n` +
  `• \`!status\` — Cek koneksi & akurasi jam atom NTP\n\n` +
  `💡 _Tujuan bisa diisi nomor \`0857xxx\`, \`saya\`, atau langsung *Nama Kontak*! Pesan juga boleh multi-baris (Enter)._`;

export async function executeSelfCommand(
  rawText: string,
  client: WaClient,
  scheduler: WaScheduler,
): Promise<string | null> {
  const trimmed = rawText.trim();
  if (!trimmed.startsWith('!')) return null;

  const firstSpace = trimmed.search(/\s/);
  const cmd = (firstSpace < 0 ? trimmed.slice(1) : trimmed.slice(1, firstSpace)).toLowerCase();
  const body = firstSpace < 0 ? '' : trimmed.slice(firstSpace + 1).trim();

  try {
    switch (cmd) {
      case 'menu':
      case 'help':
      case 'bantuan':
      case 'start':
        return MENU_TEXT;

      case 'status':
      case 'jam':
      case 'ping': {
        const clk = await scheduler.clock.sync();
        const st = client.status();
        const list = scheduler.list('pending');
        const sign = clk.offset_ms >= 0 ? `+${clk.offset_ms}` : `${clk.offset_ms}`;
        return (
          `🟢 *STATUS WA BOT & JAM ATOM*\n` +
          `• Akun: ${st.me?.name ?? '-'} (${st.me?.number ?? '-'})\n` +
          `• Koneksi WA: ${st.connected ? 'Terhubung Aktif ⚡' : st.status}\n` +
          `• Waktu Atom: ${clk.now_wib}\n` +
          `• Akurasi NTP: ${clk.source.toUpperCase()} (${clk.server ?? 'lokal'}, koreksi ${sign}ms${clk.rtt_ms !== null ? `, RTT ${clk.rtt_ms}ms` : ''})\n` +
          `• Jadwal Aktif: *${list.pending_count}* antrean`
        );
      }

      case 'list':
      case 'daftar': {
        const res = scheduler.list('pending', 30);
        if (res.jobs.length === 0) {
          return (
            `📋 *DAFTAR JADWAL WA AKTIF*\n` +
            `Belum ada jadwal yang mengantre.\n` +
            `🕒 Waktu sekarang: ${res.now_wib}\n\n` +
            `Ketik \`!menu\` untuk melihat contoh cara menjadwalkan.`
          );
        }
        return (
          `📋 *DAFTAR JADWAL WA AKTIF (${res.jobs.length})*\n` +
          `🕒 Jam Atom: ${res.now_wib}\n\n` +
          res.jobs.map(formatJobSummary).join('\n\n') +
          `\n\n_Ketik \`!batal <ID>\` untuk membatalkan._`
        );
      }

      case 'riwayat':
      case 'history': {
        const res = scheduler.list('history', 10);
        if (res.jobs.length === 0) return `📜 Belum ada riwayat jadwal terkirim/dibatalkan.`;
        const lines = res.jobs.map((j) => {
          const icon = j.status === 'sent' ? '✅' : j.status === 'cancelled' ? '🚫' : '❌';
          const detail =
            j.status === 'sent'
              ? `Terkirim ${j.sent_at_wib ?? ''} (Δ ${j.sent_delta_ms !== undefined ? (j.sent_delta_ms >= 0 ? '+' : '') + j.sent_delta_ms + 'ms' : '-'})`
              : j.status === 'cancelled'
                ? 'Dibatalkan'
                : `Gagal: ${j.error ?? '-'}`;
          return `${icon} *[${j.id}]* ${j.to_display}\n   ${detail}`;
        });
        return `📜 *10 RIWAYAT JADWAL TERAKHIR*\n\n${lines.join('\n\n')}`;
      }

      case 'jadwal':
      case 'war':
      case 'harian':
      case 'mingguan': {
        if (!body) {
          if (cmd === 'jadwal') {
            return executeSelfCommand('!list', client, scheduler);
          }
          return (
            `⚠️ Format: \`!${cmd} <waktu> | <tujuan> | <pesan>\`\n` +
            `Contoh: \`!${cmd} 28-12-2026 07:00:00 | 081234567890 | Halo...\``
          );
        }
        const parsed = parseScheduleCommandBody(body);
        if (!parsed) {
          return (
            `⚠️ Format kurang lengkap.\n` +
            `Gunakan pemisah \`|\`:\n` +
            `\`!${cmd} <waktu> | <nomor/nama> | <isi pesan>\`\n\n` +
            `Contoh:\n\`!${cmd} +15s | saya | Tes kirim otomatis\``
          );
        }
        const repeat: RepeatMode = cmd === 'harian' ? 'daily' : cmd === 'mingguan' ? 'weekly' : 'none';
        const warMode = cmd === 'war';
        const job = await scheduler.schedule({
          when: parsed.when,
          to: parsed.to,
          text: parsed.text,
          war_mode: warMode,
          repeat,
          source: 'phone',
        });
        return (
          `✅ *JADWAL TERSIMPAN [${job.id}]*\n` +
          `• Mode: ${job.war_mode ? `🎯 WAR Presisi Tinggi (+${job.offset_ms}ms jam atom)` : job.repeat !== 'none' ? `🔁 Rutin (${job.repeat})` : '⏰ Terjadwal'}\n` +
          `• Tujuan: ${job.to_display}\n` +
          `• Waktu Tembak: *${job.fire_at_wib}*\n` +
          `• Pesan:\n${job.text}\n\n` +
          `_(Ketik \`!batal ${job.id}\` jika ingin membatalkan)_`
        );
      }

      case 'batal':
      case 'cancel':
      case 'hapus': {
        if (!body) return `⚠️ Masukkan ID jadwal yang mau dibatalkan. Contoh: \`!batal J1\` atau \`!batal semua\`.`;
        const res = scheduler.cancel(body);
        if (res.count === 0) return `ℹ️ Tidak ada jadwal aktif yang perlu dibatalkan.`;
        return `🚫 Berhasil membatalkan *${res.count}* jadwal: *${res.cancelled.join(', ')}*.`;
      }

      case 'ubah':
      case 'edit': {
        const parts = body.split('|').map((s) => s.trim());
        if (parts.length < 2 || !parts[0] || !parts[1]) {
          return `⚠️ Format ubah jadwal:\n\`!ubah <ID> | <waktu baru>\`\natau\n\`!ubah <ID> | <waktu baru> | <pesan baru>\``;
        }
        const offsetMatch = /^([+-]?\d+)\s*ms$/i.exec(parts[1]);
        const job = offsetMatch
          ? await scheduler.update({ id: parts[0], offset_ms: Number(offsetMatch[1]) })
          : await scheduler.update({
              id: parts[0],
              when: parts[1],
              ...(parts[2] ? { text: parts.slice(2).join(' | ') } : {}),
            });
        const offSign = job.offset_ms >= 0 ? `+${job.offset_ms}` : `${job.offset_ms}`;
        return (
          `✏️ *JADWAL [${job.id}] DIPERBARUI*\n` +
          `• Tujuan: ${job.to_display}\n` +
          `• Waktu Target: *${job.fire_at_wib}* (offset ${offSign}ms)\n` +
          `• Pesan: ${job.text}`
        );
      }

      case 'kirim': {
        if (!body) return `⚠️ Format: \`!kirim <nomor/nama> | <isi pesan>\``;
        let toRaw: string;
        let msgText: string;
        const pipe = body.indexOf('|');
        if (pipe >= 0) {
          toRaw = body.slice(0, pipe).trim();
          msgText = body.slice(pipe + 1).trim();
        } else {
          const sp = body.search(/\s/);
          if (sp < 0) return `⚠️ Format: \`!kirim <nomor/nama> | <isi pesan>\``;
          toRaw = body.slice(0, sp).trim();
          msgText = body.slice(sp + 1).trim();
        }
        if (!toRaw || !msgText) return `⚠️ Tujuan dan pesan tidak boleh kosong.`;
        const { jid, display } = await resolveRecipient(toRaw, client);
        await client.send(jid, { text: msgText });
        return `🚀 Pesan langsung berhasil dikirim ke *${display}*!`;
      }

      case 'cari':
      case 'kontak': {
        if (!body) return `⚠️ Masukkan nama yang dicari. Contoh: \`!cari Budi\``;
        const hits = await client.searchContacts(body, 10);
        if (hits.length === 0) return `🔍 Tidak ditemukan kontak/grup dengan kata kunci "${body}".`;
        const lines = hits.map((h, idx) => `${idx + 1}. *${h.name}* — \`${h.number ?? h.id}\``);
        return `🔍 *HASIL PENCARIAN KONTAK "${body}"*\n\n${lines.join('\n')}`;
      }

      case 'link':
      case 'share': {
        // Owner authDir = <root>/auth; Guest authDir = <root>/workspaces/<guest>/auth
        const parentDir = path.resolve(client.authDir, '..');
        const grandParentDir = path.resolve(parentDir, '..');
        const isGuest = path.basename(grandParentDir).toLowerCase() === 'workspaces';
        const repoRoot = isGuest ? path.resolve(grandParentDir, '..') : parentDir;

        const pubFile = path.join(repoRoot, 'auth', 'public-url.json');
        const cfgFile = path.join(repoRoot, 'workspaces', 'config.json');
        const pidFile = path.join(repoRoot, 'auth', 'httpd.pid');

        // Ask live local daemon to verify & auto-heal tunnel reachability first (only when attached to live daemon dir)
        let url: string | null = null;
        let invite = '';
        let publicEnabled = true;
        if (existsSync(pidFile)) {
          try {
            const localPort = Number(process.env['PORT']) || 8765;
            const liveRes = await fetch(`http://127.0.0.1:${localPort}/api/internal/ensure-link`, {
              method: 'POST',
              signal: AbortSignal.timeout(15_000),
            });
            if (liveRes.ok) {
              const j = (await liveRes.json()) as {
                ok?: boolean;
                data?: { url?: string | null; publicEnabled?: boolean; inviteCode?: string };
              };
              if (j.ok && j.data) {
                url = j.data.url ?? null;
                invite = j.data.inviteCode ?? '';
                publicEnabled = j.data.publicEnabled ?? true;
              }
            }
          } catch {
            /* fallback to disk files below */
          }
        }
        if (!url && existsSync(pubFile)) {
          try {
            url = (JSON.parse(readFileSync(pubFile, 'utf8')) as { url?: string | null }).url ?? null;
          } catch {
            /* ignore */
          }
        }
        if (!invite && existsSync(cfgFile)) {
          try {
            const cfg = JSON.parse(readFileSync(cfgFile, 'utf8')) as {
              inviteCode?: string;
              publicEnabled?: boolean;
            };
            invite = cfg.inviteCode ?? '';
            publicEnabled = cfg.publicEnabled ?? true;
          } catch {
            /* ignore */
          }
        }
        if (!url || !publicEnabled) {
          return isGuest
            ? `🌐 Link website publik sedang tidak aktif sementara.`
            : `🌐 Link website publik sedang mati atau sedang disiapkan. Buka http://127.0.0.1:8765 di laptop untuk menyalakannya.`;
        }
        if (isGuest) {
          return `🌐 *LINK LOGIN RUANG WA KAMU*\n${url}\n\nBuka link di atas untuk melihat atau mengedit jadwal WA kamu dari browser.`;
        }
        const full = invite ? `${url}/?invite=${encodeURIComponent(invite)}` : url;
        return (
          `🌐 *LINK WEBSITE SHARE KE TEMAN*\n${full}\n\n` +
          `Bagikan link di atas ke temanmu — mereka bisa daftar akun sendiri & tautkan WA masing-masing tanpa mengganggu WA kamu!`
        );
      }

      default:
        // Unknown `!word` in self-chat -> gentle hint
        return `❓ Perintah \`!${cmd}\` tidak dikenali. Ketik \`!menu\` untuk melihat daftar perintah.`;
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    const hint = (err as { hint?: unknown })?.hint;
    return `❌ *Gagal:* ${msg}${typeof hint === 'string' ? `\n💡 _${hint}_` : ''}`;
  }
}

/** Attach live Self-Chat phone command listener to a WaClient. */
export function attachSelfCommands(
  client: WaClient,
  scheduler: WaScheduler,
  log: (msg: string) => void = () => undefined,
): () => void {
  const handledIds = new Set<string>();
  return client.onSelfCommand((evt) => {
    if (handledIds.has(evt.id)) return;
    handledIds.add(evt.id);
    if (handledIds.size > 500) {
      const oldest = handledIds.values().next().value;
      if (oldest !== undefined) handledIds.delete(oldest);
    }
    log(`phone self-command [${evt.id}]: ${evt.text.split('\n')[0]}`);
    void (async () => {
      const reply = await executeSelfCommand(evt.text, client, scheduler);
      if (!reply) return;
      try {
        await client.sendToSelf(reply);
      } catch (err) {
        log(`failed to reply to self-command: ${String(err)}`);
      }
    })();
  });
}
