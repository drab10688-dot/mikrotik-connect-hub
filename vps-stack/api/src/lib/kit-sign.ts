import crypto from 'crypto';
import PDFDocument from 'pdfkit';
import { pool } from './db';
import { FEE_DEFAULTS, feeAmount } from './kit-fee';

/**
 * Acuerdo del kit (antena en préstamo, instalación y datos personales) firmado
 * por el cliente en la página del QR: lee, escribe su nombre y cédula y firma con
 * el dedo. Se guarda el texto exacto, la firma, la fecha y el PDF.
 */

/** Una línea por punto. Si el dato de una línea no existe en el kit, la línea no sale. */
export const AGREEMENT_DEFAULT = [
  'La antena {antena} es prestada por {isp}. Me comprometo a cuidarla y a devolverla cuando termine el servicio. Puedo entregarla en el punto que me indiquen o acordar la recogida, sin costo.',
  'La antena que recibo tiene la MAC {mac}.',
  'El router y el cable son míos.',
  'La instalación completa vale {valor} e incluye cable, router e instalación.',
  'Yo mismo hago la instalación. Si queda funcionando {dias} días con señal de {senal} dBm o mejor, {isp} me paga {comision}.',
  'Si el sitio es alto, está mojado o es peligroso, no subo y pido la visita de un técnico.',
  'Autorizo a {isp}, {direccion}, teléfono {telefono}, a usar mis datos para instalar, cobrar y atender el servicio, y para controlar los equipos. Puedo consultarlos, corregirlos o pedir que se borren. Mis demás derechos están en la política de datos.',
  'Acepto firmar este acuerdo en la pantalla, con el código de mi kit. La firma, la fecha, la hora y la conexión desde donde firmo quedan guardadas como constancia.',
].join('\n');

export const LEGAL_FIELDS = ['legal_name', 'legal_id', 'legal_address', 'legal_phone', 'legal_email'] as const;

/** Sin nombre, dirección, teléfono y correo del ISP no se puede pedir la firma (Ley 1581 de 2012). */
export const legalReady = (s: any) => !!(s?.legal_name && s?.legal_address && s?.legal_phone && s?.legal_email);

const money = (n: number) => `$${Math.round(n).toLocaleString('es-CO')}`;

export function agreementLines(kit: any, s: any): string[] {
  const pays = kit.installer_kind === 'client' && kit.fee_status !== 'none' ? feeAmount(kit.fee_price, kit.fee_pct) : 0;
  const data: Record<string, string> = {
    isp: s?.legal_name || '', direccion: s?.legal_address || '', telefono: s?.legal_phone || '', correo: s?.legal_email || '',
    antena: [kit.brand === 'mikrotik' ? 'MikroTik' : 'Ubiquiti', kit.model].filter(Boolean).join(' '),
    mac: kit.mac || '', valor: kit.fee_price > 0 ? money(kit.fee_price) : '', comision: pays > 0 ? money(pays) : '',
    dias: String(s?.fee_days ?? FEE_DEFAULTS.days), senal: String(s?.fee_min_signal ?? FEE_DEFAULTS.signal),
  };
  return String(s?.agreement_text || AGREEMENT_DEFAULT).split('\n').map((l) => l.trim()).filter(Boolean)
    .filter((l) => [...l.matchAll(/\{(\w+)\}/g)].every((m) => !(m[1] in data) || data[m[1]] !== ''))
    .map((l) => l.replace(/\{(\w+)\}/g, (all, k) => data[k] ?? all));
}

export function policyText(s: any): { title: string; body: string }[] {
  const who = [s.legal_name, s.legal_id && `NIT o cédula ${s.legal_id}`].filter(Boolean).join(', ');
  return [
    { title: 'Quién es el responsable', body: `${who}. Dirección: ${s.legal_address}. Teléfono: ${s.legal_phone}. Correo: ${s.legal_email}.` },
    { title: 'Qué datos usamos', body: 'Nombre, cédula, teléfono, correo, dirección, ubicación de la instalación, firma, datos de la antena y del servicio, y pagos.' },
    { title: 'Para qué los usamos', body: 'Para instalar, cobrar y atender el servicio de internet, avisarte de fallas o pagos, controlar los equipos prestados y cumplir las obligaciones legales. No los vendemos.' },
    { title: 'Con quién los compartimos', body: 'Solo con quienes nos ayudan a prestar el servicio (técnicos y plataformas de gestión, facturación y pagos) y con las autoridades cuando la ley lo exige.' },
    { title: 'Tus derechos', body: 'Puedes conocer, actualizar y corregir tus datos, pedir prueba de esta autorización, saber para qué los usamos, revocar la autorización o pedir que se borren cuando no haya una obligación legal o contractual de conservarlos, y consultarlos gratis. También puedes presentar quejas ante la Superintendencia de Industria y Comercio después de reclamarnos a nosotros.' },
    { title: 'Cómo ejercerlos', body: `Escribe a ${s.legal_email} o llama al ${s.legal_phone} con tu nombre y cédula. Respondemos las consultas en máximo 10 días hábiles y los reclamos en máximo 15 días hábiles.` },
    { title: 'Datos sensibles y menores', body: 'No pedimos datos sensibles ni datos de menores de edad.' },
    { title: 'Cuánto tiempo', body: 'Los guardamos mientras tengas el servicio y el tiempo adicional que exijan las normas contables y legales.' },
  ];
}

export async function activeSignature(kitId: string) {
  const { rows } = await pool.query(`SELECT * FROM install_kit_signatures WHERE kit_id = $1 AND voided_at IS NULL LIMIT 1`, [kitId]);
  return rows[0] || null;
}

export const cedulaKey = (v: any) => String(v || '').toUpperCase().replace(/[^0-9A-Z]/g, '');

const when = (d: Date) => d.toLocaleString('es-CO', { timeZone: 'America/Bogota', dateStyle: 'long', timeStyle: 'medium' });

function buildPdf(o: { isp: string; code: string; lines: string[]; name: string; cedula: string; png: Buffer; at: Date; ip: string; hash: string }): Promise<Buffer> {
  return new Promise((ok, bad) => {
    const d = new PDFDocument({ size: 'LETTER', margin: 56, info: { Title: `Acuerdo del kit ${o.code}`, Author: o.isp } });
    const parts: Buffer[] = [];
    d.on('data', (b: Buffer) => parts.push(b)); d.on('end', () => ok(Buffer.concat(parts))); d.on('error', bad);
    d.font('Helvetica-Bold').fontSize(16).text('Acuerdo de instalación y antena en préstamo');
    d.font('Helvetica').fontSize(11).fillColor('#555').text(`${o.isp} · Kit ${o.code}`).moveDown(1);
    d.fillColor('#111');
    o.lines.forEach((l, i) => d.text(`${i + 1}. ${l}`, { lineGap: 2 }).moveDown(0.6));
    if (d.y > 520) d.addPage();
    d.moveDown(0.5).font('Helvetica-Bold').text('Leí y acepto este acuerdo.').font('Helvetica');
    const y = d.y + 6;
    d.image(o.png, 56, y, { fit: [230, 90] });
    d.y = y + 96;
    d.moveTo(56, d.y).lineTo(286, d.y).strokeColor('#999').stroke();
    d.moveDown(0.3).text(o.name, 56).text(`Cédula ${o.cedula}`).moveDown(1);
    d.fontSize(8.5).fillColor('#555').text(`Firmado el ${when(o.at)} (hora de Colombia) desde ${o.ip || 'conexión no registrada'}.`)
      .text(`Huella del documento (SHA-256): ${o.hash}`);
    d.end();
  });
}

export async function saveSignature(kit: any, s: any, o: { name: string; cedula: string; png: Buffer; ip: string; agent: string }) {
  const lines = agreementLines(kit, s);
  const at = new Date();
  const text = lines.join('\n');
  const hash = crypto.createHash('sha256').update(JSON.stringify([kit.code, text, o.name, o.cedula, at.toISOString(), kit.mac || ''])).update(o.png).digest('hex');
  const pdf = await buildPdf({ isp: s.legal_name, code: kit.code, lines, name: o.name, cedula: o.cedula, png: o.png, at, ip: o.ip, hash });
  await pool.query(
    `INSERT INTO install_kit_signatures (kit_id, tenant_id, name, cedula, text, mac, signature, ip, agent, hash, pdf, signed_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`,
    [kit.id, kit.tenant_id, o.name, o.cedula, text, kit.mac || null, o.png, o.ip.slice(0, 64), o.agent.slice(0, 300), hash, pdf, at]);
  return { at, pdf };
}
