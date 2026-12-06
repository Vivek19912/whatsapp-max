// Regression tests for the New Message Template PDF upload bug.
//
// Bug: selecting a PDF under a document header briefly showed success,
// then the staged PDF disappeared (dropzone returned), the filename
// stayed, and "Attach a PDF file." appeared. Editing other fields
// (Body Text, filename, etc.) could also wipe a just-uploaded PDF.
//
// Root cause: the dialog mixed async upload completion
// `setForm((f) => ({ ...f, header_media_url: publicUrl }))` with
// synchronous field edits using stale closures
// `setForm({ ...form, ... })`. When the async success landed next to
// a stale snapshot, the stale `{ ...form }` (with header_media_url '')
// overwrote the new URL. There was also no guard against stale XHR
// completions (replace/remove/close mid-upload) and no inline
// missing-PDF validation keyed on the persisted URL.

import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const root = process.cwd();
const src = (p: string) => readFileSync(`${root}/${p}`, 'utf8');

describe('template PDF upload regression — stale state overwrite', () => {
  const dialog = src('src/components/settings/template-manager.tsx');

  it('uses functional setForm for every field edit so async upload cannot be clobbered', () => {
    // No stale-closure snapshot may remain: every field edit must
    // merge onto the latest state.
    expect(dialog).not.toContain('setForm({ ...form');
    // Spot-check the fields named in the bug (body + filename edits
    // must preserve header_media_url). Whitespace-insensitive: the
    // codebase formats multi-line updates.
    const norm = dialog.replace(/\s+/g, ' ');
    expect(norm).toContain('setForm((f) => ({ ...f, body_text:');
    expect(norm).toContain('setForm((f) => ({ ...f, header_filename:');
    expect(norm).toContain('setForm((f) => ({ ...f, header_media_url: publicUrl');
  });

  it('tracks the in-flight upload and ignores stale completions', () => {
    expect(dialog).toContain('docUploadSeqRef');
    expect(dialog).toContain('mySeq !== docUploadSeqRef.current');
    // Stale success cleans up its orphan instead of overwriting newer state.
    expect(dialog).toContain('void deleteStagedDoc(path)');
    // Replace/remove/switch/close invalidate the in-flight upload.
    expect(dialog).toContain('docUploadSeqRef.current++');
  });

  it('validates the persisted URL, never the transient File object', () => {
    // Missing-PDF error is derived from header_media_url (what Meta
    // submission reads), not from docFileMeta/File.
    expect(dialog).toContain('docMissingError');
    expect(dialog).toContain("header_media_url.trim() !== ''");
    expect(dialog).toContain("return 'Attach a PDF file.'");
    // The transient meta is never used as a validity signal.
    const missingBlockStart = dialog.indexOf('const docMissingError');
    const missingBlock = dialog.slice(missingBlockStart, missingBlockStart + 800);
    expect(missingBlock).not.toContain('docFileMeta');
    expect(missingBlock).not.toContain('File');
  });

  it('surfaces missing-PDF inline and blocks submit while incomplete', () => {
    // Inline alert under the dropzone (in addition to upload failures).
    expect(dialog).toContain('{!docError && docMissingError &&');
    // Submit guard + disabled state use the same signal.
    expect(dialog).toContain('if (docMissingError)');
    expect(dialog).toContain('docMissingError !== null');
    // Mid-upload submit is still blocked and the form is preserved.
    expect(dialog).toContain('if (uploadingDoc)');
    expect(dialog).toContain('Wait for the PDF upload to finish');
  });

  it('submits the stored document reference for Meta review', () => {
    // Payload carries the staged URL; the submit route turns it into
    // Meta's header_handle server-side. The File object never leaves
    // the browser except via the staged upload.
    expect(dialog).toContain('header_media_url:');
    expect(dialog).toContain('header_filename:');
    const lib = src('src/lib/whatsapp/template-header-handle.ts');
    expect(lib).toContain('ensureDocumentHeaderHandle');
    expect(lib).toContain('header_media_url');
  });

  it('simulates the lost-update race: functional updates preserve the URL', () => {
    // Pure React-queue simulation of the reported race:
    // S0 = { url: '', body: '' }; upload resolves async while the
    // user types. Non-functional snapshots lose the URL; functional
    // updates preserve it.
    type Form = { url: string; body: string };
    const applyQueue = (
      initial: Form,
      updates: Array<Form | ((f: Form) => Form)>,
    ): Form => {
      let s = initial;
      for (const u of updates) s = typeof u === 'function' ? (u as (f: Form) => Form)(s) : u;
      return s;
    };
    const staleSnapshot: Form = { url: '', body: '' };
    const publicUrl = 'https://cdn.test/account-1/123-proposal.pdf';

    // Buggy order: async success queues first, stale typing queues last.
    const buggy = applyQueue({ url: '', body: '' }, [
      (f) => ({ ...f, url: publicUrl }),
      { ...staleSnapshot, body: 'Hello {{1}}' },
    ]);
    expect(buggy.url).toBe('');

    // Fixed: both updates are functional.
    const fixed = applyQueue({ url: '', body: '' }, [
      (f) => ({ ...f, url: publicUrl }),
      (f) => ({ ...f, body: 'Hello {{1}}' }),
    ]);
    expect(fixed.url).toBe(publicUrl);
    expect(fixed.body).toBe('Hello {{1}}');
  });
});
