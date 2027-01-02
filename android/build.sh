#!/usr/bin/env bash
# Build the 課匣 APK with aapt2/d8/apksigner (no Gradle).
# Requirements: JDK 17, Android SDK platform 34 + build-tools 34.0.0, python3, zip.
# Env overrides: JAVA_HOME, ANDROID_SDK_ROOT (or ANDROID_HOME), WEB_DIR, KEYSTORE,
# KEYSTORE_PASSWORD / KEY_PASSWORD (default: standard Android debug values).
set -euo pipefail

ROOT="$(cd "$(dirname "$0")" && pwd)"
WEB="${WEB_DIR:-$(cd "$ROOT/.." && pwd)}"
JAVA_HOME="${JAVA_HOME:-}"
SDK="${ANDROID_SDK_ROOT:-${ANDROID_HOME:-$HOME/Android/Sdk}}"
if [ -n "$JAVA_HOME" ]; then export JAVA_HOME; export PATH="$JAVA_HOME/bin:$PATH"; fi
BT="$SDK/build-tools/34.0.0"
ANDROID_JAR="$SDK/platforms/android-34/android.jar"

APP="$ROOT/app/src/main"
BUILD="$ROOT/build"
rm -rf "$BUILD"
mkdir -p "$BUILD/gen" "$BUILD/classes" "$BUILD/dex" "$BUILD/res"

# --- Sync web assets from the web repo HEAD working tree ---
WWW="$APP/assets/www"
rm -rf "$WWW"
mkdir -p "$WWW/css" "$WWW/js"
cp "$WEB/index.html" "$WEB/manifest.webmanifest" "$WEB/icon-192.png" "$WWW/"
cp "$WEB/css/styles.css" "$WWW/css/"
mkdir -p "$WWW/assets" && cp "$WEB/assets/qingjia-card.jpg" "$WEB/assets/leave-card-en.jpg" "$WWW/assets/"
cp "$WEB/js/app.js" "$WEB/js/core.js" "$WEB/js/db.js" "$WEB/js/ocr.js" "$WEB/js/backup.js" "$WEB/js/i18n.js" "$WWW/js/"

# Patch the bundled copy's download() to use the Android export bridge
# (blob downloads do not work in WebView). Web repo itself is untouched.
python3 - "$WWW/js/app.js" <<'PY'
import sys
path = sys.argv[1]
src = open(path, encoding="utf-8").read()
old = """function download(filename, content, type) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([content], { type }));
  a.download = filename; a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 4000);
}"""
new = """function download(filename, content, type) {
  if (window.AndroidBridge && AndroidBridge.saveFile) {
    const bytes = new TextEncoder().encode(content);
    let bin = '';
    for (let i = 0; i < bytes.length; i += 0x8000) {
      bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
    }
    AndroidBridge.saveFile(filename, btoa(bin), type);
    return;
  }
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([content], { type }));
  a.download = filename; a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 4000);
}"""
assert old in src, "download() not found; web app changed, update build.sh patch"
src = src.replace(old, new)
old_blob = """function downloadBlob(filename, blob) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = filename; a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 30000);
  return true; // Android 版由 build.sh 換成橋接寫入，回傳是否真的存好
}"""
new_blob = """async function downloadBlob(filename, blob) {
  // Android: chunked bridge write (large backup ZIP must not become one base64 string)
  if (window.AndroidBridge && AndroidBridge.saveFileBegin) {
    const ready = new Promise(res => { window.__saveFileReady = res; });
    AndroidBridge.saveFileBegin(filename, blob.type || 'application/octet-stream');
    if (!await ready) { toast('已取消儲存'); return false; }
    const done = new Promise(res => { window.__saveFileDone = res; });
    const CHUNK = 384 * 1024;
    for (let off = 0; off < blob.size; off += CHUNK) {
      const bytes = new Uint8Array(await blob.slice(off, off + CHUNK).arrayBuffer());
      let bin = '';
      for (let i = 0; i < bytes.length; i += 0x8000) {
        bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
      }
      AndroidBridge.saveFileChunk(btoa(bin));
    }
    AndroidBridge.saveFileEnd();
    if (!await done) { toast('儲存失敗，請換個位置再試'); return false; }
    return true;
  }
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = filename; a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 30000);
  return true;
}"""
assert old_blob in src, "downloadBlob() not found; web app changed, update build.sh patch"
open(path, "w", encoding="utf-8").write(src.replace(old_blob, new_blob))
print("patched bundled download()/downloadBlob() for AndroidBridge")
PY

# --- Resources + manifest ---
"$BT/aapt2" compile --dir "$APP/res" -o "$BUILD/res/res.zip"
"$BT/aapt2" link \
  -o "$BUILD/unsigned.apk" \
  -I "$ANDROID_JAR" \
  --manifest "$APP/AndroidManifest.xml" \
  -A "$APP/assets" \
  --java "$BUILD/gen" \
  --min-sdk-version 26 \
  --target-sdk-version 34 \
  --version-code 32 \
  --version-name 2.1.1 \
  "$BUILD/res/res.zip"

# --- Java -> dex ---
find "$APP/java" "$BUILD/gen" -name '*.java' > "$BUILD/sources.txt"
javac -encoding UTF-8 -source 17 -target 17 -classpath "$ANDROID_JAR" \
  -d "$BUILD/classes" @"$BUILD/sources.txt"
"$BT/d8" --lib "$ANDROID_JAR" --min-api 26 --output "$BUILD/dex" \
  $(find "$BUILD/classes" -name '*.class')

# --- Package, align, sign ---
cp "$BUILD/unsigned.apk" "$BUILD/with-dex.apk"
(cd "$BUILD/dex" && zip -q "$BUILD/with-dex.apk" classes.dex)
"$BT/zipalign" -f 4 "$BUILD/with-dex.apk" "$BUILD/aligned.apk"

KEYSTORE="${KEYSTORE:-$ROOT/debug.keystore}"
if [ ! -f "$KEYSTORE" ]; then
  keytool -genkeypair -keystore "$KEYSTORE" -storepass "${KEYSTORE_PASSWORD:-android}" -keypass "${KEY_PASSWORD:-android}" \
    -alias androiddebugkey -keyalg RSA -keysize 2048 -validity 10000 \
    -dname "CN=Android Debug,O=kexia,C=TW"
fi

OUT="$ROOT/kexia-2.1.1.apk"
"$BT/apksigner" sign --ks "$KEYSTORE" --ks-pass "pass:${KEYSTORE_PASSWORD:-android}" --key-pass "pass:${KEY_PASSWORD:-android}" \
  --out "$OUT" "$BUILD/aligned.apk"

echo "APK: $OUT"
ls -lh "$OUT"
