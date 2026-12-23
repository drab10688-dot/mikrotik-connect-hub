import { useEffect, useMemo, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { techsApi } from "@/lib/api-client";
import { Sidebar } from "@/components/dashboard/Sidebar";
import { PcProgramCard } from "@/components/techs/PcProgram";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { toast } from "sonner";
import { AlertTriangle, CheckCircle2, ClipboardList, Copy, HardHat, Link2, Loader2, MessageCircle, Pencil, Plus, RotateCw, Save, Smartphone, Trash2, Wifi } from "lucide-react";

const NONE = "__none__";

function UispCard() {
  const qc = useQueryClient();
  const { data } = useQuery({ queryKey: ["techs-uisp"], queryFn: () => techsApi.uisp() });
  const [base, setBase] = useState("");
  const [crmKey, setCrmKey] = useState("");
  const [nmsToken, setNmsToken] = useState("");
  useEffect(() => { if (data) setBase(data.base_url || ""); }, [data]);
  const save = useMutation({
    mutationFn: () => techsApi.saveUisp({ base_url: base, crm_key: crmKey || undefined, nms_token: nmsToken || undefined }),
    onSuccess: () => {
      toast.success("Conexión con UISP guardada");
      setCrmKey(""); setNmsToken("");
      qc.invalidateQueries({ queryKey: ["techs-uisp"] });
      qc.invalidateQueries({ queryKey: ["techs-options"] });
    },
    onError: (e: any) => toast.error(e?.message || "No se pudo guardar"),
  });
  const test = useMutation({
    mutationFn: () => techsApi.testUisp(),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["techs-uisp"] }),
    onError: (e: any) => toast.error(e?.message || "No se pudo probar"),
  });
  const last = test.data || data?.last_test;
  const okLine = (s?: string) => s?.startsWith("OK");

  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2 text-lg"><Link2 className="h-5 w-5 text-primary" /> Conexión con UISP</CardTitle>
        <CardDescription>
          Con estas claves Omnisync crea el cliente, el servicio y la antena en tu UISP cuando el técnico registra una instalación.
          Se guardan cifradas y no se vuelven a mostrar.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        <div className="grid gap-4 md:grid-cols-3">
          <div className="space-y-1.5">
            <Label>Dirección de tu UISP</Label>
            <Input value={base} onChange={(e) => setBase(e.target.value)} placeholder="https://uisp.tuempresa.com" />
          </div>
          <div className="space-y-1.5">
            <Label>Clave API del CRM (escritura)</Label>
            <Input type="password" autoComplete="off" value={crmKey} onChange={(e) => setCrmKey(e.target.value)}
              placeholder={data?.has_crm_key ? "Guardada · vacío = no cambiar" : "Pega la clave"} />
          </div>
          <div className="space-y-1.5">
            <Label>Token del NMS</Label>
            <Input type="password" autoComplete="off" value={nmsToken} onChange={(e) => setNmsToken(e.target.value)}
              placeholder={data?.has_nms_token ? "Guardado · vacío = no cambiar" : "Pega el token"} />
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Button onClick={() => save.mutate()} disabled={save.isPending || !base.trim()}>
            {save.isPending ? <Loader2 className="mr-2 h-4 w-4 animate-spin" /> : <Save className="mr-2 h-4 w-4" />} Guardar
          </Button>
          <Button variant="outline" onClick={() => test.mutate()} disabled={test.isPending || !data?.base_url}>
            {test.isPending ? <Loader2 className="mr-2 h-4 w-4 animate-spin" /> : <Wifi className="mr-2 h-4 w-4" />} Probar conexión
          </Button>
        </div>
        {last && (
          <div className="space-y-1 rounded-md border p-3 text-sm">
            {(["crm", "nms"] as const).map((k) => (
              <div key={k} className="flex items-start gap-2">
                {okLine(last[k]) ? <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0 text-emerald-500" /> : <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-amber-500" />}
                <span><b>{k.toUpperCase()}:</b> {last[k]}</span>
              </div>
            ))}
          </div>
        )}
      </CardContent>
    </Card>
  );
}

type PlanRow = { plan_id: number; plan_name: string; profile: string };
type OrgRow = { org_id: number | null; org_name: string | null; plan_map: PlanRow[] };

/** Logo del técnico: se ve en su app (inicio, cada paso y la pantalla final que ve el cliente). */
function TechLogo({ tech }: { tech: any }) {
  const qc = useQueryClient();
  const [ver, setVer] = useState<string>(tech?.logo_updated || "");
  const [has, setHas] = useState<boolean>(!!tech?.has_logo);
  const upload = useMutation({
    mutationFn: async (file: File) => {
      if (!["image/png", "image/jpeg", "image/webp"].includes(file.type)) throw new Error("El logo debe ser PNG, JPG o WEBP");
      if (file.size > 1024 * 1024) throw new Error("El logo debe pesar menos de 1 MB");
      const data = await new Promise<string>((ok, bad) => {
        const r = new FileReader();
        r.onload = () => ok(String(r.result).split(",")[1] || "");
        r.onerror = () => bad(new Error("No se pudo leer el archivo"));
        r.readAsDataURL(file);
      });
      return techsApi.setLogo(tech.id, { data, mime: file.type });
    },
    onSuccess: (d: any) => { setHas(true); setVer(d?.logo_updated || String(Date.now())); toast.success("Logo guardado"); qc.invalidateQueries({ queryKey: ["techs"] }); },
    onError: (e: any) => toast.error(e?.message || "No se pudo subir el logo"),
  });
  const remove = useMutation({
    mutationFn: () => techsApi.removeLogo(tech.id),
    onSuccess: () => { setHas(false); toast.success("Logo quitado"); qc.invalidateQueries({ queryKey: ["techs"] }); },
    onError: (e: any) => toast.error(e?.message || "No se pudo quitar"),
  });
  return (
    <div className="space-y-2 rounded-md border p-3">
      <div className="text-sm font-semibold">Logo en su app</div>
      <div className="flex flex-wrap items-center gap-3">
        <div className="flex h-16 w-40 items-center justify-center rounded border bg-white">
          {has ? <img src={`/api/public/tech/logo/${tech.id}?v=${encodeURIComponent(ver)}`} alt="Logo" className="max-h-14 max-w-36 object-contain" />
            : <span className="text-xs text-muted-foreground">Logo de Omnisync</span>}
        </div>
        <label className="cursor-pointer">
          <input type="file" accept="image/png,image/jpeg,image/webp" className="hidden"
            onChange={(e) => { const f = e.target.files?.[0]; if (f) upload.mutate(f); e.target.value = ""; }} />
          <span className="inline-flex h-9 items-center rounded-md border px-3 text-sm">{upload.isPending ? "Subiendo…" : has ? "Cambiar logo" : "Subir logo"}</span>
        </label>
        {has && <Button size="sm" variant="ghost" onClick={() => remove.mutate()} disabled={remove.isPending}>Quitar</Button>}
      </div>
      <p className="text-xs text-muted-foreground">PNG, JPG o WEBP de menos de 1 MB, mejor horizontal y con fondo blanco o transparente. La app lo toma al iniciar sesión, sin reinstalar.</p>
    </div>
  );
}

function TechDialog({ open, tech, onClose }: { open: boolean; tech: any | null; onClose: () => void }) {
  const qc = useQueryClient();
  const [f, setF] = useState<any>({});
  const [umDevice, setUmDevice] = useState<string>("");
  const [orgTab, setOrgTab] = useState(0);
  useEffect(() => {
    if (!open) return;
    setF({
      name: tech?.name || "", username: tech?.username || "", password: "", pppoe_password: "", active: tech?.active ?? true,
      um_customer: tech?.um_customer || "", ip_ranges: tech?.ip_ranges || "",
      orgs: ((tech?.orgs && tech.orgs.length) ? tech.orgs
        : (tech?.crm_org_id || (tech?.plan_map || []).length) ? [{ org_id: tech?.crm_org_id ?? null, org_name: tech?.crm_org_name || "", plan_map: tech?.plan_map || [] }] : []) as OrgRow[],
      can_kits: !!tech?.can_kits, fee_pct: tech?.fee_pct == null ? "" : String(Number(tech.fee_pct)), return_point: tech?.return_point || "",
      antennas: (tech?.antennas || []).map((a: any) => ({ ...a, pass: "" })),
      can_payments: !!tech?.can_payments, payment_orgs: (tech?.payment_orgs || []) as number[],
    });
    setUmDevice(tech?.um_device_id || "");
    setOrgTab(0);
  }, [open, tech]);
  const { data: opt, isLoading } = useQuery({
    queryKey: ["techs-options", umDevice],
    queryFn: () => techsApi.options(umDevice || undefined),
    enabled: open,
  });
  useEffect(() => { if (opt?.um?.device_id && !umDevice) setUmDevice(opt.um.device_id); }, [opt, umDevice]);
  const detectUm = useMutation({
    mutationFn: () => techsApi.detectUm(),
    onSuccess: (r: any) => {
      const n = r?.um_devices?.length || 0;
      if (n) toast.success(`User Manager detectado en ${r.um_devices.map((d: any) => d.name).join(", ")}`);
      else toast.warning(`Revisé ${r?.checked || 0} router(es) y ninguno tiene User Manager`);
      if (r?.failed?.length) toast.error(`Sin respuesta: ${r.failed.join(", ")}`);
      qc.invalidateQueries({ queryKey: ["techs-options"] });
    },
    onError: (e: any) => toast.error(e?.message || "No se pudo detectar"),
  });

  const customer = opt?.um?.customers?.find((c: any) => c.login === f.um_customer);
  // Solo los perfiles asignados al customer; si no tiene, los que usan sus clientes (Danilo_Diaz usa los SRN de surandes)
  const profileOptions: { name: string; own: boolean }[] = useMemo(() => {
    const all: { name: string; owner: string }[] = opt?.um?.profiles || [];
    const out: { name: string; own: boolean }[] = all.filter((p) => p.owner === f.um_customer).map((p) => ({ name: p.name, own: true }));
    // Sin perfiles propios: los que ya usan sus clientes
    if (!out.length) {
      for (const u of (customer?.used || []) as { name: string }[]) {
        if (!out.some((o) => o.name === u.name) && all.some((p) => p.name === u.name)) out.push({ name: u.name, own: false });
      }
    }
    for (const o of (f.orgs as OrgRow[] | undefined) || []) {
      for (const m of o.plan_map || []) {
        if (m.profile && !out.some((x) => x.name === m.profile)) out.push({ name: m.profile, own: false });
      }
    }
    return out;
  }, [opt, f.um_customer, customer, f.orgs]);
  const orgs: OrgRow[] = (f.orgs as OrgRow[] | undefined) || [];
  const curOrg: OrgRow | undefined = orgs[Math.min(orgTab, Math.max(0, orgs.length - 1))];
  const curIdx = curOrg ? orgs.indexOf(curOrg) : -1;
  const plans: any[] = (opt?.plans || []).filter((p: any) => !curOrg?.org_id || p.organizationId == null || p.organizationId === curOrg.org_id);
  const profileOf = (planId: number) => curOrg?.plan_map?.find((m) => m.plan_id === planId)?.profile || "";
  const setProfile = (plan: any, profile: string) => {
    if (!curOrg) return;
    const rest = (curOrg.plan_map || []).filter((m) => m.plan_id !== plan.id);
    const next = { ...curOrg, plan_map: profile ? [...rest, { plan_id: plan.id, plan_name: plan.name, profile }] : rest };
    setF({ ...f, orgs: orgs.map((o, i) => (i === curIdx ? next : o)) });
  };
  const toggleOrg = (o: any) => {
    const has = orgs.some((x) => x.org_id === o.id);
    const next = has ? orgs.filter((x) => x.org_id !== o.id) : [...orgs, { org_id: o.id, org_name: o.name, plan_map: [] }];
    setF({ ...f, orgs: next });
    if (!has) setOrgTab(next.length - 1); else setOrgTab(0);
  };
  const pickCustomer = (login: string) => {
    const c = opt?.um?.customers?.find((x: any) => x.login === login);
    const suggested = (c?.nets || []).filter((n: any) => n.count >= 3).map((n: any) => `${n.net}.0/24`).join(", ");
    setF({ ...f, um_customer: login, ip_ranges: f.ip_ranges || suggested });
  };

  const save = useMutation({
    mutationFn: () => {
      const body = { ...f, um_device_id: umDevice || null };
      return tech ? techsApi.update(tech.id, body) : techsApi.create(body);
    },
    onSuccess: () => {
      toast.success(tech ? "Técnico actualizado" : "Técnico creado");
      qc.invalidateQueries({ queryKey: ["techs"] });
      onClose();
    },
    onError: (e: any) => toast.error(e?.message || "No se pudo guardar"),
  });

  return (
    <Dialog open={open} onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="max-w-3xl max-h-[90vh] overflow-y-auto">
        <DialogHeader>
          <DialogTitle>{tech ? `Editar a ${tech.name}` : "Nuevo técnico"}</DialogTitle>
          <DialogDescription>
            El técnico entra con este usuario a la app Omnisync Técnico. Sus clientes se crean en su customer del User Manager, con IP de
            sus rangos y en su organización del CRM.
          </DialogDescription>
        </DialogHeader>

        {opt?.errors?.length > 0 && (
          <div className="space-y-1 rounded-md border border-amber-500/30 bg-amber-500/10 p-2 text-xs text-amber-700 dark:text-amber-400">
            {opt.errors.map((e: string, i: number) => <div key={i} className="flex gap-2"><AlertTriangle className="h-4 w-4 shrink-0" /> {e}</div>)}
          </div>
        )}

        <div className="grid gap-4 md:grid-cols-2">
          <div className="space-y-1.5"><Label>Nombre</Label><Input value={f.name || ""} onChange={(e) => setF({ ...f, name: e.target.value })} /></div>
          <div className="space-y-1.5"><Label>Usuario para la app</Label>
            <Input value={f.username || ""} onChange={(e) => setF({ ...f, username: e.target.value.toLowerCase() })} placeholder="ej. tecnico.loma" /></div>
          <div className="space-y-1.5"><Label>{tech ? "Nueva contraseña (vacío = no cambiar)" : "Contraseña"}</Label>
            <Input type="password" autoComplete="new-password" value={f.password || ""} onChange={(e) => setF({ ...f, password: e.target.value })} /></div>
          <div className="flex items-end gap-2 pb-2"><Switch checked={!!f.active} onCheckedChange={(v) => setF({ ...f, active: v })} /> <span className="text-sm">Activo</span></div>
        </div>

        <div className="grid gap-4 rounded-md border p-3 md:grid-cols-[160px_1fr]">
          <div className="space-y-1.5"><Label>Comisión por kit (%)</Label>
            <Input inputMode="decimal" value={f.fee_pct ?? ""} onChange={(e) => setF({ ...f, fee_pct: e.target.value.replace(",", ".").replace(/[^0-9.]/g, "") })} placeholder="General" /></div>
          <div className="space-y-1.5"><Label>Punto de entrega de antenas</Label>
            <Input value={f.return_point || ""} onChange={(e) => setF({ ...f, return_point: e.target.value })} placeholder="la tienda de la plaza, Tambo" /></div>
          <p className="text-xs text-muted-foreground md:col-span-2">
            Comisión vacía = la general de Kits → Ajustes; 0 = contratado, sin comisión. El punto de entrega sale en el mensaje para pedir la antena prestada.
          </p>
        </div>

        {tech?.id && <TechLogo tech={tech} />}

        <div className="space-y-2 rounded-md border p-3">
          <div className="text-sm font-semibold">Acceso a sus antenas</div>
          <p className="text-xs text-muted-foreground">
            Usuario y clave de la configuración inicial con la que este técnico deja las antenas. La app los prueba primero; después los generales
            de Kits → Ajustes y los de fábrica. En MikroTik solo importa el puerto de la API (el de Winbox no).
          </p>
          {(f.antennas || []).map((a: any, i: number) => {
            const set = (k: string, v: any) => setF({ ...f, antennas: f.antennas.map((x: any, j: number) => (j === i ? { ...x, [k]: v } : x)) });
            return (
              <div key={i} className="grid grid-cols-2 gap-2 md:grid-cols-[110px_1fr_1fr_1fr_90px_auto]">
                <Select value={a.brand} onValueChange={(v) => set("brand", v)}>
                  <SelectTrigger><SelectValue /></SelectTrigger>
                  <SelectContent>
                    <SelectItem value="mikrotik">MikroTik</SelectItem>
                    <SelectItem value="ubiquiti">Ubiquiti</SelectItem>
                  </SelectContent>
                </Select>
                <Input value={a.ip || ""} onChange={(e) => set("ip", e.target.value.trim())} placeholder="IP de la antena" />
                <Input value={a.user || ""} onChange={(e) => set("user", e.target.value)} placeholder="Usuario" autoComplete="off" />
                <Input type="password" autoComplete="new-password" value={a.pass || ""} onChange={(e) => set("pass", e.target.value)}
                  placeholder={a.pass_set ? "Guardada" : "Clave"} />
                <Input value={a.brand === "mikrotik" ? String(a.api_port ?? 8728) : "—"} disabled={a.brand !== "mikrotik"}
                  onChange={(e) => set("api_port", e.target.value.replace(/[^0-9]/g, ""))} placeholder="API" title="Puerto de la API" />
                <Button size="icon" variant="ghost" onClick={() => setF({ ...f, antennas: f.antennas.filter((_: any, j: number) => j !== i) })}>
                  <Trash2 className="h-4 w-4" />
                </Button>
              </div>
            );
          })}
          {(f.antennas || []).length < 6 && (
            <Button size="sm" variant="outline" onClick={() => setF({
              ...f, antennas: [...(f.antennas || []), { brand: "mikrotik", ip: "192.168.88.1", user: "", pass: "", api_port: 8728 }],
            })}>
              <Plus className="mr-1.5 h-4 w-4" /> Agregar datos de antena
            </Button>
          )}
        </div>

        <div className="space-y-3 rounded-md border p-3">
          <div className="text-sm font-semibold">User Manager</div>
          <div className="grid gap-4 md:grid-cols-2">
            <div className="space-y-1.5">
              <Label>Router con User Manager</Label>
              <div className="flex gap-2">
                <Select value={umDevice || NONE} onValueChange={(v) => setUmDevice(v === NONE ? "" : v)}>
                  <SelectTrigger><SelectValue placeholder="Elegir" /></SelectTrigger>
                  <SelectContent>
                    {(opt?.um_devices || []).map((d: any) => <SelectItem key={d.id} value={d.id}>{d.name}</SelectItem>)}
                    {!opt?.um_devices?.length && <SelectItem value={NONE} disabled>Ninguno detectado</SelectItem>}
                  </SelectContent>
                </Select>
                <Button type="button" variant="outline" disabled={detectUm.isPending} onClick={() => detectUm.mutate()}
                  title="Revisa ahora los routers de este ISP">
                  {detectUm.isPending ? <Loader2 className="h-4 w-4 animate-spin" /> : <RotateCw className="h-4 w-4" />}
                  <span className="ml-1">Detectar</span>
                </Button>
              </div>
            </div>
            <div className="space-y-1.5">
              <Label>Customer del técnico</Label>
              <Select value={f.um_customer || NONE} onValueChange={(v) => pickCustomer(v === NONE ? "" : v)}>
                <SelectTrigger><SelectValue placeholder={isLoading ? "Cargando…" : "Elegir"} /></SelectTrigger>
                <SelectContent>
                  {(opt?.um?.customers || []).map((c: any) => (
                    <SelectItem key={c.login} value={c.login}>{c.login} · {c.users} usuarios</SelectItem>
                  ))}
                  {f.um_customer && !customer && <SelectItem value={f.um_customer}>{f.um_customer}</SelectItem>}
                </SelectContent>
              </Select>
            </div>
          </div>
          <div className="space-y-1.5">
            <Label>Rangos de IP de sus clientes</Label>
            <Input value={f.ip_ranges || ""} onChange={(e) => setF({ ...f, ip_ranges: e.target.value })} placeholder="192.168.90.0/24, 192.168.91.0/24" />
            {customer?.nets?.length > 0 && (
              <p className="text-xs text-muted-foreground">
                Hoy usa: {customer.nets.map((n: any) => `${n.net}.x (${n.count})`).join(", ")}. Omnisync da la siguiente IP libre revisando todo el User Manager.
              </p>
            )}
          </div>
          <div className="space-y-1.5">
            <Label>Contraseña PPPoE de sus clientes</Label>
            <Input type="password" autoComplete="new-password" value={f.pppoe_password || ""}
              onChange={(e) => setF({ ...f, pppoe_password: e.target.value })}
              placeholder={tech?.pppoe_pass_set ? "Guardada (vacío = no cambiar)" : "Vacío = una al azar por cliente"} />
            <p className="text-xs text-muted-foreground">
              {tech?.pppoe_pass_set
                ? "Todos sus clientes nuevos quedan con la contraseña guardada. Escribe - (un guion) para volver a una al azar por cliente."
                : "Si usas la misma contraseña para todos, escríbela aquí. Se guarda cifrada y no se vuelve a mostrar."}
            </p>
          </div>
        </div>

        <div className="space-y-3 rounded-md border p-3">
          <div className="text-sm font-semibold">CRM</div>
          <div className="space-y-1.5">
            <Label>Organizaciones donde instala</Label>
            <p className="text-xs text-muted-foreground">Marca una o varias. Cada una tiene sus planes y perfiles abajo, en su pestaña.</p>
            <div className="flex flex-wrap gap-3">
              {(opt?.organizations || []).map((o: any) => (
                <label key={o.id} className="flex items-center gap-1.5 text-sm">
                  <input type="checkbox" checked={orgs.some((x) => x.org_id === o.id)} onChange={() => toggleOrg(o)} />
                  {o.name}
                </label>
              ))}
              {orgs.filter((x) => x.org_id && !(opt?.organizations || []).some((o: any) => o.id === x.org_id)).map((x) => (
                <label key={x.org_id} className="flex items-center gap-1.5 text-sm text-muted-foreground">
                  <input type="checkbox" checked onChange={() => toggleOrg({ id: x.org_id, name: x.org_name })} />
                  {x.org_name || `#${x.org_id}`}
                </label>
              ))}
            </div>
          </div>
          <div className="flex items-center gap-2 rounded-md border border-dashed p-2">
            <Switch checked={!!f.can_kits} onCheckedChange={(v) => setF({ ...f, can_kits: v })} />
            <span className="text-sm font-medium">Puede crear kits desde la app</span>
            <span className="text-xs text-muted-foreground">(crea el cliente y le da el código para que él mismo instale)</span>
          </div>
          <div className="space-y-2 rounded-md border border-dashed p-2">
            <div className="flex items-center gap-2">
              <Switch checked={!!f.can_payments} onCheckedChange={(v) => setF({ ...f, can_payments: v })} />
              <span className="text-sm font-medium">Puede registrar pagos desde la app</span>
            </div>
            {f.can_payments && (
              <div className="space-y-1">
                <p className="text-xs text-muted-foreground">
                  Los pagos entran directo al CRM y se aplican a las facturas. Solo puede buscar clientes de estas organizaciones
                  (si no marcas ninguna, la del técnico):
                </p>
                <div className="flex flex-wrap gap-3">
                  {(opt?.organizations || []).map((o: any) => {
                    const on = (f.payment_orgs || []).includes(o.id);
                    return (
                      <label key={o.id} className="flex items-center gap-1.5 text-sm">
                        <input type="checkbox" checked={on} onChange={() => setF({
                          ...f, payment_orgs: on ? f.payment_orgs.filter((x: number) => x !== o.id) : [...(f.payment_orgs || []), o.id],
                        })} />
                        {o.name}
                      </label>
                    );
                  })}
                </div>
              </div>
            )}
          </div>
          <div className="space-y-1.5">
            <Label>Planes que puede vender y su perfil en el User Manager</Label>
            {!orgs.length && <p className="text-xs text-muted-foreground">Marca primero una organización.</p>}
            {orgs.length > 0 && (
              <div className="flex flex-wrap gap-1 border-b">
                {orgs.map((o, i) => (
                  <button key={`${o.org_id}-${i}`} type="button" onClick={() => setOrgTab(i)}
                    className={`rounded-t-md px-3 py-1.5 text-sm ${i === curIdx ? "border border-b-0 bg-background font-semibold" : "text-muted-foreground"}`}>
                    {o.org_name || (o.org_id ? `#${o.org_id}` : "Sin organización")} ({(o.plan_map || []).length})
                  </button>
                ))}
              </div>
            )}
            {curOrg && !plans.length && <p className="text-xs text-muted-foreground">Sin planes: revisa la conexión con UISP.</p>}
            <div className="divide-y rounded-md border">
              {curOrg && plans.map((p: any) => (
                <div key={p.id} className="flex flex-wrap items-center justify-between gap-2 p-2 text-sm">
                  <div>
                    <div className="font-medium">{p.name}</div>
                    <div className="text-xs text-muted-foreground">
                      {p.download ? `${p.download}/${p.upload ?? "?"} Mbps` : ""}{p.price != null ? ` · $${Number(p.price).toLocaleString("es-CO")}` : ""}
                    </div>
                  </div>
                  <Select value={profileOf(p.id) || NONE} onValueChange={(v) => setProfile(p, v === NONE ? "" : v)}>
                    <SelectTrigger className="w-56"><SelectValue placeholder="No lo vende" /></SelectTrigger>
                    <SelectContent>
                      <SelectItem value={NONE}>No lo vende</SelectItem>
                      {profileOptions.map((o) => <SelectItem key={o.name} value={o.name}>{o.name}{o.own ? "" : " (lo usan sus clientes)"}</SelectItem>)}
                    </SelectContent>
                  </Select>
                </div>
              ))}
            </div>
          </div>
        </div>

        <DialogFooter>
          <Button variant="outline" onClick={onClose}>Cancelar</Button>
          <Button onClick={() => save.mutate()} disabled={save.isPending}>
            {save.isPending ? <Loader2 className="mr-2 h-4 w-4 animate-spin" /> : <Save className="mr-2 h-4 w-4" />} Guardar
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

const APK_URL = `${window.location.origin}/descargas/omnisync-tecnico.apk`;

function AppCard() {
  const msg = `Descarga la app Omnisync Técnico para registrar clientes: ${APK_URL}`;
  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2 text-lg"><Smartphone className="h-5 w-5 text-primary" /> App Omnisync Técnico</CardTitle>
        <CardDescription>El técnico la instala desde este enlace y entra con el usuario y la contraseña que le creas abajo.</CardDescription>
      </CardHeader>
      <CardContent className="flex flex-wrap items-center gap-2">
        <code className="rounded bg-muted px-2 py-1 text-xs">{APK_URL}</code>
        <Button size="sm" variant="outline" onClick={() => { navigator.clipboard.writeText(APK_URL); toast.success("Enlace copiado"); }}>
          <Copy className="mr-1.5 h-4 w-4" /> Copiar
        </Button>
        <Button size="sm" variant="outline" onClick={() => window.open(`https://wa.me/?text=${encodeURIComponent(msg)}`, "_blank")}>
          <MessageCircle className="mr-1.5 h-4 w-4" /> WhatsApp
        </Button>
      </CardContent>
    </Card>
  );
}

const STEP_LABEL: Record<string, string> = {
  um: "User Manager", crm_client: "Cliente CRM", crm_service: "Servicio", nms_device: "Antena UISP", docs: "Fotos",
};
const STATUS: Record<string, { label: string; cls: string }> = {
  online: { label: "Conectado", cls: "bg-emerald-500/15 text-emerald-700 dark:text-emerald-400" },
  pending: { label: "Esperando PPPoE", cls: "bg-sky-500/15 text-sky-700 dark:text-sky-400" },
  error: { label: "Incompleto", cls: "bg-amber-500/15 text-amber-700 dark:text-amber-400" },
  creating: { label: "Creando", cls: "bg-muted text-muted-foreground" },
};

function PaymentsCard() {
  const { data: pays = [], isLoading } = useQuery({ queryKey: ["tech-pays"], queryFn: () => techsApi.payments(), refetchInterval: 60_000 });
  const money = (n: any) => "$" + Math.round(Number(n || 0)).toLocaleString("es-CO");
  if (!isLoading && !pays.length) return null;
  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2 text-lg"><ClipboardList className="h-5 w-5 text-primary" /> Pagos recibidos por los técnicos</CardTitle>
        <CardDescription>Cada pago ya está en el CRM, aplicado a las facturas del cliente.</CardDescription>
      </CardHeader>
      <CardContent className="space-y-1.5">
        {isLoading && <p className="text-sm text-muted-foreground">Cargando…</p>}
        {pays.map((p: any) => (
          <div key={p.id} className="flex flex-wrap items-center justify-between gap-2 rounded-md border p-2 text-sm">
            <div>
              <span className="font-medium">{p.client_name}</span>
              {p.client_ident && <span className="text-muted-foreground"> · ID {p.client_ident}</span>}
              <div className="text-xs text-muted-foreground">
                {new Date(p.created_at).toLocaleString("es-CO", { dateStyle: "short", timeStyle: "short" })} · {p.tech_name} · {p.method_name}
                {p.outstanding_after != null ? ` · queda debiendo ${money(p.outstanding_after)}` : ""} · {p.ref}
              </div>
            </div>
            <span className="font-semibold">{money(p.amount)}</span>
          </div>
        ))}
      </CardContent>
    </Card>
  );
}

function RegistrationsCard() {
  const qc = useQueryClient();
  const { data: regs = [], isLoading } = useQuery({ queryKey: ["tech-regs"], queryFn: () => techsApi.registrations(), refetchInterval: 30_000 });
  const retry = useMutation({
    mutationFn: (id: string) => techsApi.retry(id),
    onSuccess: (d: any) => { d?.error ? toast.error(`Sigue faltando: ${d.error}`) : toast.success("Registro completo"); qc.invalidateQueries({ queryKey: ["tech-regs"] }); },
    onError: (e: any) => toast.error(e?.message || "No se pudo reintentar"),
  });
  const delReg = useMutation({
    mutationFn: (id: string) => techsApi.removeRegistration(id),
    onSuccess: (d: any) => { toast.success(d?.kit_cancelled ? "Registro borrado y kit anulado" : "Registro borrado"); qc.invalidateQueries({ queryKey: ["tech-regs"] }); },
    onError: (e: any) => toast.error(e?.message || "No se pudo borrar"),
  });
  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2 text-lg"><ClipboardList className="h-5 w-5 text-primary" /> Registros de los técnicos</CardTitle>
        <CardDescription>Cada cliente registrado desde la app: qué se creó y qué falta. Si algo falló, toca Reintentar; las pruebas se quitan con la papelera.</CardDescription>
      </CardHeader>
      <CardContent className="space-y-2">
        {isLoading && <p className="text-sm text-muted-foreground">Cargando…</p>}
        {!isLoading && !regs.length && <p className="text-sm text-muted-foreground">Todavía no hay registros.</p>}
        {regs.map((r: any) => {
          const st = STATUS[r.status] || STATUS.creating;
          const missing = Object.keys(STEP_LABEL).filter((k) => !r.steps?.[k]?.ok);
          return (
            <div key={r.id} className="space-y-1.5 rounded-md border p-3 text-sm">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="font-medium">{r.client?.first_name} {r.client?.last_name}</span>
                  <span className={`rounded px-1.5 py-0.5 text-[11px] font-medium ${st.cls}`}>{st.label}</span>
                  <span className="font-mono text-xs text-muted-foreground">{r.ref}</span>
                </div>
                <div className="flex items-center gap-1">
                  {missing.length > 0 && (
                    <Button size="sm" variant="outline" onClick={() => retry.mutate(r.id)} disabled={retry.isPending}>
                      {retry.isPending && retry.variables === r.id ? <Loader2 className="mr-1.5 h-4 w-4 animate-spin" /> : <RotateCw className="mr-1.5 h-4 w-4" />} Reintentar
                    </Button>
                  )}
                  <Button size="icon" variant="ghost" className="h-8 w-8 text-destructive" title="Borrar registro" disabled={delReg.isPending}
                    onClick={() => {
                      if (window.confirm(`¿Borrar el registro ${r.ref} de ${r.client?.first_name ?? ""} ${r.client?.last_name ?? ""}?\n\nSolo se quita de Omnisync (con sus fotos). El cliente del CRM, el usuario del User Manager y la antena en UISP NO se borran: hazlo allá si era una prueba.`)) delReg.mutate(r.id);
                    }}>
                    {delReg.isPending && delReg.variables === r.id ? <Loader2 className="h-4 w-4 animate-spin" /> : <Trash2 className="h-4 w-4" />}
                  </Button>
                </div>
              </div>
              <div className="text-xs text-muted-foreground">
                {new Date(r.created_at).toLocaleString("es-CO", { dateStyle: "short", timeStyle: "short" })} · {r.tech_name} · {r.plan_name}
                {r.pppoe_user ? ` · ${r.pppoe_user}` : ""}{r.ip ? ` · ${r.ip}` : ""}{r.mac ? ` · MAC ${r.mac}` : ""}
                {r.sector ? ` · ${r.sector}${r.signal != null ? ` ${r.signal} dBm` : ""}` : ""}
                {r.crm_client_id ? ` · cliente CRM #${r.crm_client_id}` : ""}
              </div>
              <div className="flex flex-wrap gap-1">
                {Object.entries(STEP_LABEL).map(([k, label]) => {
                  const s = r.steps?.[k];
                  return (
                    <span key={k} title={s?.info || "Sin intentar"}
                      className={`rounded border px-1.5 py-0.5 text-[11px] ${s?.ok ? "border-emerald-500/40 text-emerald-700 dark:text-emerald-400" : s ? "border-amber-500/40 text-amber-700 dark:text-amber-400" : "text-muted-foreground"}`}>
                      {s?.ok ? "✓" : s ? "✗" : "·"} {label}
                    </span>
                  );
                })}
              </div>
              {r.last_error && <p className="text-xs text-amber-700 dark:text-amber-400">{r.last_error}</p>}
            </div>
          );
        })}
      </CardContent>
    </Card>
  );
}

/** ¿El celular del técnico ya tiene los últimos sectores? La app los baja cada 3 horas y al abrirla. */
function SyncState({ t }: { t: any }) {
  if (!t.synced_at) return <div className="text-xs text-amber-600">La app todavía no ha sincronizado</div>;
  const d = new Date(t.synced_at);
  const hour = d.toLocaleTimeString("es-CO", { hour: "numeric", minute: "2-digit" });
  const when = d.toDateString() === new Date().toDateString() ? `hoy ${hour}` : `${d.toLocaleDateString("es-CO", { day: "numeric", month: "short" })} ${hour}`;
  const pend: string[] = t.sectors_pending || [];
  if (pend.length) {
    return (
      <div className="max-w-xs text-xs text-amber-600" title="Pídele que abra la app con internet antes de salir">
        ⚠️ Pendiente: no ha recibido {pend.join(", ")} (última vez {when})
      </div>
    );
  }
  return <div className="text-xs text-emerald-600">✅ Sincronizado {when} · {t.sectors_total} sector{t.sectors_total === 1 ? "" : "es"}</div>;
}

export default function Techs() {
  const qc = useQueryClient();
  const [editing, setEditing] = useState<any | null>(null);
  const [open, setOpen] = useState(false);
  const { data: techs = [], isLoading } = useQuery({ queryKey: ["techs"], queryFn: () => techsApi.list(), refetchInterval: 60_000 });
  const del = useMutation({
    mutationFn: (id: string) => techsApi.remove(id),
    onSuccess: () => { toast.success("Técnico eliminado"); qc.invalidateQueries({ queryKey: ["techs"] }); },
    onError: (e: any) => toast.error(e?.message || "No se pudo eliminar"),
  });

  return (
    <div className="min-h-screen bg-background">
      <Sidebar />
      <div className="space-y-6 p-4 md:ml-64 md:p-8">
        <header className="space-y-1">
          <h1 className="flex items-center gap-2 text-2xl font-bold"><HardHat className="h-6 w-6 text-primary" /> Técnicos</h1>
          <p className="text-sm text-muted-foreground">
            Quién registra clientes desde la app Omnisync Técnico: su customer del User Manager, sus rangos de IP, su organización del CRM y
            qué perfil corresponde a cada plan.
          </p>
        </header>

        <UispCard />

        <AppCard />

        <Card>
          <CardHeader className="flex-row items-start justify-between gap-4">
            <div>
              <CardTitle className="text-lg">Técnicos</CardTitle>
              <CardDescription>{techs.length} configurado{techs.length === 1 ? "" : "s"}</CardDescription>
            </div>
            <Button onClick={() => { setEditing(null); setOpen(true); }}><Plus className="mr-2 h-4 w-4" /> Nuevo técnico</Button>
          </CardHeader>
          <CardContent className="p-0">
            <div className="overflow-x-auto">
              <table className="w-full text-sm">
                <thead className="border-b bg-muted/40 text-left text-xs text-muted-foreground">
                  <tr>
                    <th className="px-3 py-2">Técnico</th>
                    <th className="px-3 py-2">User Manager</th>
                    <th className="px-3 py-2">Rangos de IP</th>
                    <th className="px-3 py-2">Organización</th>
                    <th className="px-3 py-2">Planes</th>
                    <th className="px-3 py-2"></th>
                  </tr>
                </thead>
                <tbody className="divide-y">
                  {techs.map((t: any) => (
                    <tr key={t.id}>
                      <td className="px-3 py-2">
                        <div className="flex items-center gap-2 font-medium">{t.name} {!t.active && <Badge variant="secondary">inactivo</Badge>}</div>
                        <div className="font-mono text-xs text-muted-foreground">{t.username}</div>
                        {t.active && <SyncState t={t} />}
                      </td>
                      <td className="px-3 py-2">{t.um_customer || <span className="text-amber-600">sin customer</span>}</td>
                      <td className="px-3 py-2 font-mono text-xs">{t.ip_ranges || <span className="font-sans text-amber-600">sin rangos</span>}</td>
                      <td className="px-3 py-2">{t.crm_org_name || <span className="text-amber-600">sin organización</span>}</td>
                      <td className="px-3 py-2 tabular-nums">{((t.orgs && t.orgs.length) ? t.orgs.reduce((a: number, o: any) => a + (o.plan_map || []).length, 0) : (t.plan_map || []).length)}</td>
                      <td className="px-3 py-2 text-right">
                        <div className="flex justify-end gap-1">
                          <Button size="icon" variant="ghost" onClick={() => { setEditing(t); setOpen(true); }} title="Editar"><Pencil className="h-4 w-4" /></Button>
                          <Button size="icon" variant="ghost" title="Eliminar"
                            onClick={() => { if (window.confirm(`¿Eliminar al técnico ${t.name}? Sus clientes ya creados no se tocan.`)) del.mutate(t.id); }}>
                            <Trash2 className="h-4 w-4" />
                          </Button>
                        </div>
                      </td>
                    </tr>
                  ))}
                  {!isLoading && !techs.length && (
                    <tr><td colSpan={6} className="px-3 py-8 text-center text-muted-foreground">Todavía no hay técnicos.</td></tr>
                  )}
                </tbody>
              </table>
            </div>
          </CardContent>
        </Card>

        <PcProgramCard />

        <RegistrationsCard />

        <PaymentsCard />
      </div>
      <TechDialog open={open} tech={editing} onClose={() => setOpen(false)} />
    </div>
  );
}
