// ============================================================
// Meta Ads Analytics — store helpers (service-role only).
//
// All functions take an explicit service-role client. Credential
// tables have NO client-facing RLS policies; owners read non-secret
// data exclusively through the RPCs / list view.
// ============================================================

import type { SupabaseClient } from "@supabase/supabase-js";

import { decrypt, encrypt } from "@/lib/whatsapp/encryption";

export interface AdsOAuthStateInput {
  accountId: string;
  userId: string;
  stateHash: string;
  expiresAt: string;
}

export async function createAdsOAuthState(
  db: SupabaseClient,
  input: AdsOAuthStateInput,
): Promise<void> {
  const { error } = await db.from("meta_ads_oauth_states").insert({
    state_hash: input.stateHash,
    account_id: input.accountId,
    user_id: input.userId,
    expires_at: input.expiresAt,
  });
  if (error) throw error;
}

export async function consumeAdsOAuthState(
  db: SupabaseClient,
  stateHash: string,
): Promise<{ accountId: string; userId: string } | null> {
  const { data, error } = await db
    .from("meta_ads_oauth_states")
    .update({ consumed_at: new Date().toISOString() })
    .eq("state_hash", stateHash)
    .is("consumed_at", null)
    .gt("expires_at", new Date().toISOString())
    .select("account_id,user_id")
    .maybeSingle();
  if (error) throw error;
  const row = data as { account_id: string; user_id: string } | null;
  if (!row) return null;
  return { accountId: row.account_id, userId: row.user_id };
}

export interface AdsOAuthSessionInput {
  accountId: string;
  userId: string;
  accessToken: string;
  tokenExpiry: string | null;
  scopes: string;
  metaUserId: string | null;
  metaUserName: string | null;
  adAccounts: Array<Record<string, unknown>>;
  expiresAt: string;
}

export async function createAdsOAuthSession(
  db: SupabaseClient,
  input: AdsOAuthSessionInput,
): Promise<void> {
  await db.from("meta_ads_oauth_sessions").delete().eq("account_id", input.accountId);
  const { error } = await db.from("meta_ads_oauth_sessions").insert({
    account_id: input.accountId,
    user_id: input.userId,
    access_token: encrypt(input.accessToken),
    token_expiry: input.tokenExpiry,
    scopes: input.scopes,
    meta_user_id: input.metaUserId,
    meta_user_name: input.metaUserName,
    ad_accounts: input.adAccounts,
    expires_at: input.expiresAt,
  });
  if (error) throw error;
}

export interface AdsOAuthSession {
  accountId: string;
  userId: string;
  accessToken: string;
  tokenExpiry: string | null;
  scopes: string;
  metaUserId: string | null;
  adAccounts: Array<{ id: string; name: string | null; currency?: string | null; timezone?: string | null }>;
}

export async function getAdsOAuthSession(
  db: SupabaseClient,
  accountId: string,
): Promise<AdsOAuthSession | null> {
  const { data, error } = await db
    .from("meta_ads_oauth_sessions")
    .select("account_id,user_id,access_token,token_expiry,scopes,meta_user_id,ad_accounts,expires_at")
    .eq("account_id", accountId)
    .maybeSingle();
  if (error) throw error;
  const row = data as {
    account_id: string; user_id: string; access_token: string;
    token_expiry: string | null; scopes: string; meta_user_id: string | null;
    ad_accounts: unknown; expires_at: string;
  } | null;
  if (!row) return null;
  if (Date.parse(row.expires_at) <= Date.now()) return null;
  return {
    accountId: row.account_id,
    userId: row.user_id,
    accessToken: decrypt(row.access_token),
    tokenExpiry: row.token_expiry,
    scopes: row.scopes,
    metaUserId: row.meta_user_id,
    adAccounts: Array.isArray(row.ad_accounts) ? (row.ad_accounts as AdsOAuthSession["adAccounts"]) : [],
  };
}

export async function deleteAdsOAuthSession(db: SupabaseClient, accountId: string): Promise<void> {
  const { error } = await db.from("meta_ads_oauth_sessions").delete().eq("account_id", accountId);
  if (error) throw error;
}

export interface AdsConnectionInput {
  accountId: string;
  adAccountId: string;
  accountName: string | null;
  currency: string | null;
  timezone: string | null;
  accessToken: string;
  tokenAppId: string | null;
  scopes: string;
  tokenExpiry: string | null;
  connectedBy: string;
}

/** Idempotent per-(account, ad account) upsert. Preserves last_synced_at.
 *  Bumps the connection generation so a worker holding an older claim can
 *  never publish after a reconnect (ABA protection, checked in the same
 *  transaction that publishes the cache). */
export async function saveAdsConnection(db: SupabaseClient, input: AdsConnectionInput): Promise<void> {
  const { data: existing } = await db
    .from("meta_ads_account_connections")
    .select("generation")
    .eq("account_id", input.accountId)
    .eq("ad_account_id", input.adAccountId)
    .maybeSingle();
  const erow = (existing ?? null) as { generation?: number | null } | null;
  const nextGen = typeof erow?.generation === "number" ? erow.generation + 1 : 1;
  const { error } = await db.from("meta_ads_account_connections").upsert(
    {
      account_id: input.accountId,
      ad_account_id: input.adAccountId,
      account_name: input.accountName,
      currency: input.currency,
      timezone: input.timezone,
      access_token: encrypt(input.accessToken),
      token_app_id: input.tokenAppId,
      scopes: input.scopes,
      token_expiry: input.tokenExpiry,
      status: "connected",
      generation: nextGen,
      last_error: null,
      connected_by: input.connectedBy,
      updated_at: new Date().toISOString(),
    },
    { onConflict: "account_id,ad_account_id" },
  );
  if (error) throw error;
}

export async function getAdsConnectionToken(
  db: SupabaseClient,
  accountId: string,
  adAccountId: string,
): Promise<{ token: string; tokenAppId: string | null } | null> {
  const { data, error } = await db
    .from("meta_ads_account_connections")
    .select("access_token,token_app_id,status")
    .eq("account_id", accountId)
    .eq("ad_account_id", adAccountId)
    .maybeSingle();
  if (error) throw error;
  const row = data as { access_token: string | null; token_app_id: string | null; status: string } | null;
  if (!row || row.status === "revoked" || row.access_token == null || row.access_token === "") return null;
  return { token: decrypt(row.access_token), tokenAppId: row.token_app_id };
}

export async function markAdsNeedsReauth(
  db: SupabaseClient,
  accountId: string,
  adAccountId: string,
  message: string,
): Promise<void> {
  await db
    .from("meta_ads_account_connections")
    .update({ status: "needs_reauth", last_error: message.slice(0, 500), updated_at: new Date().toISOString() })
    .eq("account_id", accountId)
    .eq("ad_account_id", adAccountId)
    .eq("status", "connected");
}

/** Owner-picked analytics account (Settings → Meta → Ad Accounts).
 *  Exactly one row per tenant may carry the flag (partial unique
 *  index); the target must exist and be connected. */
export async function setSelectedAdsAccount(
  db: SupabaseClient,
  accountId: string,
  adAccountId: string,
): Promise<void> {
  const { data: target, error: targetError } = await db
    .from("meta_ads_account_connections")
    .select("status")
    .eq("account_id", accountId)
    .eq("ad_account_id", adAccountId)
    .maybeSingle();
  if (targetError) throw targetError;
  const row = (target ?? null) as { status?: string } | null;
  if (!row) throw new Error("Advertising account not connected.");
  if (row.status !== "connected") {
    throw new Error("Only a connected ad account can be selected for Analytics.");
  }
  const { error: clearError } = await db
    .from("meta_ads_account_connections")
    .update({ is_selected: false, updated_at: new Date().toISOString() })
    .eq("account_id", accountId)
    .eq("is_selected", true);
  if (clearError) throw clearError;
  const { error } = await db
    .from("meta_ads_account_connections")
    .update({ is_selected: true, updated_at: new Date().toISOString() })
    .eq("account_id", accountId)
    .eq("ad_account_id", adAccountId);
  if (error) throw error;
}

/** Oldest connected row for a tenant (selection fallback / reselect). */
export async function oldestConnectedAdsAccount(
  db: SupabaseClient,
  accountId: string,
): Promise<string | null> {
  const { data, error } = await db
    .from("meta_ads_account_connections")
    .select("ad_account_id")
    .eq("account_id", accountId)
    .eq("status", "connected")
    .order("created_at", { ascending: true })
    .limit(1);
  if (error) throw error;
  const row = (Array.isArray(data) ? data[0] : null) as { ad_account_id?: string } | null;
  return row?.ad_account_id ?? null;
}

export async function disconnectAdsConnection(
  db: SupabaseClient,
  accountId: string,
  adAccountId: string,
): Promise<void> {
  // Non-destructive: mark revoked AND drop the usable token so no further
  // Meta calls can be made with it. Cached history is kept for audit.
  // Lead Ads / CRM / WhatsApp rows are untouched (separate tables/tokens).
  // Pending sync jobs are disabled so the worker never picks them up;
  // the disconnected status also blocks manual refresh at the API layer.
  // The generation bump invalidates any in-flight worker claim: its fenced
  // publication is rejected inside the publishing transaction.
  const { data: cur } = await db
    .from("meta_ads_account_connections")
    .select("generation")
    .eq("account_id", accountId)
    .eq("ad_account_id", adAccountId)
    .maybeSingle();
  const crow = (cur ?? null) as { generation?: number | null } | null;
  const nextGen = typeof crow?.generation === "number" ? crow.generation + 1 : 1;
  const { error } = await db
    .from("meta_ads_account_connections")
    .update({ status: "revoked", access_token: null, token_expiry: null, generation: nextGen, last_synced_at: null, last_error: null, updated_at: new Date().toISOString() })
    .eq("account_id", accountId)
    .eq("ad_account_id", adAccountId);
  if (error) throw error;
  const { error: syncError } = await db
    .from("meta_ads_sync_state")
    // status=disabled permanently excludes the row from claim queries;
    // next_run_at is intentionally left untouched (NOT NULL column).
    .update({ status: "disabled", claimed_at: null, claimed_by: null, updated_at: new Date().toISOString() })
    .eq("account_id", accountId)
    .eq("ad_account_id", adAccountId);
  if (syncError) throw syncError;
  // Selection follows the connection: a disconnected account is never
  // the analytics account. When the selected one goes away, fall back
  // to the oldest remaining connected account (or none).
  const { data: was } = await db
    .from("meta_ads_account_connections")
    .select("is_selected")
    .eq("account_id", accountId)
    .eq("ad_account_id", adAccountId)
    .maybeSingle();
  if ((was as { is_selected?: boolean } | null)?.is_selected === true) {
    await db
      .from("meta_ads_account_connections")
      .update({ is_selected: false, updated_at: new Date().toISOString() })
      .eq("account_id", accountId)
      .eq("ad_account_id", adAccountId);
    const fallback = await oldestConnectedAdsAccount(db, accountId);
    if (fallback) {
      await setSelectedAdsAccount(db, accountId, fallback);
    }
  }
}
