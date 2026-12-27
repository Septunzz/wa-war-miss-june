# ☁️ Panduan Cloud Hosting 24/7 (Link Permanen & Tetap Hidup Walau Laptop Mati!)

Kenapa tidak bisa pakai **GitHub Pages (`github.io`)** saja seperti web statis biasa?
Karena **GitHub Pages** hanya bisa menampilkan halaman HTML statis, sedangkan **Bot War WhatsApp (`wa-mcp`)** membutuhkan **Server Backend Node.js yang menyala 24 jam** di awan untuk menjaga koneksi WhatsApp Multi-Device (`Baileys`), Jam Atom NTP, dan menembakkan pesan tepat pukul `07:00:00.010 WIB` meskipun semua laptop & HP sedang mati.

Repository GitHub ini sudah **100% Cloud-Ready** (lengkap dengan `Dockerfile` Node 24, `railway.json`, dan `render.yaml`). Tinggal hubungkan GitHub kamu ke salah satu Cloud Server di bawah!

---

## 🏆 Pilihan 1 (Paling Direkomendasikan untuk WAR): **Railway.app** (Always-On 24/7 + Server Singapura + Anti-Reset)
Railway **tidak pernah tidur (tidak ada *sleep* 15 menit)**, punya server **Singapura** (ping super cepat ke server WhatsApp Asia Tenggara!), dan punya **Volume `/data`** supaya login WA kamu & teman-teman tidak pernah terhapus walau server update.

### Langkah 3 Menit Deploy di Railway:
1. Buka **[https://railway.com](https://railway.com)** → Klik **Login with GitHub**.
2. Klik **New Project** → Pilih **Deploy from GitHub repo** → Pilih repo **`wa-war-miss-june`** (klik *Configure GitHub App* dulu jika repo Private belum muncul).
3. Setelah kotak service muncul, klik kotak tersebut → masuk ke tab **Variables**, tambahkan:
   - `WA_CLOUD_MODE` = `1`
   - `WA_DATA_DIR` = `/data`
   - `WA_OWNER_USERNAME` = `raihan`
   - `WA_OWNER_PIN` = *(isi PIN rahasia pilihanmu sendiri, misal `123456`)*
4. **(PENTING — Agar Login WA Permanen)** Klik kanan pada service (atau buka tab **Settings / Volumes**) → klik **Add Volume** → isi **Mount Path**: `/data`.
5. Di tab **Settings**:
   - Bagian **Region**: Pilih **Singapore (`asia-southeast1`)** supaya tembakan War super kencang!
   - Bagian **Networking / Public Networking**: Klik **Generate Domain** (pilih port `8765` jika ditanya).
6. Selesai! Kamu akan mendapat **Link Permanen** seperti `https://wa-war-miss-june-production.up.railway.app` yang **hidup 24 jam penuh walau laptopmu mati total!**

---

## 🆓 Pilihan 2 (100% Gratis Tanpa Kartu Kredit): **Render.com** + Anti-Sleep Gratis
Render menyediakan paket **Free Docker Web Service** di region **Singapore** tanpa kartu kredit!

### Langkah Deploy di Render:
1. Buka **[https://dashboard.render.com](https://dashboard.render.com)** → **Sign in with GitHub**.
2. Klik **New +** → Pilih **Blueprint** (atau **Web Service**) → Hubungkan ke repo GitHub **`wa-war-miss-june`**.
   - Jika pakai **Web Service**:
     - **Language / Runtime**: `Docker`
     - **Region**: `Singapore (Southeast Asia)`
     - **Instance Type**: `Free`
   - Di bagian **Environment Variables**, isi:
     - `WA_CLOUD_MODE` = `1`
     - `WA_OWNER_USERNAME` = `raihan`
     - `WA_OWNER_PIN` = *(isi PIN rahasia pilihanmu, misal `123456`)*
3. Klik **Deploy Web Service**. Tunggu ~2 menit sampai muncul tulisan **Live** dan link permanen `https://wa-war-scheduler.onrender.com`.

### ⚠️ WAJIB DILAKUKAN JIKA PAKAI RENDER GRATIS (Agar Server Tidak Tidur Saat Subuh!):
Paket *Free* Render otomatis tidur jika 15 menit tidak ada pengunjung. Supaya server **melek 24 jam nonstop** termasuk jam `07:00:00 WIB` pagi:
1. Buka **[https://cron-job.org](https://cron-job.org)** (100% gratis) → Daftar akun.
2. Klik **Create Cronjob**:
   - **Title**: `Keep WA War Awake`
   - **URL**: `https://<link-render-kamu>.onrender.com/health` *(jangan lupa `/health` di belakangnya!)*
   - **Execution Schedule**: Pilih **Every 5 minutes** (setiap 5 menit).
3. Klik **Create**! Sekarang server Render gratismu akan disapa tiap 5 menit sehingga **tidak pernah tidur 24 jam penuh!**
*(Catatan Render Free: karena paket Free tidak punya harddisk permanen, jika sewaktu-waktu Render me-restart servernya, cek status WA H-1 jam sebelum War untuk memastikan WA masih `🟢 WA Aktif`).*

---

## 🔐 Cara Pakai Setelah Link Cloud Jadi
1. Buka link Cloud barumu → Masuk di tab **Masuk Akun** menggunakan:
   - **Username**: `raihan`
   - **PIN**: *(sesuai `WA_OWNER_PIN` yang kamu isi tadi)*
2. Tautkan WhatsApp kamu (Scan QR atau Kode 8-Digit).
3. Copy **Link Undangan Teman** dari kotak biru bagian atas (`https://link-cloud-kamu/?invite=...`) → kirim ke temanmu!
4. ⚠️ **Jangan jalankan akun WA + jadwal War yang persis sama di Laptop dan di Cloud secara bersamaan** supaya pesan tidak terkirim 2x. Pilih salah satu mesin aktif (Cloud saja jika laptop mau dimatikan).
