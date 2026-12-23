import { useEffect, useState } from "react";
import { useParams } from "react-router-dom";
import { SignAgreement, kitApi, savePdf } from "@/components/kits/SignAgreement";

const APK = "/descargas/cambio-clave-wifi.apk";
const PKG = "net.omnisync.asistencia";

/** Copia del acuerdo para quien firmó: pide la cédula si no la acaba de escribir. */
function MyCopy({ code, cedula }: { code: string; cedula: string }) {
  const [open, setOpen] = useState(false);
  const [id, setId] = useState(cedula);
  const [error, setError] = useState<string | null>(null);
  const get = async () => {
    if (!id) { setOpen(true); return; }
    setError(null);
    try { savePdf((await kitApi(code, "/agreement/pdf", { cedula: id })).data, `acuerdo-${code}.pdf`); }
    catch (e: any) { setError(e.message); setOpen(true); }
  };
  return (
    <div className="space-y-2">
      {open && <input className="w-full rounded-xl border border-slate-300 px-3 py-3 text-base text-slate-800" placeholder="Tu cédula" inputMode="numeric" value={id}
        onChange={(e) => setId(e.target.value.replace(/[^0-9A-Za-z]/g, ""))} />}
      <button type="button" onClick={get} className="py-2 text-sm text-sky-700 underline">Descargar mi copia del acuerdo (PDF)</button>
      {error && <p className="text-sm text-red-600">{error}</p>}
    </div>
  );
}

/**
 * Página que abre el QR del kit (https://<panel>/kit/CODIGO): primero el acuerdo,
 * si el kit lo pide; después la app, que baja los datos para instalar sin internet.
 */
export default function KitLanding() {
  const { code = "" } = useParams();
  const clean = code.toUpperCase().replace(/[^A-Z0-9]/g, "");
  const [info, setInfo] = useState<any>(null);
  const [error, setError] = useState<string | null>(null);
  const [cedula, setCedula] = useState("");

  useEffect(() => {
    kitApi(clean, "/info").then(setInfo).catch((e) => setError(e.message));
  }, [clean]);

  const appLink = `intent://kit/${clean}#Intent;scheme=omnisync;package=${PKG};S.browser_fallback_url=${encodeURIComponent(window.location.origin + APK)};end`;
  const isp = info?.isp?.name || "Tu proveedor de internet";
  const android = !/iPhone|iPad|iPod/i.test(navigator.userAgent);
  const open = info && info.status !== "expired" && info.status !== "done";
  const mustSign = open && info.sign_required && !info.signed;

  return (
    <div className="flex min-h-screen items-center justify-center bg-gradient-to-b from-sky-50 to-white p-5">
      <div className="w-full max-w-md space-y-5 text-center">
        {info?.isp?.logo_url ? <img src={info.isp.logo_url} alt="" className="mx-auto max-h-24" /> : <img src="/favicon.png" alt="" className="mx-auto h-16" />}
        <h1 className="text-2xl font-bold text-slate-800">{mustSign ? "Acuerdo de tu instalación" : "Instala tu internet"}</h1>
        {error && <p className="text-red-600">{error}. Revisa el código de la etiqueta o comunícate con tu proveedor.</p>}
        {!error && !info && <p className="text-slate-500">Cargando…</p>}
        {info?.status === "expired" && <p className="text-amber-700">Este código venció. Comunícate con {isp} para que lo reactive.</p>}
        {info?.status === "done" && <p className="text-green-700">Esta antena ya quedó instalada. ¡Disfruta tu internet!</p>}
        {mustSign && <SignAgreement code={clean} onSigned={(id) => { setCedula(id); setInfo({ ...info, signed: true }); window.scrollTo(0, 0); }} />}
        {open && !mustSign && (
          <>
            {info.signed && <p className="rounded-xl bg-green-50 p-3 text-green-800">Acuerdo firmado. ¡Gracias!</p>}
            {info.status === "ready" ? (
              <p className="text-slate-600">{isp} está terminando de preparar tu kit. Vuelve a abrir este enlace cuando recibas la antena.</p>
            ) : android ? (
              <>
                <p className="rounded-xl bg-amber-50 p-3 text-amber-900">Haz estos pasos <b>ahora que tienes internet</b>, antes de ir a instalar.</p>
                <a href={APK} className="block rounded-xl border border-sky-700 py-4 text-lg font-semibold text-sky-700">1. Descargar la app</a>
                <a href={appLink} className="block rounded-xl bg-sky-700 py-4 text-lg font-semibold text-white">2. Abrir mi kit en la app</a>
                <p className="text-slate-600">Cuando la app diga <b>"Ya puedes instalar sin internet"</b>, estás listo.</p>
                <p className="text-sm text-slate-500">Código del kit: <span className="font-mono font-bold tracking-widest">{clean}</span></p>
                <p className="text-xs text-slate-500">
                  Al instalar la app, Android puede pedir permiso para "apps de origen desconocido". Si ya la tienes, ve directo al paso 2.
                </p>
              </>
            ) : (
              <p className="text-slate-600">Para instalar la antena necesitas un celular Android. Abre este mismo enlace en uno, o escanea la etiqueta de la antena.</p>
            )}
          </>
        )}
        {info?.signed && <MyCopy code={clean} cedula={cedula} />}
      </div>
    </div>
  );
}
