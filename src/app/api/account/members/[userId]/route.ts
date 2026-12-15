// ============================================================
// /api/account/members/[userId]
//
//   PATCH  — change a member's role.   Admin+.
//   DELETE — remove a member + release their email. Admin+.
//
// Both delegate to SECURITY DEFINER RPCs from migration 018:
//   - set_member_role(p_user_id, p_new_role)
//   - remove_account_member(p_user_id)
//
// The RPCs do the *real* authorisation work — caller must be
// admin+, target must be in caller's account, target can't be the
// owner, can't be self. The TS layer here only forwards the call
// and maps Postgres SQLSTATEs back to HTTP statuses.
//
// DELETE additionally releases the removed agent's email for reuse:
// remove_account_member() deliberately keeps the Auth identity (all
// history stays linked to the old user_id), so without a release
// the address could never be used for a new user. The release:
//
//   1. runs ONLY after the RPC succeeds, using the RPC-verified
//      target user_id — never a caller-supplied email — so unrelated
//      users, owners, and other accounts' members are unreachable;
//   2. renames the old Auth email to a deterministic placeholder
//      (removed-<uuid>@deleted.invalid, see lib/auth/released-email)
//      and bans the identity, preserving the old user_id + history;
//   3. mirrors the placeholder into the old profile row;
//   4. reports success ONLY when Supabase confirms the Auth update.
//
// The supplied-password question is settled by construction: the new
// user's password is applied to the NEW Auth identity at creation;
// the old identity's password is never read or written.
// ============================================================

import { NextResponse } from "next/server";
import type { PostgrestError } from "@supabase/supabase-js";

import { requireRole, toErrorResponse } from "@/lib/auth/account";
import { isAccountRole } from "@/lib/auth/roles";
import {
  RELEASED_USER_BAN_DURATION,
  releasedPlaceholderEmail,
} from "@/lib/auth/released-email";
import { supabaseAdmin } from "@/lib/flows/admin-client";
import {
  checkRateLimit,
  rateLimitResponse,
  RATE_LIMITS,
} from "@/lib/rate-limit";

// Map known SQLSTATEs from the RPCs (see migration 018) onto HTTP
// statuses. The `error.code` field is the SQLSTATE; the `message`
// is the human-readable RAISE message we put in the migration.
function rpcErrorToResponse(err: PostgrestError): NextResponse {
  if (err.code === "42501") {
    return NextResponse.json({ error: err.message }, { status: 403 });
  }
  if (err.code === "22023") {
    return NextResponse.json({ error: err.message }, { status: 400 });
  }
  console.error("[members route] unexpected RPC error:", err);
  return NextResponse.json(
    { error: "Failed to update member" },
    { status: 500 },
  );
}

export async function PATCH(
  request: Request,
  { params }: { params: Promise<{ userId: string }> },
) {
  try {
    const ctx = await requireRole("admin");

    const limit = checkRateLimit(
      `admin:memberRole:${ctx.userId}`,
      RATE_LIMITS.adminAction,
    );
    if (!limit.success) return rateLimitResponse(limit);

    const { userId } = await params;

    const body = (await request.json().catch(() => null)) as
      | { role?: unknown }
      | null;
    const role = body?.role;

    if (!isAccountRole(role)) {
      return NextResponse.json(
        { error: "'role' must be one of owner, admin, agent, viewer" },
        { status: 400 },
      );
    }

    // The RPC blocks promotion to / demotion from owner, but
    // surface the friendlier 400 before crossing the wire too.
    if (role === "owner") {
      return NextResponse.json(
        {
          error:
            "Use POST /api/account/transfer-ownership to promote a member to owner",
        },
        { status: 400 },
      );
    }

    const { error } = await ctx.supabase.rpc("set_member_role", {
      p_user_id: userId,
      p_new_role: role,
    });

    if (error) return rpcErrorToResponse(error);

    return NextResponse.json({ ok: true });
  } catch (err) {
    return toErrorResponse(err);
  }
}

export async function DELETE(
  _request: Request,
  { params }: { params: Promise<{ userId: string }> },
) {
  try {
    const ctx = await requireRole("admin");

    const limit = checkRateLimit(
      `admin:memberRemove:${ctx.userId}`,
      RATE_LIMITS.adminAction,
    );
    if (!limit.success) return rateLimitResponse(limit);

    const { userId } = await params;

    const { data, error } = await ctx.supabase.rpc("remove_account_member", {
      p_user_id: userId,
    });

    if (error) return rpcErrorToResponse(error);

    // Post-removal verification (defense in depth): the release below
    // is allowed ONLY when this exact user_id is verifiably out of
    // the caller's account. The RPC already enforces this, but Auth
    // surgery must never depend on a single check: an unrelated user,
    // an independently registered user, or an owner can never satisfy
    // this condition, because the RPC refuses to move them in the
    // first place and their profile stays where it was.
    const admin = supabaseAdmin();
    try {
      const { data: relocated, error: relocatedError } = await admin
        .from("profiles")
        .select("account_id")
        .eq("user_id", userId)
        .maybeSingle();
      const relocatedAccount = (relocated as { account_id?: string } | null)
        ?.account_id;
      if (relocatedError || !relocatedAccount || relocatedAccount === ctx.accountId) {
        throw new Error(
          "Post-removal verification failed: target is not verifiably out of the caller account.",
        );
      }
    } catch (verifyError) {
      console.error(
        "[DELETE /api/account/members] membership removed but target failed post-removal verification — email release skipped:",
        verifyError,
      );
      return NextResponse.json(
        {
          error:
            "Member was removed, but post-removal verification failed, so " +
            "their email address was deliberately left untouched. Do not " +
            "reuse it until an operator verifies state for this user.",
          code: "EMAIL_RELEASE_SKIPPED",
          newPersonalAccountId: data,
        },
        { status: 500 },
      );
    }

    // Membership is gone (RPC-verified: caller admin+, target was in
    // the caller's account, not owner/self). Now release the email so
    // the address can back a genuinely NEW user later. Auth identity
    // surgery happens only here, only for this verified target.
    try {
      await releaseRemovedMemberEmail(userId);
    } catch (releaseError) {
      // Partial failure: the removal stands (re-running DELETE would
      // fail "not a member"), but the email is still reserved. Say so
      // explicitly — never claim a release Supabase didn't confirm.
      // Repair is deterministic (same placeholder) and service-role
      // only; see the runbook. Nothing else is touched.
      console.error(
        "[DELETE /api/account/members] membership removed but email release failed:",
        releaseError,
      );
      return NextResponse.json(
        {
          error:
            "Member was removed, but releasing their email address failed. " +
            "The address is still reserved — do not reuse it until the " +
            "service-role repair re-runs the release for this user.",
          code: "EMAIL_RELEASE_FAILED",
          newPersonalAccountId: data,
        },
        { status: 500 },
      );
    }

    return NextResponse.json({
      ok: true,
      newPersonalAccountId: data,
      emailReleased: true,
    });
  } catch (err) {
    return toErrorResponse(err);
  }
}

/**
 * Rename + ban a JUST-removed member's Auth identity and mirror the
 * placeholder into their (relocated) profile row.
 *
 * Precondition: remove_account_member() already moved this user_id out
 * of the caller's account. Throws unless Supabase confirms the Auth
 * update — callers must treat a throw as "email NOT released".
 */
export async function releaseRemovedMemberEmail(
  targetUserId: string,
): Promise<{ placeholder: string }> {
  const admin = supabaseAdmin();

  const { data: target, error: lookupError } =
    await admin.auth.admin.getUserById(targetUserId);
  if (lookupError || !target?.user) {
    throw lookupError ?? new Error("Auth user missing after removal.");
  }

  // Deterministic placeholder — throws on malformed ids rather than
  // minting an imprecise one.
  const placeholder = releasedPlaceholderEmail(targetUserId);
  const currentEmail = (target.user.email ?? "").trim().toLowerCase();

  if (currentEmail !== placeholder) {
    const { data: updated, error: updateError } =
      await admin.auth.admin.updateUserById(targetUserId, {
        email: placeholder,
        email_confirm: true,
        ban_duration: RELEASED_USER_BAN_DURATION,
      });
    if (updateError || !updated?.user) {
      throw updateError ?? new Error("Auth email release unconfirmed.");
    }
  } else {
    // Idempotent repair path: already renamed, ensure the ban holds.
    const { error: banError } = await admin.auth.admin.updateUserById(
      targetUserId,
      { ban_duration: RELEASED_USER_BAN_DURATION },
    );
    if (banError) throw banError;
  }

  const { error: profileError } = await admin
    .from("profiles")
    .update({ email: placeholder })
    .eq("user_id", targetUserId);
  if (profileError) throw profileError;

  return { placeholder };
}
