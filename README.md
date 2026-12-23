# TT Cleaner — Source Code (Belum di-build)

Aplikasi Android native (Java, tanpa AndroidX) untuk **menghapus semua Suka** atau **menghapus semua Repost** dari akun TikTok milik sendiri.

Status saat ini: **source code saja**. Belum ada APK yang dikompilasi/di-sign (`TTCleaner.apk` belum dibuat).

## Alur aplikasi

1. **Login dulu**
   - Aplikasi membuka `https://www.tiktok.com/` di `WebView` dengan User-Agent mobile Chrome.
   - Pengguna login sendiri di halaman resmi TikTok tersebut (QR, email/username, dsb).
   - Aplikasi tidak punya form password sendiri dan tidak membaca kredensial. Cookie sesi disimpan oleh `CookieManager` WebView.
   - Setelah login terdeteksi (lewat `webapp.app-context` atau endpoint `/passport/web/account/info/`), menu fitur terbuka otomatis.

2. **Pilih menu**
   - **Hapus Semua Suka** → melepas suka dari seluruh video di tab Suka (ikon hati).
   - **Hapus Semua Repost** → menghapus seluruh postingan ulang di tab Repost (ikon panah dua).
   - Ada dialog konfirmasi sebelum mulai, progress (Berhasil / Gagal / Sisa), dan tombol **Hentikan**.

3. **Cara kerja penghapusan**
   - Skrip `app/assets/ttcleaner.js` dieksekusi di dalam halaman `www.tiktok.com` yang sudah login, sehingga `fetch` memakai cookie sesi dan hook tanda tangan request milik TikTok sendiri.
   - Endpoint yang dipakai (endpoint web internal TikTok, bukan API resmi):
     - Daftar Suka: `GET /api/favorite/item_list/` (`secUid`, `cursor=0`, `count=30`)
     - Hapus Suka: `POST /api/commit/item/digg/` dengan `aweme_id`, `type=0`, header `tt-csrf-token`
     - Daftar Repost: `GET /api/repost/item_list/` (`secUid`, `cursor=0`, `count=50` fallback `30`)
     - Hapus Repost: `POST /tiktok/v1/upvote/delete` dengan `item_id`
   - Daftar selalu dibaca ulang dari `cursor=0` setelah penghapusan karena urutan daftar bergeser ketika item dihapus.
   - Jeda keamanan: 300–600 ms antar item, jeda 4–7 detik setiap 35–45 item, dan jeda 4–8 detik antar pengambilan halaman.
   - Berhenti otomatis bila TikTok membalas HTTP 401/403/429, respons kosong, respons non-JSON, atau pesan verifikasi/rate-limit. Setelah itu muncul tombol **Buka TikTok / Verifikasi**.
   - Tombol tersebut membuka halaman TikTok di WebView; setelah Anda menyelesaikan verifikasi/login dan status sesi terbaca, tekan **Kembali ke Menu** untuk lanjut.
   - Item yang gagal dicoba maksimal 2 kali, lalu dilewati agar proses tidak berputar terus.

## Struktur project

```text
app/
  AndroidManifest.xml
  assets/
    session_probe.js        # cek sesi login dari dalam halaman TikTok
    ttcleaner.js            # logika scan + hapus Suka/Repost
  res/
    drawable/               # background, tombol, ikon vektor
    layout/activity_main.xml
    mipmap-anydpi*/         # ikon launcher
    values/                 # warna, style, string
  src/com/antigem/ttcleaner/
    MainActivity.java       # WebView login, dashboard, bridge, progress, pengaman
build.sh                    # skrip build manual (aapt2 + javac + d8 + apksigner)
sdk/android.jar             # platform Android 35 (sudah tersedia di folder ini)
```

## Catatan penting

- Ini memakai **endpoint internal/private TikTok**, bukan API resmi. Endpoint bisa berubah kapan saja dan melanggar ToS TikTok untuk otomatisasi; ada risiko akun dibatasi/kena verifikasi. Gunakan dengan risiko sendiri.
- Login dilakukan di WebView resmi TikTok; jangan pernah membagikan password/OTP ke pihak lain.
- Aplikasi perlu koneksi internet dan WebView yang cukup baru (Android 7+).
- Kalau TikTok mengubah nama field/endpoint, cukup sesuaikan `ttcleaner.js`.

## Cara build nanti (tidak dijalankan sekarang)

Di lingkungan Termux ini, tool sudah disiapkan: `aapt2`, `d8`, `apksigner`, `openjdk-21`, `zip`.

```bash
chmod +x build.sh
./build.sh
```

Hasil: `TTCleaner.apk` di folder project. Script memakai `targetSdk 29` agar APK bisa di-sideload tanpa `zipalign`; jika Anda memasang `zipalign`, targetSdk bisa dinaikkan ke 34 dan langkah zipalign di script akan otomatis aktif.
