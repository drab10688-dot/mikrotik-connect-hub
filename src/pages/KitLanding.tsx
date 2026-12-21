import { useEffect, useState } from "react";
import { useParams } from "react-router-dom";
import { getApiBaseUrl } from "@/lib/api-client";

const APK = "/descargas/cambio-clave-wifi.apk";
const PKG = "net.omnisync.asistencia";

/**
 * Página que abre el QR del kit (https://<panel>/kit/CODIGO).
 * Con la app instalada, "Abrir en la app" la lleva directo a la instalación;
 * sin ella, el botón de descarga.
 */
export default function KitLanding() {
  const { code = "" } = useParams();
  const clean = code.toUpperCase().replace(/[^A-Z0-9]/g, "");
  const [info, setInfo] = useState<any>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    fetch(`${getApiBaseUrl()}/public/kit/${clean}/info`)
      .then(async (r) => {
        const j = await r.json().catch(() => ({}));
        if (!r.ok) throw new Error(j.error || "Código no válido");
        setInfo(j.data);
      })
      .catch((e) => setError(e.message));
  }, [clean]);

  const appLink = `intent://kit/${clean}#Intent;scheme=omnisync;package=${PKG};S.browser_fallback_url=${encodeURIComponent(window.location.origin + APK)};end`;
  const isp = info?.isp?.name || "Tu proveedor de internet";

  return (
    <div className="flex min-h-screen items-center justify-center bg-gradient-to-b from-sky-50 to-white p-6">
      <div className="w-full max-w-sm space-y-5 text-center">
        {info?.isp?.logo_url ? <img src={info.isp.logo_url} alt="" className="mx-auto max-h-24" /> : <img src="/favicon.png" alt="" className="mx-auto h-20" />}
        <h1 className="text-2xl font-bold text-slate-800">Instala tu internet</h1>
        {error ? (
          <p className="text-red-600">{error}. Revisa el código de la etiqueta o comunícate con tu proveedor.</p>
        ) : info?.status === "expired" ? (
          <p className="text-amber-700">Este código venció. Comunícate con {isp} para que lo reactive.</p>
        ) : info?.status === "done" ? (
          <p className="text-green-700">Esta antena ya quedó instalada. ¡Disfruta tu internet!</p>
        ) : (
          <>
            <p className="text-slate-600">{isp} te guiará paso a paso para montar y apuntar tu antena. Tu código es</p>
            <p className="font-mono text-3xl font-bold tracking-widest">{clean}</p>
            <a href={appLink} className="block rounded-xl bg-sky-700 py-4 text-lg font-semibold text-white">Abrir en la app</a>
            <a href={APK} className="block rounded-xl border border-sky-700 py-4 text-lg font-semibold text-sky-700">Descargar la app (Android)</a>
            <p className="text-xs text-slate-500">
              Al instalar, Android puede pedir permitir "apps de origen desconocido". Después abre la app, toca
              "Instalar mi antena" y escribe el código.
            </p>
          </>
        )}
      </div>
    </div>
  );
}
