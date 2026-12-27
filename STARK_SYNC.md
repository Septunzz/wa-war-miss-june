# STARK_SYNC — WA Universal Bot & Sub-Millisecond War Scheduler (`wa-mcp`)

## Status & Arsitektur Terbaru (2026-12-26 — Upgrade Presisi Murni `07:00:00` & Hardening Web Multi-User)
Proyek satu-fungsi `wa-war-miss-june` (Puppeteer/`whatsapp-web.js`) telah digantikan sepenuhnya dengan arsitektur **`wa-mcp`** (Baileys Multi-Device v7, WebSocket murni tanpa Chromium).

### Upgrade Presisi Sub-Milidetik `07:00:00` (2026-12-26 22:00 WIB)
1. **Eliminasi Bug Penahanan Jam Lokal Windows (`src/scheduler.ts` & `src/ntp.ts`)**:
   - **Akar Masalah Sebelumnya**: Jam lokal OS Windows di laptop ini tertinggal sekitar `-1589 ms` dibanding Jam Atom NTP. Gerbang lama (`sysNow < job.fire_at_ms + 50`) ditambah `DEFAULT_WAR_OFFSET_MS = 300` menahan pengiriman sampai jam lokal Windows ikut menyentuh `:00.050`, sehingga di Jam Atom nyata pesan baru ditembak pada `+1639 ms` s/d `+1900 ms`!
   - **Solusi Baru**:
     - `ClockSync` (`src/ntp.ts`) kini memakai **Monotonic High-Resolution Clock Anchor (`performance.now()`)** + **Multi-Round Burst SNTP Sync** (mengambil sampel RTT terendah dan membuang outlier, kebal terhadap lompatan mendadak `w32time` Windows).
     - `isReadyToFire()` kini 100% patuh pada **Jam Atom Monotonik** (`this.clock.nowExact() >= effectiveTargetMs`) tanpa menunggu jam lokal Windows yang lambat, sementara timestamp header protobuf Baileys tetap diinjeksi eksplisit `Math.max(startAtomic, job.fire_at_ms)` sehingga **mustahil** tercap `06:59:59`.
     - `DEFAULT_WAR_OFFSET_MS` diturunkan dari `300 ms` menjadi **`+15 ms`** (dan user bebas menyetel **`0 ms`** murni `.000` atau nilai custom `[-2000..5000 ms]` langsung di Web UI maupun lewat `!ubah J1 | +0ms`). Jadwal pending war lama yang masih `300 ms` otomatis dimigrasi ke `15 ms` saat boot.
2. **Target E2EE Crypto & Device Pre-Warming + Zero-Disk-Blocking Launch (`src/client.ts`, `src/scheduler.ts`, `src/sqlstore.ts`)**:
   - **Akar Masalah Sebelumnya**: Saat `sock.sendMessage()` dipanggil pada `T=0`, Baileys melakukan network round-trip dingin `getUSyncDevices` + `assertSessions` (ambil Signal pre-keys) selama `600–1100 ms`, ditambah `this.save()` (`writeFileSync` + `renameSync`) dipanggil sinkron *sebelum* `client.send()`.
   - **Solusi Baru**:
     - Pada `T-35s` (Stage-1) dan `T-6s` (Stage-2), `client.preWarm(job.to)` otomatis memanaskan koneksi WebSocket **sekaligus** mem-prefetch `sock.getUSyncDevices()` + `sock.assertSessions()` (dan `groupMetadata()` untuk grup) nomor target ke cache RAM Baileys.
     - Pada `T-2s`, exact wake timer menyerahkan kendali ke micro-timer resolusi `1 ms`, dan `fireJob()` langsung meluncurkan paket terenkripsi **tanpa menulis disk terlebih dahulu** (penyimpanan ke `schedules.json` dilakukan sesudah paket keluar, serta mencatat `sent_delta_ms` dan `ack_delta_ms`).
     - `SqliteStore` dioptimalkan dengan `PRAGMA synchronous = NORMAL`, `temp_store = MEMORY`, transaksi batch `BEGIN/COMMIT`, dan pemangkasan tabel `raw` tiap 50 pesan agar burst pesan masuk tidak pernah memblokir Event Loop.

### Penyempurnaan Keamanan & UX Multi-User Shareable Web (`src/dashboard.ts`, `src/tenants.ts`, `src/http.ts`, `src/selfcmd.ts`)
1. **Jam Atom Live Terkompensasi RTT Perangkat Pengunjung (`src/dashboard.ts`)**:
   - Browser pengunjung kini menghitung `clientAtomicOffsetMs = (st.clock.now_ms + httpRtt / 2) - Date.now()` dengan *exponential smoothing*, sehingga jam atom di layar HP teman tetap akurat milidetik meskipun jam sistem HP teman meleset beberapa detik/menit.
2. **Fitur Edit Jadwal Langsung di Web + Date-Time Picker + Kontrol Offset `ms` + Countdown Live**:
   - Endpoint baru `PATCH /api/schedules/:id` memungkinkan edit jadwal langsung dari kartu antrean di Web UI, dilengkapi kalender pemilih tanggal/jam WIB, preset offset (`+0 ms`, `+15 ms`, `+40 ms`), tombol **🧪 Tes Menit Depan**, serta *live countdown* `T-minus` per jadwal.
3. **Hardening Keamanan Multi-Tenant**:
   - **Session PIN-Version Revocation**: Mengganti PIN Owner langsung menaikkan `ownerPinVersion` dan menggugurkan seluruh cookie sesi lama seketika.
   - **Hard HTTP Public Gate & CSRF Protection**: Mematikan Link Publik langsung memblokir semua request non-localhost di level HTTP (`503`) selain menghentikan `cloudflared`, ditambah validasi `Origin` / `Sec-Fetch-Site` anti-CSRF pada seluruh endpoint mutasi `/api/*`.
   - **Smart Cross-Tenant Micro-Stagger**: Owner selalu prioritas #1 (`+0 ms` tambahan). Guest hanya diberi stagger mikro (`+25 ms` per slot) apabila menembak ke nomor penerima yang persis sama pada detik yang sama dari 1 IP rumah (mencegah deteksi spam serentak Meta).
   - **Fix `!link` untuk Guest & Idle Sweep**: Perintah `!link` dari HP Guest kini meresolusi path dengan benar tanpa membocorkan kode undangan privat Owner, dan idle sweep memeriksa `tenants.hasAnyPendingSchedules()`.

### Verifikasi
- `npm run typecheck` (TS strict): **PASS (0 errors)**
- `npm run build`: **PASS (0 errors)**
- `npm test` (Vitest): **14/14 test suites PASS (163 tests passed)**

### Perbaikan Self-Healing Cloudflare Tunnel Pasca-Sleep (`src/tunnel.ts`, `src/dashboard.ts`, `src/selfcmd.ts` — 2026-12-27 21:10 WIB)
- **Akar Masalah**: Setelah laptop Sleep berjam-jam, Cloudflare menghapus subdomain sementara `*.trycloudflare.com` (`NXDOMAIN` / "Server tidak terjangkau"), sementara proses `cloudflared.exe` lama masih hidup secara lokal sehingga link mati tidak otomatis diganti.
- **Solusi Permanen**:
  1. Beralih dari UDP QUIC ke `--protocol http2` (TCP/443) agar koneksi lebih tahan putus-nyambung NAT/ISP Indonesia.
  2. Memasang **Active HTTPS Watchdog (tiap 45 detik) + Detektor Wake-from-Sleep** di `TunnelManager`: mem-probe `https://<url>/health` langsung dari publik; bila DNS/HTTPS mati pasca-Sleep, otomatis mematikan proses zombie dan mencetak link baru dalam hitungan detik.
  3. Menambahkan tombol **`⚡ Perbarui Link Baru`** di panel Owner `dashboard.ts` serta pengecekan hidup otomatis (`ensureReachable`) saat mengetik `!link` di WA HP.

### Upgrade Cloud Hosting 24/7 & GitHub Deployment (`Dockerfile`, `railway.json`, `render.yaml` — 2026-12-27 22:30 WIB)
- **Kebutuhan**: Agar link Web Multi-User & mesin penembak War WA tetap hidup **24 jam penuh walaupun laptop utama mati total (`Shut Down`)**.
- **Solusi Arsitektur**:
  1. **Dual-Mode Hosting (`src/http.ts`, `src/tunnel.ts`, `src/auth.ts`)**: Otomatis mendeteksi environment Cloud (`WA_CLOUD_MODE=1`, `PORT`, Railway, Render, Fly.io, Koyeb, HF Spaces) → bind ke `0.0.0.0:$PORT`, `alwaysOn=true`, menyimpan seluruh sesi Owner & Guest di persistent volume `WA_DATA_DIR=/data` (`/data/auth` & `/data/workspaces`), serta mendeteksi URL publik HTTPS permanen tanpa butuh `cloudflared.exe`.
  2. **Bootstrap & Anti-Lockout Cloud Owner (`src/tenants.ts`, `src/dashboard.ts`)**: Mendukung `WA_OWNER_USERNAME`, `WA_OWNER_PIN`, `WA_INVITE_CODE` via Environment Variables, tombol `🔑 Ganti PIN Owner` di dashboard, dan proteksi agar Owner Cloud tidak pernah terkunci (`lockout`) saat menonaktifkan akses publik tamu (`publicEnabled = false`).
  3. **Production Container (`Dockerfile` Node 24 + `package.json`)**: Memindahkan `qrcode` ke `dependencies` produksi agar render QR PNG tetap jalan setelah `npm prune --omit=dev`, lengkap dengan `Dockerfile` (`node:24-bookworm-slim`), `railway.json`, `render.yaml`, dan panduan `CLOUD_HOSTING.md`.
- **Status Live Deployment (2026-12-27 23:27 WIB)**:
  - **GitHub Repo**: `https://github.com/Septunzz/wa-war-miss-june`
  - **Railway 24/7 Singapore Server (`asia-southeast1-eqsg3a`)**: Active Always-On container (`sleepApplication: false`, `restartPolicyType: ALWAYS`)
  - **Persistent Volume**: SSD Volume ter-mount di `/data` (`/data/auth` & `/data/workspaces`)
  - **Verifikasi Live**: HTTP 200 `/health`, isolasi 401/403 aktif, SNTP Atomic Clock Singapura `offset=0ms`, `RTT=1.6ms` (`time.cloudflare.com`).

