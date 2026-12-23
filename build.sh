#!/data/user/0/ai.antigem/files/usr/bin/bash
# Build APK TT Cleaner tanpa Gradle/Android Studio.
# Script ini DISIAPKAN untuk dipakai nanti; tidak dijalankan otomatis.
set -euo pipefail
cd "$(dirname "$0")"

AJAR="sdk/android.jar"
if [ ! -f "$AJAR" ]; then
  echo "android.jar tidak ditemukan di $AJAR"
  echo "Unduh platform-35_r01.zip dari dl.google.com/android/repository, lalu ekstrak android-35/android.jar ke sdk/android.jar"
  exit 1
fi

for tool in aapt2 javac d8 apksigner zip keytool; do
  if ! command -v "$tool" >/dev/null 2>&1; then
    echo "Tool '$tool' belum ada. Pasang dulu: pkg install aapt2 d8 apksigner openjdk-21 zip"
    exit 1
  fi
done

OUT="build"
rm -rf "$OUT"
mkdir -p "$OUT/gen" "$OUT/classes" "$OUT/dex"

# 1) Kompilasi resource
aapt2 compile --dir app/res -o "$OUT/res.zip"

# 2) Link resource + manifest + assets -> APK dasar + R.java
#    minSdk 24, targetSdk 34. Untuk targetSdk >= 30, resources.arsc harus STORED
#    dan rata 4 byte; aapt2 sudah menyimpannya rata, dan build.sh mengeceknya
#    di langkah 6 (pakai zipalign bila tersedia).
aapt2 link \
  -o "$OUT/base.apk" \
  -I "$AJAR" \
  --manifest app/AndroidManifest.xml \
  -R "$OUT/res.zip" \
  -A app/assets \
  --java "$OUT/gen" \
  --min-sdk-version 24 \
  --target-sdk-version 34 \
  --version-code 1 \
  --version-name 1.0 \
  --auto-add-overlay

# 3) Kompilasi Java -> class
javac -encoding UTF-8 -source 8 -target 8 -bootclasspath "$AJAR" \
  -d "$OUT/classes" \
  $(find app/src "$OUT/gen" -name '*.java')

# 4) class -> classes.dex
d8 --release --lib "$AJAR" --min-api 24 --output "$OUT/dex" \
  $(find "$OUT/classes" -name '*.class')
(cd "$OUT/dex" && zip -q -j ../base.apk classes.dex)

# 5) Keystore lokal (sekali saja)
KEYSTORE="keystore/ttcleaner.jks"
if [ ! -f "$KEYSTORE" ]; then
  mkdir -p keystore
  keytool -genkeypair \
    -keystore "$KEYSTORE" \
    -storepass android \
    -keypass android \
    -alias ttcleaner \
    -keyalg RSA \
    -keysize 2048 \
    -validity 10000 \
    -dname "CN=TT Cleaner, O=Antigem, C=ID"
fi

# 6) Zipalign jika tersedia
if command -v zipalign >/dev/null 2>&1; then
  zipalign -f -p 4 "$OUT/base.apk" "$OUT/aligned.apk"
else
  cp "$OUT/base.apk" "$OUT/aligned.apk"
  # Pastikan resources.arsc tetap STORED dan rata 4 byte (syarat Android 11+).
  python3 - "$OUT/aligned.apk" <<'PY'
import struct, sys, zipfile
apk = sys.argv[1]
z = zipfile.ZipFile(apk)
info = z.getinfo('resources.arsc')
assert info.compress_type == zipfile.ZIP_STORED, 'resources.arsc harus STORED'
with open(apk, 'rb') as f:
    f.seek(info.header_offset)
    h = struct.unpack('<IHHHHHIIIHH', f.read(30))
    data_off = info.header_offset + 30 + h[-2] + h[-1]
assert data_off % 4 == 0, 'resources.arsc tidak rata 4 byte (offset %d)' % data_off
print('Alignment OK: resources.arsc STORED @ offset %d (mod 4 = 0)' % data_off)
PY
fi

# 7) Signing + verifikasi
apksigner sign \
  --ks "$KEYSTORE" \
  --ks-pass pass:android \
  --key-pass pass:android \
  --ks-key-alias ttcleaner \
  --out TTCleaner.apk \
  "$OUT/aligned.apk"

apksigner verify --verbose TTCleaner.apk
ls -lh TTCleaner.apk
