import { useEffect, useRef, useState } from "react";
import { getApiBaseUrl } from "@/lib/api-client";

/** Petición pública del kit (sin sesión). El error trae `body` para distinguir los casos. */
export async function kitApi(code: string, path: string, body?: any): Promise<any> {
  let r: Response;
  try {
    r = await fetch(`${getApiBaseUrl()}/public/kit/${code}${path}`, body === undefined ? undefined
      : { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  } catch {
    throw new Error("No hay internet. Conéctate y vuelve a intentar.");
  }
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw Object.assign(new Error(j.error || "Algo no salió bien. Intenta otra vez."), { status: r.status, body: j });
  return j.data;
}

export function savePdf(b64: string, name: string) {
  const bytes = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
  const url = URL.createObjectURL(new Blob([bytes], { type: "application/pdf" }));
  const a = document.createElement("a");
  a.href = url;
  a.download = name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
}

/** Recuadro para firmar con el dedo, el lápiz o el mouse. */
function SignPad({ onChange }: { onChange: (png: string | null) => void }) {
  const ref = useRef<HTMLCanvasElement>(null);
  const last = useRef<{ x: number; y: number } | null>(null);
  const ink = useRef(0);
  const [empty, setEmpty] = useState(true);

  const at = (e: React.PointerEvent) => {
    const c = ref.current!;
    const r = c.getBoundingClientRect();
    return { x: ((e.clientX - r.left) * c.width) / r.width, y: ((e.clientY - r.top) * c.height) / r.height };
  };
  const down = (e: React.PointerEvent) => {
    e.preventDefault();
    try { ref.current!.setPointerCapture(e.pointerId); } catch { /* navegador sin captura */ }
    last.current = at(e);
  };
  const move = (e: React.PointerEvent) => {
    if (!last.current) return;
    const g = ref.current!.getContext("2d")!;
    const p = at(e);
    g.strokeStyle = "#0b1f3a"; g.lineWidth = 5; g.lineCap = "round"; g.lineJoin = "round";
    g.beginPath(); g.moveTo(last.current.x, last.current.y); g.lineTo(p.x, p.y); g.stroke();
    ink.current += Math.hypot(p.x - last.current.x, p.y - last.current.y);
    last.current = p;
  };
  const up = () => {
    if (!last.current) return;
    last.current = null;
    // Un toque suelto no es una firma
    if (ink.current > 250) { setEmpty(false); onChange(ref.current!.toDataURL("image/png")); }
  };
  const clear = () => {
    const c = ref.current!;
    c.getContext("2d")!.clearRect(0, 0, c.width, c.height);
    ink.current = 0;
    setEmpty(true);
    onChange(null);
  };
  return (
    <div>
      <div className="relative">
        <canvas ref={ref} width={900} height={360} aria-label="Recuadro para firmar" className="w-full rounded-xl border-2 border-dashed border-slate-400 bg-white"
          style={{ touchAction: "none", aspectRatio: "900 / 360" }}
          onPointerDown={down} onPointerMove={move} onPointerUp={up} onPointerCancel={up} />
        {empty && <span className="pointer-events-none absolute inset-0 flex items-center justify-center text-slate-400">Firma aquí con el dedo</span>}
      </div>
      <button type="button" onClick={clear} className="mt-1 py-2 text-sm text-sky-700 underline">Borrar y firmar de nuevo</button>
    </div>
  );
}

export function SignAgreement({ code, onSigned }: { code: string; onSigned: (cedula: string) => void }) {
  const [doc, setDoc] = useState<any>(null);
  const [error, setError] = useState<string | null>(null);
  const [name, setName] = useState("");
  const [cedula, setCedula] = useState("");
  const [accept, setAccept] = useState(false);
  const [png, setPng] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const load = () => kitApi(code, "/agreement").then((d) => (d.signed ? onSigned("") : setDoc(d))).catch((e) => setError(e.message));
  // eslint-disable-next-line react-hooks/exhaustive-deps
  useEffect(() => { load(); }, [code]);

  const send = async () => {
    setBusy(true);
    setError(null);
    try {
      await kitApi(code, "/sign", { name, cedula, accept, signature: png, lines: doc.lines });
      onSigned(cedula);
    } catch (e: any) {
      if (e.status === 409 && !e.body?.reload) return onSigned("");
      setError(e.message);
      if (e.body?.reload) { setAccept(false); load(); }
    } finally {
      setBusy(false);
    }
  };

  if (!doc) return <p className={error ? "text-red-600" : "text-slate-500"}>{error || "Cargando el acuerdo…"}</p>;
  const ready = name.trim().includes(" ") && cedula.length >= 5 && accept && png;
  const field = "w-full rounded-xl border border-slate-300 bg-white px-3 py-3 text-base text-slate-800";
  return (
    <div className="space-y-4 text-left">
      <p className="text-center text-slate-600">
        {doc.client ? `Hola, ${doc.client}. ` : ""}Antes de recibir tu antena, lee este acuerdo y fírmalo. Toma un minuto.
      </p>
      <ol className="list-decimal space-y-2 rounded-xl border border-slate-200 bg-white p-4 pl-9 text-[15px] leading-relaxed text-slate-700">
        {doc.lines.map((l: string, i: number) => <li key={i}>{l}</li>)}
      </ol>
      <a href={`/kit/${code}/politica`} target="_blank" rel="noreferrer" className="block text-sm text-sky-700 underline">Leer la política de datos</a>
      <label className="block space-y-1 text-sm font-medium text-slate-700">Nombre y apellido del titular
        <input className={field} value={name} onChange={(e) => setName(e.target.value)} autoComplete="name" maxLength={120} />
      </label>
      <label className="block space-y-1 text-sm font-medium text-slate-700">Cédula
        <input className={field} value={cedula} onChange={(e) => setCedula(e.target.value.replace(/[^0-9A-Za-z]/g, ""))} inputMode="numeric" autoComplete="off" maxLength={20} />
      </label>
      <SignPad onChange={setPng} />
      <label className="flex items-start gap-3 text-[15px] text-slate-700">
        <input type="checkbox" className="mt-1 h-5 w-5 shrink-0" checked={accept} onChange={(e) => setAccept(e.target.checked)} />
        Leí y acepto el acuerdo y la política de datos.
      </label>
      {error && <p role="alert" className="text-red-600">{error}</p>}
      <button type="button" disabled={!ready || busy} onClick={send}
        className="w-full rounded-xl bg-sky-700 py-4 text-lg font-semibold text-white disabled:opacity-40">
        {busy ? "Guardando…" : "Firmar"}
      </button>
    </div>
  );
}
