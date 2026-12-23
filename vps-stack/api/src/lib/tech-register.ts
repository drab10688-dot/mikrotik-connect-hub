import crypto from 'crypto';
import { saveDefaultFee } from './kit-fee';
import { pool } from './db';
import { getUispConn, crm, nms, sealSecret, unsealSecret, UispConn } from './uisp';
import { seal as sealKit } from './kit-seal';
import {
  parseRanges, withUmLock, makeUsername, makeUsernameWithId, makePassword, nextFreeIp, umState, umCreateUser, umActivateProfile, umUserProfile,
} from './user-manager';

/**
 * Registro de un cliente desde la app Omnisync Técnico. Pasos, en orden y
 * reintentables (cada uno se salta si ya quedó hecho):
 *   um          usuario PPPoE en el User Manager (customer del técnico,
 *               siguiente IP libre de sus rangos, perfil del plan)
 *   crm_client  cliente en el CRM (cédula, contacto, GPS, notas con la MAC)
 *   crm_service servicio con el plan → su sitio en UISP (unmsClientSiteId)
 *   nms_device  la antena como equipo de terceros con la IP del cliente
 *   docs        fotos (MAC del equipo, cédula, recibo) como documentos
 * Nada se borra si un paso falla: queda guardado y se reintenta desde el panel.
 */

export type StepName = 'um' | 'crm_client' | 'crm_service' | 'nms_device' | 'docs';
// Primero el cliente en el CRM: su ID va al final del usuario PPPoE (Nombre_Apellido709)
export const STEPS: StepName[] = ['crm_client', 'um', 'crm_service', 'nms_device', 'docs'];

export const newRef = () => 'T-' + crypto.randomBytes(4).toString('hex').slice(0, 6).toUpperCase();

const s = (x: unknown, max = 200) => String(x ?? '').trim().slice(0, max);

async function setStep(id: string, step: StepName, ok: boolean, info: string | null) {
  await pool.query(
    `UPDATE tech_registrations SET steps = jsonb_set(steps, $2, $3::jsonb, true) WHERE id = $1`,
    [id, `{${step}}`, JSON.stringify({ ok, info, at: new Date().toISOString() })]
  );
}

async function load(id: string) {
  const { rows } = await pool.query(
    `SELECT r.*, t.ip_ranges, COALESCE(r.crm_org_id, t.crm_org_id) AS tech_org FROM tech_registrations r LEFT JOIN tech_installers t ON t.id = r.tech_id WHERE r.id = $1`,
    [id]
  );
  return rows[0];
}

// ─── Pasos ─────────────────────────────────────────────────────────────
async function stepUm(r: any, c: UispConn | null) {
  if (!r.um_device_id || !r.um_customer) throw new Error('El técnico no tiene User Manager o customer asignado');
  if (!r.profile) throw new Error('El plan no tiene perfil del User Manager asignado');
  if (r.pppoe_user && r.pppoe_pass_enc) {
    // Reintento: si el usuario ya existe solo falta (quizá) activar el perfil
    const u = await umUserProfile(r.um_device_id, r.pppoe_user);
    if (u.exists) {
      if (!u.profile) await umActivateProfile(r.um_device_id, r.um_customer, r.pppoe_user, r.profile);
      return `${r.pppoe_user} · ${r.ip} · ${r.profile}`;
    }
  }
  const ranges = parseRanges(r.ip_ranges || '');
  if ('error' in ranges || !ranges.ranges.length) throw new Error('El técnico no tiene rangos de IP válidos');
  return withUmLock(r.um_device_id, async () => {
    const st = await umState(r.um_device_id);
    const used = new Set(st.ips);
    // IP de antenas ya creadas en UISP y de registros en curso
    if (c?.nmsToken) {
      const devs = await nms(c, 'GET', '/devices').catch(() => []);
      for (const d of Array.isArray(devs) ? devs : []) {
        const ip = String(d?.ipAddress || d?.identification?.ipAddress || '').split('/')[0];
        if (ip) used.add(ip);
      }
    }
    const { rows: pend } = await pool.query(`SELECT ip FROM tech_registrations WHERE ip IS NOT NULL AND id <> $1`, [r.id]);
    for (const p of pend) used.add(p.ip);
    const ip = r.ip && !used.has(r.ip) ? r.ip : nextFreeIp(ranges.ranges, used);
    if (!ip) throw new Error(`Se acabaron las IP libres en ${r.ip_ranges}: amplía los rangos del técnico`);
    const username = r.pppoe_user && !st.exists(r.pppoe_user) ? r.pppoe_user
      : r.crm_client_id ? makeUsernameWithId(r.client.first_name || '', r.client.last_name || '', r.crm_client_id, st.usernames)
      : makeUsername(r.client.first_name || '', r.client.last_name || '', st.usernames);
    const password = unsealSecret(r.pppoe_pass_enc) || makePassword();
    await pool.query(`UPDATE tech_registrations SET pppoe_user = $2, pppoe_pass_enc = $3, ip = $4 WHERE id = $1`,
      [r.id, username, sealSecret(password), ip]);
    await umCreateUser(r.um_device_id, {
      customer: r.um_customer, username, password, ip, profile: r.profile,
      comment: [r.crm_client_id ? `CRM ${r.crm_client_id}` : '', r.client?.cedula ? `CC ${r.client.cedula}` : ''].filter(Boolean).join(' - ') || undefined,
      info: {
        first: r.client?.first_name, last: r.client?.last_name, phone: r.client?.phone, email: r.client?.email,
        location: [r.client?.address, r.client?.city].filter(Boolean).join(', '),
      },
    });
    return `${username} · ${ip} · ${r.profile}`;
  });
}

let colombiaId: number | null = null;
async function countryId(c: UispConn): Promise<number | undefined> {
  if (colombiaId) return colombiaId;
  const list = await crm(c, 'GET', '/countries').catch(() => []);
  const co = (Array.isArray(list) ? list : []).find((x: any) => x.code === 'CO' || /colombia/i.test(x.name || ''));
  colombiaId = co ? Number(co.id) : null;
  return colombiaId || undefined;
}

const attrCache = new Map<string, number | null>();
/** Atributo personalizado "ID de Cliente" (lo crea si no existe), como el plugin. */
async function idAttribute(c: UispConn): Promise<number | null> {
  if (attrCache.has(c.tenantId)) return attrCache.get(c.tenantId)!;
  const list = await crm(c, 'GET', '/custom-attributes?attributeType=client').catch(() => []);
  const norm = (v: string) => String(v || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().trim();
  const arr: any[] = Array.isArray(list) ? list : [];
  let a = arr.find((x) => norm(x.name) === 'id de cliente') || arr.find((x) => norm(x.key) === 'iddecliente')
    || arr.find((x) => /id\s*de\s*cliente|identificaci|cedula/.test(norm(`${x.name} ${x.key}`)));
  if (!a) a = await crm(c, 'POST', '/custom-attributes', { name: 'ID de Cliente', attributeType: 'client' }).catch(() => null);
  const id = a?.id ? Number(a.id) : null;
  attrCache.set(c.tenantId, id);
  return id;
}

function notes(r: any): string {
  const cl = r.client || {};
  return [
    `Registrado por ${r.tech_name || 'técnico'} con Omnisync (${r.ref})`,
    r.plan_name ? `Plan: ${r.plan_name}` : '',
    cl.cedula ? `CC: ${cl.cedula}` : '',
    r.mac ? `MAC antena: ${r.mac}` : '',
    r.brand || r.model ? `Antena: ${[r.brand, r.model].filter(Boolean).join(' ')}` : '',
    r.sector ? `Sector: ${r.sector}${r.signal != null ? ` (${r.signal} dBm)` : ''}` : '',
    r.pppoe_user ? `PPPoE: ${r.pppoe_user} · IP ${r.ip}` : '',
    cl.lat && cl.lng ? `GPS: ${cl.lat}, ${cl.lng}` : '',
  ].filter(Boolean).join('\n');
}

async function stepCrmClient(r: any, c: UispConn) {
  if (r.crm_client_id) return `Cliente #${r.crm_client_id}`;
  const cl = r.client || {};
  const body: any = {
    clientType: 1, isLead: false,
    firstName: s(cl.first_name, 80), lastName: s(cl.last_name, 80),
    street1: s(cl.address, 200) || undefined, city: s(cl.city, 80) || undefined,
    countryId: await countryId(c),
    contacts: [{ email: s(cl.email, 120) || null, phone: s(cl.phone, 40) || null, isBilling: true, isContact: true }],
    note: notes(r),
  };
  const orgId = r.tech_org || cl.organization_id;
  if (orgId) body.organizationId = Number(orgId);
  if (cl.lat && cl.lng) { body.addressGpsLat = Number(cl.lat); body.addressGpsLon = Number(cl.lng); }
  if (cl.cedula) {
    body.companyRegistrationNumber = s(cl.cedula, 40);
    const attr = await idAttribute(c);
    if (attr) body.attributes = [{ customAttributeId: attr, value: s(cl.cedula, 40) }];
  }
  if (cl.cedula) body.userIdent = s(cl.cedula, 40);
  let out: any;
  try {
    out = await crm(c, 'POST', '/clients', body);
  } catch (e: any) {
    // Otro cliente ya tiene ese ID: se crea igual sin él (la cédula queda en sus otros campos)
    if (!body.userIdent || !/userIdent|ident/i.test(String(e?.message))) throw e;
    delete body.userIdent;
    out = await crm(c, 'POST', '/clients', body);
  }
  const id = Number(out?.id);
  if (!id) throw new Error('El CRM no devolvió el número del cliente');
  await pool.query(`UPDATE tech_registrations SET crm_client_id = $2 WHERE id = $1`, [r.id, id]);
  r.crm_client_id = id;
  return `Cliente #${id}`;
}

async function stepCrmService(r: any, c: UispConn) {
  if (!r.crm_client_id) throw new Error('Falta el cliente en el CRM');
  if (!r.crm_service_id) {
    if (!r.plan_id) throw new Error('El registro no tiene plan');
    const plan = await crm(c, 'GET', `/service-plans/${r.plan_id}`);
    const periods: any[] = (plan?.periods || []).filter((p: any) => p.enabled !== false);
    const period = periods.find((p: any) => Number(p.period) === 1) || periods[0];
    if (!period?.id) throw new Error(`El plan "${plan?.name || r.plan_id}" no tiene periodos de facturación en el CRM`);
    const now = new Date().toISOString().replace(/\.\d{3}Z$/, '+0000');
    const cl = r.client || {};
    const body: any = { servicePlanPeriodId: Number(period.id), activeFrom: now, invoicingStart: now, note: notes(r) };
    if (cl.address) body.street1 = s(cl.address, 200);
    if (cl.city) body.city = s(cl.city, 80);
    if (cl.lat && cl.lng) { body.addressGpsLat = Number(cl.lat); body.addressGpsLon = Number(cl.lng); }
    const out = await crm(c, 'POST', `/clients/${r.crm_client_id}/services`, body);
    const sid = Number(out?.id);
    if (!sid) throw new Error('El CRM no devolvió el número del servicio');
    await pool.query(`UPDATE tech_registrations SET crm_service_id = $2 WHERE id = $1`, [r.id, sid]);
    r.crm_service_id = sid;
  }
  // UISP crea el sitio del servicio unos segundos después
  for (let i = 0; i < 8 && !r.site_id; i++) {
    const sv = await crm(c, 'GET', `/clients/services/${r.crm_service_id}`).catch(() => null);
    if (sv?.unmsClientSiteId) {
      r.site_id = String(sv.unmsClientSiteId);
      await pool.query(`UPDATE tech_registrations SET site_id = $2 WHERE id = $1`, [r.id, r.site_id]);
      break;
    }
    await new Promise((ok) => setTimeout(ok, 2500));
  }
  return `Servicio #${r.crm_service_id}${r.site_id ? '' : ' (UISP todavía no creó su sitio)'}`;
}

async function stepNms(r: any, c: UispConn) {
  if (r.nms_device_id) return `Antena ${r.nms_device_id.slice(0, 8)}`;
  if (!r.ip) throw new Error('Falta la IP del cliente (paso User Manager)');
  if (!r.site_id && r.crm_service_id) {
    const sv = await crm(c, 'GET', `/clients/services/${r.crm_service_id}`).catch(() => null);
    if (sv?.unmsClientSiteId) { r.site_id = String(sv.unmsClientSiteId); await pool.query(`UPDATE tech_registrations SET site_id = $2 WHERE id = $1`, [r.id, r.site_id]); }
  }
  if (!r.site_id) throw new Error('UISP todavía no creó el sitio del servicio: reintenta en un minuto');
  const cl = r.client || {};
  const name = `${s(cl.first_name, 40)} ${s(cl.last_name, 40)}`.trim().toUpperCase() || r.pppoe_user;
  const body: any = {
    deviceId: null, hostname: name, deviceRole: 'router', siteId: r.site_id, ipAddress: r.ip, pingEnabled: false,
    note: `Omnisync ${r.ref} · PPPoE ${r.pppoe_user || ''}`,
    // UISP falla con 500 si no llega la lista de interfaces (aunque sea opcional)
    interfaces: [{ id: null, position: 0, name: 'wan', mac: r.mac || null, type: 'eth', addresses: [`${r.ip}/32`] }],
  };
  if (r.mac) body.macAddress = r.mac;
  if (r.model) body.modelName = s(r.model, 60);
  if (r.brand) body.vendorName = r.brand === 'mikrotik' ? 'MikroTik' : r.brand === 'ubiquiti' ? 'Ubiquiti' : s(r.brand, 30);
  const out = await nms(c, 'POST', '/devices/blackboxes/config', body);
  const id = String(out?.deviceId || out?.data?.deviceId || out?.id || '');
  if (!id) throw new Error('UISP no devolvió el número de la antena');
  await pool.query(`UPDATE tech_registrations SET nms_device_id = $2 WHERE id = $1`, [r.id, id]);
  r.nms_device_id = id;
  return `Antena creada con IP ${r.ip}`;
}

const PHOTO_LABEL: Record<string, string> = { mac: 'MAC del equipo', cedula: 'Cédula', recibo: 'Recibo de energía' };

async function stepDocs(r: any, c: UispConn) {
  if (!r.crm_client_id) throw new Error('Falta el cliente en el CRM');
  const { rows } = await pool.query(`SELECT id, kind, mime, data FROM tech_reg_photos WHERE reg_id = $1 AND NOT uploaded ORDER BY id`, [r.id]);
  const stamp = new Date().toISOString().slice(0, 10).replace(/-/g, '');
  let n = 0;
  for (const p of rows) {
    const ext = p.mime === 'image/png' ? 'png' : 'jpg';
    await crm(c, 'POST', '/documents', {
      clientId: r.crm_client_id, name: `${PHOTO_LABEL[p.kind] || p.kind}_${stamp}.${ext}`, file: Buffer.from(p.data).toString('base64'),
    });
    await pool.query(`UPDATE tech_reg_photos SET uploaded = true WHERE id = $1`, [p.id]);
    n++;
  }
  const { rows: tot } = await pool.query(`SELECT count(*)::int AS n FROM tech_reg_photos WHERE reg_id = $1`, [r.id]);
  return `${tot[0].n} foto${tot[0].n === 1 ? '' : 's'} en documentos${n ? '' : ' (ya estaban)'}`;
}

// ─── Ejecutar ──────────────────────────────────────────────────────────
export interface RunResult { ok: boolean; steps: Record<string, any>; error: string | null }

const running = new Set<string>();

/**
 * Kit con cliente: la antena (UISP) y las fotos esperan a que el cliente instale
 * (la MAC la lee su app). Al crear el kit solo se corren User Manager, cliente y servicio.
 */
const waitsForAntenna = (r: any, step: StepName) => r.source === 'kit' && !r.online_at && (step === 'nms_device' || step === 'docs');

/** Pasa al kit el usuario PPPoE y su clave en cuanto el User Manager lo creó. */
async function syncKit(r: any) {
  if (!r.kit_id || !r.pppoe_user || !r.pppoe_pass_enc) return;
  const pass = unsealSecret(r.pppoe_pass_enc);
  if (!pass) return;
  await pool.query(
    `UPDATE install_kits SET pppoe_user = $2, pppoe_pass_enc = $3,
       status = CASE WHEN status = 'ready' THEN 'assigned' ELSE status END, assigned_at = COALESCE(assigned_at, now())
     WHERE id = $1 AND (pppoe_user IS DISTINCT FROM $2 OR pppoe_pass_enc IS NULL)`,
    [r.kit_id, r.pppoe_user, sealKit(pass)]);
}

export async function runRegistration(id: string): Promise<RunResult> {
  if (running.has(id)) throw new Error('Este registro ya se está procesando');
  running.add(id);
  try {
    const r = await load(id);
    if (!r) throw new Error('Registro no encontrado');
    const c = await getUispConn(r.tenant_id);
    let firstError: string | null = null;
    for (const step of STEPS) {
      if (r.steps?.[step]?.ok) continue;
      if (waitsForAntenna(r, step)) continue;
      // Sin usuario PPPoE no se sigue: la IP es la base de lo demás
      if (step !== 'um' && step !== 'crm_client' && !r.steps?.um?.ok && !r.pppoe_user) break;
      try {
        let info: string;
        if (step === 'um') info = await stepUm(r, c);
        else {
          if (!c?.crmKey) throw new Error('Falta la conexión con UISP (Técnicos → Conexión con UISP)');
          if (step === 'crm_client') info = await stepCrmClient(r, c);
          else if (step === 'crm_service') info = await stepCrmService(r, c);
          else if (step === 'nms_device') info = await stepNms(r, c);
          else info = await stepDocs(r, c);
        }
        await setStep(id, step, true, info);
        r.steps = { ...(r.steps || {}), [step]: { ok: true, info } };
        if (step === 'um' || step === 'crm_client') Object.assign(r, await load(id));
      } catch (e: any) {
        const msg = String(e?.message || e).replace(/^MikroTik API error: /, '').slice(0, 400);
        await setStep(id, step, false, msg);
        r.steps = { ...(r.steps || {}), [step]: { ok: false, info: msg } };
        firstError = firstError || `${step}: ${msg}`;
        // Sin cliente en el CRM no tiene sentido intentar servicio, antena ni fotos
        if (step === 'um' || step === 'crm_client') break;
      }
    }
    await syncKit(r).catch((e) => console.warn(`[tech-register] kit: ${e.message}`));
    const done = STEPS.every((st) => r.steps?.[st]?.ok || waitsForAntenna(r, st));
    await pool.query(
      `UPDATE tech_registrations SET last_error = $2,
         status = CASE WHEN status = 'online' THEN 'online' WHEN $3 THEN 'pending' ELSE 'error' END WHERE id = $1`,
      [id, firstError, done]
    );
    return { ok: done, steps: r.steps, error: firstError };
  } finally {
    running.delete(id);
  }
}

// ─── Kit con cliente ───────────────────────────────────────────────────
import { findPlan } from './tech-orgs';

export interface KitClient {
  first_name: string; last_name: string; cedula: string; phone: string; email: string; address: string; city: string;
}

/** Valida los datos del cliente que llegan del panel o de la app del técnico. */
export const EMAIL_RE = /^[^@\s]+@[^@\s]+\.[A-Za-z]{2,}$/;

export function cleanKitClient(cl: any, requireEmail = false): { ok: true; client: KitClient } | { ok: false; error: string } {
  const client: KitClient = {
    first_name: s(cl?.first_name, 80), last_name: s(cl?.last_name, 80), cedula: s(cl?.cedula, 30).replace(/[^0-9A-Za-z-]/g, ''),
    phone: s(cl?.phone, 30), email: s(cl?.email, 120), address: s(cl?.address, 200), city: s(cl?.city, 80),
  };
  if (!client.first_name || !client.last_name) return { ok: false, error: 'Faltan nombre y apellido del cliente' };
  if (!client.cedula) return { ok: false, error: 'Falta la cédula del cliente' };
  if (!client.phone) return { ok: false, error: 'Falta el teléfono del cliente' };
  if (!client.address) return { ok: false, error: 'Falta la dirección del cliente' };
  if (requireEmail && !EMAIL_RE.test(client.email)) return { ok: false, error: 'Falta un correo válido del cliente' };
  return { ok: true, client };
}

const KIT_ABC = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
const kitCode = () => Array.from({ length: 8 }, () => KIT_ABC[crypto.randomInt(KIT_ABC.length)]).join('');

/**
 * Crea un kit que también crea al cliente: registro (User Manager, cliente y
 * servicio en el CRM) y el kit con su código. La antena en UISP se crea cuando
 * el cliente instala con la app (finish del kit).
 */
export async function createClientKit(o: {
  tech: any; orgId: number | null; planId: number; client: KitClient; brand: 'ubiquiti' | 'mikrotik'; createdBy: string | null;
}): Promise<{ kit: { id: string; code: string } | null; ref: string; error: string | null; steps: Record<string, any> }> {
  const t = o.tech;
  const hit = findPlan(t, o.planId, o.orgId);
  if (!hit) throw new Error('Ese plan no está habilitado para el técnico en esa organización');
  if (!t.um_device_id || !t.um_customer) throw new Error('El técnico no tiene User Manager o customer asignado');
  const { rows: reg } = await pool.query(
    `INSERT INTO tech_registrations (tenant_id, tech_id, tech_name, ref, client, plan_id, plan_name, profile, um_device_id, um_customer,
                                     pppoe_pass_enc, crm_org_id, source, brand)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,'kit',$13) RETURNING id, ref`,
    [t.tenant_id, t.id, t.name, newRef(), JSON.stringify(o.client), o.planId, hit.plan.plan_name, hit.plan.profile, t.um_device_id, t.um_customer,
      t.pppoe_pass_enc || null, hit.org.org_id, o.brand]);
  const regId = reg[0].id;
  let kit: { id: string; code: string } | null = null;
  for (let i = 0; i < 6 && !kit; i++) {
    try {
      const { rows } = await pool.query(
        `INSERT INTO install_kits (tenant_id, code, brand, client_name, client_phone, notes, status, created_by, reg_id, tech_id, require_gps)
         VALUES ($1,$2,$3,$4,$5,$6,'ready',$7,$8,$9,true) RETURNING id, code`,
        [t.tenant_id, kitCode(), o.brand, `${o.client.first_name} ${o.client.last_name}`, o.client.phone,
          `Cliente creado por Omnisync (${reg[0].ref}) · técnico ${t.name} · ${hit.plan.plan_name}`, o.createdBy, regId, t.id]);
      kit = rows[0];
    } catch (e: any) {
      if (e.code !== '23505') throw e;
    }
  }
  if (!kit) throw new Error('No se pudo generar el código del kit');
  await pool.query(`UPDATE tech_registrations SET kit_id = $2 WHERE id = $1`, [regId, kit.id]);
  await saveDefaultFee(kit.id);
  const out = await runRegistration(regId);
  return { kit, ref: reg[0].ref, error: out.error, steps: out.steps };
}

/**
 * El cliente instaló el kit y su PPPoE conectó: se guardan la MAC, el modelo,
 * la señal y el GPS, se crea la antena en UISP (para el corte) y se pone la
 * ubicación en el cliente y el servicio del CRM.
 */
export async function finishClientKit(regId: string, d: {
  macs: string[]; brand: string | null; model: string | null; signal: number | null; sector: string | null; lat: number | null; lng: number | null; accuracy: number | null;
}): Promise<RunResult | null> {
  const { rows } = await pool.query(`SELECT * FROM tech_registrations WHERE id = $1`, [regId]);
  const r = rows[0];
  if (!r) return null;
  const pretty = (m: string) => m.replace(/(..)(?!$)/g, '$1:');
  const client = { ...(r.client || {}) };
  if (d.lat != null && d.lng != null) { client.lat = d.lat; client.lng = d.lng; if (d.accuracy != null) client.gps_accuracy = Math.round(d.accuracy); }
  await pool.query(
    `UPDATE tech_registrations SET macs = $2, mac = COALESCE($3, mac), brand = COALESCE($4, brand), model = COALESCE($5, model),
            signal = COALESCE($6, signal), sector = COALESCE($7, sector), client = $8,
            status = 'online', online_at = COALESCE(online_at, now())
      WHERE id = $1`,
    [regId, d.macs, d.macs[0] ? pretty(d.macs[0]) : null, d.brand, d.model, d.signal, d.sector, JSON.stringify(client)]);
  const out = await runRegistration(regId).catch((e) => ({ ok: false, steps: {}, error: String(e?.message || e) }));
  // Ubicación en el cliente y en el servicio del CRM (el sitio de UISP la toma del servicio)
  if (d.lat != null && d.lng != null) {
    const c = await getUispConn(r.tenant_id);
    const { rows: now } = await pool.query(`SELECT crm_client_id, crm_service_id FROM tech_registrations WHERE id = $1`, [regId]);
    if (c?.crmKey && now[0]?.crm_client_id) {
      await crm(c, 'PATCH', `/clients/${now[0].crm_client_id}`, { addressGpsLat: d.lat, addressGpsLon: d.lng }).catch(() => undefined);
      if (now[0].crm_service_id) {
        await crm(c, 'PATCH', `/clients/services/${now[0].crm_service_id}`, { addressGpsLat: d.lat, addressGpsLon: d.lng }).catch(() => undefined);
      }
    }
  }
  return out as RunResult;
}
