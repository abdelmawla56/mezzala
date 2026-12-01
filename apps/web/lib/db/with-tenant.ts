// apps/web/lib/db/with-tenant.ts
// Tenant isolation contract. Every query touching tenant data MUST run through withTenant():
// it opens a transaction and sets app.club_id (SET LOCAL), ensuring pooled connections never
// bleed tenant state. Outside it, mz_club() is NULL and every tenant policy returns zero rows.
import type { Pool, PoolClient } from "pg";
import { ensureRuntimeRoleGuard } from "../db.ts";

export const CLUBS = ["GCLUB", "TEST-000"] as const;
export type ClubId = (typeof CLUBS)[number];

export const TEST_TENANT_ROLES = ["admin", "qa_lead", "annotator", "analyst"] as const;

export interface TenantUser {
  id?: number;
  email?: string;
  role?: string;
  name?: string;
  name_ar?: string;
}

/**
 * Tenant rules come from the pack (§5.2):
 * Exactly two tenants, GCLUB and TEST-000. The user has NO club.
 * tenantFor(user, requested) returns TEST-000 only when it is requested and the role
 * is admin, qa_lead, annotator or analyst; every other request acts in GCLUB.
 */
export function tenantFor(
  user?: TenantUser | null,
  requestedClubId?: string | null
): ClubId {
  if (
    requestedClubId === "TEST-000" &&
    user?.role &&
    TEST_TENANT_ROLES.includes(user.role as any)
  ) {
    return "TEST-000";
  }
  return "GCLUB";
}

/**
 * Executes a callback within an explicit tenant transaction.
 * Sets app.club_id locally to prevent connection pool leakage.
 * Awaits runtime-role guard on the first call to guarantee non-superuser, non-BYPASSRLS mz_app role.
 */
export async function withTenant<T>(
  pool: Pool,
  clubId: string,
  fn: (c: PoolClient) => Promise<T>
): Promise<T> {
  if (!clubId || typeof clubId !== "string") {
    throw new Error("withTenant: club id required");
  }
  const c = await pool.connect();
  try {
    await ensureRuntimeRoleGuard(c);
    await c.query("BEGIN");
    await c.query("SELECT set_config('app.club_id', $1, true)", [clubId]);
    const out = await fn(c);
    await c.query("COMMIT");
    return out;
  } catch (e) {
    await c.query("ROLLBACK").catch(() => {});
    throw e;
  } finally {
    c.release();
  }
}
