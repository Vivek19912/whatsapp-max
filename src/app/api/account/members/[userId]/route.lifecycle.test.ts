// Isolated lifecycle test: Create -> Delete(+release) -> Create with same email.
//
// Runs ONLY when ISOLATED_SUPABASE_URL + ISOLATED_SERVICE_ROLE_KEY (+ anon key)
// point at an ISOLATED Supabase project (local stack or staging). Never runs in
// normal CI and never touches production — without those env vars the suite
// skips entirely.
//
// What it proves against real Auth + a real database (not mocks):
// fresh creation, authorized removal, email release to
// removed-<uuid>@deleted.invalid + ban, old credentials dead, new identity
// with the same email is a different user with no inherited history, and
// old history stays linked to the old user id.
import { describe, expect, it } from "vitest";

const URL = process.env.ISOLATED_SUPABASE_URL;
const SERVICE_KEY = process.env.ISOLATED_SERVICE_ROLE_KEY;
const ANON_KEY = process.env.ISOLATED_SUPABASE_ANON_KEY;
const enabled = !!URL && !!SERVICE_KEY && !!ANON_KEY;

describe.skipIf(!enabled)("members email-release lifecycle (isolated project)", () => {
  it("create -> delete(+release) -> create with same email", async () => {
    const { createClient } = await import("@supabase/supabase-js");
    const admin = createClient(URL!, SERVICE_KEY!);
    const stamp = Date.now().toString(36);
    const ownerEmail = `iso-owner-${stamp}@example.com`;
    const agentEmail = `iso-agent-${stamp}@example.com`;
    const placeholder = (id: string) => `removed-${id.toLowerCase()}@deleted.invalid`;

    async function adminCreate(email: string, password: string, fullName: string) {
      const { data, error } = await admin.auth.admin.createUser({
        email,
        password,
        email_confirm: true,
        user_metadata: { full_name: fullName },
      });
      expect(error).toBeNull();
      return data.user!.id as string;
    }

    // Fresh identities; the signup trigger bootstraps personal accounts.
    const ownerId = await adminCreate(ownerEmail, "OwnerPass123!", "Iso Owner");
    const agentId = await adminCreate(agentEmail, "AgentPass123!", "Iso Agent");
    expect(ownerId).not.toBe(agentId);

    const ownerAcct = (
      await admin.from("profiles").select("account_id").eq("user_id", ownerId).maybeSingle()
    ).data?.account_id as string;
    const agentPersonal = (
      await admin.from("profiles").select("account_id").eq("user_id", agentId).maybeSingle()
    ).data?.account_id as string;
    expect(ownerAcct).toBeTruthy();
    expect(agentPersonal).toBeTruthy();
    expect(agentPersonal).not.toBe(ownerAcct);

    // Owner adds the agent (same move the POST route performs).
    await admin.from("profiles").update({ account_id: ownerAcct, account_role: "agent" }).eq("user_id", agentId);
    await admin.from("accounts").delete().eq("id", agentPersonal);

    // History attributed to the agent.
    await admin.from("call_events").insert({
      account_id: ownerAcct,
      user_id: agentId,
      client_event_id: `iso-${stamp}`,
      direction: "out",
      outcome: "answered",
      occurred_at: new Date().toISOString(),
    });

    // Owner removes the agent through the REAL RPC (owner session).
    const ownerClient = createClient(URL!, ANON_KEY!);
    const { error: signInError } = await ownerClient.auth.signInWithPassword({
      email: ownerEmail,
      password: "OwnerPass123!",
    });
    expect(signInError).toBeNull();
    const { data: newAcct, error: rmError } = await ownerClient.rpc("remove_account_member", {
      p_user_id: agentId,
    });
    expect(rmError).toBeNull();
    expect(newAcct).toBeTruthy();

    // Release (same steps as releaseRemovedMemberEmail).
    const ph = placeholder(agentId);
    const { error: updError } = await admin.auth.admin.updateUserById(agentId, {
      email: ph,
      email_confirm: true,
      ban_duration: "876000h",
    });
    expect(updError).toBeNull();
    const { data: got } = await admin.auth.admin.getUserById(agentId);
    expect(got.user?.email?.toLowerCase()).toBe(ph);
    expect(got.user?.banned_until).toBeTruthy();
    await admin.from("profiles").update({ email: ph }).eq("user_id", agentId);

    // Old credentials are dead.
    const dead = createClient(URL!, ANON_KEY!);
    const { error: oldLogin } = await dead.auth.signInWithPassword({
      email: agentEmail,
      password: "AgentPass123!",
    });
    expect(oldLogin).not.toBeNull();

    // Same email creates a NEW identity with no inherited history.
    const newId = await adminCreate(agentEmail, "NewPass456!", "Iso Agent Two");
    expect(newId).not.toBe(agentId);
    const { count: inherited } = await admin
      .from("call_events")
      .select("id", { count: "exact", head: true })
      .eq("user_id", newId);
    expect(inherited ?? 0).toBe(0);
    const { count: preserved } = await admin
      .from("call_events")
      .select("id", { count: "exact", head: true })
      .eq("user_id", agentId);
    expect(preserved ?? 0).toBe(1);

    // New password works.
    const fresh = createClient(URL!, ANON_KEY!);
    const { error: newLogin } = await fresh.auth.signInWithPassword({
      email: agentEmail,
      password: "NewPass456!",
    });
    expect(newLogin).toBeNull();
  }, 120_000);
});
