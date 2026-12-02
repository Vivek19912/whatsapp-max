import { describe, expect, it } from 'vitest';
import {
  defaultDocumentFilename,
  resolveDocumentFilename,
  sanitizeDocumentFilename,
  stripStoragePrefix,
} from './document-filename';

describe('stripStoragePrefix', () => {
  it('strips a leading timestamp prefix from staged storage names', () => {
    expect(stripStoragePrefix('1796237187116-Company_Profile.pdf')).toBe(
      'Company_Profile.pdf',
    );
  });
  it('leaves names without a numeric prefix untouched', () => {
    expect(stripStoragePrefix('Company_Profile.pdf')).toBe('Company_Profile.pdf');
    expect(stripStoragePrefix('123.pdf')).toBe('123.pdf');
  });
});

describe('defaultDocumentFilename', () => {
  it('returns the URL basename without the storage prefix', () => {
    expect(
      defaultDocumentFilename(
        'https://cdn.test/account-acct-1/1796237187116-Company_Profile.pdf',
      ),
    ).toBe('Company_Profile.pdf');
  });
  it('keeps plain names as-is', () => {
    expect(defaultDocumentFilename('https://x.com/a/b/Quote.pdf')).toBe('Quote.pdf');
    expect(defaultDocumentFilename('Quote.pdf')).toBe('Quote.pdf');
  });
  it('returns null for empty or missing input', () => {
    expect(defaultDocumentFilename('')).toBeNull();
    expect(defaultDocumentFilename(null)).toBeNull();
  });
});

describe('sanitizeDocumentFilename', () => {
  it('strips dirs and forbidden chars', () => {
    expect(sanitizeDocumentFilename('C:\\fakepath\\a.pdf', null)).toBe('a.pdf');
    expect(sanitizeDocumentFilename('../../evil:name?.pdf', null)).toBe(
      'evilname.pdf',
    );
  });
  it('returns null when nothing usable remains', () => {
    expect(sanitizeDocumentFilename('...', null)).toBeNull();
  });
  it('appends an extension when the name has none', () => {
    expect(sanitizeDocumentFilename('noext', 'https://x.com/f.pdf')).toBe(
      'noext.pdf',
    );
  });
});

describe('resolveDocumentFilename — configure-once precedence', () => {
  const URL = 'https://cdn.test/account-1/1796237187116-original.pdf';

  it('uses the saved template filename with no per-send input', () => {
    expect(resolveDocumentFilename(URL, undefined, 'Company_Profile.pdf')).toBe(
      'Company_Profile.pdf',
    );
  });

  it('prefers an explicit per-send override over the saved name', () => {
    expect(
      resolveDocumentFilename(URL, 'Override.pdf', 'Company_Profile.pdf'),
    ).toBe('Override.pdf');
  });

  it('falls back to the URL basename when nothing is saved', () => {
    expect(resolveDocumentFilename(URL)).toBe('original.pdf');
    expect(resolveDocumentFilename(URL, undefined, null)).toBe('original.pdf');
    expect(resolveDocumentFilename(URL, undefined, '   ')).toBe('original.pdf');
  });

  it('falls through a stale saved value to the URL default', () => {
    expect(resolveDocumentFilename(URL, undefined, '???')).toBe('original.pdf');
  });

  it('throws on an explicitly empty override', () => {
    expect(() => resolveDocumentFilename(URL, '   ', 'Saved.pdf')).toThrow(
      /must not be empty/,
    );
  });

  it('returns null when nothing yields a name', () => {
    expect(resolveDocumentFilename(null, undefined, null)).toBeNull();
  });
});
