/**
 * Organizaciones del CRM de un técnico. Cada una tiene sus planes y el perfil
 * del User Manager de cada plan. Técnicos de antes (una sola organización en
 * crm_org_id/plan_map) se leen como una lista de una.
 */
export interface PlanMapItem { plan_id: number; plan_name: string; profile: string }
export interface TechOrg { org_id: number | null; org_name: string | null; plan_map: PlanMapItem[] }

export function techOrgs(t: any): TechOrg[] {
  const list: TechOrg[] = (Array.isArray(t?.orgs) ? t.orgs : [])
    .map((o: any) => ({
      org_id: o?.org_id != null && Number(o.org_id) > 0 ? Number(o.org_id) : null,
      org_name: o?.org_name ? String(o.org_name) : null,
      plan_map: Array.isArray(o?.plan_map) ? o.plan_map : [],
    }));
  if (list.length) return list;
  if (t?.crm_org_id || (Array.isArray(t?.plan_map) && t.plan_map.length)) {
    return [{ org_id: t.crm_org_id ? Number(t.crm_org_id) : null, org_name: t.crm_org_name || null, plan_map: t.plan_map || [] }];
  }
  return [];
}

/** Plan habilitado para el técnico (en la organización indicada; sin ella, en la primera que lo tenga). */
export function findPlan(t: any, planId: number, orgId?: number | null): { org: TechOrg; plan: PlanMapItem } | null {
  for (const org of techOrgs(t)) {
    if (orgId && org.org_id !== orgId) continue;
    const plan = org.plan_map.find((m) => Number(m.plan_id) === planId);
    if (plan) return { org, plan };
  }
  return null;
}
