/**
 * Multi-User Shareable Web Application served at `/` (both http://127.0.0.1:8765
 * and the public Cloudflare HTTPS Share URL).
 *
 * Features:
 * - True RTT-Compensated Live Atomic WIB Clock (accurate on every friend's phone even if their phone clock is wrong!)
 * - Sub-Millisecond War Mode Control (+0ms exact .000, +15ms recommended War, or custom ms) + Target E2EE Pre-Warm indicator
 * - Full Create + Inline Edit (`PATCH /api/schedules/:id`) + Cancel + 1-Click Next-Minute Self-Test + Date-Time Picker helper
 * - Live T-minus Countdown on every queued schedule + Launch Delta & Server ACK Delta in history
 * - Isolated Login & 5-second Registration (with auto-filled `?invite=...` code) + Owner Admin Panel
 * - Dual Pairing per user: Live QR Image + 8-Digit Phone Code
 */
export const DASHBOARD_HTML = `<!DOCTYPE html>
<html lang="id">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>WA War & Universal Scheduler — Atomic Precision</title>
  <style>
    :root {
      --bg: #070d19;
      --card: #111a2e;
      --card2: #0c1323;
      --border: #1f2e4d;
      --accent: #22c55e;
      --accent-hover: #16a34a;
      --blue: #38bdf8;
      --war: #f59e0b;
      --danger: #ef4444;
      --text: #f1f5f9;
      --muted: #94a3b8;
    }
    * { box-sizing: border-box; font-family: 'Segoe UI', system-ui, -apple-system, sans-serif; }
    body { margin: 0; background: var(--bg); color: var(--text); padding: 20px 14px 64px; }
    .wrap { max-width: 980px; margin: 0 auto; }
    header { display: flex; flex-wrap: wrap; justify-content: space-between; align-items: center; gap: 12px; margin-bottom: 18px; }
    h1 { margin: 0; font-size: 1.35rem; display: flex; align-items: center; gap: 9px; }
    .top-actions { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; }
    .badge { padding: 5px 12px; border-radius: 999px; font-size: 0.79rem; font-weight: 600; background: rgba(34,197,94,0.14); color: #4ade80; border: 1px solid rgba(34,197,94,0.35); }
    .badge-user { background: rgba(56,189,248,0.14); color: #7dd3fc; border: 1px solid rgba(56,189,248,0.3); }
    .card { background: var(--card); border: 1px solid var(--border); border-radius: 14px; padding: 18px 20px; margin-bottom: 18px; }
    .card.editing-mode { border-color: var(--blue); box-shadow: 0 0 0 1px rgba(56,189,248,0.35); }
    .card h2 { margin: 0 0 12px; font-size: 1.05rem; }
    .clock-box { display: flex; flex-wrap: wrap; justify-content: space-between; align-items: center; gap: 12px; }
    .clock-time { font-size: 1.52rem; font-weight: 700; font-variant-numeric: tabular-nums; color: var(--blue); letter-spacing: 0.3px; }
    .clock-meta { font-size: 0.81rem; color: var(--muted); line-height: 1.45; text-align: right; }
    @media (max-width: 640px) { .clock-meta { text-align: left; } }
    .grid { display: grid; grid-template-columns: 1.05fr 1.15fr; gap: 18px; }
    @media (max-width: 780px) { .grid { grid-template-columns: 1fr; } }
    label { display: block; font-size: 0.82rem; color: var(--muted); margin: 10px 0 4px; }
    input, textarea, select { width: 100%; background: #080e1c; border: 1px solid var(--border); color: var(--text); border-radius: 9px; padding: 10px 12px; font-size: 0.92rem; }
    input:focus, textarea:focus, select:focus { outline: none; border-color: var(--blue); }
    textarea { min-height: 92px; resize: vertical; }
    .row { display: flex; gap: 10px; align-items: center; margin-top: 11px; flex-wrap: wrap; }
    .chk { display: flex; align-items: center; gap: 8px; font-size: 0.86rem; cursor: pointer; color: #fcd34d; }
    .chk input { width: auto; }
    button { cursor: pointer; border: none; border-radius: 9px; padding: 10px 15px; font-weight: 600; font-size: 0.89rem; transition: 0.15s; }
    button:disabled { opacity: 0.55; cursor: not-allowed; }
    .btn-primary { background: var(--accent); color: #052e16; width: 100%; margin-top: 14px; }
    .btn-primary:hover:not(:disabled) { background: var(--accent-hover); color: #fff; }
    .btn-blue { background: var(--blue); color: #082f49; }
    .btn-outline { background: transparent; color: var(--muted); border: 1px solid var(--border); padding: 6px 11px; font-size: 0.78rem; }
    .btn-outline:hover { color: #fff; border-color: var(--muted); }
    .btn-edit { padding: 6px 11px; font-size: 0.77rem; background: rgba(56,189,248,0.14); color: #7dd3fc; border: 1px solid rgba(56,189,248,0.35); }
    .btn-edit:hover { background: var(--blue); color: #082f49; }
    .btn-sm { padding: 6px 11px; font-size: 0.77rem; background: rgba(239,68,68,0.16); color: #fca5a5; border: 1px solid rgba(239,68,68,0.35); }
    .btn-sm:hover { background: var(--danger); color: #fff; }
    .pill-row { display: flex; flex-wrap: wrap; gap: 6px; margin-top: 6px; }
    .pill-btn { padding: 4px 9px; font-size: 0.74rem; border-radius: 999px; background: #080e1c; color: var(--muted); border: 1px solid var(--border); font-weight: 600; }
    .pill-btn:hover, .pill-btn.active { border-color: var(--war); color: #fde68a; background: rgba(245,158,11,0.13); }
    .job { border: 1px solid var(--border); background: var(--card2); border-radius: 10px; padding: 12px; margin-bottom: 10px; }
    .job.imminent { border-color: var(--war); box-shadow: 0 0 12px rgba(245,158,11,0.18); }
    .job-top { display: flex; justify-content: space-between; align-items: center; gap: 8px; margin-bottom: 6px; flex-wrap: wrap; }
    .job-id { font-weight: 700; color: var(--blue); }
    .tag-war { color: var(--war); font-size: 0.74rem; font-weight: 700; background: rgba(245,158,11,0.15); padding: 2px 8px; border-radius: 99px; }
    .countdown-badge { font-variant-numeric: tabular-nums; font-size: 0.77rem; font-weight: 700; color: #38bdf8; background: rgba(56,189,248,0.11); padding: 2px 8px; border-radius: 6px; display: inline-block; margin-top: 3px; }
    .countdown-badge.hot { color: #fbbf24; background: rgba(245,158,11,0.18); }
    .job-meta { font-size: 0.82rem; color: var(--muted); margin-bottom: 6px; line-height: 1.45; }
    .job-msg { font-size: 0.85rem; white-space: pre-wrap; background: #070b16; padding: 8px 10px; border-radius: 7px; border: 1px solid #18233c; }
    .toast { margin-top: 10px; font-size: 0.85rem; min-height: 20px; }
    code { background: #080e1c; padding: 2px 6px; border-radius: 5px; color: #7dd3fc; }

    /* Auth Box */
    .auth-wrap { max-width: 440px; margin: 28px auto; }
    .tabs { display: flex; gap: 6px; background: #080e1c; padding: 5px; border-radius: 10px; margin-bottom: 16px; border: 1px solid var(--border); }
    .tab { flex: 1; text-align: center; padding: 9px; border-radius: 7px; font-size: 0.87rem; font-weight: 600; cursor: pointer; color: var(--muted); }
    .tab.active { background: var(--blue); color: #082f49; }

    /* Share Box */
    .share-card { border-color: rgba(56,189,248,0.45); background: linear-gradient(180deg, #10203b 0%, #111a2e 100%); }
    .share-url-box { display: flex; gap: 8px; flex-wrap: wrap; align-items: center; background: #070c18; border: 1px solid var(--border); padding: 10px 12px; border-radius: 10px; margin: 10px 0; }
    .share-url-text { flex: 1; min-width: 200px; font-family: monospace; font-size: 0.9rem; color: #4ade80; word-break: break-all; }
    .guest-row { display: flex; justify-content: space-between; align-items: center; padding: 7px 10px; border-bottom: 1px solid var(--border); font-size: 0.83rem; gap: 8px; flex-wrap: wrap; }
  </style>
</head>
<body>
  <div class="wrap">
    <!-- ==================== AUTH VIEW (LOGIN / REGISTER) ==================== -->
    <div id="authView" style="display:none;" class="auth-wrap">
      <div class="card">
        <h1 style="justify-content:center;margin-bottom:6px;">🤖 WA War & Scheduler</h1>
        <div style="text-align:center;font-size:0.85rem;color:var(--muted);margin-bottom:18px;">
          Jadwalkan pesan WhatsApp otomatis dengan presisi Sub-Milidetik Jam Atom NTP + Pre-Warm Enkripsi E2EE.
        </div>

        <div class="tabs">
          <div id="tabLogin" class="tab active" onclick="switchAuthTab('login')">🔐 Masuk Akun</div>
          <div id="tabReg" class="tab" onclick="switchAuthTab('register')">✨ Daftar Baru (5 Detik)</div>
        </div>

        <div id="loginForm">
          <label>Username</label>
          <input id="loginUser" placeholder="Masukkan username kamu" autocomplete="username" />
          <label>PIN / Password</label>
          <input id="loginPin" type="password" placeholder="Masukkan PIN kamu" autocomplete="current-password" onkeydown="if(event.key==='Enter')doLogin()" />
          <button class="btn-primary" onclick="doLogin()">Masuk ke Ruang WA Saya</button>
        </div>

        <div id="regForm" style="display:none;">
          <label>Buat Username (huruf kecil/angka, tanpa spasi)</label>
          <input id="regUser" placeholder="Contoh: budi26" autocomplete="username" />
          <label>Nama Panggilan</label>
          <input id="regName" placeholder="Contoh: Budi" />
          <label>Buat PIN / Password (minimal 4 karakter, untuk login nanti)</label>
          <input id="regPin" type="password" placeholder="Contoh: 123456" autocomplete="new-password" />
          <label>Kode Undangan</label>
          <input id="regInvite" placeholder="Kode undangan dari pemilik link" onkeydown="if(event.key==='Enter')doRegister()" />
          <button class="btn-primary" onclick="doRegister()">🚀 Buat Ruang WA Saya Sekarang</button>
        </div>

        <div id="authToast" class="toast" style="text-align:center;"></div>

        <div style="margin-top:14px;padding-top:12px;border-top:1px solid var(--border);font-size:0.78rem;color:var(--muted);line-height:1.5;">
          🔒 <b>Privasi Terisolasi 100%:</b> Setiap akun memiliki koneksi WhatsApp & daftar jadwal masing-masing. Pengguna lain tidak bisa melihat nomor, chat, maupun jadwalmu.
        </div>
      </div>
    </div>

    <!-- ==================== MAIN APP VIEW ==================== -->
    <div id="appView" style="display:none;">
      <header>
        <h1>🤖 WA War & Universal Scheduler</h1>
        <div class="top-actions">
          <span id="userBadge" class="badge badge-user">👤 -</span>
          <span id="connBadge" class="badge">Memuat...</span>
          <button id="unlinkBtn" class="btn-outline" style="display:none;" onclick="unlinkWa()">🔌 Putuskan WA</button>
          <button class="btn-outline" onclick="doLogout()">🚪 Keluar</button>
        </div>
      </header>

      <!-- OWNER ONLY: PUBLIC SHARE LINK & GUEST ADMIN -->
      <div id="ownerShareCard" class="card share-card" style="display:none;">
        <div style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:8px;">
          <h2 id="ownerShareTitle" style="margin:0;color:#7dd3fc;">🌐 Bagikan Website Ini ke Teman (Multi-User Aman)</h2>
          <div style="display:flex;gap:8px;flex-wrap:wrap;">
            <button id="refreshTunnelBtn" class="btn-outline" onclick="restartPublicTunnel(this)" title="Buat link HTTPS baru jika link lama mati setelah laptop Sleep">⚡ Perbarui Link Baru</button>
            <button id="toggleTunnelBtn" class="btn-outline" onclick="togglePublicTunnel()">⏸️ Matikan Link</button>
            <button class="btn-outline" onclick="regenInvite()">🔄 Ganti Kode Undangan</button>
            <button class="btn-outline" onclick="changeOwnerPinPrompt()">🔑 Ganti PIN Owner</button>
          </div>
        </div>
        <div style="font-size:0.83rem;color:var(--muted);margin-top:6px;">
          Teman yang membuka link di bawah akan membuat ruang sendiri & menautkan WhatsApp mereka masing-masing (tidak akan menyentuh WA kamu!).
        </div>
        <div class="share-url-box">
          <div id="shareUrlText" class="share-url-text">Menyiapkan link HTTPS publik...</div>
          <button class="btn-blue" style="padding:8px 13px;font-size:0.82rem;" onclick="copyShareUrl()">📋 Copy Link</button>
          <button style="padding:8px 13px;font-size:0.82rem;background:#22c55e;color:#052e16;" onclick="shareToWa()">📲 Kirim ke WA</button>
        </div>
        <div id="ownerLocalHint" style="font-size:0.8rem;color:#cbd5e1;display:none;margin-top:4px;"></div>

        <details style="margin-top:10px;font-size:0.84rem;">
          <summary style="cursor:pointer;color:#7dd3fc;font-weight:600;">👥 Daftar Teman Terdaftar (<span id="guestCount">0</span>)</summary>
          <div id="guestList" style="margin-top:8px;background:#070c18;border-radius:8px;border:1px solid var(--border);"></div>
        </details>
      </div>

      <!-- LIVE ATOMIC CLOCK -->
      <div class="card clock-box">
        <div>
          <div style="font-size:0.77rem;color:var(--muted);margin-bottom:2px;display:flex;align-items:center;gap:8px;">
            <span>JAM ATOM INTERNET MURNI (WIB)</span>
            <button class="btn-outline" style="padding:2px 8px;font-size:0.71rem;" onclick="resyncClock(this)">⚡ Kalibrasi NTP</button>
          </div>
          <div id="atomicClock" class="clock-time">--:--:--.--- WIB</div>
        </div>
        <div id="clockMeta" class="clock-meta">Sinkronisasi NTP...</div>
      </div>

      <!-- WHATSAPP PAIRING BOX (PER-USER) -->
      <div id="pairBox" class="card" style="display:none;border-color:#f59e0b;">
        <h2 style="color:#fbbf24;margin-bottom:8px;">🔗 Tautkan WhatsApp Kamu (Pilih Salah Satu Cara)</h2>
        <div style="font-size:0.83rem;color:var(--muted);margin-bottom:12px;">
          💡 Kalau kamu buka web ini di <b>Laptop</b>, paling cepat pakai <b>Cara A (Scan QR)</b>. Kalau kamu buka web ini langsung di <b>HP</b>, pakai <b>Cara B (Kode 8-Digit)</b>!
        </div>
        <div class="grid" style="align-items:start;">
          <div style="background:#080e1c;border:1px solid var(--border);border-radius:12px;padding:15px;text-align:center;">
            <div style="font-weight:700;color:#38bdf8;margin-bottom:6px;">CARA A: Scan Kamera QR</div>
            <div style="font-size:0.8rem;color:var(--muted);margin-bottom:10px;">
              Buka WA di HP → <b>Pengaturan → Perangkat Tertaut → Tautkan Perangkat</b>
            </div>
            <div id="qrContainer" style="min-height:190px;display:flex;align-items:center;justify-content:center;flex-direction:column;gap:10px;">
              <button class="btn-blue" onclick="requestQr()">📱 Tampilkan QR Code</button>
            </div>
          </div>

          <div style="background:#080e1c;border:1px solid var(--border);border-radius:12px;padding:15px;">
            <div style="font-weight:700;color:#fbbf24;margin-bottom:6px;">CARA B: Kode 8-Digit (Praktis dari HP!)</div>
            <div style="font-size:0.8rem;color:var(--muted);margin-bottom:10px;">
              Buka WA → <b>Perangkat Tertaut → Tautkan Perangkat → Tautkan dengan nomor telepon saja</b>
            </div>
            <div style="display:flex;gap:8px;flex-wrap:wrap;">
              <input id="pairPhone" placeholder="Nomor WA kamu (08xxxx)" style="flex:1;min-width:150px;" />
              <button style="background:#f59e0b;color:#1e1b4b;" onclick="requestPairCode()">🔑 Minta Kode</button>
            </div>
            <div id="pairResult" style="margin-top:12px;font-size:1.05rem;font-weight:700;color:#4ade80;"></div>
          </div>
        </div>
      </div>

      <!-- SCHEDULER FORM & QUEUE -->
      <div class="grid">
        <div id="formCard" class="card" style="margin-bottom:0;">
          <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap;margin-bottom:8px;">
            <h2 id="formTitle" style="margin:0;">➕ Buat Jadwal Pesan Otomatis</h2>
            <button type="button" class="btn-outline" onclick="fillNextMinuteTest()" title="Isi otomatis tes ke nomor sendiri pada detik :00 menit berikutnya">🧪 Tes Menit Depan</button>
          </div>

          <label>Tujuan (Nomor WA 08xx / Nama Kontak / "saya")</label>
          <input id="to" placeholder="Contoh: 081234567890 atau saya" />

          <label>Waktu Kirim WIB (Ketik manual atau pilih dari kalender)</label>
          <div style="display:flex;gap:6px;align-items:center;">
            <input id="when" placeholder="Contoh: 28-12-2026 07:00:00 atau besok 07:00:00" style="flex:1;" />
            <input id="whenPicker" type="datetime-local" step="1" style="width:44px;padding:8px 6px;cursor:pointer;flex-shrink:0;" title="Pilih tanggal & jam dari kalender" onchange="applyDatePicker(this.value)" />
          </div>

          <label>Judul / Catatan (Opsional)</label>
          <input id="label" placeholder="Contoh: War Kelas Miss June" />

          <label>Isi Pesan (Boleh Enter Multi-Baris)</label>
          <textarea id="text" placeholder="Ketik format pesan di sini..."></textarea>

          <div class="row">
            <label class="chk">
              <input type="checkbox" id="warMode" checked onchange="onWarToggle()" />
              🎯 Mode WAR Presisi Tinggi (Pre-Warm Enkripsi E2EE + Burst NTP + 1x Kirim!)
            </label>
          </div>

          <label>Presisi Offset Milidetik dari Detik <code>:00.000</code> (ms)</label>
          <div style="display:flex;gap:8px;align-items:center;">
            <input id="offsetMs" type="number" min="-2000" max="5000" step="1" value="15" style="max-width:120px;" />
            <span style="font-size:0.78rem;color:var(--muted);"><code>+15ms</code> = lepas tepat <code>07:00:00.015</code> (tiba ~<code>.035</code>, 0% risiko <code>06:59:59</code>)</span>
          </div>
          <div class="pill-row">
            <button type="button" class="pill-btn" onclick="setOffsetPreset(0)">⚡ +0 ms (Murni .000)</button>
            <button type="button" class="pill-btn active" onclick="setOffsetPreset(15)">🎯 +15 ms (Rekomendasi War)</button>
            <button type="button" class="pill-btn" onclick="setOffsetPreset(40)">🛡️ +40 ms (Ekstra Aman)</button>
          </div>

          <label>Pengulangan</label>
          <select id="repeat">
            <option value="none">Sekali Kirim Saja</option>
            <option value="daily">Rutin Setiap Hari</option>
            <option value="weekly">Rutin Setiap Minggu</option>
          </select>

          <div style="display:flex;gap:8px;margin-top:14px;">
            <button id="submitBtn" class="btn-primary" style="margin-top:0;flex:1;" onclick="submitJob()">🚀 Simpan Jadwal Otomatis</button>
            <button id="cancelEditBtn" type="button" class="btn-outline" style="display:none;padding:10px 14px;" onclick="cancelEdit()">Batal Edit</button>
          </div>
          <div id="toast" class="toast"></div>
        </div>

        <div class="card" style="margin-bottom:0;">
          <h2>📋 Antrean Jadwal Kamu (<span id="jobCount">0</span>)</h2>
          <div id="jobList">Memuat...</div>
          <h2 style="margin-top:18px;">📜 Riwayat Terkirim (Presisi Milidetik)</h2>
          <div id="historyList" style="font-size:0.82rem;color:var(--muted);">Belum ada riwayat.</div>
        </div>
      </div>

      <div class="card" style="margin-top:18px;font-size:0.83rem;color:var(--muted);line-height:1.55;">
        <strong>💡 Kontrol Cepat Langsung dari Aplikasi WhatsApp di HP:</strong><br/>
        Setelah WA kamu tertaut, kamu juga bisa mengatur jadwal tanpa buka web ini! Cukup buka WhatsApp → chat ke <b>nomor kamu sendiri (Anda)</b> → ketik <code>!menu</code>, <code>!list</code>, <code>!ubah J1 | +15ms</code>, atau <code>!war 28-12-2026 07:00:00 | 0857xxx | Isi pesan</code>.
      </div>
    </div>
  </div>

  <script>
    /**
     * True offset between Atomic Internet Time and THIS browser device's Date.now()
     * (RTT-compensated so even a friend's phone with a 5-second wrong clock displays exact Atomic WIB!).
     */
    let clientAtomicOffsetMs = 0;
    let hasSyncedBrowserClock = false;
    let autoQrTriggered = false;
    let currentShareLink = '';
    let tunnelPublicEnabled = true;
    let latestPendingJobs = [];
    let editingJobId = null;

    // Auto-fill invite code from ?invite=XXXX URL param!
    const urlParams = new URLSearchParams(window.location.search);
    const inviteParam = urlParams.get('invite');
    if (inviteParam) {
      document.getElementById('regInvite').value = inviteParam;
      switchAuthTab('register');
    }

    function pad(n, d=2){ return String(n).padStart(d,'0'); }
    function esc(s){ return String(s||'').replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;'); }
    function atomicNowBrowser(){ return Date.now() + clientAtomicOffsetMs; }

    function formatCountdown(remMs) {
      if (remMs <= 0) return '🚀 MENEMBAK SEKARANG...';
      const totalSec = Math.floor(remMs / 1000);
      const msTenths = Math.floor((remMs % 1000) / 100);
      const hrs = Math.floor(totalSec / 3600);
      const mins = Math.floor((totalSec % 3600) / 60);
      const secs = totalSec % 60;
      if (hrs > 0) return '⏳ T-' + hrs + 'j ' + pad(mins) + 'm ' + pad(secs) + 'd';
      if (mins > 0) return '⏳ T-' + mins + 'm ' + pad(secs) + '.' + msTenths + 'd';
      return '🔥 SIAGA E2EE • T-' + secs + '.' + msTenths + ' detik!';
    }

    // Live 33ms tick for Atomic Clock + per-job T-minus countdowns
    setInterval(() => {
      const nowAt = atomicNowBrowser();
      const el = document.getElementById('atomicClock');
      if (el) {
        const d = new Date(nowAt + 7*3600000);
        el.textContent =
          d.getUTCFullYear()+'-'+pad(d.getUTCMonth()+1)+'-'+pad(d.getUTCDate())+' '+
          pad(d.getUTCHours())+':'+pad(d.getUTCMinutes())+':'+pad(d.getUTCSeconds())+'.'+pad(d.getUTCMilliseconds(),3)+' WIB';
      }
      const badges = document.querySelectorAll('[data-target-ms]');
      for (const b of badges) {
        const target = Number(b.getAttribute('data-target-ms'));
        if (!Number.isFinite(target)) continue;
        const rem = target - nowAt;
        b.textContent = formatCountdown(rem);
        b.className = 'countdown-badge' + (rem <= 35000 ? ' hot' : '');
        const card = b.closest('.job');
        if (card) card.className = 'job' + (rem <= 35000 ? ' imminent' : '');
      }
    }, 37);

    function applyDatePicker(val) {
      if (!val) return;
      // datetime-local gives "YYYY-MM-DDTHH:MM" or "YYYY-MM-DDTHH:MM:SS"
      const parts = val.split('T');
      if (parts.length !== 2) return;
      const dParts = parts[0].split('-');
      const tPart = parts[1].length === 5 ? parts[1] + ':00' : parts[1];
      document.getElementById('when').value = dParts[2] + '-' + dParts[1] + '-' + dParts[0] + ' ' + tPart;
    }

    function setOffsetPreset(ms) {
      document.getElementById('offsetMs').value = String(ms);
      document.querySelectorAll('.pill-btn').forEach(btn => {
        btn.classList.toggle('active', btn.textContent.includes((ms >= 0 ? '+' + ms : String(ms)) + ' ms'));
      });
    }

    function onWarToggle() {
      const war = document.getElementById('warMode').checked;
      if (!editingJobId) {
        setOffsetPreset(war ? 15 : 0);
      }
    }

    function fillNextMinuteTest() {
      const nowAt = atomicNowBrowser();
      // Pick next :00 minute boundary with at least 12s lead time so pre-warm runs cleanly
      const nextMin = (Math.floor((nowAt + 12000) / 60000) + 1) * 60000;
      const d = new Date(nextMin + 7*3600000);
      const hhmm = pad(d.getUTCHours()) + ':' + pad(d.getUTCMinutes());
      const whenStr = pad(d.getUTCDate()) + '-' + pad(d.getUTCMonth()+1) + '-' + d.getUTCFullYear() + ' ' + hhmm + ':00';
      if (editingJobId) cancelEdit();
      document.getElementById('to').value = 'saya';
      document.getElementById('when').value = whenStr;
      document.getElementById('label').value = 'Tes Presisi Menit ' + hhmm;
      document.getElementById('text').value = '🎯 Tes War Presisi Jam Atom ' + hhmm + ':00 WIB!';
      document.getElementById('warMode').checked = true;
      setOffsetPreset(15);
      const toast = document.getElementById('toast');
      toast.style.color = '#38bdf8';
      toast.textContent = '✨ Form terisi untuk menit ' + hhmm + ':00 WIB — klik Simpan Jadwal Otomatis!';
    }

    async function resyncClock(btn) {
      const old = btn.textContent;
      btn.disabled = true;
      btn.textContent = '⏳ Sync...';
      try {
        const t0 = performance.now();
        const res = await fetch('/api/clock');
        const rtt = Math.max(0, performance.now() - t0);
        const out = await res.json();
        if (out.ok && out.data && typeof out.data.now_ms === 'number') {
          clientAtomicOffsetMs = Math.round(out.data.now_ms + rtt / 2 - Date.now());
          hasSyncedBrowserClock = true;
        }
        await refresh();
      } finally {
        btn.disabled = false;
        btn.textContent = old;
      }
    }

    function switchAuthTab(mode) {
      const isLogin = mode === 'login';
      document.getElementById('tabLogin').className = 'tab' + (isLogin ? ' active' : '');
      document.getElementById('tabReg').className = 'tab' + (!isLogin ? ' active' : '');
      document.getElementById('loginForm').style.display = isLogin ? 'block' : 'none';
      document.getElementById('regForm').style.display = !isLogin ? 'block' : 'none';
      document.getElementById('authToast').textContent = '';
    }

    async function doLogin() {
      const t = document.getElementById('authToast');
      t.style.color = '#38bdf8';
      t.textContent = 'Memeriksa akun...';
      const res = await fetch('/api/auth/login', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          username: document.getElementById('loginUser').value,
          pin: document.getElementById('loginPin').value,
        }),
      });
      const out = await res.json();
      if (!out.ok) {
        t.style.color = '#f87171';
        t.textContent = '❌ ' + (out.error?.message || 'Gagal masuk');
        return;
      }
      t.textContent = '';
      autoQrTriggered = false;
      refresh();
    }

    async function doRegister() {
      const t = document.getElementById('authToast');
      t.style.color = '#38bdf8';
      t.textContent = 'Membuat ruang WA kamu...';
      const res = await fetch('/api/auth/register', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          username: document.getElementById('regUser').value,
          displayName: document.getElementById('regName').value,
          pin: document.getElementById('regPin').value,
          inviteCode: document.getElementById('regInvite').value,
        }),
      });
      const out = await res.json();
      if (!out.ok) {
        t.style.color = '#f87171';
        t.textContent = '❌ ' + (out.error?.message || 'Gagal mendaftar');
        return;
      }
      t.textContent = '';
      autoQrTriggered = false;
      refresh();
    }

    async function doLogout() {
      await fetch('/api/auth/logout', { method: 'POST' });
      autoQrTriggered = false;
      refresh();
    }

    async function unlinkWa() {
      if (!confirm('Putuskan tautan WhatsApp dari akun ini?')) return;
      await fetch('/api/unlink', { method: 'POST' });
      autoQrTriggered = false;
      refresh();
    }

    function startEditJob(id) {
      const job = latestPendingJobs.find(j => j.id === id);
      if (!job) return;
      editingJobId = job.id;
      document.getElementById('formCard').classList.add('editing-mode');
      document.getElementById('formTitle').textContent = '✏️ Edit Jadwal [' + job.id + ']';
      document.getElementById('submitBtn').textContent = '💾 Simpan Perubahan [' + job.id + ']';
      document.getElementById('cancelEditBtn').style.display = 'inline-block';

      // Extract clean phone or JID
      const cleanTo = (job.to || '').endsWith('@s.whatsapp.net') ? '+' + job.to.split('@')[0] : job.to;
      document.getElementById('to').value = cleanTo;
      // Strip ".000 WIB" / " WIB" for clean editing
      document.getElementById('when').value = String(job.fire_at_wib || '').replace(/\\.000\\s*WIB$/i, '').replace(/\\s*WIB$/i, '');
      document.getElementById('label').value = job.label || '';
      document.getElementById('text').value = job.text || '';
      document.getElementById('warMode').checked = Boolean(job.war_mode);
      setOffsetPreset(typeof job.offset_ms === 'number' ? job.offset_ms : 15);
      document.getElementById('repeat').value = job.repeat || 'none';
      document.getElementById('toast').textContent = '';
      document.getElementById('formCard').scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    }

    function cancelEdit() {
      editingJobId = null;
      document.getElementById('formCard').classList.remove('editing-mode');
      document.getElementById('formTitle').textContent = '➕ Buat Jadwal Pesan Otomatis';
      document.getElementById('submitBtn').textContent = '🚀 Simpan Jadwal Otomatis';
      document.getElementById('cancelEditBtn').style.display = 'none';
      document.getElementById('toast').textContent = '';
    }

    async function refresh() {
      try {
        const t0 = performance.now();
        const res = await fetch('/api/state');
        const httpRtt = Math.max(0, performance.now() - t0);
        if (res.status === 401) {
          document.getElementById('appView').style.display = 'none';
          document.getElementById('authView').style.display = 'block';
          return;
        }
        const st = await res.json();
        document.getElementById('authView').style.display = 'none';
        document.getElementById('appView').style.display = 'block';

        // Smooth RTT-compensated atomic offset against THIS browser's Date.now()
        if (st.clock && typeof st.clock.now_ms === 'number') {
          const sampleOffset = Math.round(st.clock.now_ms + httpRtt / 2 - Date.now());
          if (!hasSyncedBrowserClock || Math.abs(sampleOffset - clientAtomicOffsetMs) > 250) {
            clientAtomicOffsetMs = sampleOffset;
            hasSyncedBrowserClock = true;
          } else {
            // Exponential smoothing eliminates HTTP jitter
            clientAtomicOffsetMs = Math.round(clientAtomicOffsetMs * 0.75 + sampleOffset * 0.25);
          }
        }

        document.getElementById('userBadge').textContent =
          (st.user.isOwner ? '👑 ' : '👤 ') + st.user.displayName + ' (@' + st.user.username + ')';

        const badge = document.getElementById('connBadge');
        const pairBox = document.getElementById('pairBox');
        const unlinkBtn = document.getElementById('unlinkBtn');
        if (st.wa.connected) {
          badge.textContent = '🟢 WA Aktif: ' + (st.wa.me?.name || '') + ' (' + (st.wa.me?.number || '') + ')';
          pairBox.style.display = 'none';
          unlinkBtn.style.display = 'inline-block';
          autoQrTriggered = false;
        } else {
          unlinkBtn.style.display = st.wa.status === 'paired' ? 'inline-block' : 'none';
          badge.textContent = '🟡 WA: ' + (st.wa.status === 'paired' ? 'Menyambung ulang...' : 'Belum Tertaut');
          if (st.wa.status !== 'paired') {
            pairBox.style.display = 'block';
            if (st.qr_data_url) {
              document.getElementById('qrContainer').innerHTML =
                '<img src="' + st.qr_data_url + '" style="width:210px;height:210px;border-radius:10px;border:4px solid #fff;" alt="WA QR"/>' +
                '<div style="font-size:0.77rem;color:#4ade80;">✅ QR aktif — scan dari aplikasi WhatsApp!</div>';
            } else if (!autoQrTriggered && !st.pairing_code) {
              autoQrTriggered = true;
              requestQr();
            }
          } else {
            pairBox.style.display = 'none';
          }
        }

        // Owner Share Panel
        const shareCard = document.getElementById('ownerShareCard');
        if (st.user.isOwner && st.admin) {
          shareCard.style.display = 'block';
          tunnelPublicEnabled = st.admin.share.publicEnabled;
          document.getElementById('toggleTunnelBtn').textContent =
            tunnelPublicEnabled ? '⏸️ Matikan Link Publik' : '▶️ Nyalakan Link Publik';
          const tun = st.admin.tunnel || {};
          const inv = st.admin.share.inviteCode;
          const isCloudHost = Boolean(tun.cloud_mode) || (!/^(127\\.0\\.0\\.1|localhost|\\[::1\\])$/i.test(window.location.hostname) && !window.location.hostname.endsWith('.trycloudflare.com'));
          document.getElementById('refreshTunnelBtn').style.display = isCloudHost ? 'none' : 'inline-block';
          document.getElementById('ownerShareTitle').textContent = isCloudHost
            ? '☁️ Link Cloud 24/7 Permanen (Tetap Hidup Walau Laptop Mati!)'
            : '🌐 Bagikan Website Ini ke Teman (Multi-User Aman)';
          const resolvedPubBase = tun.url || (isCloudHost ? window.location.origin : '');
          if (!tunnelPublicEnabled || tun.state === 'stopped') {
            currentShareLink = '';
            document.getElementById('shareUrlText').textContent = '⏸️ Link publik tamu sedang dimatikan.';
          } else if (resolvedPubBase) {
            currentShareLink = resolvedPubBase + '/?invite=' + encodeURIComponent(inv);
            document.getElementById('shareUrlText').textContent = currentShareLink;
          } else if (tun.state === 'error') {
            currentShareLink = '';
            document.getElementById('shareUrlText').textContent = '⚠️ ' + (tun.error || 'Gagal membuka tunnel');
          } else {
            currentShareLink = '';
            document.getElementById('shareUrlText').textContent = '⏳ Membuka link HTTPS Cloudflare...';
          }

          const hint = document.getElementById('ownerLocalHint');
          if (st.admin.ownerPin) {
            hint.style.display = 'block';
            hint.innerHTML = '🔑 <b>Login Owner dari HP kamu sendiri:</b> Username <code>' + esc(st.admin.share.ownerUsername) + '</code> • PIN <code>' + esc(st.admin.ownerPin) + '</code> • Kode Undangan Teman: <code>' + esc(inv) + '</code>';
          } else {
            hint.style.display = 'none';
          }

          document.getElementById('guestCount').textContent = st.admin.guests.length;
          const gl = document.getElementById('guestList');
          if (st.admin.guests.length === 0) {
            gl.innerHTML = '<div style="padding:10px;color:var(--muted);">Belum ada teman yang mendaftar.</div>';
          } else {
            gl.innerHTML = st.admin.guests.map(g =>
              '<div class="guest-row">' +
                '<div><b>' + esc(g.displayName) + '</b> (@' + esc(g.id) + ') • ' +
                (g.waConnected ? '<span style="color:#4ade80;">🟢 WA ' + esc(g.waNumber || 'Aktif') + '</span>' : '<span style="color:var(--muted);">⚪ Belum tertaut</span>') +
                ' • ' + g.pendingSchedules + ' jadwal aktif</div>' +
                '<button class="btn-sm" onclick="deleteGuest(\\'' + esc(g.id) + '\\')">Hapus User</button>' +
              '</div>'
            ).join('');
          }
        } else {
          shareCard.style.display = 'none';
        }

        const srvOff = st.clock.offset_ms || 0;
        const srvSign = srvOff >= 0 ? '+' + srvOff : srvOff;
        const devSign = clientAtomicOffsetMs >= 0 ? '+' + clientAtomicOffsetMs : clientAtomicOffsetMs;
        const rttTxt = st.clock.rtt_ms !== null && st.clock.rtt_ms !== undefined ? ' (RTT ' + st.clock.rtt_ms + 'ms)' : '';
        document.getElementById('clockMeta').innerHTML =
          'Sumber: <b>' + esc(st.clock.source.toUpperCase()) + '</b> (' + esc(st.clock.server || 'lokal') + esc(rttTxt) + ')<br/>' +
          'Koreksi jam server: <code>' + srvSign + ' ms</code> • Koreksi layar ini: <code>' + devSign + ' ms</code>';

        latestPendingJobs = st.pending || [];
        if (editingJobId && !latestPendingJobs.some(j => j.id === editingJobId)) {
          cancelEdit();
        }

        document.getElementById('jobCount').textContent = latestPendingJobs.length;
        const jl = document.getElementById('jobList');
        if (latestPendingJobs.length === 0) {
          jl.innerHTML = '<div style="color:var(--muted);font-size:0.86rem;">Belum ada jadwal aktif.</div>';
        } else {
          const nowAt = atomicNowBrowser();
          jl.innerHTML = latestPendingJobs.map(j => {
            const offSign = j.offset_ms >= 0 ? '+' + j.offset_ms : j.offset_ms;
            const effTarget = j.fire_at_ms + (j.offset_ms || 0);
            const rem = effTarget - nowAt;
            return '<div class="job' + (rem <= 35000 ? ' imminent' : '') + '">' +
              '<div class="job-top">' +
                '<div><span class="job-id">[' + esc(j.id) + ']</span> ' +
                  (j.label ? '<b>' + esc(j.label) + '</b> ' : '') +
                  (j.war_mode ? '<span class="tag-war">🎯 WAR ' + offSign + 'ms</span>' : '<span style="font-size:0.75rem;color:var(--muted);">(' + offSign + 'ms)</span>') +
                '</div>' +
                '<div style="display:flex;gap:6px;">' +
                  '<button class="btn-edit" onclick="startEditJob(\\'' + esc(j.id) + '\\')">✏️ Edit</button>' +
                  '<button class="btn-sm" onclick="cancelJob(\\'' + esc(j.id) + '\\')">Batalkan</button>' +
                '</div>' +
              '</div>' +
              '<div class="job-meta">' +
                '👤 ' + esc(j.to_display) + '<br/>' +
                '🕒 Target: <b>' + esc(j.fire_at_wib) + '</b>' + (j.repeat !== 'none' ? ' • 🔁 ' + esc(j.repeat) : '') + '<br/>' +
                '<span class="countdown-badge' + (rem <= 35000 ? ' hot' : '') + '" data-target-ms="' + effTarget + '">' + formatCountdown(rem) + '</span>' +
              '</div>' +
              '<div class="job-msg">' + esc(j.text) + '</div>' +
            '</div>';
          }).join('');
        }

        const hl = document.getElementById('historyList');
        if (st.history && st.history.length > 0) {
          hl.innerHTML = st.history.slice(0, 8).map(j => {
            const ic = j.status === 'sent' ? '✅' : j.status === 'cancelled' ? '🚫' : '❌';
            const launchTxt = j.sent_delta_ms !== undefined
              ? ' <span style="color:#4ade80;font-weight:600;">(🚀 Tembak Δ ' + (j.sent_delta_ms>=0?'+':'') + j.sent_delta_ms + 'ms' +
                (j.ack_delta_ms !== undefined ? ' • ☑️ ACK +' + j.ack_delta_ms + 'ms' : '') + ')</span>'
              : '';
            return '<div style="margin-bottom:7px;padding-bottom:6px;border-bottom:1px solid rgba(31,46,77,0.5);">' +
              ic + ' <b>[' + esc(j.id) + ']</b> ' + esc(j.to_display) + '<br/>' +
              '<span style="padding-left:20px;display:inline-block;">' + esc(j.sent_at_wib || j.error || j.status) + launchTxt + '</span>' +
            '</div>';
          }).join('');
        } else {
          hl.innerHTML = 'Belum ada riwayat.';
        }
      } catch {}
    }

    function copyShareUrl() {
      if (!currentShareLink) return alert('Link publik belum aktif.');
      navigator.clipboard.writeText(currentShareLink);
      alert('✅ Link undangan berhasil disalin!\\n\\n' + currentShareLink);
    }

    function shareToWa() {
      if (!currentShareLink) return alert('Link publik belum aktif.');
      const msg = '🤖 Cobain Web Bot Jadwal & War WhatsApp Otomatis (Presisi Sub-Milidetik Jam Atom):\\n' + currentShareLink + '\\n\\nTinggal buat username & tautkan WA masing-masing!';
      window.open('https://wa.me/?text=' + encodeURIComponent(msg), '_blank');
    }

    async function restartPublicTunnel(btn) {
      const old = btn.textContent;
      btn.disabled = true;
      btn.textContent = '⏳ Membuat Link Baru...';
      document.getElementById('shareUrlText').textContent = '⏳ Mereset tunnel Cloudflare & membuat alamat HTTPS baru...';
      try {
        await fetch('/api/admin/share', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ publicEnabled: true, restartTunnel: true }),
        });
        await refresh();
      } finally {
        btn.disabled = false;
        btn.textContent = old;
      }
    }

    async function togglePublicTunnel() {
      await fetch('/api/admin/share', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ publicEnabled: !tunnelPublicEnabled }),
      });
      refresh();
    }

    async function regenInvite() {
      await fetch('/api/admin/share', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ regenerateInvite: true }),
      });
      refresh();
    }

    async function changeOwnerPinPrompt() {
      const nextPin = prompt('Masukkan PIN / Password Owner baru (minimal 4 karakter):');
      if (!nextPin || !nextPin.trim()) return;
      if (nextPin.trim().length < 4) return alert('PIN minimal 4 karakter!');
      const res = await fetch('/api/admin/share', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ newOwnerPin: nextPin.trim() }),
      });
      const out = await res.json();
      if (!out.ok) return alert('Gagal mengganti PIN: ' + (out.error?.message || 'Error'));
      alert('✅ PIN Owner berhasil diperbarui! Jika sedang buka dari browser publik/cloud, silakan login ulang dengan PIN baru.');
      refresh();
    }

    async function deleteGuest(id) {
      if (!confirm('Hapus akun & sesi WA @' + id + '?')) return;
      await fetch('/api/admin/guests/' + encodeURIComponent(id), { method: 'DELETE' });
      refresh();
    }

    async function requestQr() {
      const qc = document.getElementById('qrContainer');
      document.getElementById('pairResult').textContent = '';
      qc.innerHTML = '<div style="color:#38bdf8;font-size:0.88rem;">⏳ Menyiapkan QR Code...</div>';
      const res = await fetch('/api/pair', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({}),
      });
      const out = await res.json();
      if (!out.ok) {
        qc.innerHTML = '<div style="color:#f87171;font-size:0.84rem;">❌ ' + esc(out.error?.message || 'Gagal memuat QR') + '</div><button class="btn-blue" onclick="requestQr()">Coba Lagi</button>';
      } else if (out.data.qr_data_url) {
        qc.innerHTML =
          '<img src="' + out.data.qr_data_url + '" style="width:210px;height:210px;border-radius:10px;border:4px solid #fff;" alt="WA QR"/>' +
          '<div style="font-size:0.77rem;color:#4ade80;">✅ QR siap di-scan!</div>';
      }
    }

    async function requestPairCode() {
      const box = document.getElementById('pairResult');
      const qc = document.getElementById('qrContainer');
      const phone = document.getElementById('pairPhone').value;
      if (!phone.trim()) {
        box.style.color = '#f87171';
        box.textContent = '⚠️ Isi nomor WA kamu dulu (contoh: 08123456789)';
        return;
      }
      autoQrTriggered = true;
      qc.innerHTML = '<div style="font-size:0.8rem;color:var(--muted);">Mode Kode 8-Digit aktif.<br/><button class="btn-blue" style="margin-top:8px;padding:7px 12px;font-size:0.78rem;" onclick="requestQr()">Ganti ke Scan QR</button></div>';
      box.style.color = '#38bdf8';
      box.textContent = '⏳ Meminta kode 8-digit...';
      const res = await fetch('/api/pair', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ phone }),
      });
      const out = await res.json();
      if (!out.ok) {
        box.style.color = '#f87171';
        box.textContent = '❌ ' + (out.error?.message || 'Gagal meminta kode');
      } else if (out.data.status === 'already_paired') {
        box.style.color = '#4ade80';
        box.textContent = '✅ WhatsApp sudah terhubung!';
        refresh();
      } else {
        box.style.color = '#4ade80';
        box.innerHTML = '🔑 Kode: <span style="font-size:1.45rem;letter-spacing:3px;background:#052e16;padding:4px 11px;border-radius:8px;border:1px solid #22c55e;">' + esc(out.data.code) + '</span><div style="font-size:0.8rem;color:#cbd5e1;font-weight:400;margin-top:7px;">Masukkan kode ini di WA HP sekarang (jangan klik minta kode lagi sebelum selesai mengetik!).</div>';
      }
    }

    let submitting = false;
    async function submitJob() {
      if (submitting) return;
      submitting = true;
      const btn = document.getElementById('submitBtn');
      if (btn) btn.disabled = true;
      const toast = document.getElementById('toast');
      toast.style.color = '#38bdf8';
      toast.textContent = editingJobId ? 'Menyimpan perubahan...' : 'Menyimpan jadwal...';
      try {
        const rawOffset = Number(document.getElementById('offsetMs').value);
        const body = {
          to: document.getElementById('to').value,
          when: document.getElementById('when').value,
          label: document.getElementById('label').value,
          text: document.getElementById('text').value,
          war_mode: document.getElementById('warMode').checked,
          offset_ms: Number.isFinite(rawOffset) ? Math.round(rawOffset) : 15,
          repeat: document.getElementById('repeat').value,
        };
        const isEdit = Boolean(editingJobId);
        const endpoint = isEdit ? '/api/schedules/' + encodeURIComponent(editingJobId) : '/api/schedules';
        const res = await fetch(endpoint, {
          method: isEdit ? 'PATCH' : 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(body),
        });
        const out = await res.json();
        if (!out.ok) {
          toast.style.color = '#f87171';
          toast.textContent = '❌ ' + (out.error?.message || 'Gagal menyimpan');
        } else {
          const offSign = out.data.offset_ms >= 0 ? '+' + out.data.offset_ms : out.data.offset_ms;
          if (isEdit) {
            cancelEdit();
            toast.style.color = '#4ade80';
            toast.textContent = '✅ Jadwal [' + out.data.id + '] diperbarui -> ' + out.data.fire_at_wib + ' (' + offSign + 'ms)';
          } else {
            toast.style.color = '#4ade80';
            toast.textContent = '✅ Jadwal [' + out.data.id + '] siap tembak 1x pada ' + out.data.fire_at_wib + ' (' + offSign + 'ms)';
            document.getElementById('text').value = '';
          }
          refresh();
        }
      } finally {
        submitting = false;
        if (btn) btn.disabled = false;
      }
    }

    async function cancelJob(id) {
      if (editingJobId === id) cancelEdit();
      await fetch('/api/schedules/' + encodeURIComponent(id), { method: 'DELETE' });
      refresh();
    }

    refresh();
    setInterval(refresh, 2500);
  </script>
</body>
</html>`;
