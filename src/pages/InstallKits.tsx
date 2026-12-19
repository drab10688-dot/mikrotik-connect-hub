import { useEffect, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import QRCode from "qrcode";
import { installApi } from "@/lib/api-client";
import { Sidebar } from "@/components/dashboard/Sidebar";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { toast } from "sonner";
import { Package, Pencil, Plus, Printer, RotateCcw, Save, Trash2, Ban } from "lucide-react";

const fmt = (iso?: string | null) =>
  iso ? new Date(iso).toLocaleString("es-CO", { dateStyle: "short", timeStyle: "short" }) : "—";

const STATUS: Record<string, { label: string; cls: string }> = {
  ready: { label: "Sin asignar", cls: "bg-slate-500" },
  assigned: { label: "Entregado", cls: "bg-blue-600" },
  installing: { label: "Instalando", cls: "bg-amber-500" },
  done: { label: "Instalado", cls: "bg-green-600" },
  cancelled: { label: "Cancelado", cls: "bg-zinc-400" },
};

const kitUrl = (code: string) => `${window.location.origin}/kit/${code}`;

// ─── Impresión de etiqueta + tarjeta ───────────────────────────────────
async function printKits(kits: any[], ispName: string) {
  const items = await Promise.all(
    kits.map(async (k) => ({ k, qr: await QRCode.toDataURL(kitUrl(k.code), { margin: 1, width: 360 }) }))
  );
  const app = `${window.location.origin}/descargas/cambio-clave-wifi.apk`;
  const appQr = await QRCode.toDataURL(app, { margin: 1, width: 240 });
  const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]!));
  const html = `<!doctype html><html><head><meta charset="utf-8"><title>Kits</title><style>
  @page { size: letter; margin: 10mm } body { font-family: Arial, sans-serif; margin: 0 }
  .row { display: flex; gap: 6mm; align-items: flex-start; margin-bottom: 6mm; page-break-inside: avoid }
  .label { width: 50mm; height: 30mm; border: 1px dashed #999; display: flex; align-items: center; gap: 2mm; padding: 1.5mm; box-sizing: border-box }
  .label img { width: 26mm; height: 26mm } .label .t { font-size: 7pt; line-height: 1.25 } .code { font: bold 10pt monospace; letter-spacing: 1px }
  .card { width: 85mm; height: 55mm; border: 1px dashed #999; padding: 3mm; box-sizing: border-box; display: flex; gap: 3mm }
  .card img { width: 30mm; height: 30mm } .card h3 { margin: 0 0 1.5mm; font-size: 11pt } .card ol { margin: 0; padding-left: 4mm; font-size: 7.5pt; line-height: 1.35 }
  .back { width: 85mm; height: 55mm; border: 1px dashed #999; padding: 3mm; box-sizing: border-box; font-size: 7.5pt; display:flex; gap:3mm; align-items:center }
  .back img { width: 24mm; height: 24mm }
  </style></head><body>
  ${items.map(({ k, qr }) => `<div class="row">
    <div class="label"><img src="${qr}"><div class="t"><b>${esc(ispName)}</b><br>Escanéame con la cámara para instalar tu internet<div class="code">${k.code}</div></div></div>
    <div class="card"><img src="${qr}"><div><h3>¡Instala tu internet!</h3><ol>
      <li>Escanea este código con la cámara del celular.</li><li>Instala la app y sigue los pasos.</li>
      <li>La app te dice hacia dónde apuntar la antena.</li></ol><div class="code" style="margin-top:2mm">${k.code}</div></div></div>
    <div class="back"><img src="${appQr}"><div><b>¿No abre la app?</b><br>Descárgala con este código o en:<br>${esc(app)}<br><br>
      Abre la app → "Instalar mi antena" → escribe el código <b>${k.code}</b>.${k.client_name ? `<br><br>Cliente: ${esc(k.client_name)}` : ""}</div></div>
  </div>`).join("")}
  <script>window.onload = () => setTimeout(() => window.print(), 300)</script></body></html>`;
  const w = window.open("", "_blank");
  if (!w) return toast.error("Permite las ventanas emergentes para imprimir");
  w.document.write(html);
  w.document.close();
}

// ─── Kits ──────────────────────────────────────────────────────────────
const EMPTY_KIT = { brand: "ubiquiti", model: "", mac: "", antenna_ip: "", pppoe_user: "", client_name: "", client_phone: "", notes: "" };

function KitDialog({ kit, onClose }: { kit: any | null; onClose: () => void }) {
  const qc = useQueryClient();
  const [f, setF] = useState<any>(EMPTY_KIT);
  useEffect(() => { if (kit) setF({ ...EMPTY_KIT, ...Object.fromEntries(Object.entries(kit).map(([k, v]) => [k, v ?? ""])) }); }, [kit]);
  const save = useMutation({
    mutationFn: () => (kit?.id ? installApi.updateKit(kit.id, f) : installApi.createKit(f)),
    onSuccess: () => { qc.invalidateQueries({ queryKey: ["install-kits"] }); toast.success("Kit guardado"); onClose(); },
    onError: (e: any) => toast.error(e?.message || "No se pudo guardar"),
  });
  const set = (k: string) => (e: any) => setF({ ...f, [k]: e?.target ? e.target.value : e });
  return (
    <Dialog open={!!kit} onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="max-w-lg">
        <DialogHeader><DialogTitle>{kit?.id ? `Kit ${kit.code}` : "Nuevo kit"}</DialogTitle></DialogHeader>
        <div className="grid grid-cols-2 gap-3">
          <div className="space-y-1">
            <Label>Marca de la antena</Label>
            <Select value={f.brand} onValueChange={set("brand")}>
              <SelectTrigger><SelectValue /></SelectTrigger>
              <SelectContent><SelectItem value="ubiquiti">Ubiquiti (airMAX)</SelectItem><SelectItem value="mikrotik">MikroTik</SelectItem></SelectContent>
            </Select>
          </div>
          <div className="space-y-1"><Label>Modelo</Label><Input value={f.model} onChange={set("model")} placeholder="LiteBeam M5 / LDF / SXTsq" /></div>
          <div className="space-y-1"><Label>MAC (opcional)</Label><Input value={f.mac} onChange={set("mac")} /></div>
          <div className="space-y-1"><Label>IP de la antena (opcional)</Label><Input value={f.antenna_ip} onChange={set("antenna_ip")} placeholder="la de Ajustes" /></div>
          <div className="col-span-2 space-y-1">
            <Label>Usuario PPPoE del cliente</Label>
            <Input value={f.pppoe_user} onChange={set("pppoe_user")} placeholder="Vacío = kit en bodega, sin entregar" />
          </div>
          <div className="space-y-1"><Label>Nombre del cliente</Label><Input value={f.client_name} onChange={set("client_name")} /></div>
          <div className="space-y-1"><Label>Teléfono</Label><Input value={f.client_phone} onChange={set("client_phone")} /></div>
          <div className="col-span-2 space-y-1"><Label>Notas</Label><Input value={f.notes} onChange={set("notes")} /></div>
        </div>
        <DialogFooter><Button onClick={() => save.mutate()} disabled={save.isPending}><Save className="mr-2 h-4 w-4" /> Guardar</Button></DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function KitsTab({ ispName }: { ispName: string }) {
  const qc = useQueryClient();
  const [edit, setEdit] = useState<any | null>(null);
  const [sel, setSel] = useState<Set<string>>(new Set());
  const { data: kits = [] } = useQuery({ queryKey: ["install-kits"], queryFn: () => installApi.kits(), refetchInterval: 15_000 });
  const status = useMutation({
    mutationFn: ({ id, to }: { id: string; to: string }) => installApi.kitStatus(id, to),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["install-kits"] }),
    onError: (e: any) => toast.error(e?.message || "No se pudo cambiar"),
  });
  const del = useMutation({
    mutationFn: (id: string) => installApi.deleteKit(id),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["install-kits"] }),
  });
  const toggle = (id: string) => { const s = new Set(sel); s.has(id) ? s.delete(id) : s.add(id); setSel(s); };
  const chosen = kits.filter((k: any) => sel.has(k.id));

  return (
    <Card>
      <CardHeader className="flex flex-row flex-wrap items-center justify-between gap-2 space-y-0">
        <div><CardTitle className="text-base">Kits</CardTitle><CardDescription>Antena + PoE con QR. El cliente lo escanea con la app y la instala solo.</CardDescription></div>
        <div className="flex gap-2">
          <Button variant="outline" disabled={!chosen.length} onClick={() => printKits(chosen, ispName)}>
            <Printer className="mr-2 h-4 w-4" /> Imprimir {chosen.length ? `(${chosen.length})` : ""}
          </Button>
          <Button onClick={() => setEdit({ ...EMPTY_KIT })}><Plus className="mr-2 h-4 w-4" /> Nuevo kit</Button>
        </div>
      </CardHeader>
      <CardContent className="p-0">
        {kits.length === 0 ? <p className="p-4 text-sm text-muted-foreground">Todavía no hay kits.</p> : (
          <div className="divide-y">
            {kits.map((k: any) => {
              const st = STATUS[k.status] || { label: k.status, cls: "" };
              const info = k.status === "done" ? k.result : k.progress;
              return (
                <div key={k.id} className="flex flex-wrap items-center justify-between gap-2 p-3 text-sm">
                  <div className="flex flex-wrap items-center gap-2">
                    <input type="checkbox" checked={sel.has(k.id)} onChange={() => toggle(k.id)} />
                    <span className="font-mono font-bold">{k.code}</span>
                    <Badge className={st.cls}>{st.label}</Badge>
                    <span className="text-muted-foreground">{k.brand === "mikrotik" ? "MikroTik" : "Ubiquiti"} {k.model || ""}</span>
                    {k.pppoe_user && <span>· {k.client_name || ""} <span className="text-muted-foreground">({k.pppoe_user})</span></span>}
                    {info && (info.sector || info.signal != null) && (
                      <span className="text-muted-foreground">· {info.sector || ""} {info.signal != null ? `${info.signal} dBm` : ""} {k.status !== "done" && info.step ? `· ${info.step}` : ""}</span>
                    )}
                    {k.status === "done" && <span className="text-muted-foreground">· {fmt(k.done_at)}</span>}
                  </div>
                  <div className="flex gap-1">
                    <Button size="icon" variant="ghost" title="Editar" onClick={() => setEdit(k)}><Pencil className="h-4 w-4" /></Button>
                    {(k.status === "done" || k.status === "cancelled") && (
                      <Button size="icon" variant="ghost" title="Reabrir" onClick={() => status.mutate({ id: k.id, to: k.pppoe_user ? "assigned" : "ready" })}><RotateCcw className="h-4 w-4" /></Button>
                    )}
                    {k.status !== "cancelled" && k.status !== "done" && (
                      <Button size="icon" variant="ghost" title="Cancelar" onClick={() => status.mutate({ id: k.id, to: "cancelled" })}><Ban className="h-4 w-4" /></Button>
                    )}
                    <Button size="icon" variant="ghost" title="Borrar" onClick={() => confirm(`¿Borrar el kit ${k.code}?`) && del.mutate(k.id)}><Trash2 className="h-4 w-4" /></Button>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </CardContent>
      <KitDialog kit={edit} onClose={() => setEdit(null)} />
    </Card>
  );
}

// ─── Sectores ──────────────────────────────────────────────────────────
const EMPTY_SECTOR = { name: "", ssid: "", kind: "airmax", tower: "", latitude: "", longitude: "", azimuth: "", wifi_key: "", enabled: true };

function SectorDialog({ sector, onClose }: { sector: any | null; onClose: () => void }) {
  const qc = useQueryClient();
  const [f, setF] = useState<any>(EMPTY_SECTOR);
  useEffect(() => { if (sector) setF({ ...EMPTY_SECTOR, ...Object.fromEntries(Object.entries(sector).map(([k, v]) => [k, v ?? ""])), wifi_key: "" }); }, [sector]);
  const save = useMutation({
    mutationFn: () => (sector?.id ? installApi.updateSector(sector.id, f) : installApi.createSector(f)),
    onSuccess: () => { qc.invalidateQueries({ queryKey: ["install-sectors"] }); toast.success("Sector guardado"); onClose(); },
    onError: (e: any) => toast.error(e?.message || "No se pudo guardar"),
  });
  const set = (k: string) => (e: any) => setF({ ...f, [k]: e?.target ? e.target.value : e });
  return (
    <Dialog open={!!sector} onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="max-w-lg">
        <DialogHeader><DialogTitle>{sector?.id ? "Editar sector" : "Nuevo sector"}</DialogTitle></DialogHeader>
        <div className="grid grid-cols-2 gap-3">
          <div className="space-y-1"><Label>Nombre</Label><Input value={f.name} onChange={set("name")} placeholder="Omnisync Sector 1" /></div>
          <div className="space-y-1"><Label>SSID</Label><Input value={f.ssid} onChange={set("ssid")} /></div>
          <div className="space-y-1">
            <Label>Tipo</Label>
            <Select value={f.kind} onValueChange={set("kind")}>
              <SelectTrigger><SelectValue /></SelectTrigger>
              <SelectContent><SelectItem value="airmax">Ubiquiti airMAX</SelectItem><SelectItem value="mikrotik">MikroTik</SelectItem></SelectContent>
            </Select>
          </div>
          <div className="space-y-1"><Label>Torre</Label><Input value={f.tower} onChange={set("tower")} placeholder="Torre Omnisync" /></div>
          <div className="space-y-1"><Label>Latitud</Label><Input value={f.latitude} onChange={set("latitude")} placeholder="3.4516" /></div>
          <div className="space-y-1"><Label>Longitud</Label><Input value={f.longitude} onChange={set("longitude")} placeholder="-76.5320" /></div>
          <div className="space-y-1"><Label>Hacia dónde apunta (°)</Label><Input value={f.azimuth} onChange={set("azimuth")} placeholder="0 = norte, 90 = este" /></div>
          <div className="space-y-1">
            <Label>Clave WiFi propia</Label>
            <Input type="password" value={f.wifi_key} onChange={set("wifi_key")} placeholder={sector?.own_key ? "•••• (vacío = no cambiar)" : "Vacío = la general"} autoComplete="new-password" />
          </div>
          <div className="col-span-2 flex items-center gap-2"><Switch checked={!!f.enabled} onCheckedChange={set("enabled")} /> Disponible para autoinstalación</div>
          <p className="col-span-2 text-xs text-muted-foreground">Tip: en Google Maps, clic derecho sobre la torre y copia las coordenadas.</p>
        </div>
        <DialogFooter><Button onClick={() => save.mutate()} disabled={save.isPending}><Save className="mr-2 h-4 w-4" /> Guardar</Button></DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function SectorsTab() {
  const qc = useQueryClient();
  const [edit, setEdit] = useState<any | null>(null);
  const { data: sectors = [] } = useQuery({ queryKey: ["install-sectors"], queryFn: () => installApi.sectors() });
  const del = useMutation({ mutationFn: (id: string) => installApi.deleteSector(id), onSuccess: () => qc.invalidateQueries({ queryKey: ["install-sectors"] }) });
  return (
    <Card>
      <CardHeader className="flex flex-row flex-wrap items-center justify-between gap-2 space-y-0">
        <div><CardTitle className="text-base">Sectores</CardTitle><CardDescription>La app escanea y conecta la antena al sector compatible con mejor señal.</CardDescription></div>
        <Button onClick={() => setEdit({ ...EMPTY_SECTOR })}><Plus className="mr-2 h-4 w-4" /> Nuevo sector</Button>
      </CardHeader>
      <CardContent className="p-0">
        {sectors.length === 0 ? <p className="p-4 text-sm text-muted-foreground">Agrega los sectores de tus torres.</p> : (
          <div className="divide-y">
            {sectors.map((s: any) => (
              <div key={s.id} className="flex flex-wrap items-center justify-between gap-2 p-3 text-sm">
                <div className="flex flex-wrap items-center gap-2">
                  <b>{s.name}</b><span className="font-mono text-muted-foreground">{s.ssid}</span>
                  <Badge variant="secondary">{s.kind === "mikrotik" ? "MikroTik" : "airMAX"}</Badge>
                  {s.tower && <span className="text-muted-foreground">· {s.tower}</span>}
                  {s.latitude == null && <Badge variant="outline" className="border-amber-500 text-amber-600">sin ubicación</Badge>}
                  {s.own_key && <Badge variant="outline">clave propia</Badge>}
                  {!s.enabled && <Badge variant="outline">apagado</Badge>}
                </div>
                <div className="flex gap-1">
                  <Button size="icon" variant="ghost" onClick={() => setEdit(s)}><Pencil className="h-4 w-4" /></Button>
                  <Button size="icon" variant="ghost" onClick={() => confirm(`¿Borrar ${s.name}?`) && del.mutate(s.id)}><Trash2 className="h-4 w-4" /></Button>
                </div>
              </div>
            ))}
          </div>
        )}
      </CardContent>
      <SectorDialog sector={edit} onClose={() => setEdit(null)} />
    </Card>
  );
}

// ─── Ajustes ───────────────────────────────────────────────────────────
function SettingsTab() {
  const qc = useQueryClient();
  const { data } = useQuery({ queryKey: ["install-settings"], queryFn: () => installApi.settings() });
  const [f, setF] = useState<any>({});
  useEffect(() => { if (data) setF({ ...data, ubnt_pass: "", ubnt_wifi_key: "", mk_pass: "", mk_wifi_key: "" }); }, [data]);
  const save = useMutation({
    mutationFn: () => installApi.saveSettings(f),
    onSuccess: () => { qc.invalidateQueries({ queryKey: ["install-settings"] }); toast.success("Ajustes guardados"); },
    onError: (e: any) => toast.error(e?.message || "No se pudo guardar"),
  });
  const set = (k: string) => (e: any) => setF({ ...f, [k]: e.target.value });
  const secret = (k: string, isSet: boolean, label: string) => (
    <div className="space-y-1"><Label>{label}</Label>
      <Input type="password" autoComplete="new-password" value={f[k] || ""} onChange={set(k)} placeholder={isSet ? "•••• (vacío = no cambiar)" : "sin configurar"} /></div>
  );
  if (!data) return null;
  return (
    <Card>
      <CardHeader>
        <CardTitle className="text-base">Ajustes de los kits</CardTitle>
        <CardDescription>
          Cómo entra la app a la antena del kit (por la red de la casa) y la clave WiFi general de tus sectores.
          Usa en las antenas de los kits un usuario propio para la app, no el de administración.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-5">
        <div className="grid gap-3 sm:grid-cols-2">
          <h4 className="font-semibold sm:col-span-2">Ubiquiti (airOS)</h4>
          <div className="space-y-1"><Label>IP de la antena</Label><Input value={f.ubnt_ip || ""} onChange={set("ubnt_ip")} /></div>
          <div className="space-y-1"><Label>Usuario</Label><Input value={f.ubnt_user || ""} onChange={set("ubnt_user")} /></div>
          {secret("ubnt_pass", data.ubnt_pass_set, "Clave de la antena")}
          {secret("ubnt_wifi_key", data.ubnt_wifi_key_set, "Clave WiFi general de los sectores")}
        </div>
        <div className="grid gap-3 sm:grid-cols-2">
          <h4 className="font-semibold sm:col-span-2">MikroTik</h4>
          <div className="space-y-1"><Label>IP de la antena</Label><Input value={f.mk_ip || ""} onChange={set("mk_ip")} /></div>
          <div className="space-y-1"><Label>Puerto API</Label><Input value={f.mk_api_port || ""} onChange={set("mk_api_port")} /></div>
          <div className="space-y-1"><Label>Usuario</Label><Input value={f.mk_user || ""} onChange={set("mk_user")} /></div>
          {secret("mk_pass", data.mk_pass_set, "Clave de la antena")}
          {secret("mk_wifi_key", data.mk_wifi_key_set, "Clave WiFi general de los sectores")}
        </div>
        <div className="grid gap-3 sm:grid-cols-2">
          <div className="space-y-1"><Label>WhatsApp de soporte (se muestra en la app)</Label><Input value={f.support_phone || ""} onChange={set("support_phone")} placeholder="573001234567" /></div>
        </div>
        <Button onClick={() => save.mutate()} disabled={save.isPending}><Save className="mr-2 h-4 w-4" /> Guardar</Button>
      </CardContent>
    </Card>
  );
}

export default function InstallKits() {
  const { data: tenant } = useQuery({ queryKey: ["install-tenant-name"], queryFn: () => installApi.tenantName(), staleTime: 600_000 });
  return (
    <div className="min-h-screen bg-background">
      <Sidebar />
      <div className="space-y-6 p-4 md:ml-64 md:p-8">
        <header className="space-y-1">
          <h1 className="flex items-center gap-2 text-2xl font-bold"><Package className="h-6 w-6 text-primary" /> Kits de autoinstalación</h1>
          <p className="text-sm text-muted-foreground">
            El cliente recibe la antena configurada con un QR. La app lo guía para montarla, elige el sector con mejor señal,
            lo ayuda a apuntar y te avisa cuando su PPPoE conecta.
          </p>
        </header>
        <Tabs defaultValue="kits">
          <TabsList><TabsTrigger value="kits">Kits</TabsTrigger><TabsTrigger value="sectors">Sectores</TabsTrigger><TabsTrigger value="settings">Ajustes</TabsTrigger></TabsList>
          <TabsContent value="kits"><KitsTab ispName={tenant || "Tu proveedor de internet"} /></TabsContent>
          <TabsContent value="sectors"><SectorsTab /></TabsContent>
          <TabsContent value="settings"><SettingsTab /></TabsContent>
        </Tabs>
      </div>
    </div>
  );
}
