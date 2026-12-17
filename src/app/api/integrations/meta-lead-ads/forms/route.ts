// /api/integrations/meta-lead-ads/forms
//
// GET   — the Instant Forms loaded for this account (stored).
// POST  — "Load My Forms": list the Page's forms from Meta and upsert.
// PATCH — enable or disable a form. Enabling refreshes its questions,
//         materializes the virtual Workspace flow, and starts a
//         bounded historical import of leads Meta already holds.
//
// Historical imports are continued by the cron until the cursor is
// exhausted; see `sync.ts`.

import { NextResponse } from "next/server";

import { getCurrentAccount, requireRole } from "@/lib/auth/account";
import { resolveAuditUserId } from "@/lib/api/v1/contacts";
import { supabaseAdmin } from "@/lib/flows/admin-client";
import { metaLeadAdsConfig } from "@/lib/meta-lead-ads/config";
import { MetaLeadAdsError } from "@/lib/meta-lead-ads/errors";
import { metaErrorResponse } from "@/lib/meta-lead-ads/error-response";
import { getForm, listForms } from "@/lib/meta-lead-ads/graph-client";
import type { MetaFormQuestion } from "@/lib/meta-lead-ads/graph-client";
import { getPageToken } from "@/lib/meta-lead-ads/store";
import {
  getFormForImport,
  importFormLeads,
  type ImportResult,
} from "@/lib/meta-lead-ads/sync";
import { ensureVirtualFlow } from "@/lib/meta-lead-ads/virtual-flow";

interface FormRow {
  id: string;
  page_id: string;
  form_id: string;
  form_name: string | null;
  status: string | null;
  locale: string | null;
  questions: unknown;
  enabled: boolean;
  import_status: string;
  import_cursor: string | null;
  imported_count: number;
  last_synced_at: string | null;
  last_polled_at: string | null;
  last_lead_at: string | null;
  last_error: string | null;
}

const FORM_COLUMNS =
  "id, page_id, form_id, form_name, status, locale, questions, enabled, import_status, import_cursor, imported_count, last_synced_at, last_polled_at, last_lead_at, last_error";

/** Load My Forms performance bounds (see audit: 144 sequential forms ≈ 55s+ → proxy 504). */
export const LOAD_FORMS_CONCURRENCY = 6;
export const LOAD_FORMS_TIMEOUT_MS = 15_000;
export const LOAD_FORMS_DEADLINE_MS = 25_000;
/** Overall handler budget for Meta fetching (listing + detail phase).
 *  Detail fetches stop starting after this point and are reported as
 *  partial failures; bulk writes of already-fetched data still complete. */
export const LOAD_FORMS_OVERALL_DEADLINE_MS = 45_000;
const LOAD_FORMS_MAX_ATTEMPTS = 2;
const BULK_CHUNK = 100;

/** Run `fn` over items with at most `limit` in flight; results keep input order. */
export async function mapWithConcurrency<T, R>(
  items: readonly T[],
  limit: number,
  fn: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  const lanes = Math.max(1, Math.min(limit, items.length));
  await Promise.all(
    Array.from({ length: lanes }, async () => {
      while (next < items.length) {
        const i = next;
        next += 1;
        results[i] = await fn(items[i], i);
      }
    }),
  );
  return results;
}

interface SyncFormsOutcome {
  forms: ReturnType<typeof serializeForms>;
  failedFormIds: string[];
}

/**
 * One in-flight sync per (account, Page) in this process: repeated clicks
 * or simultaneous users await the same run instead of starting overlapping
 * ones. (Cross-instance safety rests on the idempotent bulk upserts below,
 * which never touch enabled/questions/cursor columns.)
 */
const formsSyncInflight = new Map<string, Promise<SyncFormsOutcome>>();

async function syncFormsForPage(args: {
  admin: ReturnType<typeof supabaseAdmin>;
  accountId: string;
  pageId: string;
  pageToken: string;
  config: NonNullable<ReturnType<typeof metaLeadAdsConfig>>;
}): Promise<SyncFormsOutcome> {
  const { admin, accountId, pageId, pageToken, config } = args;
  const startedAt = Date.now();
  const overallDeadlineAt = startedAt + LOAD_FORMS_OVERALL_DEADLINE_MS;
  const metaForms = await listForms(config, pageToken, pageId, {
    timeoutMs: LOAD_FORMS_TIMEOUT_MS,
    deadlineMs: Math.max(0, overallDeadlineAt - Date.now()),
    maxAttempts: LOAD_FORMS_MAX_ATTEMPTS,
  });
  const now = new Date().toISOString();
  const failedFormIds: string[] = [];

  if (metaForms.length > 0) {
    // Bulk-read existing rows once (ids only), then bulk-upsert form rows.
    // Payloads never include enabled/questions/import cursor, so existing
    // settings, mappings and import state survive every sync untouched.
    const formIds = metaForms.map((mf) => mf.id);
    const existingByFormId = new Map<string, string>();
    for (let i = 0; i < formIds.length; i += BULK_CHUNK) {
      const chunk = formIds.slice(i, i + BULK_CHUNK);
      const { data: existingRows, error: existingErr } = await admin
        .from("meta_lead_forms")
        .select("id, form_id")
        .eq("account_id", accountId)
        .in("form_id", chunk);
      if (existingErr) throw existingErr;
      for (const r of (existingRows ?? []) as Array<{ id: string; form_id: string }>) {
        existingByFormId.set(r.form_id, r.id);
      }
    }

    // Homogeneous bulk payloads, upserted separately: PostgREST unions
    // columns across rows in one upsert, so mixing existing rows (no
    // questions/enabled keys) with new rows (keys present) in a single
    // call could null preserved columns on conflict. Existing-row payloads
    // therefore never mention questions/enabled/import columns at all.
    const existingUpsertRows: Array<Record<string, unknown>> = [];
    const newInsertRows: Array<Record<string, unknown>> = [];
    for (const mf of metaForms) {
      const existingId = existingByFormId.get(mf.id);
      const base = {
        account_id: accountId,
        page_id: pageId,
        form_id: mf.id,
        form_name: mf.name ?? null,
        status: mf.status ?? null,
        locale: mf.locale ?? null,
        last_synced_at: now,
        last_error: null as string | null,
      };
      if (existingId) {
        existingUpsertRows.push({ id: existingId, ...base });
      } else {
        // No questions/enabled keys: DB defaults ([]/false) apply on insert,
        // and a concurrent insert landing first keeps its settings on conflict.
        newInsertRows.push({ ...base });
      }
    }
    for (let i = 0; i < existingUpsertRows.length; i += BULK_CHUNK) {
      const { error: upsertErr } = await admin
        .from("meta_lead_forms")
        .upsert(existingUpsertRows.slice(i, i + BULK_CHUNK), { onConflict: "account_id,form_id" });
      if (upsertErr) throw upsertErr;
    }
    for (let i = 0; i < newInsertRows.length; i += BULK_CHUNK) {
      const { error: upsertErr } = await admin
        .from("meta_lead_forms")
        .upsert(newInsertRows.slice(i, i + BULK_CHUNK), { onConflict: "account_id,form_id" });
      if (upsertErr) throw upsertErr;
    }

    // Refresh questions with bounded parallelism (never unbounded
    // Promise.all). Per-form failures are isolated: previously stored
    // questions stay put and the form is reported in failedFormIds.
    const details = await mapWithConcurrency(metaForms, LOAD_FORMS_CONCURRENCY, async (mf) => {
      // Overall handler deadline: stop starting new Meta fetches once the
      // budget is spent; unstarted forms are reported as failures (207).
      const remainingOverallMs = overallDeadlineAt - Date.now();
      if (remainingOverallMs <= 0) {
        return { formId: mf.id, questions: null };
      }
      try {
        const detail = await getForm(config, pageToken, mf.id, {
          timeoutMs: LOAD_FORMS_TIMEOUT_MS,
          deadlineMs: Math.min(LOAD_FORMS_DEADLINE_MS, remainingOverallMs),
          maxAttempts: LOAD_FORMS_MAX_ATTEMPTS,
        });
        return { formId: mf.id, questions: detail.questions };
      } catch {
        return { formId: mf.id, questions: null };
      }
    });

    const questionRows: Array<Record<string, unknown>> = [];
    for (const d of details) {
      if (d.questions == null) {
        failedFormIds.push(d.formId);
      } else {
        questionRows.push({
          account_id: accountId,
          // page_id is NOT NULL with no default: it must ride along in the
          // payload or Postgres rejects the speculative insert before
          // ON CONFLICT handling (verified against real Postgres).
          page_id: pageId,
          form_id: d.formId,
          questions: questionList(d.questions),
          updated_at: new Date().toISOString(),
        });
      }
    }
    for (let i = 0; i < questionRows.length; i += BULK_CHUNK) {
      const chunk = questionRows.slice(i, i + BULK_CHUNK);
      const { error: questionsErr } = await admin
        .from("meta_lead_forms")
        .upsert(chunk, { onConflict: "account_id,form_id" });
      if (questionsErr) {
        // Keep previously stored questions for the whole chunk; report them.
        for (const r of chunk) failedFormIds.push(String(r.form_id));
      }
    }
  }

  await admin
    .from("meta_lead_pages")
    .update({ last_synced_at: now, updated_at: now })
    .eq("account_id", accountId)
    .eq("page_id", pageId);

  const { data: refreshed } = await admin
    .from("meta_lead_forms")
    .select(FORM_COLUMNS)
    .eq("account_id", accountId)
    .eq("page_id", pageId)
    .order("form_name", { ascending: true });

  return { forms: serializeForms((refreshed ?? []) as FormRow[]), failedFormIds };
}

/** Persisted per-question shape (options kept verbatim for display mapping). Exported for unit tests. */
export function questionList(raw: MetaFormQuestion[] | undefined): Array<{
  key: string | null;
  label: string | null;
  type: string | null;
  options: Array<{ key: string | null; value: string | null }>;
}> {
  // Options are persisted verbatim (no guessing): the table renders a
  // human-readable label only on an exact option-key match, and falls
  // back to the stored raw value otherwise.
  return (raw ?? []).map((q) => ({
    key: q.key ?? null,
    label: q.label ?? null,
    type: q.type ?? null,
    options: Array.isArray(q.options)
      ? q.options.map((o) => ({
          key: typeof o?.key === "string" ? o.key : null,
          value: typeof o?.value === "string" ? o.value : null,
        }))
      : [],
  }));
}

function serializeForms(rows: FormRow[]) {
  return rows.map((f) => ({
    id: f.id,
    pageId: f.page_id,
    formId: f.form_id,
    formName: f.form_name,
    status: f.status,
    locale: f.locale,
    enabled: f.enabled,
    questionCount: Array.isArray(f.questions) ? f.questions.length : 0,
    importStatus: f.import_status,
    importedCount: f.imported_count,
    lastSyncedAt: f.last_synced_at,
    lastPolledAt: f.last_polled_at,
    lastLeadAt: f.last_lead_at,
    lastError: f.last_error,
  }));
}

function importErrorMessage(err: unknown): string {
  return err instanceof MetaLeadAdsError
    ? err.message
    : "The historical import could not reach Meta.";
}

export async function GET(request: Request) {
  try {
    const ctx = await getCurrentAccount();
    const pageId = new URL(request.url).searchParams.get("page_id");

    let query = ctx.supabase
      .from("meta_lead_forms")
      .select(FORM_COLUMNS)
      .eq("account_id", ctx.accountId)
      .order("form_name", { ascending: true });
    if (pageId) query = query.eq("page_id", pageId);

    const { data } = await query;
    return NextResponse.json({
      configured: metaLeadAdsConfig() !== null,
      forms: serializeForms((data ?? []) as FormRow[]),
    });
  } catch (err) {
    return metaErrorResponse(err);
  }
}

export async function POST(request: Request) {
  try {
    const ctx = await requireRole("admin");
    const config = metaLeadAdsConfig();
    if (!config) {
      return NextResponse.json(
        { error: "Meta Lead Ads is not configured on this server." },
        { status: 501 },
      );
    }

    const body = (await request.json().catch(() => null)) as
      | { page_id?: string }
      | null;
    const pageId = body?.page_id?.trim();
    if (!pageId || !/^\d{5,32}$/.test(pageId)) {
      return NextResponse.json(
        { error: "Enter the numeric Facebook Page ID." },
        { status: 400 },
      );
    }

    // `getPageToken` refuses a Page this account has not connected, so
    // Load My Forms can never pull another tenant's Page/forms.
    const pageToken = await getPageToken(ctx.supabase, ctx.accountId, pageId);
    const admin = supabaseAdmin();

    // Dedupe overlapping syncs for the same account+Page (repeated clicks
    // or multiple users): concurrent callers await the single in-flight
    // run and receive its result instead of starting a second one.
    const syncKey = `${ctx.accountId}|${pageId}`;
    let pending = formsSyncInflight.get(syncKey);
    if (!pending) {
      pending = syncFormsForPage({ admin, accountId: ctx.accountId, pageId, pageToken, config }).finally(() => {
        if (formsSyncInflight.get(syncKey) === pending) formsSyncInflight.delete(syncKey);
      });
      formsSyncInflight.set(syncKey, pending);
    }
    const outcome = await pending;
    const partial = outcome.failedFormIds.length > 0;
    return NextResponse.json(
      {
        ok: !partial,
        partial,
        failedFormIds: outcome.failedFormIds,
        failedCount: outcome.failedFormIds.length,
        forms: outcome.forms,
      },
      { status: partial ? 207 : 200 },
    );
  } catch (err) {
    return metaErrorResponse(err);
  }
}

export async function PATCH(request: Request) {
  try {
    const ctx = await requireRole("admin");
    const config = metaLeadAdsConfig();
    if (!config) {
      return NextResponse.json(
        { error: "Meta Lead Ads is not configured on this server." },
        { status: 501 },
      );
    }

    const body = (await request.json().catch(() => null)) as
      | { form_id?: string; enabled?: boolean }
      | null;
    const formId = body?.form_id?.trim();
    const enabled = body?.enabled === true;
    if (!formId) {
      return NextResponse.json({ error: "form_id is required." }, { status: 400 });
    }

    const admin = supabaseAdmin();
    const { data: formRow } = await admin
      .from("meta_lead_forms")
      .select("*")
      .eq("account_id", ctx.accountId)
      .eq("form_id", formId)
      .maybeSingle();
    const form = formRow as FormRow | null;
    if (!form) {
      return NextResponse.json({ error: "Form not found." }, { status: 404 });
    }

    if (!enabled) {
      const { error: disableErr } = await admin
        .from("meta_lead_forms")
        .update({ enabled: false, updated_at: new Date().toISOString() })
        .eq("id", form.id);
      if (disableErr) throw disableErr;
      return NextResponse.json({ ok: true, enabled: false });
    }

    // Enable: refresh questions from Meta, then materialize the
    // virtual Workspace flow.
    const pageToken = await getPageToken(ctx.supabase, ctx.accountId, form.page_id);
    let questions = form.questions;
    let formName = form.form_name;
    let status = form.status;
    try {
      const detail = await getForm(config, pageToken, form.form_id);
      questions = questionList(detail.questions);
      formName = detail.name ?? formName;
      status = detail.status ?? status;
    } catch (err) {
      return NextResponse.json(
        {
          error:
            err instanceof MetaLeadAdsError
              ? `Could not read this form from Meta: ${err.message}`
              : "Could not read this form from Meta.",
        },
        { status: 502 },
      );
    }

    // First enable starts a historical import. A form that already
    // finished importing keeps its cursor; polling picks up new leads.
    const startImport = form.import_status !== "done";

    const { error: enableErr } = await admin
      .from("meta_lead_forms")
      .update({
        enabled: true,
        questions,
        form_name: formName,
        status,
        last_synced_at: new Date().toISOString(),
        last_error: null,
        updated_at: new Date().toISOString(),
        ...(startImport
          ? {
              import_status: "importing",
              import_cursor: null,
              imported_count: 0,
            }
          : {}),
      })
      .eq("id", form.id);
    if (enableErr) throw enableErr;

    const ownerUserId = await resolveAuditUserId(admin, ctx.accountId);
    const flowId = await ensureVirtualFlow(admin, {
      accountId: ctx.accountId,
      ownerUserId,
      form: {
        id: form.id,
        form_id: form.form_id,
        form_name: formName,
        questions,
      },
    });

    let importResult: ImportResult | null = null;
    if (startImport) {
      try {
        const fresh = await getFormForImport(admin, ctx.accountId, form.form_id);
        if (fresh) {
          importResult = await importFormLeads(admin, config, {
            accountId: ctx.accountId,
            form: fresh,
            maxPages: 2,
          });
        }
      } catch (err) {
        importResult = {
          imported: 0,
          processed: 0,
          failed: 0,
          hasMore: true,
          error: importErrorMessage(err),
        };
      }
    }

    return NextResponse.json({
      ok: true,
      enabled: true,
      flowId,
      import: importResult,
    });
  } catch (err) {
    return metaErrorResponse(err);
  }
}
