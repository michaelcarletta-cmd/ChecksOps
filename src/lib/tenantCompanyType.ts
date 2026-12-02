import { useQuery } from "@tanstack/react-query";
import { supabase } from "@/integrations/supabase/client";
import { normalizeCompanyType, type CompanyType } from "@/lib/companyType";

/**
 * The signed-in company's type (tenants.company_type, SQL 175), read from the member's own tenant row.
 * Never from tenants_public: that view has a fixed column list without it. A missing or unreadable value
 * is a contractor, which is how every company behaved before the column existed.
 */
export async function fetchTenantsCompanyType(tenantIds: string[]): Promise<Map<string, CompanyType>> {
  const ids = [...new Set(tenantIds.filter(Boolean))];
  const out = new Map<string, CompanyType>();
  if (ids.length === 0) return out;
  const { data, error } = await supabase
    .from("tenants")
    .select("id, company_type" as never)
    .in("id", ids);
  if (error) return out;
  // company_type (SQL 175) is not in the generated Supabase types; read the rows untyped.
  for (const row of (data ?? []) as unknown as Array<{ id: string; company_type?: string | null }>) {
    out.set(row.id, normalizeCompanyType(row.company_type));
  }
  return out;
}

/** The tenant's company type ("contractor" until read, on error, and when absent). */
export function useTenantCompanyType(tenantId: string | null | undefined) {
  const query = useQuery({
    queryKey: ["tenant-company-type", tenantId],
    queryFn: async (): Promise<CompanyType> =>
      (await fetchTenantsCompanyType([tenantId as string])).get(tenantId as string) ?? "contractor",
    enabled: !!tenantId,
    staleTime: 30_000,
  });
  return { companyType: query.data ?? ("contractor" as CompanyType), isLoading: query.isLoading };
}
