# 🤖 Panduan Singkat: WA Bot & Universal Scheduler (AI + HP + Web)

Sistem ini sudah berjalan **otomatis di belakang layar** setiap kali laptop nyala (atau **24 jam penuh di Cloud Hosting** — lihat **[CLOUD_HOSTING.md](./CLOUD_HOSTING.md)**). Kamu **tidak perlu** buka terminal atau ketik `npm start` lagi!

---

## 📱 Cara 1: Perintah Langsung dari HP (Lewat Chat WA ke Nomor Sendiri)
Buka WhatsApp di iPhone → buka chat ke **nomor kamu sendiri (`Raihan Naafi (Anda)`)** → ketik:

- **`!menu`** — Tampilkan semua daftar perintah
- **`!status`** — Cek koneksi bot & selisih jam laptop vs Jam Atom NTP (milidetik)
- **`!list`** — Lihat semua jadwal pesan yang sedang mengantre
- **`!war 28-12-2026 07:00:00 | 081234567890 | Isi pesan...`** — Jadwal khusus **WAR** (sinkron burst jam atom NTP + *pre-warm* enkripsi Signal E2EE nomor target + presisi tinggi default `+15ms` tanpa risiko jatuh ke `06:59:59`)
- **`!ubah J1 | +0ms`** — Ubah offset milidetik jadwal `J1` (misal `+0ms` untuk murni `.000` atau `+15ms` rekomendasi war)
- **`!jadwal besok 08:00 | Pak Budi | Assalamualaikum Pak...`** — Jadwal pesan biasa (bisa langsung tulis **nama kontak**, nomor `08xxx`, atau `saya`)
- **`!jadwal +10s | saya | Tes kirim otomatis dari HP`** — Tes kirim 10 detik lagi ke diri sendiri
- **`!harian 07:30 | saya | Jangan lupa absen!`** — Pengingat rutin tiap hari
- **`!ubah J1 | 07:15`** — Geser jam jadwal `J1`
- **`!batal J1`** (atau **`!batal semua`**) — Batalkan jadwal
- **`!cari Budi`** — Cari nomor kontak/grup di buku kontak WA

> 💡 **Aman 100%:** Perintah `!` **hanya aktif** kalau diketik di ruang chat nomor sendiri. Mengetik `!` di chat teman atau grup tidak akan memicu bot sama sekali.

---

## 🧠 Cara 2: Tinggal Suruh AI (Antigravity / Claude) Pakai Bahasa Sehari-hari
Cukup ketik perintah bebas di chat AI tanpa format khusus:
- *"Jadwalin war WA ke Miss June tanggal 28 Des jam 07:00:00 isinya..."*
- *"Cari kontak Pak Dosen terus jadwalin kirim pesan izin besok jam 8 pagi"*
- *"Cek semua jadwal WA saya yang aktif"*
- *"Batalin jadwal J1"*

*(Walaupun jendela aplikasi AI ditutup setelah kamu memberi perintah, mesin background Windows tetap akan mengirim pesanmu tepat di milidetik yang dijadwalkan!)*

---

## 🌐 Cara 3: Dashboard Web & Share Website ke Teman!
1. **Di Laptop Kamu:** Buka **`http://127.0.0.1:8765`** atau klik 2x **[Buka-Dashboard-WA.bat](file:///C:/Users/naafi/wa-mcp/Buka-Dashboard-WA.bat)**.
2. **Bagikan ke Teman:**
   - Di bagian atas dashboard kamu ada kotak biru **"🌐 Bagikan Website Ini ke Teman"** berisi link HTTPS publik (`https://xxxx.trycloudflare.com/?invite=...`) — atau cukup ketik **`!link`** di chat WA nomor sendirimu dari HP!
   - Klik **📋 Copy Link** atau **📲 Kirim ke WA** untuk dibagikan ke teman.
   - Temanmu tinggal buka link tersebut di HP atau laptop mereka → buat Username & PIN → tautkan WA mereka sendiri (bisa pakai **Kode 8-Digit** langsung dari HP atau **Scan QR**).
   - **100% Aman & Terpisah:** Akun WA kamu, chat kamu, dan jadwal kamu tidak akan pernah terlihat oleh temanmu (begitu juga sebaliknya). Kamu juga bisa mematikan link publik atau menghapus akun teman kapan saja dari panel Owner!

---

## ⚠️ Satu-Satunya Hal yang Perlu Diingat Saat Hari-H War
Karena mesin pengirimnya tinggal di laptopmu (bukan sewa server berbayar), saat jam pengiriman tiba pastikan **laptop dalam keadaan menyala (tidak Sleep/Shut Down) dan tersambung Wi-Fi/Internet**.
