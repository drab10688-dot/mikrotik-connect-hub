import { useEffect, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { routerConfigApi } from "@/lib/api-client";
import { useAuth } from "@/hooks/useAuth";
import { useMyPermissions } from "@/hooks/usePermissions";
import { Sidebar } from "@/components/dashboard/Sidebar";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { toast } from "sonner";
import { AlertTriangle, CheckCircle2, Database, Download, FileClock, GitCompare, History, Loader2, Save, Settings2 } from "lucide-react";

const fmt = (iso?: string | null) =>
  iso ? new Date(iso).toLocaleString("es-CO", { dateStyle: "short", timeStyle: "short" }) : "—";

function ago(iso?: string | null) {
  if (!iso) return "";
  const min = Math.max(0, Math.round((Date.now() - new Date(iso).getTime()) / 60000));
  return min < 60 ? `hace ${min} min` : min < 1440 ? `hace ${Math.floor(min / 60)} h` : `hace ${Math.floor(min / 1440)} d`;
}

const REASON: Record<string, string> = { daily: "Diario", change: "Tras cambio", manual: "Manual" };
const METHOD: Record<string, string> = { ssh: "SSH", "api-file-read": "API", "api-file-print": "API" };

function DiffDialog({ routerId, backup, onClose }: { routerId: string; backup: any | null; onClose: () => void }) {
  const { data, isLoading } = useQuery({
    queryKey: ["rc-diff", routerId, backup?.id],
    queryFn: () => routerConfigApi.diff(routerId, backup.id),
    enabled: !!backup,
  });
  return (
    <Dialog open={!!backup} onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="max-w-4xl max-h-[85vh] overflow-y-auto">
        <DialogHeader>
          <DialogTitle>Diferencias del respaldo del {fmt(backup?.created_at)}</DialogTitle>
          <DialogDescription>
            {data?.previous_at ? `Comparado con el respaldo del ${fmt(data.previous_at)}. ` : ""}
            Las claves se muestran ocultas (••••).
          </DialogDescription>
        </DialogHeader>
        {isLoading && <p className="text-sm text-muted-foreground">Cargando…</p>}
        {data?.first && <p className="text-sm text-muted-foreground">Es el primer respaldo de este router: no hay con qué comparar.</p>}
        {data && !data.first && !data.sections?.length && <p className="text-sm text-muted-foreground">Sin diferencias.</p>}
        <div className="space-y-3">
          {data?.sections?.map((s: any) => (
            <div key={s.section} className="rounded-md border">
              <div className="border-b bg-muted/50 px-3 py-1.5 font-mono text-xs font-semibold">{s.section}</div>
              <div className="space-y-0.5 p-2 font-mono text-[11px] leading-relaxed">
                {s.removed.map((l: string, i: number) => (
                  <div key={`r${i}`} className="whitespace-pre-wrap break-all rounded bg-destructive/10 px-1 text-destructive">− {l}</div>
                ))}
                {s.added.map((l: string, i: number) => (
                  <div key={`a${i}`} className="whitespace-pre-wrap break-all rounded bg-emerald-500/10 px-1 text-emerald-700 dark:text-emerald-400">+ {l}</div>
                ))}
              </div>
            </div>
          ))}
        </div>
      </DialogContent>
    </Dialog>
  );
}

function RouterDetail({ r, canEdit, isAdmin }: { r: any; canEdit: boolean; isAdmin: boolean }) {
  const qc = useQueryClient();
  const [showIgnored, setShowIgnored] = useState(false);
  const [diffOf, setDiffOf] = useState<any | null>(null);
  const { data: changes = [], isLoading: lc } = useQuery({
    queryKey: ["rc-changes", r.id, showIgnored],
    queryFn: () => routerConfigApi.changes(r.id, 60, showIgnored),
    refetchInterval: 60_000,
  });
  const { data: backups = [], isLoading: lb } = useQuery({
    queryKey: ["rc-backups", r.id],
    queryFn: () => routerConfigApi.backups(r.id),
  });
  const now = useMutation({
    mutationFn: () => routerConfigApi.backupNow(r.id),
    onSuccess: (d: any) => {
      toast.success(d?.unchanged ? "Respaldo al día: la configuración no cambió" : `Respaldo guardado (+${d?.added ?? 0} / −${d?.removed ?? 0} líneas)`);
      qc.invalidateQueries({ queryKey: ["rc-backups", r.id] });
      qc.invalidateQueries({ queryKey: ["rc-overview"] });
    },
    onError: (e: any) => toast.error(e?.message || "No se pudo respaldar"),
  });
  const download = useMutation({
    mutationFn: (b: any) => routerConfigApi.download(r.id, b.id),
    onError: (e: any) => toast.error(e?.message || "No se pudo descargar"),
  });

  return (
    <Card>
      <CardHeader className="pb-2">
        <div className="flex flex-wrap items-start justify-between gap-2">
          <div>
            <CardTitle className="text-base">{r.name}</CardTitle>
            <CardDescription className="font-mono text-xs">
              {r.host}{r.ros_version ? ` · RouterOS ${r.ros_version}` : ""}{r.tenant_name ? ` · ${r.tenant_name}` : ""}
            </CardDescription>
          </div>
          {canEdit && (
            <Button size="sm" onClick={() => now.mutate()} disabled={now.isPending}>
              {now.isPending ? <Loader2 className="mr-2 h-4 w-4 animate-spin" /> : <Save className="mr-2 h-4 w-4" />} Respaldar ahora
            </Button>
          )}
        </div>
        {r.last_error && (
          <p className="mt-2 flex gap-2 rounded-md border border-amber-500/30 bg-amber-500/10 p-2 text-xs text-amber-700 dark:text-amber-400">
            <AlertTriangle className="h-4 w-4 shrink-0" /> {r.last_error}
          </p>
        )}
      </CardHeader>
      <CardContent>
        <Tabs defaultValue="changes">
          <TabsList>
            <TabsTrigger value="changes"><History className="mr-1.5 h-4 w-4" /> Cambios</TabsTrigger>
            <TabsTrigger value="backups"><FileClock className="mr-1.5 h-4 w-4" /> Respaldos ({backups.length})</TabsTrigger>
          </TabsList>

          <TabsContent value="changes" className="space-y-2">
            <div className="flex items-center gap-2 text-xs text-muted-foreground">
              <Switch checked={showIgnored} onCheckedChange={setShowIgnored} />
              Mostrar también los ignorados (hechos por Omnisync o usuarios ignorados)
            </div>
            {lc && <p className="text-sm text-muted-foreground">Cargando…</p>}
            {!lc && !changes.length && (
              <p className="text-sm text-muted-foreground">
                Sin cambios registrados en los últimos 60 días. Omnisync revisa el historial del router cada 5 minutos.
              </p>
            )}
            <div className="divide-y rounded-md border">
              {changes.map((c: any) => (
                <div key={c.id} className="space-y-1 p-2 text-sm">
                  <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                    <span className="font-mono text-xs text-muted-foreground">{c.at || fmt(c.seen_at)}</span>
                    <span className="font-medium">{c.action}</span>
                    {c.by && <Badge variant="outline" className="text-[11px]">{c.by}{c.via ? ` · ${c.via}` : ""}</Badge>}
                    {c.ignored && <Badge variant="secondary" className="text-[11px]">ignorado: {c.ignored}</Badge>}
                    {c.baseline && <Badge variant="secondary" className="text-[11px]">ya estaba al empezar</Badge>}
                  </div>
                  {c.redo && <pre className="whitespace-pre-wrap break-all rounded bg-muted px-2 py-1 font-mono text-[11px]">{c.redo}</pre>}
                </div>
              ))}
            </div>
          </TabsContent>

          <TabsContent value="backups">
            {lb && <p className="text-sm text-muted-foreground">Cargando…</p>}
            {!lb && !backups.length && (
              <p className="text-sm text-muted-foreground">Todavía no hay respaldos de este router.</p>
            )}
            <div className="divide-y rounded-md border">
              {backups.map((b: any, i: number) => (
                <div key={b.id} className="flex flex-wrap items-center justify-between gap-2 p-2 text-sm">
                  <div className="space-y-0.5">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="font-medium">{fmt(b.created_at)}</span>
                      <Badge variant="outline" className="text-[11px]">{REASON[b.reason] || b.reason}</Badge>
                      <span className="text-xs text-muted-foreground">
                        {Math.round((b.size || 0) / 1024)} KB · {b.line_count} líneas · {METHOD[b.method] || b.method}
                      </span>
                    </div>
                    {i < backups.length - 1 && (
                      <div className="text-xs text-muted-foreground">
                        <span className="text-emerald-600 dark:text-emerald-400">+{b.added}</span>{" "}
                        <span className="text-destructive">−{b.removed}</span>
                        {b.sections?.length ? ` en ${b.sections.slice(0, 4).join(", ")}${b.sections.length > 4 ? "…" : ""}` : ""}
                      </div>
                    )}
                  </div>
                  <div className="flex gap-2">
                    {i < backups.length - 1 && (
                      <Button size="sm" variant="outline" onClick={() => setDiffOf(b)}>
                        <GitCompare className="mr-1.5 h-4 w-4" /> Ver cambios
                      </Button>
                    )}
                    {isAdmin && (
                      <Button size="sm" variant="outline" onClick={() => download.mutate(b)} disabled={download.isPending}
                        title="Archivo .rsc completo, con claves: guárdalo en un lugar seguro">
                        <Download className="mr-1.5 h-4 w-4" /> .rsc
                      </Button>
                    )}
                  </div>
                </div>
              ))}
            </div>
          </TabsContent>
        </Tabs>
      </CardContent>
      <DiffDialog routerId={r.id} backup={diffOf} onClose={() => setDiffOf(null)} />
    </Card>
  );
}

function UmDiffDialog({ routerId, backup, onClose }: { routerId: string; backup: any | null; onClose: () => void }) {
  const { data, isLoading } = useQuery({
    queryKey: ["um-diff", routerId, backup?.id],
    queryFn: () => routerConfigApi.umDiff(routerId, backup.id),
    enabled: !!backup,
  });
  const empty = data && !data.first && !data.added?.length && !data.removed?.length && !data.changed?.length;
  return (
    <Dialog open={!!backup} onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="max-w-4xl max-h-[85vh] overflow-y-auto">
        <DialogHeader>
          <DialogTitle>Cambios en el User Manager · {fmt(backup?.created_at)}</DialogTitle>
          <DialogDescription>
            {data?.previous_at ? `Comparado con el respaldo del ${fmt(data.previous_at)}. ` : ""}
            Sin claves: solo customers, perfiles, limitaciones y usuarios con su perfil e IP.
          </DialogDescription>
        </DialogHeader>
        {isLoading && <p className="text-sm text-muted-foreground">Cargando…</p>}
        {data?.first && <p className="text-sm text-muted-foreground">Es el primer respaldo: no hay con qué comparar.</p>}
        {empty && <p className="text-sm text-muted-foreground">Sin cambios.</p>}
        {data && !data.first && (
          <div className="space-y-1 font-mono text-[11px] leading-relaxed">
            {data.removed?.map((l: string, i: number) => (
              <div key={`r${i}`} className="whitespace-pre-wrap break-all rounded bg-destructive/10 px-1 text-destructive">− {l}</div>
            ))}
            {data.added?.map((l: string, i: number) => (
              <div key={`a${i}`} className="whitespace-pre-wrap break-all rounded bg-emerald-500/10 px-1 text-emerald-700 dark:text-emerald-400">+ {l}</div>
            ))}
            {data.changed?.map((c: any, i: number) => (
              <div key={`c${i}`} className="rounded bg-amber-500/10 px-1">
                <div className="whitespace-pre-wrap break-all text-muted-foreground">antes: {c.before}</div>
                <div className="whitespace-pre-wrap break-all text-amber-700 dark:text-amber-400">ahora: {c.after}</div>
              </div>
            ))}
            {data.totals && (data.totals.added + data.totals.removed + data.totals.changed) > 1500 && (
              <p className="text-muted-foreground">Se muestran los primeros 500 de cada tipo.</p>
            )}
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}

function UserManagerCard({ canEdit, isAdmin }: { canEdit: boolean; isAdmin: boolean }) {
  const qc = useQueryClient();
  const [diffOf, setDiffOf] = useState<{ id: string; b: any } | null>(null);
  const { data: rows = [], isLoading } = useQuery({
    queryKey: ["um-overview"],
    queryFn: () => routerConfigApi.umOverview(),
    refetchInterval: 120_000,
  });
  const now = useMutation({
    mutationFn: (id: string) => routerConfigApi.umBackupNow(id),
    onSuccess: (d: any) => {
      toast.success(`Respaldo del User Manager guardado: ${d?.users ?? 0} usuarios (+${d?.added ?? 0} / −${d?.removed ?? 0} / ${d?.changed ?? 0} cambiados)`);
      qc.invalidateQueries({ queryKey: ["um-overview"] });
    },
    onError: (e: any) => toast.error(e?.message || "No se pudo respaldar el User Manager"),
  });
  const dl = useMutation({
    mutationFn: (x: { id: string; bid: string; kind: "umb" | "txt" }) => routerConfigApi.umDownload(x.id, x.bid, x.kind),
    onError: (e: any) => toast.error(e?.message || "No se pudo descargar"),
  });
  if (!isLoading && !rows.length) return null;

  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2 text-lg"><Database className="h-5 w-5 text-primary" /> User Manager</CardTitle>
        <CardDescription>
          El respaldo normal no trae la base del User Manager. Omnisync la guarda aparte cada día (usuarios, claves, IP fijas, perfiles y
          limitaciones) y una lista sin claves para ver qué cambió. Para restaurar: sube el .umb al router y ejecuta{" "}
          <code className="rounded bg-muted px-1">/tool user-manager database load name=ARCHIVO</code>. Si conectaste Dropbox en
          Administración → Respaldos, cada .umb también se sube a la carpeta <code className="rounded bg-muted px-1">user-manager</code>.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        {isLoading && <p className="text-sm text-muted-foreground">Cargando…</p>}
        {rows.map((r: any) => (
          <div key={r.id} className="space-y-2 rounded-md border p-3">
            <div className="flex flex-wrap items-start justify-between gap-2">
              <div>
                <div className="font-medium">{r.name}</div>
                <div className="text-xs text-muted-foreground">
                  {r.last_error ? (
                    <span className="text-amber-600 dark:text-amber-400">Último intento falló</span>
                  ) : r.last_ok_at ? (
                    <>Último respaldo {ago(r.last_ok_at)}</>
                  ) : (
                    "Pendiente del primer respaldo"
                  )}
                  {r.tenant_name ? ` · ${r.tenant_name}` : ""}
                </div>
              </div>
              {canEdit && (
                <Button size="sm" onClick={() => now.mutate(r.id)} disabled={now.isPending}>
                  {now.isPending && now.variables === r.id ? <Loader2 className="mr-2 h-4 w-4 animate-spin" /> : <Save className="mr-2 h-4 w-4" />}
                  Respaldar ahora
                </Button>
              )}
            </div>
            {r.last_error && (
              <p className="flex gap-2 rounded-md border border-amber-500/30 bg-amber-500/10 p-2 text-xs text-amber-700 dark:text-amber-400">
                <AlertTriangle className="h-4 w-4 shrink-0" /> {r.last_error}
              </p>
            )}
            {!!r.backups?.length && (
              <div className="divide-y rounded-md border">
                {r.backups.map((b: any, i: number) => (
                  <div key={b.id} className="flex flex-wrap items-center justify-between gap-2 p-2 text-sm">
                    <div className="space-y-0.5">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="font-medium">{fmt(b.created_at)}</span>
                        <Badge variant="outline" className="text-[11px]">{REASON[b.reason] || b.reason}</Badge>
                        <span className="text-xs text-muted-foreground">
                          {b.users} usuarios · {b.customers} customers · {b.profiles} perfiles · {Math.round((b.umb_size || 0) / 1024)} KB
                        </span>
                        {b.remote_path && <Badge variant="secondary" className="text-[11px]">en Dropbox</Badge>}
                        {b.remote_error && <Badge variant="outline" className="border-amber-500/40 text-[11px] text-amber-600" title={b.remote_error}>no subió a Dropbox</Badge>}
                      </div>
                      {i < r.backups.length - 1 && (
                        <div className="text-xs text-muted-foreground">
                          <span className="text-emerald-600 dark:text-emerald-400">+{b.added}</span>{" "}
                          <span className="text-destructive">−{b.removed}</span>{" "}
                          <span className="text-amber-600 dark:text-amber-400">~{b.changed}</span>
                        </div>
                      )}
                    </div>
                    <div className="flex gap-2">
                      {i < r.backups.length - 1 && (
                        <Button size="sm" variant="outline" onClick={() => setDiffOf({ id: r.id, b })}>
                          <GitCompare className="mr-1.5 h-4 w-4" /> Ver cambios
                        </Button>
                      )}
                      {isAdmin && (
                        <>
                          <Button size="sm" variant="outline" disabled={dl.isPending} title="Base completa, con claves: guárdala en un lugar seguro"
                            onClick={() => dl.mutate({ id: r.id, bid: b.id, kind: "umb" })}>
                            <Download className="mr-1.5 h-4 w-4" /> .umb
                          </Button>
                          <Button size="sm" variant="outline" disabled={dl.isPending} title="Lista sin claves"
                            onClick={() => dl.mutate({ id: r.id, bid: b.id, kind: "txt" })}>
                            <Download className="mr-1.5 h-4 w-4" /> Lista
                          </Button>
                        </>
                      )}
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>
        ))}
      </CardContent>
      <UmDiffDialog routerId={diffOf?.id || ""} backup={diffOf?.b || null} onClose={() => setDiffOf(null)} />
    </Card>
  );
}

function SettingsCard() {
  const qc = useQueryClient();
  const { data: s } = useQuery({ queryKey: ["rc-settings"], queryFn: () => routerConfigApi.settings() });
  const [f, setF] = useState<any>(null);
  useEffect(() => { if (s) setF({ ...s }); }, [s]);
  const save = useMutation({
    mutationFn: () => routerConfigApi.saveSettings(f),
    onSuccess: () => { toast.success("Ajustes guardados"); qc.invalidateQueries({ queryKey: ["rc-settings"] }); },
    onError: (e: any) => toast.error(e?.message || "No se pudo guardar"),
  });
  if (!f) return null;
  const sw = (key: string, label: string, hint?: string) => (
    <div className="flex items-start gap-2">
      <Switch checked={!!f[key]} onCheckedChange={(v) => setF({ ...f, [key]: v })} />
      <div>
        <Label>{label}</Label>
        {hint && <p className="text-xs text-muted-foreground">{hint}</p>}
      </div>
    </div>
  );
  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2 text-lg"><Settings2 className="h-5 w-5 text-primary" /> Ajustes</CardTitle>
        <CardDescription>
          {s?.scope === "global" ? "Ajustes globales (se usan en los ISP que no tienen los suyos)." : "Ajustes de los routers de tu ISP."}{" "}
          Los avisos de cambios llegan al Telegram del Monitor de red y, si el ISP tiene WhatsApp, al WhatsApp del administrador.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        <div className="grid gap-4 md:grid-cols-2">
          {sw("backup_enabled", "Respaldo diario automático", "Solo se guarda una versión nueva si la configuración cambió.")}
          <div className="grid grid-cols-2 gap-3">
            <div className="space-y-1.5">
              <Label>Hora del respaldo</Label>
              <Select value={String(f.backup_hour)} onValueChange={(v) => setF({ ...f, backup_hour: Number(v) })}>
                <SelectTrigger><SelectValue /></SelectTrigger>
                <SelectContent>
                  {Array.from({ length: 24 }, (_, h) => <SelectItem key={h} value={String(h)}>{String(h).padStart(2, "0")}:00</SelectItem>)}
                </SelectContent>
              </Select>
            </div>
            <div className="space-y-1.5">
              <Label>Guardar (días)</Label>
              <Input type="number" min={7} max={730} value={f.keep_days} onChange={(e) => setF({ ...f, keep_days: Number(e.target.value) })} />
            </div>
          </div>
          {sw("alerts_enabled", "Avisar cambios de configuración", "Un mensaje por router con lo que cambió, quién y desde dónde.")}
          {sw("ignore_address_lists", "Ignorar entradas de address-list", "Scripts y bloqueos de morosos las cambian cientos de veces al día.")}
          {sw("ignore_omnisync", "Ignorar cambios hechos por Omnisync", "Los que entran por la API con el usuario que Omnisync usa en ese router.")}
          <div className="space-y-1.5">
            <Label>Ignorar también a estos usuarios</Label>
            <Input placeholder="ej. ucrm, script" value={f.ignore_users} onChange={(e) => setF({ ...f, ignore_users: e.target.value })} />
          </div>
        </div>
        <Button onClick={() => save.mutate()} disabled={save.isPending}>
          {save.isPending && <Loader2 className="mr-2 h-4 w-4 animate-spin" />} Guardar
        </Button>
      </CardContent>
    </Card>
  );
}

export default function RouterConfig() {
  const { isAdmin, isSuperAdmin } = useAuth();
  const { can } = useMyPermissions();
  const admin = isAdmin || isSuperAdmin;
  const canEdit = admin || can("mikrotik", true);
  const [selected, setSelected] = useState<string | null>(null);
  const { data: routers = [], isLoading } = useQuery({
    queryKey: ["rc-overview"],
    queryFn: () => routerConfigApi.overview(),
    refetchInterval: 60_000,
  });
  const current = routers.find((r: any) => r.id === selected) || null;
  const failing = routers.filter((r: any) => r.last_error).length;

  return (
    <div className="min-h-screen bg-background">
      <Sidebar />
      <div className="space-y-6 p-4 md:ml-64 md:p-8">
        <header className="space-y-1">
          <h1 className="flex items-center gap-2 text-2xl font-bold"><FileClock className="h-6 w-6 text-primary" /> Respaldos y cambios</h1>
          <p className="text-sm text-muted-foreground">
            Copia diaria de la configuración de cada MikroTik (y otra 10 min después de cada cambio) y registro de quién cambió qué.
            {failing > 0 && ` ${failing} router${failing === 1 ? "" : "s"} no se ${failing === 1 ? "puede" : "pueden"} respaldar todavía.`}
          </p>
        </header>

        {isLoading && <p className="text-sm text-muted-foreground">Cargando…</p>}

        <Card>
          <CardContent className="p-0">
            <div className="overflow-x-auto">
              <table className="w-full text-sm">
                <thead className="border-b bg-muted/40 text-left text-xs text-muted-foreground">
                  <tr>
                    <th className="px-3 py-2">Router</th>
                    <th className="px-3 py-2">Último respaldo</th>
                    <th className="px-3 py-2">Versiones</th>
                    <th className="px-3 py-2">Cambios 24 h / 7 d</th>
                    <th className="px-3 py-2"></th>
                  </tr>
                </thead>
                <tbody className="divide-y">
                  {routers.map((r: any) => (
                    <tr key={r.id} className={selected === r.id ? "bg-primary/5" : ""}>
                      <td className="px-3 py-2">
                        <div className="font-medium">{r.name}</div>
                        <div className="text-xs text-muted-foreground">{r.tenant_name || r.host}</div>
                      </td>
                      <td className="px-3 py-2">
                        {r.last_error ? (
                          <span className="flex items-center gap-1 text-amber-600 dark:text-amber-400"><AlertTriangle className="h-4 w-4" /> No se pudo</span>
                        ) : r.last_ok_at ? (
                          <span className="flex items-center gap-1"><CheckCircle2 className="h-4 w-4 text-emerald-500" /> {ago(r.last_ok_at)}</span>
                        ) : (
                          <span className="text-muted-foreground">Pendiente</span>
                        )}
                        {r.pending_after_change && <div className="text-xs text-muted-foreground">nuevo respaldo tras el último cambio en camino</div>}
                      </td>
                      <td className="px-3 py-2 tabular-nums">{r.backups}</td>
                      <td className="px-3 py-2 tabular-nums">
                        <span className={r.changes_day ? "font-semibold text-primary" : ""}>{r.changes_day}</span> / {r.changes_week}
                        {r.last_change && <div className="text-xs text-muted-foreground">último {ago(r.last_change)}</div>}
                      </td>
                      <td className="px-3 py-2 text-right">
                        <Button size="sm" variant={selected === r.id ? "default" : "outline"} onClick={() => setSelected(selected === r.id ? null : r.id)}>
                          {selected === r.id ? "Cerrar" : "Ver"}
                        </Button>
                      </td>
                    </tr>
                  ))}
                  {!isLoading && !routers.length && (
                    <tr><td colSpan={5} className="px-3 py-8 text-center text-muted-foreground">No hay routers MikroTik.</td></tr>
                  )}
                </tbody>
              </table>
            </div>
          </CardContent>
        </Card>

        {current && <RouterDetail key={current.id} r={current} canEdit={canEdit} isAdmin={admin} />}

        <UserManagerCard canEdit={canEdit} isAdmin={admin} />

        {admin && <SettingsCard />}
      </div>
    </div>
  );
}
