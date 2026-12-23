import { pool } from './db';

/**
 * Comisión por instalar un kit y préstamo de la antena.
 *
 * El valor y el porcentaje se copian al kit cuando se crea: si después cambian los
 * generales (Kits → Ajustes) o los del técnico, lo ya entregado conserva lo suyo.
 */
export const FEE_DEFAULTS = { pct: 25, days: 8, signal: -75 };
export const LOAN_STATES = ['loaned', 'requested', 'postponed', 'returned'];

const text = (v: any, max: number) => (v === undefined || v === null || v === '' ? null : String(v).trim().slice(0, max) || null);

/** Número del formulario: vacío = null; fuera de rango = error. */
export function numIn(v: any, min: number, max: number, what: string): number | null {
  if (v === undefined || v === null || String(v).trim() === '') return null;
  const n = Number(v);
  if (!Number.isFinite(n) || n < min || n > max) throw new Error(`${what}: escribe un número entre ${min} y ${max}`);
  return n;
}

export interface FeeInput {
  kind: 'client' | 'tech' | 'other'; techId: string | null; name: string | null; phone: string | null;
  price: number | null; pct: number;
}

/** Porcentaje que le toca a quien instala: el del técnico si tiene uno propio; si no, el general. */
async function defaultPct(tenantId: string | null, techId: string | null): Promise<number> {
  const { rows } = await pool.query(
    `SELECT (SELECT fee_pct FROM tech_installers WHERE id = $2::uuid) AS tech, (SELECT fee_pct FROM install_settings WHERE tenant_id IS NOT DISTINCT FROM $1::uuid LIMIT 1) AS gen`,
    [tenantId, techId]);
  return Number(rows[0]?.tech ?? rows[0]?.gen ?? FEE_DEFAULTS.pct);
}

/** Lee la comisión del formulario; null si el panel no la mandó (no se toca). */
export async function parseFee(b: any, tenantId: string | null): Promise<FeeInput | null> {
  if (b?.installer_kind === undefined) return null;
  const kind = ['tech', 'other'].includes(b.installer_kind) ? b.installer_kind : 'client';
  const name = kind === 'other' ? text(b.installer_name, 100) : null;
  if (kind === 'other' && !name) throw new Error('Escribe el nombre de quien instala');
  let techId: string | null = null;
  if (kind === 'tech') {
    techId = String(b.installer_tech_id || '');
    if (!/^[0-9a-f-]{36}$/i.test(techId)) throw new Error('Escoge el técnico que instala');
    const { rows } = await pool.query(`SELECT 1 FROM tech_installers WHERE id = $1 AND tenant_id IS NOT DISTINCT FROM $2`, [techId, tenantId]);
    if (!rows[0]) throw new Error('Técnico no válido');
  }
  const price = numIn(b.fee_price, 0, 100_000_000, 'Valor de la instalación');
  const pct = numIn(b.fee_pct, 0, 100, 'Porcentaje de comisión') ?? await defaultPct(tenantId, techId);
  return { kind, techId, name, phone: kind === 'other' ? text(b.installer_phone, 30) : null, price: price === null ? null : Math.round(price), pct };
}

/** Guarda la comisión del kit. Ya aprobada o pagada no se cambia. */
export async function saveFee(kitId: string, f: FeeInput): Promise<void> {
  await pool.query(
    `UPDATE install_kits SET installer_kind=$2, installer_tech_id=$3, installer_name=$4, installer_phone=$5, fee_price=$6, fee_pct=$7
      WHERE id=$1 AND fee_status NOT IN ('approved','paid')`, [kitId, f.kind, f.techId, f.name, f.phone, f.price, f.pct]);
}

/** Kit nuevo sin datos de comisión (por ejemplo, creado en la app del técnico): instala el cliente, con los valores y la firma de Ajustes. */
export async function saveDefaultFee(kitId: string): Promise<void> {
  await pool.query(
    `UPDATE install_kits k SET fee_price = s.fee_price, fee_pct = s.fee_pct, sign_required = s.sign_required
       FROM install_settings s WHERE k.id = $1 AND s.tenant_id IS NOT DISTINCT FROM k.tenant_id AND k.fee_price IS NULL`, [kitId]);
}

export const feeAmount = (price: any, pct: any) => Math.round((Number(price) || 0) * (Number(pct) || 0) / 100);

/**
 * Estado de la comisión para el panel:
 *  none = no aplica · earning = por ganar · waiting = instalado, faltan días · review = por revisar · approved · paid
 */
export function feeInfo(k: any, now = Date.now()) {
  const amount = feeAmount(k.fee_price, k.fee_pct);
  const minDays = Number(k.fee_days ?? FEE_DEFAULTS.days);
  const minSignal = Number(k.fee_min_signal ?? FEE_DEFAULTS.signal);
  const days = k.done_at ? Math.max(0, Math.floor((now - new Date(k.done_at).getTime()) / 86_400_000)) : 0;
  const signal = k.result?.signal ?? null;
  let state = 'none';
  if (amount > 0) {
    if (k.fee_status === 'paid' || k.fee_status === 'approved') state = k.fee_status;
    else if (k.fee_status === 'none' || k.status === 'cancelled') state = 'none';
    else if (k.status !== 'done') state = 'earning';
    else state = days >= minDays ? 'review' : 'waiting';
  }
  return { amount, state, days, min_days: minDays, signal, min_signal: minSignal, signal_ok: signal === null ? null : signal >= minSignal };
}

// ─── MAC de la antena prestada ─────────────────────────────────────────
export const macHex = (m: any) => String(m || '').toUpperCase().replace(/[^0-9A-F]/g, '');
export const macFmt = (m: string) => m.replace(/(..)(?!$)/g, '$1:');

/** MAC escrita en el panel: 12 caracteres hexadecimales, con o sin separadores. */
export function macInput(v: any): string | null {
  const raw = String(v ?? '').trim();
  if (!raw) return null;
  const hex = raw.toUpperCase().replace(/[\s:.-]/g, '');
  if (!/^[0-9A-F]{12}$/.test(hex) || hex === '000000000000') throw new Error('La MAC debe tener 12 números o letras de la A a la F, por ejemplo 48:A9:8A:12:4F:2A');
  return macFmt(hex);
}

/** ¿La antena que se instaló es la que se entregó? null = falta alguna de las dos. */
export function macCheck(expected: any, read: any): 'ok' | 'other' | null {
  const want = macHex(expected);
  const got = (Array.isArray(read) ? read : []).map(macHex).filter((m) => m.length === 12);
  if (want.length !== 12 || !got.length) return null;
  return got.includes(want) ? 'ok' : 'other';
}
