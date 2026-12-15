import { useEffect, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { assistApi } from "@/lib/api-client";
import { Sidebar } from "@/components/dashboard/Sidebar";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { toast } from "sonner";
import { Copy, ExternalLink, Headset, Loader2, Plus, Smartphone, Square, Wifi } from "lucide-react";

const APK_PATH = "/descargas/cambio-clave-wifi.apk";

const fmt = (iso?: string | null) =>
  iso ? new Date(iso).toLocaleString("es-CO", { dateStyle: "short", timeStyle: "short" }) : "—";

function useNow(ms = 1000) {
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), ms);
    return () => clearInterval(t);
  }, [ms]);
  return now;
}

function left(iso: string | null | undefined, now: number) {
  if (!iso) return "";
  const s = Math.max(0, Math.round((new Date(iso).getTime() - now) / 1000));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
}

/** Abre el router del cliente en el puerto 8083 con un pase de un solo uso. */
async function openRouter(id: string) {
  // La ventana se abre antes del await para que el navegador no la bloquee
  const win = window.open("about:blank", "_blank");
  try {
    const r = await assistApi.open(id);
    const url = `${window.location.protocol}//${window.location.hostname}:${r.port}${r.path}`;
    if (win) win.location.href = url;
    else window.location.href = url;
  } catch (e: any) {
    win?.close();
    toast.error(e?.message || "No se pudo abrir el router");
  }
}

function ActiveCard({ s, onEnd }: { s: any; onEnd: () => void }) {
  const now = useNow();
  const qc = useQueryClient();
  const { data } = useQuery({
    queryKey: ["assist", s.id],
    queryFn: () => assistApi.get(s.id),
    refetchInterval: 2000,
    initialData: s,
  });
  const st = data || s;
  const end = useMutation({
    mutationFn: () => assistApi.end(s.id),
    onSuccess: () => { qc.invalidateQueries({ queryKey: ["assist-list"] }); onEnd(); },
  });

  return (
    <Card className="border-primary/40">
      <CardHeader className="pb-3">
        <CardTitle className="flex items-center gap-2 text-lg"><Headset className="h-5 w-5 text-primary" /> Asistencia en curso</CardTitle>
      </CardHeader>
      <CardContent className="space-y-4">
        {st.status === "waiting" && (
          <div className="space-y-3">
            <p className="text-sm text-muted-foreground">
              Dile este código al cliente. Él abre la app <b>Cambio contraseña WiFi</b> conectado al WiFi de su casa y lo escribe.
            </p>
            <div className="select-all rounded-lg bg-muted py-4 text-center font-mono text-5xl font-bold tracking-[0.3em]">
              {String(st.code || "").replace(/(\d{3})(\d{3})/, "$1 $2")}
            </div>
            <p className="flex items-center gap-2 text-sm text-muted-foreground">
              <Loader2 className="h-4 w-4 animate-spin" /> Esperando al cliente… el código vence en {left(st.code_expires_at, now)}
            </p>
          </div>
        )}

        {st.status === "connected" && (
          <div className="space-y-3">
            <div className="flex flex-wrap items-center gap-2 text-sm">
              <Badge className={st.app_online ? "bg-green-600" : "bg-amber-500"}>
                {st.app_online ? "Cliente conectado" : "La app del cliente no responde"}
              </Badge>
              <span className="flex items-center gap-1"><Wifi className="h-4 w-4" /> Router {st.gateway}</span>
              {st.device && <span className="flex items-center gap-1 text-muted-foreground"><Smartphone className="h-4 w-4" /> {st.device}</span>}
              <span className="text-muted-foreground">· termina en {left(st.ends_at, now)}</span>
            </div>
            <Button size="lg" onClick={() => openRouter(s.id)} disabled={!st.app_online}>
              <ExternalLink className="mr-2 h-4 w-4" /> Abrir router
            </Button>
            <p className="text-xs text-muted-foreground">
              Se abre en una pestaña nueva. Al terminar, deja activada la <b>administración remota</b> del router
              (solo desde la IP de la antena) para no necesitar la app la próxima vez.
            </p>
          </div>
        )}

        {st.status === "ended" && (
          <p className="text-sm">La asistencia terminó{st.end_reason ? `: ${st.end_reason}` : ""}.</p>
        )}

        {st.status !== "ended" ? (
          <Button variant="outline" onClick={() => end.mutate()} disabled={end.isPending}>
            <Square className="mr-2 h-4 w-4" /> Terminar asistencia
          </Button>
        ) : (
          <Button variant="outline" onClick={onEnd}>Cerrar</Button>
        )}
      </CardContent>
    </Card>
  );
}

const STATUS: Record<string, string> = { waiting: "Esperando", connected: "Conectada", ended: "Terminada" };

export default function Assist() {
  const qc = useQueryClient();
  const [active, setActive] = useState<any | null>(null);
  const { data: list = [] } = useQuery({
    queryKey: ["assist-list"],
    queryFn: () => assistApi.list(),
    refetchInterval: 10_000,
  });

  // Si recarga la página con una asistencia viva, la retoma
  useEffect(() => {
    if (!active) {
      const live = list.find((r: any) => r.live && r.status !== "ended");
      if (live) setActive(live);
    }
  }, [list, active]);

  const create = useMutation({
    mutationFn: () => assistApi.create(),
    onSuccess: (s) => { setActive(s); qc.invalidateQueries({ queryKey: ["assist-list"] }); },
    onError: (e: any) => toast.error(e?.message || "No se pudo crear la asistencia"),
  });

  return (
    <div className="min-h-screen bg-background">
      <Sidebar />
      <div className="space-y-6 p-4 md:ml-64 md:p-8">
        <header className="flex flex-wrap items-end justify-between gap-3">
          <div className="space-y-1">
            <h1 className="flex items-center gap-2 text-2xl font-bold"><Headset className="h-6 w-6 text-primary" /> Asistencia WiFi</h1>
            <p className="text-sm text-muted-foreground">
              Entra al router del cliente a través de su celular, con su permiso, para cambiar la clave del WiFi.
              Dura máximo 30 minutos y solo llega a la IP del router.
            </p>
          </div>
          {!active && (
            <Button onClick={() => create.mutate()} disabled={create.isPending}>
              {create.isPending ? <Loader2 className="mr-2 h-4 w-4 animate-spin" /> : <Plus className="mr-2 h-4 w-4" />}
              Nueva asistencia
            </Button>
          )}
        </header>

        {active && <ActiveCard s={active} onEnd={() => setActive(null)} />}

        <Card>
          <CardContent className="flex flex-wrap items-center justify-between gap-3 p-4 text-sm">
            <span>
              <b>App para el cliente (Android):</b>{" "}
              <span className="select-all font-mono">{`${window.location.origin}${APK_PATH}`}</span>
            </span>
            <Button
              variant="outline"
              size="sm"
              onClick={() => {
                navigator.clipboard?.writeText(`${window.location.origin}${APK_PATH}`);
                toast.success("Enlace copiado: envíaselo al cliente por WhatsApp");
              }}
            >
              <Copy className="mr-2 h-4 w-4" /> Copiar enlace
            </Button>
          </CardContent>
        </Card>

        <Card>
          <CardHeader className="pb-2">
            <CardTitle className="text-base">Últimos 7 días</CardTitle>
            <CardDescription>Registro de asistencias: quién la creó, cuándo y cómo terminó.</CardDescription>
          </CardHeader>
          <CardContent className="p-0">
            {list.length === 0 ? (
              <p className="p-4 text-sm text-muted-foreground">Todavía no hay asistencias.</p>
            ) : (
              <div className="divide-y">
                {list.map((r: any) => (
                  <div key={r.id} className="flex flex-wrap items-center justify-between gap-2 p-3 text-sm">
                    <div className="flex flex-wrap items-center gap-2">
                      <Badge variant={r.status === "connected" ? "default" : "secondary"}>{STATUS[r.status] || r.status}</Badge>
                      <span>{fmt(r.created_at)}</span>
                      <span className="text-muted-foreground">{r.created_by_email || ""}</span>
                      {r.gateway && <span className="text-muted-foreground">· router {r.gateway}</span>}
                      {r.opened_count > 0 && <span className="text-muted-foreground">· abierto {r.opened_count}×</span>}
                    </div>
                    <span className="text-xs text-muted-foreground">{r.end_reason || ""}</span>
                  </div>
                ))}
              </div>
            )}
          </CardContent>
        </Card>
      </div>
    </div>
  );
}
