// Plus Workspace — access control (server helpers)
// Spec §5: Workspace-only / Plus-only / Both. Sidebar hiding is NOT security.

import type { SupabaseClient } from "@supabase/supabase-js";
import type { AccountRole } from "@/lib/auth/roles";

export interface PlusFeatureAccess {
  workspace_enabled: boolean;
  plus_enabled: boolean;
}

export async function getPlusFeatureAccess(
  supabase: SupabaseClient,
  accountId: string,
  userId: string,
  role: AccountRole
): Promise<PlusFeatureAccess> {
  // Owner/admin/viewer defaults: workspace visible per existing sidebar rules.
  // Plus defaults to disabled until explicitly enabled (spec §5).
  if (role === "owner" || role === "admin") {
    const { data } = await supabase
      .from("plus_workspace_feature_access")
      .select("workspace_enabled, plus_enabled")
      .eq("account_id", accountId)
      .eq("user_id", userId)
      .maybeSingle();
    const row = data as PlusFeatureAccess | null;
    if (!row) {
      // Owners/admins get plus by default so they can configure/test;
      // agents default to plus OFF.
      return { workspace_enabled: true, plus_enabled: true };
    }
    return { workspace_enabled: row.workspace_enabled !== false, plus_enabled: row.plus_enabled === true };
  }
  const { data } = await supabase
    .from("plus_workspace_feature_access")
    .select("workspace_enabled, plus_enabled")
    .eq("account_id", accountId)
    .eq("user_id", userId)
    .maybeSingle();
  const row = data as PlusFeatureAccess | null;
  if (!row) return { workspace_enabled: true, plus_enabled: false };
  return { workspace_enabled: row.workspace_enabled !== false, plus_enabled: row.plus_enabled === true };
}

export function canUseWorkspace(access: PlusFeatureAccess): boolean {
  return access.workspace_enabled;
}

export function canUsePlusWorkspace(access: PlusFeatureAccess, role: AccountRole): boolean {
  if (role === "viewer") return false;
  return access.plus_enabled;
}
