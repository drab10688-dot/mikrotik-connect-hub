#!/usr/bin/env bash
# Compila la app "Cambio contraseña WiFi" sin Gradle (solo SDK de Android + JDK).
# Uso: bash android-asistencia/build.sh   → deja la APK en public/descargas/
set -euo pipefail
cd "$(dirname "$0")"
SDK="${ANDROID_SDK_ROOT:-${LOCALAPPDATA:-$HOME}/Android/Sdk}"
BT="$SDK/build-tools/$(ls "$SDK/build-tools" | sort -V | tail -1)"
JAR="$SDK/platforms/android-35/android.jar"
VERSION_CODE="${VERSION_CODE:-10}"
VERSION_NAME="${VERSION_NAME:-1.6.0}"
EXE=""; [ -f "$BT/aapt2.exe" ] && EXE=".exe"
BAT=""; [ -f "$BT/d8.bat" ] && BAT=".bat"

rm -rf build && mkdir -p build/gen build/classes build/dex
"$BT/aapt2$EXE" compile --dir res -o build/res.zip
"$BT/aapt2$EXE" link -I "$JAR" --manifest AndroidManifest.xml -o build/base.apk \
  --java build/gen --min-sdk-version 23 --target-sdk-version 35 \
  --version-code "$VERSION_CODE" --version-name "$VERSION_NAME" build/res.zip
javac -encoding UTF-8 --release 8 -classpath "$JAR" -Xlint:-options \
  -d build/classes $(find src build/gen -name '*.java')
"$BT/d8$BAT" --release --min-api 23 --lib "$JAR" --output build/dex $(find build/classes -name '*.class')
cp build/base.apk build/unsigned.apk
(cd build/dex && python -c "import zipfile;z=zipfile.ZipFile('../unsigned.apk','a',zipfile.ZIP_DEFLATED);z.write('classes.dex');z.close()")
"$BT/zipalign$EXE" -f -p 4 build/unsigned.apk build/aligned.apk
# Firma: keystore propia si existe (para publicar), si no la de depuración del SDK
KS="${ASSIST_KEYSTORE:-$HOME/.android/debug.keystore}"
"$BT/apksigner$BAT" sign --ks "$KS" --ks-pass "pass:${ASSIST_KS_PASS:-android}" --out build/app.apk build/aligned.apk
mkdir -p ../public/descargas
cp build/app.apk ../public/descargas/cambio-clave-wifi.apk
echo "APK: public/descargas/cambio-clave-wifi.apk ($(wc -c < build/app.apk) bytes)"
