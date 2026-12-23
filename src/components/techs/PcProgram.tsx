import { useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { antennaSetupApi } from "@/lib/api-client";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { toast } from "sonner";
import { CheckCircle2, Copy, FileCog, Laptop, Loader2, Trash2, Upload } from "lucide-react";

const NONE = "__none__";
type Brand = "mikrotik" | "ubiquiti";
const BRANDS: { id: Brand; label: string; config: string; firmware: string }[] = [
  { id: "mikrotik", label: "MikroTik", config: ".rsc,.txt", firmware: ".npk" },
  { id: "ubiquiti", label: "Ubiquiti", config: ".cfg,.txt", firmware: ".bin" },
];
const STATUS: Record<string, { label: string; cls: string }> = {
  seen: { label: "Revisada", cls: "bg-blue-600" },
  blocked: { label: "No compatible", cls: "bg-red-600" },
  done: { label: "Configurada", cls: "bg-emerald-600" },
  error: { label: "Con error", cls: "bg-amber-600" },
};
const when = (d: string) => new Date(d).toLocaleString("es-CO", { dateStyle: "short", timeStyle: "short" });
const size = (n: number) => (n > 1048576 ? `${(n / 1048576).toFixed(1)} MB` : `${Math.max(1, Math.round(n / 1024))} KB`);
const oops = (e: any) => toast.error(e?.message || "No se pudo completar");

/** Botón que abre el selector de archivos y sube el elegido. */
function UploadButton({ kind, brand, accept, label }: { kind: "config" | "firmware"; brand: Brand; accept: string; label: string }) {
  const qc = useQueryClient();
  const ref = useRef<HTMLInputElement>(null);
  const up = useMutation({
    mutationFn: (f: File) => antennaSetupApi.upload(kind, brand, f),
    onSuccess: () => { toast.success("Archivo guardado"); qc.invalidateQueries({ queryKey: ["antenna-setup"] }); },
    onError: oops,
  });
  return (
    <>
      <input ref={ref} type="file" accept={accept} className="hidden" aria-label={label}
        onChange={(e) => { const f = e.target.files?.[0]; e.target.value = ""; if (f) up.mutate(f); }} />
      <Button size="sm" variant="outline" disabled={up.isPending} onClick={() => ref.current?.click()}>
        {up.isPending ? <Loader2 className="mr-1.5 h-4 w-4 animate-spin" /> : <Upload className="mr-1.5 h-4 w-4" />} {label}
      </Button>
    </>
  );
}

function FileRow({ f }: { f: any }) {
  const qc = useQueryClient();
  const done = () => qc.invalidateQueries({ queryKey: ["antenna-setup"] });
  const approve = useMutation({ mutationFn: () => antennaSetupApi.approve(f.id), onSuccess: () => { toast.success("Esta es la versión aprobada"); done(); }, onError: oops });
  const del = useMutation({ mutationFn: () => antennaSetupApi.remove(f.id), onSuccess: () => { toast.success("Archivo borrado"); done(); }, onError: oops });
  return (
    <li className="flex flex-wrap items-center gap-2 py-2 text-sm">
      <span className="min-w-0 break-all font-medium">{f.name}</span>
      {f.kind === "firmware" && <Badge variant="outline">{f.arch} · {f.version}</Badge>}
      {f.kind === "firmware" && f.approved && <Badge className="bg-emerald-600"><CheckCircle2 className="mr-1 h-3 w-3" /> Aprobada</Badge>}
      <span className="text-xs text-muted-foreground">{size(f.size)} · {when(f.created_at)}</span>
      <span className="ml-auto flex gap-1">
        {f.kind === "firmware" && !f.approved && <Button size="sm" variant="ghost" disabled={approve.isPending} onClick={() => approve.mutate()}>Aprobar</Button>}
        <Button size="icon" variant="ghost" title="Borrar" disabled={del.isPending}
          onClick={() => { if (window.confirm(`¿Borrar ${f.name}? No se puede deshacer.`)) del.mutate(); }}><Trash2 className="h-4 w-4" /></Button>
      </span>
    </li>
  );
}

function TechRow({ t, files }: { t: any; files: any[] }) {
  const qc = useQueryClient();
  const save = useMutation({
    mutationFn: (v: { mikrotik: string | null; ubiquiti: string | null }) => antennaSetupApi.assign(t.id, v),
    onSuccess: () => { toast.success(`Listo para ${t.name}`); qc.invalidateQueries({ queryKey: ["antenna-setup"] }); },
    onError: oops,
  });
  const cur = { mikrotik: t.pc_mk_config as string | null, ubiquiti: t.pc_ubnt_config as string | null };
  return (
    <div className="grid items-center gap-2 border-b py-3 last:border-0 sm:grid-cols-[1fr_1fr_1fr]">
      <div>
        <div className="text-sm font-medium">{t.name} {!t.active && <Badge variant="secondary">inactivo</Badge>}</div>
        <div className="text-xs text-muted-foreground">
          {!cur.mikrotik && !cur.ubiquiti ? "Sin acceso al programa" : t.pc_last_at ? `Sincronizó ${when(t.pc_last_at)}` : "Todavía no ha entrado"}
        </div>
      </div>
      {BRANDS.map((b) => (
        <Select key={b.id} value={cur[b.id] || NONE} disabled={save.isPending} onValueChange={(v) => save.mutate({ ...cur, [b.id]: v === NONE ? null : v })}>
          <SelectTrigger aria-label={`Configuración ${b.label} de ${t.name}`}><SelectValue /></SelectTrigger>
          <SelectContent>
            <SelectItem value={NONE}>{b.label}: ninguna</SelectItem>
            {files.filter((f) => f.kind === "config" && f.brand === b.id).map((f) => <SelectItem key={f.id} value={f.id}>{f.name}</SelectItem>)}
          </SelectContent>
        </Select>
      ))}
    </div>
  );
}

/** Programa de Windows para antenas: archivos estándar, a quién se le asignan y qué antenas ha visto. */
export function PcProgramCard() {
  const [all, setAll] = useState(false);
  const { data, isLoading } = useQuery({ queryKey: ["antenna-setup"], queryFn: () => antennaSetupApi.get(), refetchInterval: 60_000 });
  const files: any[] = data?.files || [], techs: any[] = data?.techs || [], setups: any[] = data?.setups || [];
  const url = `${window.location.origin}${data?.app?.url || ""}`;
  const shown = all ? setups : setups.slice(0, 8);
  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2 text-lg"><Laptop className="h-5 w-5 text-primary" /> Programa de Windows para antenas</CardTitle>
        <CardDescription>
          El técnico entra con su mismo usuario, conecta la antena por cable y toca Configurar. El programa carga la configuración que le asignas aquí y comprueba que quede bien. Si la antena necesita otro firmware, primero le pone el que apruebes aquí: pasa las MikroTik de la versión 7 a la 6 y actualiza las Ubiquiti.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-6">
        {data?.app && (
          <div className="flex flex-wrap items-center gap-2">
            <code className="break-all rounded bg-muted px-2 py-1 text-xs">{url}</code>
            <Button size="sm" variant="outline" onClick={() => { navigator.clipboard.writeText(url); toast.success("Enlace copiado"); }}><Copy className="mr-1.5 h-4 w-4" /> Copiar</Button>
            <span className="text-xs text-muted-foreground">Versión {data.app.version}</span>
          </div>
        )}

        <div className="grid gap-6 md:grid-cols-2">
          {BRANDS.map((b) => {
            const mine = files.filter((f) => f.brand === b.id);
            return (
              <section key={b.id} className="rounded-lg border p-4">
                <h3 className="mb-3 flex items-center gap-2 font-semibold"><FileCog className="h-4 w-4 text-primary" /> {b.label}</h3>
                <div className="flex flex-wrap gap-2">
                  <UploadButton kind="config" brand={b.id} accept={b.config} label="Subir configuración" />
                  <UploadButton kind="firmware" brand={b.id} accept={b.firmware} label="Subir firmware" />
                </div>
                <ul className="mt-2 divide-y">
                  {[...mine.filter((f) => f.kind === "config"), ...mine.filter((f) => f.kind === "firmware")].map((f) => <FileRow key={f.id} f={f} />)}
                  {!isLoading && !mine.length && <li className="py-3 text-sm text-muted-foreground">Todavía no hay archivos.</li>}
                </ul>
              </section>
            );
          })}
        </div>
        <p className="text-xs text-muted-foreground">Las configuraciones llevan claves: se guardan cifradas, no se pueden volver a ver y el técnico tampoco las ve. Sube el firmware con el nombre original del fabricante.</p>

        <section>
          <h3 className="font-semibold">Qué usa cada técnico</h3>
          {techs.map((t) => <TechRow key={t.id} t={t} files={files} />)}
          {!isLoading && !techs.length && <p className="py-3 text-sm text-muted-foreground">Crea primero un técnico.</p>}
        </section>

        <section>
          <h3 className="mb-1 font-semibold">Antenas conectadas al programa</h3>
          <ul className="divide-y">
            {shown.map((a) => (
              <li key={a.id} className="flex flex-wrap items-center gap-x-2 gap-y-1 py-2 text-sm">
                <Badge className={STATUS[a.status]?.cls}>{STATUS[a.status]?.label || a.status}</Badge>
                <span className="font-medium">{a.model || (a.brand === "mikrotik" ? "MikroTik" : "Ubiquiti")}</span>
                <span className="font-mono text-xs">{a.mac}</span>
                {a.mac_kind === "wifi" && <Badge variant="outline">MAC del WiFi</Badge>}
                {a.mac_kind === "cable" && <Badge variant="outline" className="border-amber-600 text-amber-700" title="No se pudo entrar a la antena. No uses esta MAC para un kit.">MAC del cable</Badge>}
                {a.version && <span className="text-xs text-muted-foreground">versión {a.version}{a.factory_version ? ` (de fábrica ${a.factory_version})` : ""}</span>}
                <span className="text-xs text-muted-foreground">· {a.tech_name} · {when(a.created_at)}</span>
                {a.detail && <span className="w-full break-words text-xs text-muted-foreground">{a.detail}</span>}
              </li>
            ))}
            {!isLoading && !setups.length && <li className="py-3 text-sm text-muted-foreground">Aquí aparecerán la MAC, el modelo y la versión de cada antena.</li>}
          </ul>
          {setups.length > 8 && <Button size="sm" variant="ghost" onClick={() => setAll(!all)}>{all ? "Ver menos" : `Ver las ${setups.length}`}</Button>}
        </section>
      </CardContent>
    </Card>
  );
}
