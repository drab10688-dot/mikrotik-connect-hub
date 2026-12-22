import { useEffect, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import QRCode from "qrcode";
import { installApi, techsApi } from "@/lib/api-client";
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
import { Package, Pencil, Plus, Printer, RotateCcw, Save, Trash2, Ban, CalendarPlus, Clock, Copy, Crosshair, MessageCircle, Search } from "lucide-react";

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

// ─── Kit que también crea al cliente ───────────────────────────────────
const EMPTY_CLIENT = { first_name: "", last_name: "", cedula: "", phone: "", email: "", address: "", city: "" };

function kitMessage(code: string, client: string, isp: string) {
  const app = `${window.location.origin}/descargas/cambio-clave-wifi.apk`;
  return `Hola ${client}, este es el código para instalar tu internet de ${isp}: *${code}*\n\n` +
    `1. Descarga la app: ${app}\n2. Abre "Instalar mi antena" y escribe el código, o abre: ${kitUrl(code)}\n` +
    `3. La app te pide la ubicación (enciende el GPS) y te guía para apuntar la antena.`;
}

function ClientKitDialog({ open, onClose, ispName }: { open: boolean; onClose: () => void; ispName: string }) {
  const qc = useQueryClient();
  const [f, setF] = useState<any>({ tech_id: "", org_id: "", plan_id: "", brand: "ubiquiti", client: { ...EMPTY_CLIENT } });
  const [made, setMade] = useState<any | null>(null);
  useEffect(() => { if (open) { setF({ tech_id: "", org_id: "", plan_id: "", brand: "ubiquiti", client: { ...EMPTY_CLIENT } }); setMade(null); } }, [open]);
  const { data: techs = [] } = useQuery({ queryKey: ["techs"], queryFn: () => techsApi.list(), enabled: open });
  const tech = techs.find((t: any) => t.id === f.tech_id);
  const orgs: any[] = tech ? ((tech.orgs && tech.orgs.length) ? tech.orgs : [{ org_id: tech.crm_org_id, org_name: tech.crm_org_name, plan_map: tech.plan_map || [] }]) : [];
  const org = orgs.find((o) => String(o.org_id ?? "") === String(f.org_id)) || (orgs.length === 1 ? orgs[0] : null);
  const setC = (k: string) => (e: any) => setF({ ...f, client: { ...f.client, [k]: e.target.value } });
  const save = useMutation({
    mutationFn: () => installApi.createClientKit({ ...f, org_id: org?.org_id ?? null, plan_id: Number(f.plan_id) }),
    onSuccess: (r: any) => {
      qc.invalidateQueries({ queryKey: ["install-kits"] });
      setMade({ ...r, client: `${f.client.first_name} ${f.client.last_name}`.trim(), phone: f.client.phone });
      if (r?.error) toast.warning(`Kit creado, pero falta: ${r.error}`); else toast.success("Kit y cliente creados");
    },
    onError: (e: any) => toast.error(e?.message || "No se pudo crear"),
  });
  const msg = made?.code ? kitMessage(made.code, made.client, ispName) : "";
  return (
    <Dialog open={open} onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="max-h-[90vh] max-w-lg overflow-y-auto">
        <DialogHeader><DialogTitle>{made ? `Kit ${made.code || ""}` : "Nuevo kit con cliente"}</DialogTitle></DialogHeader>
        {made ? (
          <div className="space-y-3">
            <div className="rounded-md border bg-muted p-3 text-center font-mono text-3xl font-bold tracking-widest">{made.code}</div>
            <p className="text-sm text-muted-foreground">
              Ya se creó el usuario en el User Manager y el cliente con su servicio en el CRM ({made.ref}).
              La antena en UISP se crea sola cuando el cliente instale y su internet conecte.
            </p>
            {made.error && <p className="text-sm text-amber-600">Falta: {made.error}. Reintenta desde Técnicos → Registros.</p>}
            <textarea className="h-32 w-full rounded-md border p-2 text-sm" readOnly value={msg} />
            <div className="flex flex-wrap gap-2">
              <Button variant="outline" onClick={() => { navigator.clipboard.writeText(msg); toast.success("Copiado"); }}><Copy className="mr-2 h-4 w-4" /> Copiar</Button>
              {made.phone && (
                <Button onClick={() => window.open(`https://wa.me/${waPhone(made.phone)}?text=${encodeURIComponent(msg)}`, "_blank")}>
                  <MessageCircle className="mr-2 h-4 w-4" /> WhatsApp
                </Button>
              )}
            </div>
          </div>
        ) : (
          <div className="grid grid-cols-2 gap-3">
            <div className="col-span-2 space-y-1">
              <Label>Técnico o socio</Label>
              <Select value={f.tech_id} onValueChange={(v) => setF({ ...f, tech_id: v, org_id: "", plan_id: "" })}>
                <SelectTrigger><SelectValue placeholder="Elegir" /></SelectTrigger>
                <SelectContent>{techs.filter((t: any) => t.active).map((t: any) => <SelectItem key={t.id} value={t.id}>{t.name}</SelectItem>)}</SelectContent>
              </Select>
              <p className="text-xs text-muted-foreground">Se usan su User Manager, su customer, su clave PPPoE y su rango de IP.</p>
            </div>
            {orgs.length > 1 && (
              <div className="col-span-2 space-y-1">
                <Label>Organización</Label>
                <Select value={String(f.org_id)} onValueChange={(v) => setF({ ...f, org_id: v, plan_id: "" })}>
                  <SelectTrigger><SelectValue placeholder="Elegir" /></SelectTrigger>
                  <SelectContent>{orgs.map((o) => <SelectItem key={String(o.org_id)} value={String(o.org_id ?? "")}>{o.org_name || `#${o.org_id}`}</SelectItem>)}</SelectContent>
                </Select>
              </div>
            )}
            <div className="space-y-1">
              <Label>Plan</Label>
              <Select value={String(f.plan_id)} onValueChange={(v) => setF({ ...f, plan_id: v })} disabled={!org}>
                <SelectTrigger><SelectValue placeholder="Elegir" /></SelectTrigger>
                <SelectContent>{(org?.plan_map || []).map((p: any) => <SelectItem key={p.plan_id} value={String(p.plan_id)}>{p.plan_name}</SelectItem>)}</SelectContent>
              </Select>
            </div>
            <div className="space-y-1">
              <Label>Marca de la antena</Label>
              <Select value={f.brand} onValueChange={(v) => setF({ ...f, brand: v })}>
                <SelectTrigger><SelectValue /></SelectTrigger>
                <SelectContent><SelectItem value="ubiquiti">Ubiquiti (airMAX)</SelectItem><SelectItem value="mikrotik">MikroTik</SelectItem></SelectContent>
              </Select>
            </div>
            <div className="space-y-1"><Label>Nombre</Label><Input value={f.client.first_name} onChange={setC("first_name")} /></div>
            <div className="space-y-1"><Label>Apellido</Label><Input value={f.client.last_name} onChange={setC("last_name")} /></div>
            <div className="space-y-1"><Label>Cédula</Label><Input value={f.client.cedula} onChange={setC("cedula")} /></div>
            <div className="space-y-1"><Label>Teléfono (WhatsApp)</Label><Input value={f.client.phone} onChange={setC("phone")} /></div>
            <div className="col-span-2 space-y-1"><Label>Dirección</Label><Input value={f.client.address} onChange={setC("address")} /></div>
            <div className="space-y-1"><Label>Ciudad / vereda</Label><Input value={f.client.city} onChange={setC("city")} /></div>
            <div className="space-y-1"><Label>Correo (opcional)</Label><Input value={f.client.email} onChange={setC("email")} /></div>
            <p className="col-span-2 text-xs text-muted-foreground">
              Al crear: usuario PPPoE en el User Manager, cliente y servicio en el CRM. Cuando el cliente instale con la app
              (con GPS obligatorio), se lee la MAC y se crea la antena en UISP para el corte.
            </p>
          </div>
        )}
        <DialogFooter>
          {made ? <Button onClick={onClose}>Cerrar</Button> : (
            <Button onClick={() => save.mutate()} disabled={save.isPending || !f.tech_id || !f.plan_id}>
              <Save className="mr-2 h-4 w-4" /> Crear kit y cliente
            </Button>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

// ─── Kits ──────────────────────────────────────────────────────────────
const EMPTY_KIT = { tech_id: "", brand: "ubiquiti", model: "", mac: "", antenna_ip: "", pppoe_user: "", pppoe_pass: "", client_name: "", client_phone: "", notes: "" };

function KitDialog({ kit, onClose }: { kit: any | null; onClose: () => void }) {
  const qc = useQueryClient();
  const [f, setF] = useState<any>(EMPTY_KIT);
  useEffect(() => { if (kit) setF({ ...EMPTY_KIT, ...Object.fromEntries(Object.entries(kit).map(([k, v]) => [k, v ?? ""])), pppoe_pass: "" }); }, [kit]);
  const save = useMutation({
    mutationFn: () => (kit?.id ? installApi.updateKit(kit.id, f) : installApi.createKit(f)),
    onSuccess: () => { qc.invalidateQueries({ queryKey: ["install-kits"] }); toast.success("Kit guardado"); onClose(); },
    onError: (e: any) => toast.error(e?.message || "No se pudo guardar"),
  });
  const set = (k: string) => (e: any) => setF({ ...f, [k]: e?.target ? e.target.value : e });
  const { data: techs = [] } = useQuery({ queryKey: ["techs"], queryFn: () => techsApi.list(), enabled: !!kit });
  return (
    <Dialog open={!!kit} onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="max-w-lg">
        <DialogHeader><DialogTitle>{kit?.id ? `Kit ${kit.code}` : "Nuevo kit"}</DialogTitle></DialogHeader>
        <div className="grid grid-cols-2 gap-3">
          <div className="col-span-2 space-y-1">
            <Label>Técnico o socio</Label>
            <Select value={f.tech_id || ""} onValueChange={set("tech_id")}>
              <SelectTrigger><SelectValue placeholder="Elegir (obligatorio)" /></SelectTrigger>
              <SelectContent>{techs.map((t: any) => <SelectItem key={t.id} value={t.id}>{t.name}</SelectItem>)}</SelectContent>
            </Select>
            <p className="text-xs text-muted-foreground">El cliente solo verá los sectores de este técnico y la app entra a la antena con sus datos.</p>
          </div>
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
          <div className="space-y-1">
            <Label>Usuario PPPoE del cliente</Label>
            <Input value={f.pppoe_user} onChange={set("pppoe_user")} placeholder="Vacío = kit en bodega" />
          </div>
          <div className="space-y-1">
            <Label>Clave PPPoE</Label>
            <Input type="password" autoComplete="new-password" value={f.pppoe_pass} onChange={set("pppoe_pass")}
              placeholder={kit?.pppoe_pass_set ? "•••• (vacío = no cambiar)" : "Vacío = la app no la escribe"} />
          </div>
          <p className="col-span-2 text-xs text-muted-foreground">
            Con clave, la app escribe el usuario y la clave PPPoE en la antena al instalar. Sin clave, solo espera a que ese usuario conecte.
            El cliente nunca los ve. Para quitar la clave escribe <b>-</b>.
          </p>
          <div className="space-y-1"><Label>Nombre del cliente</Label><Input value={f.client_name} onChange={set("client_name")} /></div>
          <div className="space-y-1"><Label>Teléfono</Label><Input value={f.client_phone} onChange={set("client_phone")} /></div>
          <div className="col-span-2 space-y-1"><Label>Notas</Label><Input value={f.notes} onChange={set("notes")} /></div>
        </div>
        <DialogFooter><Button onClick={() => save.mutate()} disabled={save.isPending || !f.tech_id}><Save className="mr-2 h-4 w-4" /> Guardar</Button></DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function KitsTab({ ispName }: { ispName: string }) {
  const qc = useQueryClient();
  const [edit, setEdit] = useState<any | null>(null);
  const [withClient, setWithClient] = useState(false);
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
  const extend = useMutation({
    mutationFn: (id: string) => installApi.extendKit(id),
    onSuccess: () => { toast.success("Kit reactivado por 30 días más"); qc.invalidateQueries({ queryKey: ["install-kits"] }); },
    onError: (e: any) => toast.error(e?.message || "No se pudo reactivar"),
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
          <Button variant="outline" onClick={() => setEdit({ ...EMPTY_KIT })}><Plus className="mr-2 h-4 w-4" /> Nuevo kit</Button>
          <Button onClick={() => setWithClient(true)}><Plus className="mr-2 h-4 w-4" /> Kit con cliente</Button>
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
                    {k.expired && <Badge className="bg-red-600" title="El código ya no entrega los datos de la antena. Reactívalo para usarlo.">Vencido</Badge>}
                    {!k.expired && k.expires_at && k.status !== "done" && k.status !== "cancelled" && (
                      <span className="text-xs text-muted-foreground">vence {fmt(k.expires_at)}</span>
                    )}
                    <span className="text-muted-foreground">{k.brand === "mikrotik" ? "MikroTik" : "Ubiquiti"} {k.model || ""}</span>
                    {k.pppoe_user && <span>· {k.client_name || ""} <span className="text-muted-foreground">({k.pppoe_user})</span></span>}
                    {k.tech_name ? <span className="text-muted-foreground">· {k.tech_name}</span> : <Badge className="bg-red-600">Sin técnico</Badge>}
                    {k.pppoe_pass_set && k.status !== "done" && <Badge variant="outline">escribe PPPoE</Badge>}
                    {k.reg_id && (
                      <Badge variant="outline" title={k.reg_error || ""} className={k.reg_error ? "border-amber-500 text-amber-700" : k.reg_status === "online" ? "border-green-600 text-green-700" : ""}>
                        {k.reg_ref} · {k.reg_tech}{k.reg_plan ? ` · ${k.reg_plan}` : ""} · {k.reg_error ? "falta algo" : k.reg_status === "online" ? "cliente completo" : "antena pendiente"}
                      </Badge>
                    )}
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
                      <Button size="icon" variant="ghost" title={k.expired ? "Reactivar 30 días" : "Dar 30 días más"} disabled={extend.isPending}
                        className={k.expired ? "text-red-600" : ""} onClick={() => extend.mutate(k.id)}><CalendarPlus className="h-4 w-4" /></Button>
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
      <ClientKitDialog open={withClient} onClose={() => setWithClient(false)} ispName={ispName} />
    </Card>
  );
}

// ─── Alinear (clientes que ya tienen servicio) ─────────────────────────
const ALIGN_STATUS: Record<string, { label: string; cls: string }> = {
  open: { label: "Vigente", cls: "bg-blue-600" },
  used: { label: "Alineada", cls: "bg-green-600" },
  expired: { label: "Vencido", cls: "bg-zinc-400" },
  cancelled: { label: "Cancelado", cls: "bg-zinc-400" },
};

const waPhone = (p?: string | null) => {
  const d = String(p || "").replace(/\D/g, "");
  return d.length === 10 && d.startsWith("3") ? `57${d}` : d;
};

function alignMessage(a: any, hours: number) {
  const app = `${window.location.origin}/descargas/cambio-clave-wifi.apk`;
  const name = a.client_name ? ` ${String(a.client_name).trim().split(/\s+/)[0]}` : "";
  return `Hola${name}, para alinear tu antena:\n` +
    `1. Si no tienes la app, descárgala aquí: ${app}\n` +
    `2. Ábrela y toca "Alinear mi antena".\n` +
    `3. Escribe este código: ${a.code}\n\n` +
    `El código sirve una sola vez y vence en ${hours} ${hours === 1 ? "hora" : "horas"}.`;
}

function AlignTab() {
  const qc = useQueryClient();
  const [f, setF] = useState<any>({ client_name: "", client_phone: "", pppoe_user: "", hours: "2" });
  const [made, setMade] = useState<any | null>(null);
  const { data: codes = [] } = useQuery({ queryKey: ["install-align"], queryFn: () => installApi.alignCodes(), refetchInterval: 15_000 });
  const create = useMutation({
    mutationFn: () => installApi.createAlign({ ...f, hours: Number(f.hours) }),
    onSuccess: (r: any) => {
      qc.invalidateQueries({ queryKey: ["install-align"] });
      setMade({ ...f, ...r, hours: Number(f.hours) });
      setF({ client_name: "", client_phone: "", pppoe_user: "", hours: f.hours });
    },
    onError: (e: any) => toast.error(e?.message || "No se pudo generar"),
  });
  const cancel = useMutation({ mutationFn: (id: string) => installApi.cancelAlign(id), onSuccess: () => qc.invalidateQueries({ queryKey: ["install-align"] }) });
  const extend = useMutation({
    mutationFn: ({ id, hours }: { id: string; hours: number }) => installApi.extendAlign(id, hours),
    onSuccess: (r: any) => { qc.invalidateQueries({ queryKey: ["install-align"] }); toast.success(`Ahora vence ${fmt(r?.expires_at)}`); },
    onError: (e: any) => toast.error(e?.message || "No se pudo extender"),
  });
  const askExtend = (a: any) => {
    const v = window.prompt(`¿Cuántas horas más para el código ${a.code}?`, "2");
    const hours = Number(String(v ?? "").replace(",", "."));
    if (v !== null && hours > 0) extend.mutate({ id: a.id, hours });
  };
  const del = useMutation({ mutationFn: (id: string) => installApi.deleteAlign(id), onSuccess: () => qc.invalidateQueries({ queryKey: ["install-align"] }) });
  const set = (k: string) => (e: any) => setF({ ...f, [k]: e?.target ? e.target.value : e });
  const msg = made ? alignMessage(made, made.hours) : "";

  return (
    <div className="space-y-4">
      <Card>
        <CardHeader>
          <CardTitle className="text-base">Código para alinear</CardTitle>
          <CardDescription>
            Para un cliente que ya tiene servicio y necesita apuntar su antena. Sin código la app no entra a la antena.
            La app lee de la antena su usuario PPPoE y su MAC: no cambia su configuración.
          </CardDescription>
        </CardHeader>
        <CardContent className="grid gap-3 sm:grid-cols-2">
          <div className="space-y-1"><Label>Nombre del cliente</Label><Input value={f.client_name} onChange={set("client_name")} /></div>
          <div className="space-y-1"><Label>WhatsApp del cliente (opcional)</Label><Input value={f.client_phone} onChange={set("client_phone")} placeholder="3001234567" /></div>
          <div className="space-y-1">
            <Label>Usuario PPPoE (opcional)</Label>
            <Input value={f.pppoe_user} onChange={set("pppoe_user")} placeholder="Si lo pones, solo sirve en su antena" />
          </div>
          <div className="space-y-1">
            <Label>Vence en</Label>
            <Select value={f.hours} onValueChange={set("hours")}>
              <SelectTrigger><SelectValue /></SelectTrigger>
              <SelectContent>
                <SelectItem value="1">1 hora</SelectItem><SelectItem value="2">2 horas</SelectItem>
                <SelectItem value="6">6 horas</SelectItem><SelectItem value="24">24 horas</SelectItem>
              </SelectContent>
            </Select>
          </div>
          <div className="sm:col-span-2">
            <Button onClick={() => create.mutate()} disabled={create.isPending}><Crosshair className="mr-2 h-4 w-4" /> Generar código</Button>
          </div>
        </CardContent>
      </Card>

      <Card>
        <CardHeader><CardTitle className="text-base">Códigos recientes</CardTitle></CardHeader>
        <CardContent className="p-0">
          {codes.length === 0 ? <p className="p-4 text-sm text-muted-foreground">Todavía no hay códigos.</p> : (
            <div className="divide-y">
              {codes.map((a: any) => {
                const st = ALIGN_STATUS[a.status] || { label: a.status, cls: "" };
                const r = a.result, id = a.identity, p = a.progress;
                return (
                  <div key={a.id} className="flex flex-wrap items-center justify-between gap-2 p-3 text-sm">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="font-mono font-bold">{a.code}</span>
                      <Badge className={st.cls}>{st.label}</Badge>
                      {a.client_name && <span>{a.client_name}</span>}
                      {(id?.pppoe_user || a.pppoe_user) && <span className="text-muted-foreground">({id?.pppoe_user || a.pppoe_user})</span>}
                      {r ? (
                        <span className="text-muted-foreground">· {r.sector || r.ssid || ""} {r.signal_before != null ? `${r.signal_before} → ` : ""}{r.signal ?? "—"} dBm · {fmt(a.used_at)}</span>
                      ) : a.status === "open" ? (
                        <span className="text-muted-foreground">· {p?.step ? `${p.step}${p.signal != null ? ` ${p.signal} dBm` : ""} · ` : ""}vence {fmt(a.expires_at)}</span>
                      ) : a.status === "expired" ? (
                        <span className="text-muted-foreground">· venció {fmt(a.expires_at)}</span>
                      ) : null}
                    </div>
                    <div className="flex gap-1">
                      {(a.status === "open" || a.status === "expired") && (
                        <Button size="icon" variant="ghost" title="Extender el tiempo" onClick={() => askExtend(a)}><Clock className="h-4 w-4" /></Button>
                      )}
                      {a.status === "open" && (
                        <>
                          <Button size="icon" variant="ghost" title="Copiar mensaje" onClick={() => {
                            const h = Math.max(1, Math.round((new Date(a.expires_at).getTime() - Date.now()) / 3_600_000));
                            navigator.clipboard.writeText(alignMessage(a, h)).then(() => toast.success("Mensaje copiado"));
                          }}><Copy className="h-4 w-4" /></Button>
                          <Button size="icon" variant="ghost" title="Cancelar" onClick={() => cancel.mutate(a.id)}><Ban className="h-4 w-4" /></Button>
                        </>
                      )}
                      <Button size="icon" variant="ghost" title="Borrar" onClick={() => confirm(`¿Borrar el código ${a.code}?`) && del.mutate(a.id)}><Trash2 className="h-4 w-4" /></Button>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </CardContent>
      </Card>

      <Dialog open={!!made} onOpenChange={(o) => !o && setMade(null)}>
        <DialogContent className="max-w-md">
          <DialogHeader><DialogTitle>Código para alinear</DialogTitle></DialogHeader>
          <div className="text-center font-mono text-5xl font-bold tracking-[0.3em]">{made?.code}</div>
          <pre className="whitespace-pre-wrap rounded-md bg-muted p-3 text-xs">{msg}</pre>
          <DialogFooter className="gap-2 sm:gap-0">
            <Button variant="outline" onClick={() => navigator.clipboard.writeText(msg).then(() => toast.success("Mensaje copiado"))}>
              <Copy className="mr-2 h-4 w-4" /> Copiar mensaje
            </Button>
            {waPhone(made?.client_phone) && (
              <Button onClick={() => window.open(`https://wa.me/${waPhone(made?.client_phone)}?text=${encodeURIComponent(msg)}`, "_blank")}>
                <MessageCircle className="mr-2 h-4 w-4" /> Enviar por WhatsApp
              </Button>
            )}
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}

// ─── Referencias (R-XXXX) ──────────────────────────────────────────────
const REASON_LABEL: Record<string, string> = {
  "antena-no-encontrada": "No encontró la antena",
  "antena-acceso": "La antena no aceptó el acceso",
  "escaneo": "No pudo escanear",
  "sin-torre": "No ve ningún sector",
  "configurar": "No pudo configurar la antena",
  "plantilla-sin-pppoe": "Antena sin PPPoE en la plantilla",
  "senal-baja": "Señal baja",
  "pppoe-no-conecta": "PPPoE no conecta",
  "antena-ajena": "Antena de otro cliente",
  "ayuda": "Pidió ayuda",
  "app": "Error de la app",
};

function RefsTab() {
  const [q, setQ] = useState("");
  const [search, setSearch] = useState("");
  const { data: refs = [], isFetching } = useQuery({ queryKey: ["install-refs", search], queryFn: () => installApi.refs(search), refetchInterval: search ? false : 30_000 });
  return (
    <Card>
      <CardHeader className="space-y-3">
        <div>
          <CardTitle className="text-base">Referencias</CardTitle>
          <CardDescription>Cuando algo falla, la app muestra un código: R-7K4P al cliente o E-7K4PQ al técnico. Búscalo aquí para ver qué pasó.</CardDescription>
        </div>
        <form className="flex max-w-sm gap-2" onSubmit={(e) => { e.preventDefault(); setSearch(q.trim()); }}>
          <Input value={q} onChange={(e) => setQ(e.target.value)} placeholder="R-7K4P o E-7K4PQ" className="font-mono uppercase" />
          <Button type="submit" variant="outline"><Search className="h-4 w-4" /></Button>
          {search && <Button type="button" variant="ghost" onClick={() => { setQ(""); setSearch(""); }}>Ver todas</Button>}
        </form>
      </CardHeader>
      <CardContent className="p-0">
        {refs.length === 0 ? (
          <p className="p-4 text-sm text-muted-foreground">{isFetching ? "Buscando…" : search ? "No encontré esa referencia." : "Todavía no hay referencias."}</p>
        ) : (
          <div className="divide-y">
            {refs.map((r: any) => (
              <div key={r.ref} className="space-y-1 p-3 text-sm">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="font-mono font-bold">{r.ref}</span>
                  <Badge variant="secondary">{r.kind === "tech" ? `Técnico ${r.data?.tech || r.code}` : r.kind === "kit" ? `Kit ${r.code}` : `Alinear ${r.code}`}</Badge>
                  <Badge className="bg-amber-600">{REASON_LABEL[r.reason] || r.reason}</Badge>
                  {r.client_name && <span>{r.client_name}</span>}
                  {r.pppoe_user && <span className="text-muted-foreground">({r.pppoe_user})</span>}
                  <span className="text-muted-foreground">· {fmt(r.created_at)}</span>
                </div>
                {r.detail && <p className="whitespace-pre-line text-muted-foreground">{r.detail}</p>}
                {r.data && (r.data.sector || r.data.signal != null || r.data.macs?.length || r.data.pppoe_read) && (
                  <p className="text-xs text-muted-foreground">
                    {r.step ? `Paso: ${r.step} · ` : ""}{r.data.sector ? `Sector: ${r.data.sector} · ` : ""}{r.data.signal != null ? `Señal: ${r.data.signal} dBm · ` : ""}
                    {r.data.pppoe_read ? `PPPoE en la antena: ${r.data.pppoe_read} · ` : ""}{r.data.macs?.length ? `MAC: ${r.data.macs.join(", ")}` : ""}
                  </p>
                )}
              </div>
            ))}
          </div>
        )}
      </CardContent>
    </Card>
  );
}

// ─── Sectores ──────────────────────────────────────────────────────────
const EMPTY_SECTOR = { name: "", ssid: "", kind: "airmax", tower: "", latitude: "", longitude: "", azimuth: "", wifi_key: "", nv2_key: "", enabled: true, tech_ids: [] as string[] };

function SectorDialog({ sector, onClose }: { sector: any | null; onClose: () => void }) {
  const qc = useQueryClient();
  const [f, setF] = useState<any>(EMPTY_SECTOR);
  useEffect(() => { if (sector) setF({ ...EMPTY_SECTOR, ...Object.fromEntries(Object.entries(sector).map(([k, v]) => [k, v ?? ""])), wifi_key: "", nv2_key: "", tech_ids: sector.tech_ids || [] }); }, [sector]);
  const { data: techs = [] } = useQuery({ queryKey: ["techs"], queryFn: () => techsApi.list(), enabled: !!sector });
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
            <Label>{f.kind === "mikrotik" ? "Clave WiFi normal (WPA2)" : "Clave WiFi propia"}</Label>
            <Input type="password" value={f.wifi_key} onChange={set("wifi_key")} placeholder={sector?.own_key ? "•••• (vacío = no cambiar)" : "Vacío = la general"} autoComplete="new-password" />
          </div>
          {f.kind === "mikrotik" && (
            <div className="space-y-1">
              <Label>Clave NV2</Label>
              <Input type="password" value={f.nv2_key} onChange={set("nv2_key")} placeholder={sector?.own_nv2 ? "•••• (vacío = no cambiar)" : "Vacío = la general"} autoComplete="new-password" />
            </div>
          )}
          <p className="col-span-2 text-xs text-muted-foreground">
            {f.kind === "mikrotik" ? "Puedes dejar las dos: la antena usa la que necesite la torre. " : ""}
            Si tampoco hay clave general en Ajustes, la antena se queda con la que trae. Escribe un guion (-) para borrar la guardada.
          </p>
          <div className="col-span-2 space-y-1">
            <Label>Técnicos que usan este sector</Label>
            <div className="flex flex-wrap gap-3">
              {techs.map((t: any) => {
                const on = (f.tech_ids || []).includes(t.id);
                return (
                  <label key={t.id} className="flex items-center gap-1.5 text-sm">
                    <input type="checkbox" checked={on} onChange={() => setF({ ...f, tech_ids: on ? f.tech_ids.filter((x: string) => x !== t.id) : [...(f.tech_ids || []), t.id] })} />
                    {t.name}
                  </label>
                );
              })}
            </div>
            <p className="text-xs text-muted-foreground">Obligatorio: solo lo ven los kits y la app de los técnicos marcados.</p>
          </div>
          <div className="col-span-2 flex items-center gap-2"><Switch checked={!!f.enabled} onCheckedChange={set("enabled")} /> Disponible para autoinstalación</div>
          <p className="col-span-2 text-xs text-muted-foreground">Tip: en Google Maps, clic derecho sobre la torre y copia las coordenadas.</p>
        </div>
        <DialogFooter><Button onClick={() => save.mutate()} disabled={save.isPending || !(f.tech_ids || []).length}><Save className="mr-2 h-4 w-4" /> Guardar</Button></DialogFooter>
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
                  {(s.tech_ids || []).length > 0
                    ? <Badge variant="outline">{(s.tech_ids || []).length} técnico{(s.tech_ids || []).length > 1 ? "s" : ""}</Badge>
                    : <Badge className="bg-red-600">Sin técnico: nadie lo ve</Badge>}
                  {s.latitude == null && <Badge variant="outline" className="border-amber-500 text-amber-600">sin ubicación</Badge>}
                  {s.own_key && <Badge variant="outline">clave propia</Badge>}
                  {s.own_nv2 && <Badge variant="outline">clave NV2</Badge>}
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
  useEffect(() => { if (data) setF({ ...data, ubnt_pass: "", ubnt_wifi_key: "", mk_pass: "", mk_wifi_key: "", mk_nv2_key: "" }); }, [data]);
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
          Usa en las antenas de los kits un usuario propio para la app, no el de administración. Los kits de un técnico usan los datos de su ficha (Acceso a sus antenas) si los tiene; estos son los de respaldo.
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
          {secret("mk_wifi_key", data.mk_wifi_key_set, "Clave WiFi normal (WPA2) general")}
          {secret("mk_nv2_key", data.mk_nv2_key_set, "Clave NV2 general")}
          <p className="text-xs text-muted-foreground sm:col-span-2">Sin clave guardada, la antena se queda con la que ya trae. Escribe un guion (-) para borrar una guardada.</p>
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
          <TabsList className="flex-wrap">
            <TabsTrigger value="kits">Kits</TabsTrigger><TabsTrigger value="align">Alinear</TabsTrigger>
            <TabsTrigger value="refs">Referencias</TabsTrigger><TabsTrigger value="sectors">Sectores</TabsTrigger><TabsTrigger value="settings">Ajustes</TabsTrigger>
          </TabsList>
          <TabsContent value="kits"><KitsTab ispName={tenant || "Tu proveedor de internet"} /></TabsContent>
          <TabsContent value="align"><AlignTab /></TabsContent>
          <TabsContent value="refs"><RefsTab /></TabsContent>
          <TabsContent value="sectors"><SectorsTab /></TabsContent>
          <TabsContent value="settings"><SettingsTab /></TabsContent>
        </Tabs>
      </div>
    </div>
  );
}
