import { useEffect, useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { installApi } from "@/lib/api-client";
import { savePdf } from "@/components/kits/SignAgreement";
import { waPhone } from "@/components/kits/KitFee";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import { toast } from "sonner";
import { Copy, FileDown, MessageCircle, RotateCcw } from "lucide-react";

const fmt = (iso?: string | null) => (iso ? new Date(iso).toLocaleString("es-CO", { dateStyle: "short", timeStyle: "short" }) : "—");
export const kitUrl = (code: string) => `${window.location.origin}/kit/${code}`;

/** Mensaje para el cliente. Con firma, primero lee y firma en el enlace; ahí mismo sigue con la app. */
export function kitMessage(code: string, client: string, isp: string, sign: boolean) {
  if (sign) {
    return `Hola ${client}, para recibir tu internet de ${isp} abre este enlace, lee el acuerdo y fírmalo con el dedo:\n${kitUrl(code)}\n\n` +
      `Cuando recibas la antena, abre el mismo enlace donde tengas internet para descargar la app y tu kit. Después puedes instalar aunque allá no haya señal.`;
  }
  return `Hola ${client}, este es el código para instalar tu internet de ${isp}: *${code}*\n\n` +
    `Abre este enlace donde tengas internet, descarga la app y toca "Abrir mi kit en la app":\n${kitUrl(code)}\n\n` +
    `La app te pide la ubicación (enciende el GPS) y te guía para apuntar la antena.`;
}

/** Firma y descarga en la lista: dicen si el kit ya se puede entregar. */
export function SignBadges({ k }: { k: any }) {
  if (k.status === "done" || k.status === "cancelled") {
    return k.signed_at ? <Badge variant="outline" className="border-green-600 text-green-700">Firmado</Badge> : null;
  }
  return (
    <>
      {k.sign_required && !k.signed_at && <Badge className="bg-amber-600">Falta firmar: no enviar todavía</Badge>}
      {k.signed_at && (k.sign_stale
        ? <Badge className="bg-red-600" title="La MAC del kit ya no es la del acuerdo. Pide la firma otra vez.">Cambió la antena: firmar de nuevo</Badge>
        : <Badge variant="outline" className="border-green-600 text-green-700">Firmado: listo para enviar</Badge>)}
      {k.pppoe_user && (k.downloaded_at
        ? <Badge variant="outline" className="border-green-600 text-green-700">Descargado</Badge>
        : <Badge variant="outline" className="text-muted-foreground">Falta descargar</Badge>)}
    </>
  );
}

export function LinkDialog({ kit, ispName, onClose }: { kit: any | null; ispName: string; onClose: () => void }) {
  const qc = useQueryClient();
  const msg = kit ? kitMessage(kit.code, String(kit.client_name || "").trim().split(/\s+/)[0], ispName, kit.sign_required && !kit.signed_at) : "";
  const pdf = useMutation({
    mutationFn: () => installApi.kitAgreement(kit.id),
    onSuccess: (r: any) => savePdf(r.data, `acuerdo-${kit.code}.pdf`),
    onError: (e: any) => toast.error(e?.message || "No se pudo abrir"),
  });
  const again = useMutation({
    mutationFn: () => installApi.kitUnsign(kit.id),
    onSuccess: () => { qc.invalidateQueries({ queryKey: ["install-kits"] }); toast.success("El cliente puede firmar otra vez en el mismo enlace"); onClose(); },
    onError: (e: any) => toast.error(e?.message || "No se pudo cambiar"),
  });
  const copy = (t: string) => navigator.clipboard.writeText(t).then(() => toast.success("Copiado"));
  const phone = waPhone(kit?.client_phone);
  return (
    <Dialog open={!!kit} onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="max-w-lg">
        <DialogHeader>
          <DialogTitle>Enlace del kit {kit?.code}</DialogTitle>
          <DialogDescription>Es el mismo del código QR de la etiqueta. Sirve en Android y en iPhone para firmar; para instalar se necesita Android.</DialogDescription>
        </DialogHeader>
        <div className="space-y-3">
          <div className="flex gap-2"><Input readOnly value={kit ? kitUrl(kit.code) : ""} onFocus={(e) => e.target.select()} />
            <Button variant="outline" onClick={() => copy(kitUrl(kit.code))}><Copy className="h-4 w-4" /></Button></div>
          <textarea className="h-36 w-full rounded-md border bg-background p-2 text-sm" readOnly value={msg} />
          <div className="flex flex-wrap gap-2">
            <Button size="sm" disabled={!phone} onClick={() => window.open(`https://wa.me/${phone}?text=${encodeURIComponent(msg)}`, "_blank")}>
              <MessageCircle className="mr-2 h-4 w-4" /> Abrir mi WhatsApp</Button>
            <Button size="sm" variant="outline" onClick={() => copy(msg)}><Copy className="mr-2 h-4 w-4" /> Copiar mensaje</Button>
          </div>
          <div className="space-y-2 rounded-md border p-3 text-sm">
            {kit?.signed_at ? (
              <>
                <div><b>Firmado</b> por {kit.signed_name} · {fmt(kit.signed_at)}</div>
                <div className="flex flex-wrap gap-2">
                  <Button size="sm" variant="outline" disabled={pdf.isPending} onClick={() => pdf.mutate()}><FileDown className="mr-2 h-4 w-4" /> Descargar PDF</Button>
                  {kit.status !== "done" && <Button size="sm" variant="ghost" disabled={again.isPending}
                    onClick={() => confirm("¿Pedir la firma otra vez? La anterior queda anulada y guardada.") && again.mutate()}><RotateCcw className="mr-2 h-4 w-4" /> Pedir firma de nuevo</Button>}
                </div>
              </>
            ) : <div>{kit?.sign_required ? "Todavía no ha firmado: no envíes la antena." : "Este kit no pide firma. Se activa en Ajustes para los kits nuevos, o editando el kit."}</div>}
            <div className="text-muted-foreground">Datos del kit en el celular: {kit?.downloaded_at ? `descargados ${fmt(kit.downloaded_at)}` : "falta descargar"}</div>
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
}

/** Interruptor de firma en el formulario del kit. */
export function SignSwitch({ checked, onChange, settings, signed }: { checked: boolean; onChange: (v: boolean) => void; settings: any; signed?: boolean }) {
  const ready = !!(settings?.legal_name && settings?.legal_address && settings?.legal_phone && settings?.legal_email);
  return (
    <div className="col-span-2 flex items-start gap-2 rounded-md border p-3">
      <Switch checked={checked && ready} disabled={!ready || signed} onCheckedChange={onChange} />
      <div className="text-sm">El cliente debe firmar el acuerdo antes de recibir los datos
        <p className="text-xs text-muted-foreground">{signed ? "Ya está firmado." : ready ? "Firma en el enlace o el QR del kit." : "Primero escribe los datos de tu ISP en Ajustes → Acuerdo y firma."}</p></div>
    </div>
  );
}

/** Ajustes → Acuerdo y firma. */
export function AgreementSettings({ f, setF, data }: { f: any; setF: (v: any) => void; data: any }) {
  const set = (k: string) => (e: any) => setF({ ...f, [k]: e.target.value });
  const [open, setOpen] = useState(false);
  useEffect(() => { setOpen(false); }, [data]);
  const row = (k: string, label: string, ph = "") => <div className="space-y-1"><Label>{label}</Label><Input value={f[k] || ""} onChange={set(k)} placeholder={ph} /></div>;
  return (
    <div className="grid gap-3 sm:grid-cols-2">
      <h4 className="font-semibold sm:col-span-2">Acuerdo y firma del cliente</h4>
      {row("legal_name", "Nombre o razón social del ISP")}
      {row("legal_id", "NIT o cédula (opcional)")}
      {row("legal_address", "Dirección")}
      {row("legal_phone", "Teléfono")}
      {row("legal_email", "Correo para datos personales")}
      <div className="flex items-center gap-2 sm:col-span-2"><Switch checked={!!f.sign_required} onCheckedChange={(v) => setF({ ...f, sign_required: v })} /> Pedir la firma en los kits nuevos</div>
      <p className="text-xs text-muted-foreground sm:col-span-2">
        Estos datos salen en el acuerdo y en la política de datos que lee el cliente. Con la firma encendida, la app no recibe los datos del kit hasta que el cliente firme.
      </p>
      <div className="sm:col-span-2">
        <Button type="button" size="sm" variant="outline" onClick={() => setOpen(!open)}>{open ? "Ocultar el texto" : "Ver o cambiar el texto del acuerdo"}</Button>
      </div>
      {open && (
        <div className="space-y-2 sm:col-span-2">
          <textarea className="h-72 w-full rounded-md border bg-background p-2 text-sm" value={f.agreement_text || ""} onChange={set("agreement_text")} />
          <p className="text-xs text-muted-foreground">
            Cada línea es un punto numerado. Se llenan solos: {"{isp} {direccion} {telefono} {correo} {antena} {mac} {valor} {comision} {dias} {senal}"}.
            Si un kit no tiene ese dato, por ejemplo sin comisión, la línea no sale. Haz que un abogado revise el texto antes de usarlo.
          </p>
          <Button type="button" size="sm" variant="ghost" onClick={() => setF({ ...f, agreement_text: data.agreement_default })}>Volver al texto original</Button>
        </div>
      )}
    </div>
  );
}
