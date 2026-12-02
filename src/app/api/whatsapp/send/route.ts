import { NextResponse } from 'next/server'
import type { SupabaseClient } from '@supabase/supabase-js'
import { requireAuthenticatedUser } from '@/lib/auth/account'
import { canActOnConversation, isAgentOrAbove } from '@/lib/inbox/assignment-access'
import {
  checkRateLimit,
  rateLimitResponse,
  RATE_LIMITS,
} from '@/lib/rate-limit'
import {
  sendMessageToConversation,
  validateSendMessageParams,
  SendMessageError,
} from '@/lib/whatsapp/send-message'
import { getOrCreateConversation } from '@/lib/conversations/get-or-create'

// The dashboard's outbound-send endpoint. It owns auth, per-user rate
// limiting, and the two ways the UI targets a thread — an existing
// `conversation_id` (inbox) or a `contact_id` (Contact detail →
// find-or-create the conversation). The actual Meta plumbing (validate
// → send → persist → pause flows) lives in the shared
// `sendMessageToConversation` core, which the public `/api/v1/messages`
// endpoint reuses. This route is a thin adapter: resolve the
// conversation, delegate, then map `SendMessageError` back onto the
// dashboard's internal `{ error }` shape.

/**
 * Cooldown for repeat sends of the SAME template to the SAME thread
 * via this manual-send route. Blocks double-clicks and rapid
 * post-failure retries (a Meta 131049 block is extended by instant
 * retries). Automated bulk/queue flows don't pass through here, and
 * different templates are unaffected.
 */
const TEMPLATE_RESEND_COOLDOWN_MS = 120_000

export async function POST(request: Request) {
  try {
    const guard = await requireAuthenticatedUser()
    if (!guard.ok) {
      return NextResponse.json(guard.body, { status: guard.status })
    }
    const { supabase, userId } = guard

    // Per-user rate limit. Bucket key is scoped to this route so
    // `/broadcast` has an independent budget.
    const limit = checkRateLimit(`send:${userId}`, RATE_LIMITS.send)
    if (!limit.success) {
      return rateLimitResponse(limit)
    }

    // Resolve the caller's account_id. Every downstream lookup
    // (conversation, whatsapp_config, message_templates) is account-
    // scoped post-multi-user, so the previous `user_id` filters
    // returned nothing for teammates who didn't author the row.
    const { data: profile } = await supabase
      .from('profiles')
      .select('account_id, account_role')
      .eq('user_id', userId)
      .maybeSingle()
    const accountId = profile?.account_id as string | undefined
    const callerRole = (profile as { account_role?: string } | null)?.account_role ?? null
    if (!accountId) {
      return NextResponse.json(
        { error: 'Your profile is not linked to an account.' },
        { status: 403 },
      )
    }

    const body = await request.json()
    const {
      // `conversation_id` targets an existing thread (inbox). `contact_id`
      // lets a caller initiate from a contact that may have no conversation
      // yet (Contact detail → Send template) — we find-or-create one below.
      conversation_id: conversationIdInput,
      contact_id,
      message_type,
      content_text,
      media_url,
      filename,
      template_name,
      template_language,
      template_params,
      template_message_params,
      reply_to_message_id,
    } = body

    if ((!conversationIdInput && !contact_id) || !message_type) {
      return NextResponse.json(
        {
          error:
            'Either conversation_id or contact_id, plus message_type, are required',
        },
        { status: 400 }
      )
    }

    // Validate the message shape up front — before the contact_id path
    // finds-or-creates a conversation — so an invalid payload 400s
    // without leaving an orphan empty conversation behind.
    try {
      validateSendMessageParams({
        messageType: message_type,
        contentText: content_text,
        mediaUrl: media_url,
        templateName: template_name,
      })
    } catch (err) {
      if (err instanceof SendMessageError) {
        return NextResponse.json({ error: err.message }, { status: err.status })
      }
      throw err
    }

    // Resolve the target conversation. With `conversation_id` we load the
    // existing thread; with `contact_id` we find-or-create one for the
    // contact so a business-initiated template send (Contact detail view)
    // reuses the shared send core below.
    let conversationId: string | null = null

    if (conversationIdInput) {
      const { data, error: convError } = await supabase
        .from('conversations')
        .select('id, assigned_agent_id')
        .eq('id', conversationIdInput)
        .eq('account_id', accountId)
        .single()

      if (convError || !data) {
        return NextResponse.json(
          { error: 'Conversation not found' },
          { status: 404 }
        )
      }
      // Assignment gate: agents may only send into threads assigned
      // to them; owner/admin may send anywhere. 404 (not 403) to
      // avoid confirming an invisible thread exists.
      const assigned = (data as { assigned_agent_id: string | null }).assigned_agent_id ?? null
      if (!canActOnConversation({ role: callerRole, userId }, assigned)) {
        return NextResponse.json(
          { error: 'Conversation not found' },
          { status: 404 }
        )
      }
      conversationId = data.id
    } else {
      // contact_id path: opening a brand-new thread has no assignee
      // yet, so the assignment gate cannot apply — but only agents
      // and above may initiate (viewers stay read-only).
      if (!isAgentOrAbove(callerRole)) {
        return NextResponse.json(
          { error: 'Only team members can start a conversation.' },
          { status: 403 }
        )
      }
      // contact_id path: verify the contact is in this account first so a
      // caller can't open a conversation against someone else's contact.
      const { data: contactRow, error: contactErr } = await supabase
        .from('contacts')
        .select('id')
        .eq('id', contact_id)
        .eq('account_id', accountId)
        .maybeSingle()

      if (contactErr || !contactRow) {
        return NextResponse.json(
          { error: 'Contact not found' },
          { status: 404 }
        )
      }

      const resolved = await findOrCreateConversation(
        supabase,
        accountId,
        userId,
        contact_id
      )
      if (!resolved) {
        return NextResponse.json(
          { error: 'Failed to open a conversation for this contact' },
          { status: 500 }
        )
      }
      conversationId = resolved
    }

    if (!conversationId) {
      return NextResponse.json(
        { error: 'Conversation not found' },
        { status: 404 }
      )
    }

    // Immediate-repeat guard: the same template to the same thread
    // within the cooldown window is rejected with 429 instead of
    // hitting Meta again. This covers double-clicks and, critically,
    // rapid post-failure retries — e.g. a Meta 131049 engagement
    // block, where an instant retry can extend the block (the 47s
    // retry in the Dec 2026 incident). Different templates and
    // non-template sends are unaffected; other recipients are
    // unaffected; nothing is disabled globally.
    if (message_type === 'template' && template_name) {
      const { data: recentTemplateSends } = await supabase
        .from('messages')
        .select('id, created_at')
        .eq('conversation_id', conversationId)
        .eq('template_name', template_name)
        .eq('sender_type', 'agent')
        .order('created_at', { ascending: false })
        .limit(1)
      const last = Array.isArray(recentTemplateSends)
        ? recentTemplateSends[0]
        : recentTemplateSends
      const lastAt =
        last && typeof (last as { created_at?: unknown }).created_at === 'string'
          ? Date.parse((last as { created_at: string }).created_at)
          : NaN
      if (Number.isFinite(lastAt) && Date.now() - lastAt < TEMPLATE_RESEND_COOLDOWN_MS) {
        const secsAgo = Math.max(
          1,
          Math.round((Date.now() - lastAt) / 1000)
        )
        return NextResponse.json(
          {
            error:
              `This template was just sent here ${secsAgo}s ago — wait a moment before resending. ` +
              `If the previous send shows Failed with a Meta policy block, wait at least 24 hours: ` +
              `immediate retries can extend the block. Other recipients are unaffected.`,
          },
          { status: 429 }
        )
      }
    }

    // Delegate to the shared send core (validates, sends to Meta with
    // phone-variant retry, persists, pauses active flow runs). Its
    // `SendMessageError` carries a machine code + HTTP status; the
    // dashboard maps it to the internal `{ error }` shape.
    try {
      const result = await sendMessageToConversation(supabase, accountId, {
        conversationId,
        messageType: message_type,
        contentText: content_text,
        mediaUrl: media_url,
        filename,
        templateName: template_name,
        templateLanguage: template_language,
        templateParams: template_params,
        templateMessageParams: template_message_params,
        replyToMessageId: reply_to_message_id,
      })

      return NextResponse.json({
        success: true,
        message_id: result.messageId,
        whatsapp_message_id: result.whatsappMessageId,
      })
    } catch (err) {
      if (err instanceof SendMessageError) {
        return NextResponse.json(
          { error: err.message },
          { status: err.status }
        )
      }
      throw err
    }
  } catch (error) {
    console.error('Error in WhatsApp send POST:', error)
    return NextResponse.json(
      { error: 'Failed to send message' },
      { status: 500 }
    )
  }
}

type SendSupabase = SupabaseClient

/**
 * Return the contact's conversation id in this account, creating one if
 * it doesn't exist yet. Atomic via the shared helper (SELECT → INSERT →
 * on 23505 re-SELECT winner, backed by migration 062's UNIQUE index),
 * so concurrent inbound/outbound creators converge on a single thread
 * per contact. Runs under the caller's RLS — the conversations_insert
 * policy requires account agent membership, which the caller already is.
 */
async function findOrCreateConversation(
  supabase: SendSupabase,
  accountId: string,
  userId: string,
  contactId: string,
): Promise<string | null> {
  const result = await getOrCreateConversation(
    supabase,
    accountId,
    contactId,
    userId,
  )

  if (!result) {
    console.error('Error creating conversation for contact send')
    return null
  }

  // Ownership gap fix (Rule 6A/6C): a manual/composer send may CREATE
  // the thread after the Workspace assignment mirror no-oped on the
  // missing thread. Adopt the unique Workspace owner onto new or
  // still-unowned threads. Never overwrites an explicit assignment;
  // best-effort, never fails the send.
  try {
    const { adoptWorkspaceOwnerForConversation } = await import(
      '@/lib/inbox/assignment-sync'
    )
    await adoptWorkspaceOwnerForConversation(
      supabase as never,
      accountId,
      contactId,
      result.conversation.id as string,
    )
  } catch {
    // Adopt-only; the thread already exists.
  }

  return result.conversation.id as string
}
