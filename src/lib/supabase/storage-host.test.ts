import { describe, expect, it } from 'vitest';
import {
  NEW_SUPABASE_HOST,
  normalizeSupabaseStorageUrl,
  normalizeSupabaseStorageUrlInText,
  normalizeSupabaseStorageUrlsInValue,
} from './storage-host';

const OLD =
  'https://supabase.whatsappmax.in/storage/v1/object/public/chat-media/account-1/a.png';
const NEW =
  'https://supabase.leadfix.in/storage/v1/object/public/chat-media/account-1/a.png';

describe('normalizeSupabaseStorageUrl', () => {
  it('rewrites the old public storage URL to the new host', () => {
    expect(normalizeSupabaseStorageUrl(OLD)).toBe(NEW);
  });

  it('keeps the storage path identical', () => {
    const out = new URL(normalizeSupabaseStorageUrl(OLD) as string);
    const expected = new URL(NEW);
    expect(out.pathname).toBe(expected.pathname);
    expect(out.pathname).toBe(
      '/storage/v1/object/public/chat-media/account-1/a.png'
    );
  });

  it('preserves query parameters exactly', () => {
    const src = `${OLD}?token=abc&download=1`;
    const out = normalizeSupabaseStorageUrl(src) as string;
    expect(out).toBe(`${NEW}?token=abc&download=1`);
    expect(new URL(out).search).toBe('?token=abc&download=1');
  });

  it('preserves the fragment', () => {
    const src = `${OLD}#preview`;
    expect(normalizeSupabaseStorageUrl(src)).toBe(`${NEW}#preview`);
  });

  it('preserves query and fragment together', () => {
    const src = `${OLD}?x=1&y=2#frag`;
    expect(normalizeSupabaseStorageUrl(src)).toBe(`${NEW}?x=1&y=2#frag`);
  });

  it('matches the hostname case-insensitively', () => {
    const src =
      'https://SUPABASE.WHATSAPPMAX.IN/storage/v1/object/public/chat-media/a.png';
    const out = normalizeSupabaseStorageUrl(src) as string;
    expect(new URL(out).hostname).toBe(NEW_SUPABASE_HOST);
    expect(new URL(out).pathname).toBe(
      '/storage/v1/object/public/chat-media/a.png'
    );
  });

  it('leaves relative URLs unchanged', () => {
    expect(normalizeSupabaseStorageUrl('/api/whatsapp/media/abc')).toBe(
      '/api/whatsapp/media/abc'
    );
    expect(
      normalizeSupabaseStorageUrl('/storage/v1/object/public/chat-media/a.png')
    ).toBe('/storage/v1/object/public/chat-media/a.png');
  });

  it('leaves empty, null, and undefined unchanged', () => {
    expect(normalizeSupabaseStorageUrl('')).toBe('');
    expect(normalizeSupabaseStorageUrl('   ')).toBe('   ');
    expect(normalizeSupabaseStorageUrl(null)).toBeNull();
    expect(normalizeSupabaseStorageUrl(undefined)).toBeUndefined();
  });

  it('leaves invalid URLs unchanged', () => {
    expect(normalizeSupabaseStorageUrl('not a url')).toBe('not a url');
    expect(
      normalizeSupabaseStorageUrl('supabase.whatsappmax.in/no-scheme.png')
    ).toBe('supabase.whatsappmax.in/no-scheme.png');
  });

  it('leaves every other hostname unchanged', () => {
    const others = [
      'https://whatsappmax.in/file.png',
      'https://www.whatsappmax.in/file.png',
      'https://supabase.interscalechat.co.in/storage/v1/object/public/chat-media/a.png',
      'https://interscalechat.co.in/a.png',
      'https://xyz.supabase.co/storage/v1/object/public/a.png',
      'https://cdn.test/other.jpg',
      'https://supabase.whatsappmax.in.evil.com/storage/a.png',
    ];
    for (const url of others) {
      expect(normalizeSupabaseStorageUrl(url)).toBe(url);
    }
  });

  it('preserves the scheme of the original URL', () => {
    const src = OLD.replace('https://', 'http://');
    const out = normalizeSupabaseStorageUrl(src) as string;
    expect(out.startsWith('http://supabase.leadfix.in/')).toBe(true);
  });

  it("does not mutate the caller's stored value", () => {
    const stored = { media_url: OLD };
    const snapshot = JSON.stringify(stored);
    normalizeSupabaseStorageUrl(stored.media_url);
    expect(JSON.stringify(stored)).toBe(snapshot);
  });
});

describe('normalizeSupabaseStorageUrlInText', () => {
  it('rewrites an old-host URL inside quick-reply style prose', () => {
    const text = `Receipt attached ${OLD} let me know`;
    const out = normalizeSupabaseStorageUrlInText(text);
    expect(out).toBe(`Receipt attached ${NEW} let me know`);
  });

  it('leaves unrelated text byte-for-byte unchanged', () => {
    const text =
      'Hello, your order #123 is ready. Visit https://example.com/track for details.';
    expect(normalizeSupabaseStorageUrlInText(text)).toBe(text);
  });

  it('handles multiple URLs in one string', () => {
    const second =
      'https://supabase.whatsappmax.in/storage/v1/object/public/chat-media/b.pdf?x=1';
    const out = normalizeSupabaseStorageUrlInText(`a ${OLD} b ${second}`);
    expect(out).toBe(
      `a ${NEW} b https://supabase.leadfix.in/storage/v1/object/public/chat-media/b.pdf?x=1`
    );
  });

  it('does not rewrite lookalike domains inside text', () => {
    const text =
      'see https://supabase.whatsappmax.in.evil.com/x and https://whatsappmax.in/y';
    expect(normalizeSupabaseStorageUrlInText(text)).toBe(text);
  });
});

describe('normalizeSupabaseStorageUrlsInValue (flow/automation JSONB)', () => {
  it('normalizes bare URL fields without touching sibling config', () => {
    const config = {
      media_type: 'image',
      media_url: OLD,
      caption: 'hello',
      next_node_key: 'end',
    };
    const out = normalizeSupabaseStorageUrlsInValue(config);
    expect(out).toEqual({ ...config, media_url: NEW });
    // Input must not be mutated — the DB row stays on the old host.
    expect(config.media_url).toBe(OLD);
  });

  it('normalizes nested rotation messages and leaves counts alone', () => {
    const step = {
      selection_mode: 'rotate',
      messages: [
        { media_type: 'image', media_url: OLD, caption: 'A' },
        {
          media_type: 'document',
          media_url: 'https://cdn.test/b.pdf',
          caption: 'B',
        },
      ],
    };
    const out = normalizeSupabaseStorageUrlsInValue(step);
    expect(out.messages[0].media_url).toBe(NEW);
    expect(out.messages[1].media_url).toBe('https://cdn.test/b.pdf');
    expect(step.messages[0].media_url).toBe(OLD);
  });

  it('returns the same reference when nothing needs rewriting', () => {
    const config = { media_url: 'https://cdn.test/a.png', text: 'hi' };
    expect(normalizeSupabaseStorageUrlsInValue(config)).toBe(config);
  });
});

describe('template media retrieval uses the normalized URL', () => {
  it('normalizes a stored approved-template header before Meta fetch/send', () => {
    const storedHeader =
      'https://supabase.whatsappmax.in/storage/v1/object/public/chat-media/header.jpg';
    const fetchTarget = normalizeSupabaseStorageUrl(storedHeader) as string;
    expect(fetchTarget).toBe(
      'https://supabase.leadfix.in/storage/v1/object/public/chat-media/header.jpg'
    );
    // Stored template row keeps the old host; only the in-memory fetch/send
    // target uses the new host.
    expect(storedHeader).toContain('supabase.whatsappmax.in');
  });
});
