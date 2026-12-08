/**
 * Which threads the Messages list shows for the company being viewed.
 *
 * Every other list is scoped to the current company (useTenantFilter). The Messages list was
 * not: it showed every thread the signed-in user may read. For a company's own users that is
 * their company's threads, but the platform owner reads every company, so while viewing one
 * company the owner saw every other company's threads too (owner report 2026-12-08: Freedom
 * Adjustments' messages in Property Pros Consulting's Messages list).
 *
 * A thread is listed when its check belongs to the company being viewed, or when the check is
 * on an unrevoked share that company is a party to and the thread has partner messages. For a
 * shared check owned by another company only the partner thread is that company's business, so
 * the internal thread's unread count and time are not shown.
 */
export interface MessageListRow {
  check_id: string;
  unread_count: number;
  last_message_at: string | null;
}

export interface MessageListShare {
  check_id: string;
  source_tenant_id: string | null;
  target_tenant_id: string | null;
  revoked_at: string | null;
}

export interface MessageListScopeInput<Row extends MessageListRow> {
  /** Merged internal + partner rows, one per check. */
  rows: Row[];
  /** The company being viewed; null when there is none (nothing is filtered). */
  tenantId: string | null;
  /** check id -> the company that owns the check, for the checks the user can read. */
  checkTenantIds: ReadonlyMap<string, string | null>;
  /** check id -> time of the latest partner (shared thread) message. */
  partnerLastMessageAt: ReadonlyMap<string, string>;
  /** Shares of the listed checks that the user can read. */
  shares: readonly MessageListShare[];
}

export function scopeMessageRowsToTenant<Row extends MessageListRow>({
  rows,
  tenantId,
  checkTenantIds,
  partnerLastMessageAt,
  shares,
}: MessageListScopeInput<Row>): Row[] {
  if (!tenantId) return rows;
  const sharedWithTenant = new Set(
    shares
      .filter((s) => !s.revoked_at && (s.source_tenant_id === tenantId || s.target_tenant_id === tenantId))
      .map((s) => s.check_id),
  );
  const scoped: Row[] = [];
  for (const row of rows) {
    if (!checkTenantIds.has(row.check_id)) continue;
    if (checkTenantIds.get(row.check_id) === tenantId) {
      scoped.push(row);
      continue;
    }
    const partnerAt = partnerLastMessageAt.get(row.check_id);
    if (partnerAt && sharedWithTenant.has(row.check_id)) {
      scoped.push({ ...row, unread_count: 0, last_message_at: partnerAt });
    }
  }
  return scoped;
}
