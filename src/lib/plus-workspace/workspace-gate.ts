// Workspace feature gate (Plus verification §3)
// workspace_enabled=false must deny Workspace UI + data APIs, but Plus lead-info stays allowed.
import type { SupabaseClient } from "@supabase/supabase-js";
import type { AccountRole } from "@/lib/auth/roles";

export async function hasWorkspaceAccess(
  supabase: SupabaseClient,
  accountId: string,
  userId: string,
  role: AccountRole
): Promise<boolean> {
  if (role === "owner" || role === "admin") return true;
  if (role === "viewer") return true; // viewers keep existing read-only (unchanged)
  const { data } = await supabase
    .from("plus_workspace_feature_access")
    .select("workspace_enabled")
    .eq("account_id", accountId)
    .eq("user_id", userId)
    .maybeSingle();
  const row = data as { workspace_enabled?: boolean } | null;
  if (!row) return true; // default preserve
  return row.workspace_enabled !== false;
}
