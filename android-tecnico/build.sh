#!/usr/bin/env bash
# Compila la app "Omnisync Técnico" sin Gradle (solo SDK de Android + JDK).
# Reutiliza el código de antenas de android-asistencia (AirOS, MikroTik, dibujos, red).
# Uso: bash android-tecnico/build.sh   → deja la APK en public/descargas/omnisync-tecnico.apk
set -euo pipefail
cd "$(dirname "$0")"
SDK="${ANDROID_SDK_ROOT:-${LOCALAPPDATA:-$HOME}/Android/Sdk}"
BT="$SDK/build-tools/$(ls "$SDK/build-tools" | sort -V | tail -1)"
JAR="$SDK/platforms/android-35/android.jar"
VERSION_CODE="${VERSION_CODE:-3}"
VERSION_NAME="${VERSION_NAME:-1.0.2}"
EXE=""; [ -f "$BT/aapt2.exe" ] && EXE=".exe"
BAT=""; [ -f "$BT/d8.bat" ] && BAT=".bat"
A=../android-asistencia
SHARED="Antenna AirOsAntenna MikroAntenna Draw Net"

rm -rf build && mkdir -p build/gen build/classes build/dex build/res
cp -r $A/res/. build/res/            # logo e ícono de la app del cliente
cp -r res/. build/res/               # nombre de esta app
"$BT/aapt2$EXE" compile --dir build/res -o build/res.zip
# R va en el paquete del código compartido (net.omnisync.asistencia); la app es net.omnisync.tecnico
"$BT/aapt2$EXE" link -I "$JAR" --manifest AndroidManifest.xml -o build/base.apk \
  --java build/gen --custom-package net.omnisync.asistencia --min-sdk-version 23 --target-sdk-version 35 \
  --version-code "$VERSION_CODE" --version-name "$VERSION_NAME" build/res.zip
SRC=""
for f in $SHARED; do SRC="$SRC $A/src/net/omnisync/asistencia/$f.java"; done
javac -encoding UTF-8 --release 8 -classpath "$JAR" -Xlint:-options \
  -d build/classes $SRC $(find src build/gen -name '*.java')
"$BT/d8$BAT" --release --min-api 23 --lib "$JAR" --output build/dex $(find build/classes -name '*.class')
cp build/base.apk build/unsigned.apk
(cd build/dex && python -c "import zipfile;z=zipfile.ZipFile('../unsigned.apk','a',zipfile.ZIP_DEFLATED);z.write('classes.dex');z.close()")
"$BT/zipalign$EXE" -f -p 4 build/unsigned.apk build/aligned.apk
KS="${ASSIST_KEYSTORE:-$HOME/.android/debug.keystore}"
"$BT/apksigner$BAT" sign --ks "$KS" --ks-pass "pass:${ASSIST_KS_PASS:-android}" --out build/app.apk build/aligned.apk
mkdir -p ../public/descargas
cp build/app.apk ../public/descargas/omnisync-tecnico.apk
echo "APK: public/descargas/omnisync-tecnico.apk ($(wc -c < build/app.apk) bytes)"
