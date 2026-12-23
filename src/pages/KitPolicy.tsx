import { useEffect, useState } from "react";
import { useParams } from "react-router-dom";
import { kitApi } from "@/components/kits/SignAgreement";

/** Política de datos del ISP dueño del kit (enlace del acuerdo). */
export default function KitPolicy() {
  const { code = "" } = useParams();
  const clean = code.toUpperCase().replace(/[^A-Z0-9]/g, "");
  const [d, setD] = useState<any>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => { kitApi(clean, "/policy").then(setD).catch((e) => setError(e.message)); }, [clean]);
  return (
    <div className="min-h-screen bg-white p-6 text-slate-700">
      <div className="mx-auto max-w-xl space-y-5">
        <h1 className="text-2xl font-bold text-slate-800">Política de datos personales</h1>
        {error && <p className="text-red-600">{error}</p>}
        {d && <p>{d.isp}</p>}
        {(d?.sections || []).map((s: any) => (
          <section key={s.title}><h2 className="font-semibold text-slate-800">{s.title}</h2><p className="leading-relaxed">{s.body}</p></section>
        ))}
      </div>
    </div>
  );
}
