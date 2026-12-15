// ============================================================
// Released-email placeholder for removed team members.
//
// When an account-managed agent is removed, their Auth identity is
// kept (history attribution) but neutralized: the original email is
// freed for a genuinely new user, the old identity is renamed to a
// deterministic placeholder and banned, and the old profile email
// follows. The placeholder embeds the FULL Auth UUID so it is
// globally unique without any new storage, and re-running the
// release for the same user_id yields the same value (safe repair).
//
// Format: removed-<full-user-uuid>@deleted.invalid
// `deleted.invalid` is RFC 2606 reserved — it can never route mail.
// ============================================================

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export const RELEASED_EMAIL_DOMAIN = "deleted.invalid";

/** Permanent ban duration applied to released identities. */
export const RELEASED_USER_BAN_DURATION = "876000h";

/**
 * Derive the deterministic placeholder for a removed Auth user.
 * Throws on non-UUID input — never invent a placeholder for an
 * identity we cannot precisely name.
 */
export function releasedPlaceholderEmail(userId: string): string {
  const id = userId.trim().toLowerCase();
  if (!UUID_RE.test(id)) {
    throw new Error("Invalid user id for released-email placeholder.");
  }
  return `removed-${id}@${RELEASED_EMAIL_DOMAIN}`;
}

/** True when an email is one of our release placeholders. */
export function isReleasedPlaceholderEmail(email: string): boolean {
  const parts = email.trim().toLowerCase().split("@");
  if (parts.length !== 2 || parts[1] !== RELEASED_EMAIL_DOMAIN) return false;
  const local = parts[0];
  if (!local.startsWith("removed-")) return false;
  return UUID_RE.test(local.slice("removed-".length));
}
