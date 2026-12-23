# TT Cleaner

Aplikasi Android native (Java, tanpa AndroidX) untuk **mendeteksi jumlah** lalu **menghapus semua Suka** atau **menghapus semua Repost** dari akun TikTok milik sendiri.

Versi terbaru: **1.1** (`versionCode 2`). APK siap pasang ada di halaman **Releases** repo ini (`TTCleaner.apk`).

## Alur aplikasi

1. **Login dulu**
   - Aplikasi membuka `https://www.tiktok.com/` di `WebView` dengan User-Agent mobile Chrome (penanda WebView `wv` / `Version/4.0` / `Build/...` dihapus).
   - Pengguna login sendiri di halaman resmi TikTok (QR, email/username, dsb).
   - Aplikasi tidak punya form password sendiri dan tidak membaca/menyimpan kredensial. Cookie sesi disimpan oleh `CookieManager` WebView.
   - Sesi dideteksi dari hydration `webapp.app-context` atau fallback `/passport/web/account/info/`. Bila login terjadi lewat SPA (hydration belum memuat user), homepage disegarkan otomatis satu kali agar konteks halaman dan cookie segar.
   - Token `tt_csrf_token` segar dibaca dari cookie WebView dan dikirim ke skrip sebagai override token hydration yang bisa basi.

2. **Menu & deteksi jumlah**
   - Setelah login, menu fitur terbuka otomatis.
   - Aplikasi langsung **menghitung jumlah Suka dan Repost** dengan membaca daftar secara paginasi (`cursor`) tanpa menghapus apa pun, lalu menampilkannya di kartu dan ringkasan menu.
   - Tombol **Deteksi Ulang** menghitung ulang kapan saja. Jumlah juga dihitung ulang otomatis setelah proses hapus selesai/dihentikan.
   - Batas aman 300 halaman per kategori (sekitar 9.000 item); bila tercapai ditampilkan tanda `+` (mis. `9.000+`).
   - Bila TikTok meminta verifikasi/rate-limit saat menghitung, kategori lain dilewati dan pengguna diminta memakai **Deteksi Ulang** setelah verifikasi.

3. **Pilih menu**
   - **Hapus Semua Suka** → melepas suka dari seluruh video di tab Suka (ikon hati).
   - **Hapus Semua Repost** → menghapus seluruh postingan ulang di tab Repost (ikon panah dua).
   - Dialog konfirmasi menampilkan jumlah terdeteksi (bila sudah diketahui), peringatan tidak bisa dibatalkan, progress **Berhasil / Gagal / Sisa**, dan tombol **Hentikan**.

4. **Cara kerja penghapusan & verifikasi kejujuran**
   - Skrip `app/assets/ttcleaner.js` dieksekusi di dalam halaman `www.tiktok.com` yang sudah login, memakai `fetch` halaman (hook PNS/acrawler TikTok) beserta cookie sesi.
   - Sebelum mulai, aplikasi memastikan hook fetch + SDK tanda tangan halaman (`byted_acrawler` / `_mssdk`) siap; bila belum, proses gagal cepat dengan kode `runtime_not_ready` alih-alih berpura-pura sukses.
   - Endpoint web internal yang dipakai:
     - Daftar Suka: `GET /api/favorite/item_list/` (`secUid`, `cursor=0`, `count=30`)
     - Hapus Suka: `POST /api/commit/item/digg/` (`aweme_id`, `type=0`, header `tt-csrf-token` segar)
     - Daftar Repost: `GET /api/repost/item_list/` (`secUid`, `cursor=0`, `count=50` fallback `30`)
     - Hapus Repost: `POST /tiktok/v1/upvote/delete` (`item_id`, tanpa header csrf eksplisit seperti di web TikTok)
   - Parameter permintaan mengikuti fetch client web TikTok dan menyesuaikan UA perangkat: `device_platform=web_mobile`, `os=android`, `device_id`, `region`, `priority_region`, `WebIdLastTime`, `odinId`, `verifyFp`, `from_page`, `root_referer`, `tz_name`, bahasa, ukuran layar, status online/visible, dll.
   - **Tidak ada klaim sukses dari respons aksi saja.** Setiap respons aksi wajib JSON valid dengan `status_code` numerik (`0` = diterima). Respons kosong, non-JSON, `{}`, atau tanpa `status_code` dianggap gagal/berisiko. Item baru dihitung **Berhasil** setelah daftar TikTok dibaca ulang dan item benar-benar sudah tidak ada di daftar. Bila TikTok membalas `status_code: 0` tetapi item tetap ada, proses berhenti dengan error keamanan `not_processing` dan Berhasil tetap 0 untuk item itu.
   - Daftar yang dibaca ulang juga wajib valid (`status_code` + array `itemList`); daftar rusak tidak pernah dianggap "semua item hilang".
   - Item yang gagal dicoba maksimal 2 kali. Sisa akhir dihitung dengan membaca daftar sampai habis (dibatasi 60 halaman); nilai `Sisa` di UI mengikuti hasil ini.
   - Jeda keamanan: 300–600 ms antar item, jeda 4–7 detik setiap 35–45 item, dan jeda 4–8 detik sebelum verifikasi daftar.
   - Berhenti otomatis bila TikTok membalas HTTP 401/403/429, HTTP 400 dengan pesan verifikasi, respons kosong/non-JSON, atau pesan verifikasi/rate-limit. Setelah itu muncul tombol **Buka TikTok / Verifikasi**.
   - Tombol tersebut membuka halaman TikTok di WebView; setelah pengguna menyelesaikan verifikasi/login dan status sesi terbaca, tekan **Kembali ke Menu** untuk lanjut. Bila sesi berasal dari fallback `account_info`, homepage dimuat ulang sekali agar kondisi halaman segar.
   - Bila **Hentikan** ditekan, item yang aksinya sudah dikirim tetapi belum sempat diverifikasi dilaporkan sebagai **Belum diverifikasi**, bukan dihitung Berhasil.

## Struktur project

```text
app/
  AndroidManifest.xml
  assets/
    session_probe.js        # cek sesi login dari dalam halaman TikTok
    ttcleaner.js            # deteksi jumlah + hapus Suka/Repost + verifikasi daftar
  res/
    drawable/               # background, tombol, ikon vektor
    layout/activity_main.xml
    mipmap-anydpi*/         # ikon launcher
    values/                 # warna, style, string
  src/com/antigem/ttcleaner/
    MainActivity.java       # WebView login, dashboard, deteksi jumlah, bridge, progress, pengaman
build.sh                    # skrip build manual (aapt2 + javac + d8 + apksigner)
sdk/android.jar             # platform Android 35 (tersedia di folder ini)
```

## Catatan penting & batasan

- Ini memakai **endpoint internal/private TikTok**, bukan API resmi. Endpoint, nama field, dan aturan tanda tangan bisa berubah kapan saja; otomatisasi juga melanggar ToS TikTok dan berisiko akun dibatasi/kena verifikasi. Gunakan dengan risiko sendiri.
- Penghapusan bisa **ditolak diam-diam** oleh TikTok (respons sukses semu tetapi item tetap ada). Aplikasi mendeteksi kondisi ini lewat verifikasi daftar dan berhenti dengan pesan jujur; bila itu terjadi, selesaikan verifikasi di TikTok lalu coba lagi.
- Login dilakukan di WebView resmi TikTok; jangan pernah membagikan password/OTP ke pihak lain.
- Aplikasi perlu koneksi internet dan WebView yang cukup baru (Android 7+).
- Verifikasi otomatis di repo ini terbatas pada unit test mesin JS (skenario sukses, gagal, verifikasi palsu, stop, hitung jumlah) dan build APK; **belum ada pengujian langsung pada akun TikTok asli di perangkat** dari lingkungan build ini. Hasil di akun Anda bisa berbeda tergantung kondisi akun/region/verifikasi TikTok.

## Cara build

Tool yang dibutuhkan di Termux: `aapt2`, `d8`, `apksigner`, `openjdk-21`, `zip`.

```bash
chmod +x build.sh
./build.sh
```

Hasil: `TTCleaner.apk` di folder project (`--version-code 2`, `--version-name 1.1`, `minSdk 24`, `targetSdk 34`). `resources.arsc` disimpan tidak terkompresi dan dicek rata 4 byte; jika `zipalign` terpasang, script memakainya otomatis. APK ditandatangani dengan keystore lokal `keystore/ttcleaner.jks` (tidak ikut di-commit).

## Unit test mesin JS

Test tidak disertakan di APK; skrip test pengembangan ada di luar repo (`tt_test.mjs`, `count_test.mjs`) dan dijalankan dengan Node.js terhadap `app/assets/ttcleaner.js`:

- skenario hapus Suka/Repost sukses dengan verifikasi daftar,
- fallback `count` Repost 50 → 30,
- retry item gagal maksimal 2x + hitung sisa,
- respons sukses palsu (`status_code: 0` tetapi item tetap ada) → `not_processing`,
- respons kosong / `{}` / daftar rusak → gagal aman,
- error aksi tetapi item ternyata terhapus → dihitung Berhasil setelah verifikasi,
- jeda/stop di tengah antrean → item pending dilaporkan belum diverifikasi,
- deteksi jumlah Suka/Repost (paginasi, dedupe, batas 300 halaman, cancel, rate-limit).
