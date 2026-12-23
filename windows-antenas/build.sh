#!/usr/bin/env bash
# Compila "Omnisync Antenas" con el compilador que ya trae Windows (.NET Framework 4).
# Uso: bash windows-antenas/build.sh   → deja el .exe en public/descargas/
set -euo pipefail
cd "$(dirname "$0")"
FW="/c/Windows/Microsoft.NET/Framework64/v4.0.30319"
mkdir -p build
OUT="${OUT:-../public/descargas/omnisync-antenas.exe}"
MSYS_NO_PATHCONV=1 "$FW/csc.exe" /nologo /codepage:65001 /optimize+ /warn:4 /target:winexe /platform:anycpu \
  /win32manifest:app.manifest /win32icon:icono.ico /resource:logo.png,logo.png /resource:lib/Renci.SshNet.dll,Renci.SshNet.dll "/out:$(cygpath -w "$OUT")" \
  /r:System.dll /r:System.Core.dll /r:System.Drawing.dll /r:System.Windows.Forms.dll /r:System.Security.dll /r:System.Web.Extensions.dll /r:System.Numerics.dll /r:lib/Renci.SshNet.dll 'src\*.cs'
ls -l "$OUT"
