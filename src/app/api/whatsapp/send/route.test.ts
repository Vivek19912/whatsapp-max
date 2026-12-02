import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// ---------------------------------------------------------------------------
// Tests for the `contact_id` send path (issue #296): sending an approved
// template to a single contact from the Contact detail view. The route must
// find-or-create the contact's conversation server-side, then run the normal
// send + persistence path — no inbound message required to bootstrap a thread.
// ---------------------------------------------------------------------------

// Records of what the route wrote, so we can assert the right rows landed.
const conversationInserts: Array<Record<string, unknown>> = []
const messageInserts: Array<Record<string, unknown>> = []

// Toggles for the per-test scenario.
let existingConversation: Record<string, unknown> | null = null
let contactRow: Record<string, unknown> | null = null
let profileRole: string | null = 'owner'
// Recent same-thread template send seen by the resend-cooldown check
// (null = no recent send). The mock ignores .eq() filters, so tests
// set this only when the posted template matches the "recent" row.
let recentTemplateSendCreatedAt: string | null = null
// A conversation created during the request becomes retrievable by id —
// the shared send core re-loads the conversation (with its contact) from
// just the id, so the mock must model insert-then-select-by-id.
let createdConversation: Record<string, unknown> | null = null

const CONTACT = {
  id: 'contact-1',
  account_id: 'acct-1',
  phone: '+15551234567',
}

// Chainable Supabase mock. A fresh builder per `.from()` call tracks whether
// `.insert()` ran so the terminal resolves to the inserted row for creates
// and the canned select row otherwise.
function makeSupabaseMock() {
  function builder(table: string) {
    let didInsert = false

    const selectResult = () => {
      switch (table) {
        case 'profiles':
          return { data: { account_id: 'acct-1', account_role: profileRole }, error: null }
        case 'contacts':
          return { data: contactRow, error: null }
        case 'conversations':
          // Once created this request, a by-id reload returns it (with
          // its contact); otherwise fall back to the canned existing row.
          return { data: createdConversation ?? existingConversation, error: null }
        case 'whatsapp_config':
          return {
            data: {
              id: 'cfg-1',
              account_id: 'acct-1',
              phone_number_id: 'PNID-1',
              access_token: 'enc-token',
            },
            error: null,
          }
        case 'message_templates':
          return { data: null, error: null }
        case 'messages':
          // Resend-cooldown lookup: a set toggle simulates a recent
          // same-thread template send; null means nothing recent.
          return recentTemplateSendCreatedAt
            ? {
                data: [
                  { id: 'msg-recent', created_at: recentTemplateSendCreatedAt },
                ],
                error: null,
              }
            : { data: null, error: null }
        default:
          return { data: null, error: null }
      }
    }

    const insertResult = () => {
      switch (table) {
        case 'conversations':
          return {
            data: {
              id: 'conv-new',
              account_id: 'acct-1',
              contact_id: 'contact-1',
              contact: CONTACT,
            },
            error: null,
          }
        case 'messages':
          return { data: { id: 'msg-1' }, error: null }
        default:
          return { data: null, error: null }
      }
    }

    const terminal = () =>
      Promise.resolve(didInsert ? insertResult() : selectResult())

    const b: Record<string, unknown> = {}
    const chain = () => b
    for (const m of ['select', 'eq', 'in', 'order', 'limit', 'update', 'delete']) {
      b[m] = vi.fn(chain)
    }
    b.insert = vi.fn((payload: Record<string, unknown>) => {
      didInsert = true
      if (table === 'conversations') {
        conversationInserts.push(payload)
        createdConversation = {
          id: 'conv-new',
          account_id: 'acct-1',
          contact_id: 'contact-1',
          contact: CONTACT,
        }
      }
      if (table === 'messages') messageInserts.push(payload)
      return b
    })
    b.single = vi.fn(terminal)
    b.maybeSingle = vi.fn(terminal)
    b.then = (resolve: (v: unknown) => unknown) =>
      resolve(didInsert ? insertResult() : selectResult())
    return b
  }

  return {
    auth: {
      getUser: vi.fn(async () => ({
        data: { user: { id: 'user-1' } },
        error: null,
      })),
    },
    from: vi.fn((table: string) => builder(table)),
  }
}

let supabaseMock = makeSupabaseMock()

vi.mock('@/lib/supabase/server', () => ({
  createClient: vi.fn(async () => supabaseMock),
  createBufferedServerClient: vi.fn(async () => ({
    client: supabaseMock,
    commit: vi.fn(),
    discard: vi.fn(),
  })),
}))

vi.mock('@/lib/flows/admin-client', () => ({
  supabaseAdmin: () => ({
    from: () => {
      const b: Record<string, unknown> = {}
      const chain = () => b
      for (const m of ['update', 'eq', 'select']) b[m] = vi.fn(chain)
      b.then = (resolve: (v: unknown) => unknown) =>
        resolve({ data: null, error: null })
      return b
    },
  }),
}))

vi.mock('@/lib/whatsapp/encryption', () => ({
  decrypt: vi.fn(() => 'plaintext-token'),
  encrypt: vi.fn(() => 'enc-token'),
  isLegacyFormat: vi.fn(() => false),
}))

const { sendTemplateMessage } = vi.hoisted(() => ({
  sendTemplateMessage: vi.fn(async () => ({ messageId: 'wamid-1' })),
}))
vi.mock('@/lib/whatsapp/meta-api', () => ({
  sendTemplateMessage,
  sendTextMessage: vi.fn(),
  sendMediaMessage: vi.fn(),
}))

import { POST } from './route'

function postContactTemplate(overrides: Record<string, unknown> = {}) {
  return POST(
    new Request('http://localhost/api/whatsapp/send', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        contact_id: 'contact-1',
        message_type: 'template',
        template_name: 'order_update',
        template_language: 'en_US',
        template_message_params: { body: ['Acme', '#1234'] },
        template_params: ['Acme', '#1234'],
        ...overrides,
      }),
    }),
  )
}

describe('POST /api/whatsapp/send — contact_id template path', () => {
  beforeEach(() => {
    conversationInserts.length = 0
    messageInserts.length = 0
    existingConversation = null
    createdConversation = null
    contactRow = CONTACT
    profileRole = 'owner'
    supabaseMock = makeSupabaseMock()
    sendTemplateMessage.mockClear()
  })

  afterEach(() => {
    vi.clearAllMocks()
  })

  it('creates a conversation for a contact with none, then sends the template', async () => {
    const res = await postContactTemplate()
    const json = await res.json()

    expect(res.status).toBe(200)
    expect(json.success).toBe(true)
    expect(json.whatsapp_message_id).toBe('wamid-1')

    // A conversation was created for this contact.
    expect(conversationInserts).toHaveLength(1)
    expect(conversationInserts[0]).toMatchObject({
      account_id: 'acct-1',
      contact_id: 'contact-1',
    })

    // The template was sent to the contact's number.
    expect(sendTemplateMessage).toHaveBeenCalledTimes(1)
    const args = (sendTemplateMessage.mock.calls[0] as unknown[])[0] as Record<
      string,
      unknown
    >
    // Meta wants the bare E.164 digits — sanitizePhoneForMeta strips the '+'.
    expect(args.to).toBe('15551234567')
    expect(args.templateName).toBe('order_update')

    // The outbound message was persisted under the new conversation.
    expect(messageInserts).toHaveLength(1)
    expect(messageInserts[0]).toMatchObject({
      conversation_id: 'conv-new',
      content_type: 'template',
      template_name: 'order_update',
      sender_type: 'agent',
    })
  })

  it('reuses an existing conversation instead of creating a duplicate', async () => {
    existingConversation = {
      id: 'conv-existing',
      account_id: 'acct-1',
      contact_id: 'contact-1',
      contact: CONTACT,
    }

    const res = await postContactTemplate()
    expect(res.status).toBe(200)

    expect(conversationInserts).toHaveLength(0)
    expect(messageInserts[0]).toMatchObject({ conversation_id: 'conv-existing' })
  })

  it('404s when the contact is not in the caller account', async () => {
    contactRow = null

    const res = await postContactTemplate()
    const json = await res.json()

    expect(res.status).toBe(404)
    expect(json.error).toMatch(/contact not found/i)
    expect(sendTemplateMessage).not.toHaveBeenCalled()
  })

  it('400s when neither conversation_id nor contact_id is provided', async () => {
    const res = await POST(
      new Request('http://localhost/api/whatsapp/send', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ message_type: 'template', template_name: 'x' }),
      }),
    )
    expect(res.status).toBe(400)
  })
})

describe('POST /api/whatsapp/send — assignment gate (conversation_id path)', () => {
  beforeEach(() => {
    conversationInserts.length = 0
    messageInserts.length = 0
    createdConversation = null
    contactRow = CONTACT
    profileRole = 'agent'
    supabaseMock = makeSupabaseMock()
    sendTemplateMessage.mockClear()
  })

  afterEach(() => {
    vi.clearAllMocks()
  })

  function postConversation() {
    return POST(
      new Request('http://localhost/api/whatsapp/send', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          conversation_id: 'conv-1',
          message_type: 'template',
          template_name: 'order_update',
          template_language: 'en_US',
          template_message_params: { body: ['Acme'] },
          template_params: ['Acme'],
        }),
      }),
    )
  }

  it('agent can send into their own assigned thread', async () => {
    existingConversation = {
      id: 'conv-1',
      account_id: 'acct-1',
      contact_id: 'contact-1',
      assigned_agent_id: 'user-1',
      contact: CONTACT,
    }
    const res = await postConversation()
    expect(res.status).toBe(200)
    expect(sendTemplateMessage).toHaveBeenCalledTimes(1)
  })

  it('agent gets 404 for another salesperson\u2019s thread (no oracle)', async () => {
    existingConversation = {
      id: 'conv-1',
      account_id: 'acct-1',
      contact_id: 'contact-1',
      assigned_agent_id: 'user-9',
      contact: CONTACT,
    }
    const res = await postConversation()
    expect(res.status).toBe(404)
    expect(sendTemplateMessage).not.toHaveBeenCalled()
  })

  it('agent gets 404 for an unassigned thread', async () => {
    existingConversation = {
      id: 'conv-1',
      account_id: 'acct-1',
      contact_id: 'contact-1',
      assigned_agent_id: null,
      contact: CONTACT,
    }
    const res = await postConversation()
    expect(res.status).toBe(404)
    expect(sendTemplateMessage).not.toHaveBeenCalled()
  })

  it('owner can send into any thread', async () => {
    profileRole = 'owner'
    supabaseMock = makeSupabaseMock()
    existingConversation = {
      id: 'conv-1',
      account_id: 'acct-1',
      contact_id: 'contact-1',
      assigned_agent_id: 'user-9',
      contact: CONTACT,
    }
    const res = await postConversation()
    expect(res.status).toBe(200)
  })

  it('viewer cannot start a contact-initiated send', async () => {
    profileRole = 'viewer'
    supabaseMock = makeSupabaseMock()
    existingConversation = null
    const res = await postContactTemplate()
    expect(res.status).toBe(403)
    expect(sendTemplateMessage).not.toHaveBeenCalled()
  })
})

describe('POST /api/whatsapp/send — template resend cooldown', () => {
  beforeEach(() => {
    conversationInserts.length = 0
    messageInserts.length = 0
    createdConversation = null
    contactRow = CONTACT
    profileRole = 'owner'
    recentTemplateSendCreatedAt = null
    existingConversation = {
      id: 'conv-1',
      account_id: 'acct-1',
      contact_id: 'contact-1',
      assigned_agent_id: null,
      contact: CONTACT,
    }
    supabaseMock = makeSupabaseMock()
    sendTemplateMessage.mockClear()
  })

  afterEach(() => {
    vi.clearAllMocks()
  })

  function postTemplate() {
    return POST(
      new Request('http://localhost/api/whatsapp/send', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          conversation_id: 'conv-1',
          message_type: 'template',
          template_name: 'order_update',
          template_language: 'en_US',
          template_message_params: { body: ['Acme'] },
          template_params: ['Acme'],
        }),
      }),
    )
  }

  it('429s an immediate repeat of the same template (mirrors the 47s incident retry)', async () => {
    // Same template sent 47s ago in this thread.
    recentTemplateSendCreatedAt = new Date(Date.now() - 47_000).toISOString()
    supabaseMock = makeSupabaseMock()

    const res = await postTemplate()
    const json = await res.json()

    expect(res.status).toBe(429)
    expect(json.error).toMatch(/just sent here/)
    expect(json.error).toMatch(/24 hours/)
    expect(sendTemplateMessage).not.toHaveBeenCalled()
    expect(messageInserts).toHaveLength(0)
  })

  it('allows the same template after the cooldown window passes', async () => {
    recentTemplateSendCreatedAt = new Date(Date.now() - 10 * 60_000).toISOString()
    supabaseMock = makeSupabaseMock()

    const res = await postTemplate()
    expect(res.status).toBe(200)
    expect(sendTemplateMessage).toHaveBeenCalledTimes(1)
  })

  it('allows the first send when nothing recent exists', async () => {
    const res = await postTemplate()
    expect(res.status).toBe(200)
    expect(sendTemplateMessage).toHaveBeenCalledTimes(1)
  })
})
