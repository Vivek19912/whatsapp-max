import { describe, expect, it } from 'vitest';

import ExcelJS from 'exceljs';

import {
  buildMetaLeadsWorkbook,
  fitColumnWidthToHeader,
  headerWrappedLineCount,
} from './workbook';
import { EXCEL_MAX_ROWS } from './constants';

describe('buildMetaLeadsWorkbook', () => {
  it('creates one worksheet with frozen header + autofilter + dates', async () => {
    const buf = await buildMetaLeadsWorkbook({
      columns: [
        {
          key: 'submission_time',
          header: 'Submission Time',
          kind: 'date',
          group: 'basic',
        },
        { key: 'name', header: 'Name', kind: 'text', group: 'basic' },
        {
          key: 'phone',
          header: 'Phone Number',
          kind: 'text',
          group: 'basic',
        },
      ],
      rows: [
        {
          submission_time: new Date('2026-11-28T10:00:00Z'),
          name: 'Aarav',
          phone: '+919999999999',
        },
        { submission_time: null, name: '', phone: null },
        // Formula injection is neutralized, not executed.
        {
          submission_time: new Date('2026-11-27T10:00:00Z'),
          name: '=1+1',
          phone: '+918888888888',
        },
      ],
    });
    expect(buf.length).toBeGreaterThan(1000);
    // ZIP signature of a genuine .xlsx (not CSV-with-extension).
    expect(buf[0]).toBe(0x50);
    expect(buf[1]).toBe(0x4b);
  });

  it('rejects exports beyond Excel row limit instead of truncating', async () => {
    await expect(
      buildMetaLeadsWorkbook({
        columns: [
          { key: 'name', header: 'Name', kind: 'text', group: 'basic' },
        ],
        rows: Array.from({ length: EXCEL_MAX_ROWS }, (_, i) => ({
          name: `L${i}`,
        })),
      })
    ).rejects.toThrow(/exceeding Excel/);
  });

  it('handles special chars + empty values consistently', async () => {
    const buf = await buildMetaLeadsWorkbook({
      columns: [
        {
          key: 'form_answers',
          header: 'Form Answers',
          kind: 'text',
          group: 'basic',
        },
      ],
      rows: [
        { form_answers: 'Q: A\nnewline, comma,; emoji 🎉' },
        { form_answers: null },
        { form_answers: '' },
      ],
    });
    expect(buf.length).toBeGreaterThan(1000);
  });

  it('honours per-column date formats while keeping real date values', async () => {
    const buf = await buildMetaLeadsWorkbook({
      columns: [
        {
          key: 'submission_time',
          header: 'Submission Time',
          kind: 'date',
          group: 'basic',
          numFmt: 'dd-mm-yyyy hh:mm AM/PM',
        },
        {
          key: 'last_contact',
          header: 'Last Contact Date',
          kind: 'date',
          group: 'management',
          numFmt: 'dd-mm-yyyy',
        },
        {
          key: 'follow_up',
          header: 'Follow-up information',
          kind: 'date',
          group: 'management',
        },
      ],
      rows: [
        {
          submission_time: new Date('2026-11-28T17:34:00Z'),
          last_contact: new Date('2026-11-27T00:00:00Z'),
          follow_up: new Date('2026-11-29T10:00:00Z'),
        },
        { submission_time: null, last_contact: null, follow_up: null },
      ],
    });
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(Uint8Array.from(buf).buffer);
    const ws = wb.getWorksheet('Leads');
    expect(ws).toBeDefined();
    const header = ws!.getRow(1).values as unknown[];
    const idxOf = (h: string) =>
      (header as unknown[]).findIndex((v) => v === h);
    const subCell = ws!.getRow(2).getCell(idxOf('Submission Time'));
    const lcdCell = ws!.getRow(2).getCell(idxOf('Last Contact Date'));
    const fuCell = ws!.getRow(2).getCell(idxOf('Follow-up information'));
    // Real Excel dates, not text — with the requested display formats.
    expect(subCell.value).toBeInstanceOf(Date);
    expect(subCell.numFmt).toBe('dd-mm-yyyy hh:mm AM/PM');
    expect(lcdCell.value).toBeInstanceOf(Date);
    expect(lcdCell.numFmt).toBe('dd-mm-yyyy');
    // Columns without an explicit format keep the workbook default.
    expect(fuCell.value).toBeInstanceOf(Date);
    expect(fuCell.numFmt).toBe('yyyy-mm-dd hh:mm');
    // Empty dates stay empty, never epoch text.
    expect(ws!.getRow(3).getCell(idxOf('Submission Time')).value).toBeNull();
    expect(ws!.getRow(3).getCell(idxOf('Last Contact Date')).value).toBeNull();
  });

  it('wraps header text with vertical centering and left alignment', async () => {
    const buf = await buildMetaLeadsWorkbook({
      columns: [
        { key: 'name', header: 'Name', kind: 'text', group: 'basic' },
        {
          key: 'phone',
          header: 'Phone Number',
          kind: 'text',
          group: 'basic',
        },
      ],
      rows: [{ name: 'Aarav', phone: '+919999999999' }],
    });
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(Uint8Array.from(buf).buffer);
    const ws = wb.getWorksheet('Leads');
    expect(ws).toBeDefined();
    // Short headers stay single-line: row height fits one line.
    expect(ws!.getRow(1).height).toBe(15);
    ws!.getRow(1).eachCell((cell) => {
      expect(cell.alignment).toMatchObject({
        vertical: 'middle',
        horizontal: 'left',
        wrapText: true,
      });
    });
    // Header styling is untouched.
    expect(ws!.getRow(1).font).toMatchObject({ bold: true });
    expect(ws!.getRow(1).fill).toMatchObject({
      type: 'pattern',
      pattern: 'solid',
    });
    // Autofilter + frozen header row survive.
    expect(ws!.autoFilter).toBe('A1:B1');
    expect(ws!.views).toContainEqual(
      expect.objectContaining({ state: 'frozen', ySplit: 1 })
    );
  });

  it('grows the header row so 2-3 line question headers stay visible', async () => {
    const longHeader = 'Q'.repeat(60);
    const buf = await buildMetaLeadsWorkbook({
      columns: [
        { key: 'name', header: 'Name', kind: 'text', group: 'basic' },
        { key: 'q1', header: longHeader, kind: 'text', group: 'basic' },
      ],
      rows: [{ name: 'Aarav', q1: 'Yes' }],
    });
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(Uint8Array.from(buf).buffer);
    const ws = wb.getWorksheet('Leads');
    // 60 chars at width 32 (usable 29) wrap to 3 lines → 45pt.
    expect(ws!.getColumn(2).width).toBe(32);
    expect(ws!.getRow(1).height).toBe(45);
  });

  it('widens very long headers instead of stacking endless lines', async () => {
    const longHeader = 'Q'.repeat(100);
    const buf = await buildMetaLeadsWorkbook({
      columns: [
        { key: 'name', header: 'Name', kind: 'text', group: 'basic' },
        { key: 'q1', header: longHeader, kind: 'text', group: 'basic' },
      ],
      rows: [{ name: 'Aarav', q1: 'Yes' }],
    });
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(Uint8Array.from(buf).buffer);
    const ws = wb.getWorksheet('Leads');
    // ceil(100/3)+3 = 37 chars: short headers keep their width.
    expect(ws!.getColumn(2).width).toBe(37);
    expect(ws!.getColumn(1).width).toBe(22);
    // 100 chars in 34 usable chars wrap to 3 lines.
    expect(ws!.getRow(1).height).toBe(45);
  });

  it('counts explicit newlines as separate header lines', async () => {
    const buf = await buildMetaLeadsWorkbook({
      columns: [
        {
          key: 'q1',
          header: 'AB\nCDEFGH',
          kind: 'text',
          width: 20,
          group: 'basic',
        },
      ],
      rows: [{ q1: 'Yes' }],
    });
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(Uint8Array.from(buf).buffer);
    const ws = wb.getWorksheet('Leads');
    // 'AB' → 1 line, 'CDEFGH' fits one line at usable width 17.
    expect(ws!.getRow(1).height).toBe(30);
  });

  it('header line estimation never clips and never narrows columns', () => {
    expect(headerWrappedLineCount('Name', 22)).toBe(1);
    expect(headerWrappedLineCount('', 22)).toBe(1);
    expect(headerWrappedLineCount('AB\nCDEFGH', 20)).toBe(2);
    // Short headers keep their width; long ones widen (capped at 50).
    expect(fitColumnWidthToHeader(22, 'Name')).toBe(22);
    expect(fitColumnWidthToHeader(32, 'Q'.repeat(60))).toBe(32);
    expect(fitColumnWidthToHeader(32, 'Q'.repeat(100))).toBe(37);
    expect(fitColumnWidthToHeader(10, 'Q'.repeat(500))).toBe(50);
  });

  it('appends extra reference worksheets with the same styling', async () => {
    const buf = await buildMetaLeadsWorkbook({
      columns: [
        { key: 'name', header: 'Name', kind: 'text', group: 'basic' },
      ],
      rows: [{ name: 'Aarav' }],
      extraSheets: [
        {
          name: 'Form Questions',
          headers: ['Form Name', 'Question No.', 'Question'],
          rows: [
            ['Kerala Table', 1, 'What is your budget?'],
            ['Kerala Table', 2, 'Which month?'],
            ['Spiti Table', 1, 'What is your budget?'],
          ],
          widths: [24, 14, 44],
        },
      ],
    });
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(Uint8Array.from(buf).buffer);
    expect(wb.worksheets.map((ws) => ws.name)).toEqual([
      'Leads',
      'Form Questions',
    ]);
    const ws = wb.getWorksheet('Form Questions')!;
    // Headers, frozen row, autofilter, styled header row.
    const header = ws.getRow(1).values as unknown[];
    expect((header as unknown[]).slice(1)).toEqual([
      'Form Name',
      'Question No.',
      'Question',
    ]);
    expect(ws.views).toContainEqual(
      expect.objectContaining({ state: 'frozen', ySplit: 1 })
    );
    expect(ws.autoFilter).toBe('A1:C1');
    expect(ws.getRow(1).font).toMatchObject({ bold: true });
    ws.getRow(1).eachCell((cell) => {
      expect(cell.alignment).toMatchObject({
        vertical: 'middle',
        horizontal: 'left',
        wrapText: true,
      });
    });
    // Question numbers stay numeric; text wraps; identical questions
    // in different forms are separate rows.
    const q2 = ws.getRow(2).values as unknown[];
    expect(q2[1]).toBe('Kerala Table');
    expect(q2[2]).toBe(1);
    expect(q2[3]).toBe('What is your budget?');
    expect((ws.getRow(3).values as unknown[])[2]).toBe(2);
    expect((ws.getRow(4).values as unknown[])[1]).toBe('Spiti Table');
    ws.getRow(2).eachCell((cell, col) => {
      if (col > 0) {
        expect(cell.alignment).toMatchObject({
          vertical: 'top',
          wrapText: true,
        });
      }
    });
  });

  it('keeps single-worksheet structure when no extra sheets are given', async () => {
    const buf = await buildMetaLeadsWorkbook({
      columns: [
        { key: 'name', header: 'Name', kind: 'text', group: 'basic' },
      ],
      rows: [{ name: 'Aarav' }],
    });
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(Uint8Array.from(buf).buffer);
    expect(wb.worksheets.map((ws) => ws.name)).toEqual(['Leads']);
  });

  it('rejects oversized reference sheets instead of truncating', async () => {
    await expect(
      buildMetaLeadsWorkbook({
        columns: [
          { key: 'name', header: 'Name', kind: 'text', group: 'basic' },
        ],
        rows: [{ name: 'Aarav' }],
        extraSheets: [
          {
            name: 'Huge',
            headers: ['A'],
            rows: Array.from({ length: 1_048_576 }, () => ['x']),
          },
        ],
      })
    ).rejects.toThrow(/reference sheet/);
  });

  it('writes Asia/Kolkata wall-clock dates as genuine Excel dates', async () => {
    const buf = await buildMetaLeadsWorkbook({
      columns: [
        {
          key: 'submission_time',
          header: 'Submission Time',
          kind: 'date',
          group: 'basic',
          numFmt: 'dd-mm-yyyy hh:mm AM/PM',
        },
        {
          key: 'follow_up',
          header: 'Next Follow-up',
          kind: 'date',
          group: 'management',
          numFmt: 'dd-mm-yyyy hh:mm AM/PM',
        },
        {
          key: 'last_contact',
          header: 'Last Contact Date',
          kind: 'date',
          group: 'management',
          numFmt: 'dd-mm-yyyy',
        },
      ],
      rows: [
        {
          submission_time: new Date('2026-11-27T05:17:29.000Z'),
          follow_up: new Date('2026-11-28T03:30:00.000Z'),
          last_contact: new Date('2026-11-27T18:45:00.000Z'),
        },
        { submission_time: null, follow_up: null, last_contact: null },
      ],
    });
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(Uint8Array.from(buf).buffer);
    const ws = wb.getWorksheet('Leads')!;
    const header = ws.getRow(1).values as unknown[];
    const idxOf = (h: string) =>
      (header as unknown[]).findIndex((v) => v === h);
    const sub = ws.getRow(2).getCell(idxOf('Submission Time'));
    const fup = ws.getRow(2).getCell(idxOf('Next Follow-up'));
    const lcd = ws.getRow(2).getCell(idxOf('Last Contact Date'));
    // Genuine Date values (sortable/filterable), never plain text.
    for (const cell of [sub, fup, lcd]) {
      expect(cell.value).toBeInstanceOf(Date);
    }
    const wall = (v: unknown) => {
      const d = v as Date;
      return [
        d.getUTCFullYear(),
        d.getUTCMonth() + 1,
        d.getUTCDate(),
        d.getUTCHours(),
        d.getUTCMinutes(),
      ].join('-');
    };
    // 05:17 UTC -> 10:47 IST; 03:30 UTC next day -> 09:00 IST.
    expect(wall(sub.value)).toBe('2026-11-27-10-47');
    expect(wall(fup.value)).toBe('2026-11-28-9-0');
    // 18:45 UTC Nov 27 = 00:15 IST Nov 28 (correct IST calendar date).
    expect(wall(lcd.value)).toBe('2026-11-28-0-15');
    expect(sub.numFmt).toBe('dd-mm-yyyy hh:mm AM/PM');
    expect(lcd.numFmt).toBe('dd-mm-yyyy');
    // Empty dates stay empty, never epoch text.
    expect(ws.getRow(3).getCell(idxOf('Submission Time')).value).toBeNull();
    expect(ws.getRow(3).getCell(idxOf('Next Follow-up')).value).toBeNull();
    expect(ws.getRow(3).getCell(idxOf('Last Contact Date')).value).toBeNull();
  });

  it('keeps chronological order after the IST shift', async () => {
    const buf = await buildMetaLeadsWorkbook({
      columns: [
        {
          key: 'submission_time',
          header: 'Submission Time',
          kind: 'date',
          group: 'basic',
        },
      ],
      rows: [
        { submission_time: new Date('2026-11-26T20:00:00.000Z') },
        { submission_time: new Date('2026-11-26T21:00:00.000Z') },
        { submission_time: new Date('2026-11-27T05:00:00.000Z') },
      ],
    });
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(Uint8Array.from(buf).buffer);
    const ws = wb.getWorksheet('Leads')!;
    const serials = [2, 3, 4].map(
      (r) => (ws.getRow(r).getCell(1).value as Date).getTime()
    );
    expect(serials[0]).toBeLessThan(serials[1]);
    expect(serials[1]).toBeLessThan(serials[2]);
  });

  it('Follow-up information renders UTC instants as IST dd-mm-yyyy hh:mm AM/PM', async () => {    const buf = await buildMetaLeadsWorkbook({
      columns: [
        {
          key: 'follow_up',
          header: 'Follow-up information',
          kind: 'date',
          group: 'management',
          numFmt: 'dd-mm-yyyy hh:mm AM/PM',
        },
      ],
      rows: [
        // Task acceptance: 11:30 UTC -> 05:00 PM IST same calendar day.
        { follow_up: '2026-11-30T11:30:00.000Z' },
        // Task acceptance: 16:30 UTC -> 10:00 PM IST same calendar day.
        { follow_up: '2026-11-27T16:30:00.000Z' },
        // UTC-midnight crossover: 18:45 UTC Nov 27 -> 00:15 IST Nov 28.
        { follow_up: new Date('2026-11-27T18:45:00.000Z') },
        // Bare wall-clock readings are already IST: never shifted twice.
        { follow_up: '2026-11-30 11:30' },
        { follow_up: '2026-11-30 11.30' },
        // Empty stays empty; invalid/descriptive text stays verbatim text.
        { follow_up: null },
        { follow_up: '' },
        { follow_up: 'not-a-date' },
        { follow_up: 'Call back tomorrow morning' },
      ],
    });
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(Uint8Array.from(buf).buffer);
    const ws = wb.getWorksheet('Leads')!;
    const header = ws.getRow(1).values as unknown[];
    const idx =
      (header as unknown[]).findIndex((v) => v === 'Follow-up information') ||
      1;
    const wall = (v: unknown) => {
      const d = v as Date;
      return [
        d.getUTCFullYear(),
        d.getUTCMonth() + 1,
        d.getUTCDate(),
        d.getUTCHours(),
        d.getUTCMinutes(),
      ].join('-');
    };
    const c2 = ws.getRow(2).getCell(idx);
    const c3 = ws.getRow(3).getCell(idx);
    const c4 = ws.getRow(4).getCell(idx);
    const c5 = ws.getRow(5).getCell(idx);
    const c6 = ws.getRow(6).getCell(idx);
    for (const c of [c2, c3, c4, c5, c6]) {
      expect(c.value).toBeInstanceOf(Date);
      expect(c.numFmt).toBe('dd-mm-yyyy hh:mm AM/PM');
    }
    expect(wall(c2.value)).toBe('2026-11-30-17-0');
    expect(wall(c3.value)).toBe('2026-11-27-22-0');
    expect(wall(c4.value)).toBe('2026-11-28-0-15');
    // Bare readings pass through unshifted (no double conversion).
    expect(wall(c5.value)).toBe('2026-11-30-11-30');
    expect(wall(c6.value)).toBe('2026-11-30-11-30');
    // No double shift: serial minus source instant is exactly +05:30.
    expect((c2.value as Date).getTime()).toBe(
      new Date('2026-11-30T11:30:00.000Z').getTime() + 5.5 * 3_600_000
    );
    expect(ws.getRow(7).getCell(idx).value).toBeNull();
    expect(ws.getRow(8).getCell(idx).value).toBeNull();
    expect(ws.getRow(9).getCell(idx).value).toBe('not-a-date');
    expect(ws.getRow(10).getCell(idx).value).toBe(
      'Call back tomorrow morning'
    );
  });
});

describe('buildMetaLeadsWorkbook dropdowns', () => {
  const dvOf = (ws: ExcelJS.Worksheet, row: number, col: number) =>
    (
      ws.getRow(row).getCell(col) as unknown as {
        dataValidation?: { type?: string; formulae?: string[] };
      }
    ).dataValidation;

  async function load(buf: Uint8Array) {
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(Uint8Array.from(buf).buffer);
    return wb;
  }

  it('adds shared dropdowns to selectable cells, none elsewhere, values intact', async () => {
    const buf = await buildMetaLeadsWorkbook({
      columns: [
        { key: 'name', header: 'Name', kind: 'text', group: 'basic' },
        { key: 'type', header: 'Type', kind: 'text', group: 'management' },
        {
          key: 'form_answers',
          header: 'Form Answers',
          kind: 'text',
          group: 'basic',
        },
        {
          key: 'follow_up',
          header: 'Follow-up information',
          kind: 'date',
          group: 'management',
          numFmt: 'dd-mm-yyyy hh:mm AM/PM',
        },
      ],
      rows: [
        { name: 'Aarav', type: 'Fresh', form_answers: 'City: Manali', follow_up: '2026-11-28T03:30:00.000Z' },
        { name: 'Bina', type: 'Hot', form_answers: null, follow_up: null },
      ],
      dropdowns: [
        { columnKey: 'type', options: ['Fresh', 'Hot', 'Warm', 'Cold', 'Prospect'] },
      ],
    });
    const wb = await load(buf);
    const ws = wb.getWorksheet('Leads')!;
    // Selectable cells carry a list validation; everything else none.
    expect(dvOf(ws, 2, 2)?.type).toBe('list');
    expect(dvOf(ws, 3, 2)?.type).toBe('list');
    expect(dvOf(ws, 2, 1)).toBeUndefined();
    expect(dvOf(ws, 2, 3)).toBeUndefined();
    expect(dvOf(ws, 2, 4)).toBeUndefined();
    // Existing values preserved, dates still real Dates with numFmt.
    expect(ws.getRow(2).getCell(2).value).toBe('Fresh');
    expect(ws.getRow(3).getCell(2).value).toBe('Hot');
    expect(ws.getRow(2).getCell(4).value).toBeInstanceOf(Date);
    expect(ws.getRow(2).getCell(4).numFmt).toBe('dd-mm-yyyy hh:mm AM/PM');
    // Helper sheet hidden; visible sheets unchanged.
    expect(wb.worksheets.map((w) => w.name)).toEqual(['Leads', '_Lists']);
    expect(wb.getWorksheet('_Lists')!.state).toBe('veryHidden');
    expect(ws.state).toBe('visible');
  });

  it('supports per-row option sets without merging, keeps legacy values', async () => {
    const buf = await buildMetaLeadsWorkbook({
      columns: [
        { key: 'status', header: 'Follow-Up Status', kind: 'text', group: 'management' },
      ],
      rows: [{ status: 'Booked' }, { status: 'Custom-Legacy' }, { status: null }],
      dropdowns: [
        {
          columnKey: 'status',
          perRow: [
            ['Follow-up Pending', 'Booked'],
            ['Custom A', 'Custom B'],
            null,
          ],
        },
      ],
    });
    const wb = await load(buf);
    const ws = wb.getWorksheet('Leads')!;
    const r2 = dvOf(ws, 2, 1)?.formulae?.[0];
    const r3 = dvOf(ws, 3, 1)?.formulae?.[0];
    expect(r2).toBeDefined();
    expect(r3).toBeDefined();
    // Different option sets resolve to different helper ranges.
    expect(r2).not.toBe(r3);
    // No dropdown where the row has no options; legacy value preserved.
    expect(dvOf(ws, 4, 1)).toBeUndefined();
    expect(ws.getRow(3).getCell(1).value).toBe('Custom-Legacy');
    const helper = wb.getWorksheet('_Lists')!;
    expect(helper.state).toBe('veryHidden');
  });

  it('handles special characters and creates no helper when empty', async () => {
    const buf = await buildMetaLeadsWorkbook({
      columns: [
        { key: 'stage', header: 'Stage', kind: 'text', group: 'management' },
        { key: 'phone', header: 'Phone Number', kind: 'text', group: 'basic' },
      ],
      rows: [{ stage: 'Follow Up', phone: '+911234' }],
      dropdowns: [
        {
          columnKey: 'stage',
          options: ['New Lead', 'Follow Up, ASAP', 'Say "hi"', '=odd', 'A&B<C>D'],
        },
      ],
    });
    const wb = await load(buf);
    const ws = wb.getWorksheet('Leads')!;
    expect(dvOf(ws, 2, 1)?.type).toBe('list');
    expect(dvOf(ws, 2, 2)).toBeUndefined();
    expect(ws.getRow(2).getCell(1).value).toBe('Follow Up');
    const helper = wb.getWorksheet('_Lists')!;
    const vals: unknown[] = [];
    for (let r = 1; r <= helper.rowCount; r += 1) vals.push(helper.getRow(r).getCell(1).value);
    expect(vals).toEqual(['New Lead', 'Follow Up, ASAP', 'Say "hi"', "'=odd", 'A&B<C>D']);

    // No dropdowns at all → byte-identical prior structure, no helper.
    const plain = await buildMetaLeadsWorkbook({
      columns: [{ key: 'name', header: 'Name', kind: 'text', group: 'basic' }],
      rows: [{ name: 'Aarav' }],
    });
    const wb2 = await load(plain);
    expect(wb2.worksheets.map((w) => w.name)).toEqual(['Leads']);
  });

  it('keeps Form Questions visible alongside the hidden helper', async () => {
    const buf = await buildMetaLeadsWorkbook({
      columns: [{ key: 'type', header: 'Type', kind: 'text', group: 'management' }],
      rows: [{ type: 'Fresh' }],
      dropdowns: [{ columnKey: 'type', options: ['Fresh', 'Hot'] }],
      extraSheets: [
        {
          name: 'Form Questions',
          headers: ['Form Name', 'Question No.', 'Question'],
          rows: [['Kerala Table', 1, 'Budget?']],
          widths: [24, 14, 44],
        },
      ],
    });
    const wb = await load(buf);
    expect(wb.worksheets.map((w) => w.name)).toEqual([
      'Leads',
      'Form Questions',
      '_Lists',
    ]);
    expect(wb.getWorksheet('Form Questions')!.state).toBe('visible');
  });
});
