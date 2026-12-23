import { useEffect, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { installApi } from "@/lib/api-client";
import { readMacs, shrinkImage } from "@/lib/read-mac";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { toast } from "sonner";
import { Check, Copy, ImageUp, Loader2, MessageCircle, RotateCcw, Undo2, Wallet, X } from "lucide-react";

export const money = (n: any) => `$${Math.round(Number(n) || 0).toLocaleString("es-CO")}`;
const day = (iso?: string | null) => (iso ? new Date(iso).toLocaleDateString("es-CO", { dateStyle: "short" }) : "—");

export const waPhone = (p?: string | null) => {
  const d = String(p || "").replace(/\D/g, "");
  return d.length === 10 && d.startsWith("3") ? `57${d}` : d;
};

// ─── Datos de la comisión en el formulario ─────────────────────────────
export const EMPTY_FEE = { installer_kind: "client", installer_tech_id: "", installer_name: "", installer_phone: "", fee_price: "", fee_pct: "" };

export const feeFrom = (kit: any) => ({
  installer_kind: kit?.installer_kind || "client", installer_tech_id: kit?.installer_tech_id || "", installer_name: kit?.installer_name || "",
  installer_phone: kit?.installer_phone || "", fee_price: kit?.fee_price ?? "", fee_pct: kit?.fee_pct ?? "",
});

/** Quién instala, valor, porcentaje y lo que se le paga. */
export function FeeFields({ f, onChange, techs, locked, isNew }: { f: any; onChange: (patch: any) => void; techs: any[]; locked?: boolean; isNew?: boolean }) {
  const { data: s } = useQuery({ queryKey: ["install-settings"], queryFn: () => installApi.settings() });
  const general = Number(s?.fee_pct ?? 25);
  const pctOf = (kind: string, id: string) => {
    const own = kind === "tech" ? techs.find((t) => t.id === id)?.fee_pct : null;
    return own === null || own === undefined ? general : Number(own);
  };
  // Kit nuevo: arranca con el valor y el porcentaje de Ajustes
  useEffect(() => {
    if (isNew && s && f.fee_pct === "" && f.fee_price === "") onChange({ fee_price: s.fee_price ?? "", fee_pct: general });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isNew, s]);
  const pay = Math.round((Number(f.fee_price) || 0) * (Number(f.fee_pct) || 0) / 100);
  return (
    <div className="col-span-2 space-y-3 rounded-md border p-3">
      <div className="text-sm font-semibold">Instalación y comisión</div>
      <div className="grid grid-cols-2 gap-3">
        <div className="space-y-1">
          <Label>¿Quién instala?</Label>
          <Select value={f.installer_kind} disabled={locked} onValueChange={(v) => onChange({ installer_kind: v, installer_tech_id: "", fee_pct: pctOf(v, "") })}>
            <SelectTrigger><SelectValue /></SelectTrigger>
            <SelectContent>
              <SelectItem value="client">El cliente</SelectItem><SelectItem value="tech">Un técnico</SelectItem><SelectItem value="other">Otra persona</SelectItem>
            </SelectContent>
          </Select>
        </div>
        {f.installer_kind === "tech" && (
          <div className="space-y-1">
            <Label>Técnico que instala</Label>
            <Select value={f.installer_tech_id} disabled={locked} onValueChange={(v) => onChange({ installer_tech_id: v, fee_pct: pctOf("tech", v) })}>
              <SelectTrigger><SelectValue placeholder="Elegir" /></SelectTrigger>
              <SelectContent>{techs.map((t) => <SelectItem key={t.id} value={t.id}>{t.name}</SelectItem>)}</SelectContent>
            </Select>
          </div>
        )}
        {f.installer_kind === "other" && (
          <>
            <div className="space-y-1"><Label>Nombre</Label><Input value={f.installer_name} disabled={locked} onChange={(e) => onChange({ installer_name: e.target.value })} /></div>
            <div className="space-y-1"><Label>Teléfono</Label><Input value={f.installer_phone} disabled={locked} onChange={(e) => onChange({ installer_phone: e.target.value })} /></div>
          </>
        )}
      </div>
      <div className="grid grid-cols-3 gap-3">
        <div className="space-y-1">
          <Label>Valor instalación</Label>
          <Input inputMode="numeric" disabled={locked} value={f.fee_price === "" ? "" : Number(f.fee_price).toLocaleString("es-CO")} placeholder="0"
            onChange={(e) => { const d = e.target.value.replace(/\D/g, "").slice(0, 9); onChange({ fee_price: d === "" ? "" : Number(d) }); }} />
        </div>
        <div className="space-y-1">
          <Label>Comisión %</Label>
          <Input inputMode="decimal" disabled={locked} value={String(f.fee_pct)} onChange={(e) => onChange({ fee_pct: e.target.value.replace(",", ".").replace(/[^0-9.]/g, "") })} />
        </div>
        <div className="space-y-1">
          <Label>A pagar</Label>
          <div className="flex h-10 items-center rounded-md bg-muted px-3 text-sm font-semibold">{money(pay)}</div>
        </div>
      </div>
      <p className="text-xs text-muted-foreground">
        {locked ? "La comisión ya se aprobó: para cambiarla, devuélvela en la pestaña Comisiones."
          : "El valor incluye cable, router e instalación. La antena es prestada: se devuelve al retirar el servicio; el router y el cable quedan del cliente."}
      </p>
    </div>
  );
}

// ─── MAC de la antena ──────────────────────────────────────────────────
/** Pegar la MAC o leerla de un pantallazo; la persona siempre la confirma. */
export function MacField({ mac, onMac, photo, onPhoto, kit }: {
  mac: string; onMac: (v: string) => void; photo: string | null; onPhoto: (b64: string | null) => void; kit?: any;
}) {
  const [busy, setBusy] = useState(false);
  const [found, setFound] = useState<string[] | null>(null);
  const saved = useMutation({
    mutationFn: () => installApi.kitPhoto(kit.id),
    onSuccess: (r: any) => onView(`data:${r.mime};base64,${r.data}`),
    onError: (e: any) => toast.error(e?.message || "No se pudo abrir"),
  });
  const [view, onView] = useState<string | null>(null);
  useEffect(() => { setFound(null); onView(null); }, [kit?.id]);
  const take = async (file?: File | null) => {
    if (!file || !file.type.startsWith("image/")) return;
    setBusy(true); setFound(null);
    try { onPhoto(await shrinkImage(file)); } catch { toast.error("No se pudo abrir esa imagen: usa JPG o PNG"); setBusy(false); return; }
    try { setFound(await readMacs(file)); } catch { setFound([]); }
    setBusy(false);
  };
  const src = photo ? `data:image/jpeg;base64,${photo}` : view;
  return (
    <div className="col-span-2 space-y-2 rounded-md border p-3" onPaste={(e) => {
      const img = [...e.clipboardData.files].find((x) => x.type.startsWith("image/"));
      if (img) { e.preventDefault(); take(img); }
    }}>
      <Label>MAC de la antena prestada</Label>
      <div className="flex gap-2">
        <Input className="font-mono" value={mac} onChange={(e) => onMac(e.target.value.toUpperCase())} placeholder="Ej.: 48:A9:8A:…" />
        <label className="cursor-pointer">
          <input type="file" accept="image/*" className="hidden" onChange={(e) => { take(e.target.files?.[0]); e.target.value = ""; }} />
          <span className="inline-flex h-10 items-center whitespace-nowrap rounded-md border px-3 text-sm">
            {busy ? <Loader2 className="mr-2 h-4 w-4 animate-spin" /> : <ImageUp className="mr-2 h-4 w-4" />}{busy ? "Leyendo…" : "Pantallazo"}
          </span>
        </label>
      </div>
      {found && found.length > 0 && (
        <div className="space-y-1 rounded-md bg-muted p-2 text-sm">
          <div>Leí {found.length === 1 ? "esta MAC" : "estas MAC"}. Compárala con la imagen y tócala para usarla (ojo con 8 y B, 0 y D):</div>
          <div className="flex flex-wrap gap-2">
            {found.map((m) => (
              <Button key={m} type="button" size="sm" variant={mac === m ? "default" : "outline"} className="font-mono" onClick={() => onMac(m)}>
                {mac === m && <Check className="mr-1 h-4 w-4" />}{m}
              </Button>
            ))}
          </div>
        </div>
      )}
      {found && found.length === 0 && <p className="text-sm text-amber-600">No pude leer la MAC. Escríbela mirando la imagen; la imagen queda guardada igual.</p>}
      {src ? (
        <div className="flex items-start gap-2">
          <a href={src} target="_blank" rel="noreferrer" className="block overflow-hidden rounded border"><img src={src} alt="Imagen de la MAC" className="max-h-40" /></a>
          {photo && <Button type="button" size="icon" variant="ghost" title="Quitar imagen" onClick={() => { onPhoto(null); setFound(null); }}><X className="h-4 w-4" /></Button>}
        </div>
      ) : kit?.has_photo && <Button type="button" size="sm" variant="ghost" onClick={() => saved.mutate()} disabled={saved.isPending}>Ver la imagen guardada</Button>}
      <p className="text-xs text-muted-foreground">Pégala, o sube o pega (Ctrl+V) un pantallazo. Al instalar, Omnisync te avisa si pusieron otra antena.</p>
    </div>
  );
}

// ─── Etiquetas en la lista ─────────────────────────────────────────────
const FEE_STATE: Record<string, { label: string; cls: string }> = {
  earning: { label: "Por ganar", cls: "border-slate-400 text-slate-600" },
  waiting: { label: "En espera", cls: "border-blue-500 text-blue-600" },
  review: { label: "Por revisar", cls: "border-amber-500 text-amber-700" },
  approved: { label: "Por pagar", cls: "border-green-600 text-green-700" },
  paid: { label: "Pagada", cls: "border-green-600 bg-green-600 text-white" },
  none: { label: "No aplica", cls: "text-muted-foreground" },
};

export const LOAN: Record<string, { label: string; cls: string }> = {
  loaned: { label: "Prestada", cls: "text-muted-foreground" },
  requested: { label: "Por devolver", cls: "border-amber-500 text-amber-700" },
  postponed: { label: "Aplazada por seguridad", cls: "border-red-500 text-red-600" },
  returned: { label: "Devuelta", cls: "border-green-600 text-green-700" },
};

export function KitBadges({ k }: { k: any }) {
  const fee = FEE_STATE[k.fee?.state];
  return (
    <>
      {k.fee?.amount > 0 && fee && <Badge variant="outline" className={fee.cls}>Comisión {money(k.fee.amount)} · {fee.label}</Badge>}
      {k.mac_check === "ok" && <Badge variant="outline" className="border-green-600 text-green-700">Antena correcta</Badge>}
      {k.mac_check === "other" && <Badge className="bg-red-600" title={`Entregaste ${k.mac} y la app leyó ${(k.result?.macs || []).join(", ")}`}>Otra antena</Badge>}
      {k.loan_state !== "loaned" && <Badge variant="outline" className={LOAN[k.loan_state]?.cls} title={k.loan_note || ""}>Antena: {LOAN[k.loan_state]?.label}</Badge>}
    </>
  );
}

// ─── Antena en préstamo ────────────────────────────────────────────────
export function returnMessage(k: any, isp: string) {
  const name = k.client_name ? `, ${String(k.client_name).trim().split(/\s+/)[0]}` : "";
  const where = k.return_point ? `Puedes dejarla en ${k.return_point} o escribirnos` : "Escríbenos";
  return `Hola${name}. Tu servicio terminó y la antena es prestada, por eso debes devolverla. ${where} para acordar cómo recogerla, sin costo. Gracias. ${isp}`;
}

export function LoanDialog({ kit, ispName, onClose }: { kit: any | null; ispName: string; onClose: () => void }) {
  const qc = useQueryClient();
  const [state, setState] = useState("loaned");
  const [note, setNote] = useState("");
  const [msg, setMsg] = useState("");
  useEffect(() => { if (kit) { setState(kit.loan_state); setNote(kit.loan_note || ""); setMsg(returnMessage(kit, ispName)); } }, [kit, ispName]);
  const save = useMutation({
    mutationFn: (to: string) => installApi.kitLoan(kit.id, to, note),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["install-kits"] }),
    onError: (e: any) => toast.error(e?.message || "No se pudo guardar"),
  });
  const phone = waPhone(kit?.client_phone);
  const ask = () => {
    window.open(`https://wa.me/${phone}?text=${encodeURIComponent(msg)}`, "_blank");
    if (state === "loaned") { setState("requested"); save.mutate("requested"); }
  };
  return (
    <Dialog open={!!kit} onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="max-w-lg">
        <DialogHeader>
          <DialogTitle>Antena prestada · {kit?.client_name || kit?.code}</DialogTitle>
          <DialogDescription>{kit?.model || (kit?.brand === "mikrotik" ? "MikroTik" : "Ubiquiti")}{kit?.mac ? ` · MAC ${kit.mac}` : " · sin MAC anotada"}</DialogDescription>
        </DialogHeader>
        <div className="space-y-3">
          <div className="space-y-1">
            <Label>Estado</Label>
            <Select value={state} onValueChange={setState}>
              <SelectTrigger><SelectValue /></SelectTrigger>
              <SelectContent>{Object.entries(LOAN).map(([k, v]) => <SelectItem key={k} value={k}>{v.label}</SelectItem>)}</SelectContent>
            </Select>
            {kit?.loan_at && <p className="text-xs text-muted-foreground">Último cambio: {day(kit.loan_at)}</p>}
          </div>
          <div className="space-y-1"><Label>Nota (solo la ves tú)</Label><Input value={note} onChange={(e) => setNote(e.target.value)} placeholder="Quién la recibió, o cuándo volver a pedirla" /></div>
          {state !== "returned" && (
            <div className="space-y-2 rounded-md border p-3">
              <div className="text-sm font-semibold">Pedir la antena</div>
              <textarea className="h-28 w-full rounded-md border bg-background p-2 text-sm" value={msg} onChange={(e) => setMsg(e.target.value)} />
              {!kit?.return_point && <p className="text-xs text-muted-foreground">El punto de entrega se pone en la ficha del técnico o zona.</p>}
              <div className="flex flex-wrap gap-2">
                <Button size="sm" disabled={!phone} onClick={ask}><MessageCircle className="mr-2 h-4 w-4" /> Abrir mi WhatsApp</Button>
                <Button size="sm" variant="outline" onClick={() => navigator.clipboard.writeText(msg).then(() => toast.success("Copiado"))}><Copy className="mr-2 h-4 w-4" /> Copiar</Button>
              </div>
              <p className="text-xs text-muted-foreground">{phone ? "Omnisync no envía nada solo: se abre tu WhatsApp con el mensaje escrito." : "Este kit no tiene teléfono del cliente."}</p>
            </div>
          )}
        </div>
        <DialogFooter><Button disabled={save.isPending} onClick={() => save.mutate(state, { onSuccess: () => { toast.success("Antena actualizada"); onClose(); } })}>Guardar</Button></DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

// ─── Comisiones ────────────────────────────────────────────────────────
const who = (k: any) => (k.installer_kind === "tech" ? k.installer_tech_name || "Técnico borrado"
  : k.installer_kind === "other" ? k.installer_name : k.client_name || k.pppoe_user || k.code);
const WHO_KIND: Record<string, string> = { client: "cliente", tech: "técnico", other: "otra persona" };

function Signal({ fee }: { fee: any }) {
  if (fee.signal == null) return <span className="text-muted-foreground">sin señal anotada</span>;
  if (!fee.signal_ok) return <span className="text-red-600">❌ {fee.signal} dBm, débil</span>;
  return fee.signal >= -65 ? <span className="text-green-700">✅ {fee.signal} dBm, buena</span> : <span className="text-amber-700">⚠️ {fee.signal} dBm, aceptable</span>;
}

export function FeesTab() {
  const qc = useQueryClient();
  const { data: list = [], isLoading } = useQuery({ queryKey: ["install-fees"], queryFn: () => installApi.fees() });
  const set = useMutation({
    mutationFn: ({ id, to }: { id: string; to: string }) => installApi.kitFee(id, to),
    onSuccess: () => { qc.invalidateQueries({ queryKey: ["install-fees"] }); qc.invalidateQueries({ queryKey: ["install-kits"] }); },
    onError: (e: any) => toast.error(e?.message || "No se pudo cambiar"),
  });
  const by = (st: string) => list.filter((k: any) => k.fee.state === st);
  const sum = (l: any[]) => l.reduce((n, k) => n + k.fee.amount, 0);
  const groups: [string, string][] = [["approved", "Por pagar"], ["review", "Por revisar"], ["waiting", "En espera"], ["paid", "Pagadas"], ["none", "No aplica"]];
  const approve = (k: any) => {
    const warn = [
      k.fee.state === "waiting" && `lleva ${k.fee.days} de ${k.fee.min_days} días`,
      k.fee.signal_ok === false && `la señal es débil (${k.fee.signal} dBm)`,
      k.mac_check === "other" && "se instaló otra antena",
    ].filter(Boolean);
    if (!warn.length || confirm(`Ojo: ${warn.join(", ")}. ¿Aprobar la comisión de ${who(k)}?`)) set.mutate({ id: k.id, to: "approved" });
  };
  return (
    <Card>
      <CardHeader>
        <CardTitle className="text-base">Comisiones</CardTitle>
        <CardDescription>Lo que debes por instalar los kits. Omnisync lleva la cuenta: el pago lo haces tú y luego lo marcas.</CardDescription>
        <div className="grid grid-cols-3 gap-2 pt-2 text-sm">
          {groups.slice(0, 3).map(([st, label]) => (
            <div key={st} className="rounded-md border p-2"><div className="text-muted-foreground">{label}</div><div className="text-lg font-bold">{money(sum(by(st)))}</div></div>
          ))}
        </div>
      </CardHeader>
      <CardContent className="space-y-4">
        {!isLoading && !list.length && <p className="text-sm text-muted-foreground">Todavía no hay comisiones. Aparecen cuando se instala un kit que tenga valor y porcentaje.</p>}
        {groups.map(([st, label]) => by(st).length > 0 && (
          <div key={st}>
            <h4 className="mb-1 text-sm font-semibold">{label} ({by(st).length})</h4>
            <div className="divide-y rounded-md border">
              {by(st).map((k: any) => (
                <div key={k.id} className="flex flex-wrap items-center justify-between gap-2 p-3 text-sm">
                  <div className="space-y-0.5">
                    <div><b>{who(k)}</b> <span className="text-muted-foreground">({WHO_KIND[k.installer_kind]}) · kit {k.code}{k.installer_kind !== "client" && k.client_name ? ` de ${k.client_name}` : ""}</span></div>
                    <div className="text-muted-foreground">
                      {money(k.fee_price)} × {k.fee_pct} % · instalado {day(k.done_at)}
                      {st === "paid" ? ` · pagada ${day(k.fee_at)}` : st === "waiting" ? ` · día ${k.fee.days} de ${k.fee.min_days}` : ""} · <Signal fee={k.fee} />
                      {k.mac_check === "other" && <span className="text-red-600"> · otra antena</span>}
                    </div>
                  </div>
                  <div className="flex items-center gap-1">
                    <span className="mr-2 text-base font-bold">{money(k.fee.amount)}</span>
                    {(st === "review" || st === "waiting") && <>
                      <Button size="sm" variant={st === "review" ? "default" : "outline"} disabled={set.isPending} onClick={() => approve(k)}><Check className="mr-1 h-4 w-4" /> Aprobar</Button>
                      <Button size="sm" variant="ghost" disabled={set.isPending} onClick={() => confirm(`¿Quitar la comisión de ${who(k)}? Queda abajo, en No aplica, por si quieres devolverla.`) && set.mutate({ id: k.id, to: "none" })}>No aplica</Button>
                    </>}
                    {st === "approved" && <>
                      <Button size="sm" disabled={set.isPending} onClick={() => confirm(`¿Ya le pagaste ${money(k.fee.amount)} a ${who(k)}?`) && set.mutate({ id: k.id, to: "paid" })}><Wallet className="mr-1 h-4 w-4" /> Ya la pagué</Button>
                      <Button size="icon" variant="ghost" title="Devolver a revisión" onClick={() => set.mutate({ id: k.id, to: "auto" })}><Undo2 className="h-4 w-4" /></Button>
                    </>}
                    {st === "none" && <Button size="sm" variant="ghost" onClick={() => set.mutate({ id: k.id, to: "auto" })}><Undo2 className="mr-1 h-4 w-4" /> Devolver</Button>}
                    {st === "paid" && <Button size="icon" variant="ghost" title="Deshacer el pago" onClick={() => confirm("¿Deshacer? Vuelve a revisión.") && set.mutate({ id: k.id, to: "auto" })}><RotateCcw className="h-4 w-4" /></Button>}
                  </div>
                </div>
              ))}
            </div>
          </div>
        ))}
      </CardContent>
    </Card>
  );
}
