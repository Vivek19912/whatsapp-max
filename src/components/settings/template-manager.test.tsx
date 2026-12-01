import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";

import { TemplatePreviewBody } from "./template-manager";
import type { MessageTemplate } from "@/types";

// ---------------------------------------------------------------------------
// TemplateManager View action — icon-only Eye button first (View,
// Edit, Delete) opening a read-only preview dialog over the
// already-loaded row. The manager is a client component with live
// Supabase calls, so (like the Dial action tests) this pins the
// integration points as source assertions: button order/labels,
// dialog wiring, complete read-only content, and no write paths.
// ---------------------------------------------------------------------------

const root = process.cwd();
const src = readFileSync(
  `${root}/src/components/settings/template-manager.tsx`,
  "utf8",
);

describe("View action placement and labels", () => {
  it("renders View before Edit and Delete with tooltips", () => {
    const viewIdx = src.indexOf('aria-label="View template"');
    expect(viewIdx).toBeGreaterThan(-1);
    expect(src).toContain('title="View template"');
    // View opens the preview; it never touches the edit form.
    // (The onClick sits just above the aria-label; scope to this
    // button's close tag so later card actions don't leak in.)
    const viewBlock = src.slice(
      Math.max(0, viewIdx - 400),
      src.indexOf("</Button>", viewIdx),
    );
    expect(viewBlock).toContain("setPreviewTemplate(template)");
    expect(viewBlock).not.toContain("openEdit");
    // Order: the View button precedes every Edit/Delete control
    // on the card.
    expect(viewIdx).toBeLessThan(src.indexOf('aria-label="Edit template"'));
    expect(viewIdx).toBeLessThan(src.indexOf("setTemplateToDelete(template)"));
  });

  it("uses the Eye icon at the shared icon-button size", () => {
    expect(src).toContain('<Eye className="size-4" />');
  });
});

describe("read-only preview dialog", () => {
  it("opens from View state and closes without side effects", () => {
    expect(src).toContain("previewTemplate !== null");
    expect(src).toContain("TemplatePreviewBody");
    expect(src).toContain("Template Preview");
    expect(src).toContain("Close");
  });

  it("displays the complete stored template verbatim", () => {
    // Name, category, status, language badges.
    expect(src).toContain("{template.name}");
    expect(src).toContain("{template.category}");
    expect(src).toContain("{template.language}");
    expect(src).toContain("status.classes");
    // Header, body, footer rendered as stored text (pre-wrap
    // preserves line breaks; no sample substitution anywhere).
    expect(src).toContain("{template.header_content}");
    expect(src).toContain("{template.body_text}");
    expect(src).toContain("{template.footer_text}");
    expect(src).toContain("whitespace-pre-wrap");
    // Buttons with their stored details.
    expect(src).toContain("{b.text}");
    expect(src).toContain("{b.url}");
    expect(src).toContain("{b.phone_number}");
  });

  it("writes nothing: no submit, edit, delete, or sync paths", () => {
    const openIdx = src.indexOf("TemplatePreviewBody");
    const bodyStart = src.indexOf("function TemplatePreviewBody");
    const bodyEnd = src.indexOf("export function TemplateManager()");
    const body = src.slice(bodyStart, bodyEnd);
    for (const writer of [
      "handleSubmit",
      "openEdit",
      "setTemplateToDelete",
      "confirmDelete",
      "setForm(",
      "handleSyncFromMeta",
      "fetchTemplates",
    ]) {
      expect(body).not.toContain(writer);
    }
    expect(openIdx).toBeGreaterThan(-1);
  });

  it("renders the template's own header image for IMAGE headers (never a label)", () => {
    // The preview resolves the image from the row's own
    // header_media_url (normalized for old-host URLs), keeps the
    // aspect ratio, and handles load failures with an explicit
    // placeholder — never another template's image.
    expect(src).toContain("template.header_media_url");
    expect(src).toContain("normalizeSupabaseStorageUrl(headerMediaUrl)");
    expect(src).toContain("object-contain");
    expect(src).toContain("Image unavailable");
    expect(src).toContain("onError");
    expect(src).not.toContain("? 'Image header'");
  });
});

describe("TemplatePreviewBody image rendering (rendered output)", () => {
  const base: MessageTemplate = {
    id: "t1",
    user_id: "u1",
    name: "spiti_vandana_2_v2",
    category: "Utility",
    language: "en_US",
    status: "APPROVED",
    header_type: "image",
    header_media_url:
      "https://supabase.leadfix.in/storage/v1/object/public/chat-media/dharam-pal-v2/vandana.png",
    body_text: "Great News, {{1}}!",
    created_at: "2026-11-22T10:00:00.000Z",
  };
  const htmlOf = (t: MessageTemplate) =>
    renderToStaticMarkup(<TemplatePreviewBody template={t} onClose={() => {}} />);

  it("shows each template's own distinct image (production _v2 rows)", () => {
    const vandana = htmlOf(base);
    expect(vandana).toContain(
      'src="https://supabase.leadfix.in/storage/v1/object/public/chat-media/dharam-pal-v2/vandana.png"',
    );
    expect(vandana).toContain("object-contain");
    expect(vandana).toContain("Great News, {{1}}!");
    expect(vandana).not.toContain("Image header");
    expect(vandana).not.toContain("Image unavailable");

    const pooja = htmlOf({
      ...base,
      id: "t2",
      name: "himachal_pooja_v2",
      header_media_url:
        "https://supabase.leadfix.in/storage/v1/object/public/chat-media/dharam-pal-v2/pooja.png",
    });
    expect(pooja).toContain("dharam-pal-v2/pooja.png");
    expect(pooja).not.toContain("vandana.png");

    const deepika = htmlOf({
      ...base,
      id: "t3",
      name: "spiti_deepika_kashyap_v2",
      header_media_url:
        "https://supabase.leadfix.in/storage/v1/object/public/chat-media/dharam-pal-v2/deepika-kashyap.png",
    });
    expect(deepika).toContain("dharam-pal-v2/deepika-kashyap.png");
    expect(deepika).not.toContain("vandana.png");
    expect(deepika).not.toContain("pooja.png");
  });

  it("normalizes old-host image URLs instead of breaking", () => {
    const html = htmlOf({
      ...base,
      id: "t4",
      name: "spiti_vandana_2",
      header_media_url:
        "https://supabase.whatsappmax.in/storage/v1/object/public/chat-media/account-04ffa8a6-71f8-41dd-9d25-4be7666d8ab8/1795130574466-Sales_Person_1_3_.png",
    });
    expect(html).toContain(
      "https://supabase.leadfix.in/storage/v1/object/public/chat-media/account-04ffa8a6-71f8-41dd-9d25-4be7666d8ab8/1795130574466-Sales_Person_1_3_.png",
    );
    expect(html).not.toContain("supabase.whatsappmax.in");
    expect(html).not.toContain("Image unavailable");
  });

  it("shows an explicit placeholder when the image URL is missing", () => {
    const html = htmlOf({
      ...base,
      id: "t5",
      name: "spiti_harshita_thakur_2_v2",
      header_media_url: "",
    });
    expect(html).toContain("Image unavailable");
    expect(html).not.toContain("<img");
  });

  it("leaves TEXT headers and header-less templates unchanged", () => {
    const text = htmlOf({
      ...base,
      id: "t6",
      name: "hello_world",
      header_type: "text",
      header_content: "Hello!",
      header_media_url: "",
    });
    expect(text).toContain("Hello!");
    expect(text).not.toContain("<img");

    const none = htmlOf({
      ...base,
      id: "t7",
      name: "plain",
      header_type: undefined,
      header_media_url: undefined,
    });
    expect(none).not.toContain("<img");
    expect(none).not.toContain("Image unavailable");
  });

  it("keeps video/document headers on their existing labels", () => {
    const video = htmlOf({ ...base, id: "t8", header_type: "video", header_media_url: "https://cdn.test/clip.mp4" });
    expect(video).toContain("Video header");
    expect(video).not.toContain("<img");
    const doc = htmlOf({ ...base, id: "t9", header_type: "document", header_media_url: "https://cdn.test/terms.pdf" });
    expect(doc).toContain("Document header");
    expect(doc).not.toContain("<img");
  });
});
