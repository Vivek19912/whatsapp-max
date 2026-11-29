// ============================================================
// Meta Leads Export — .xlsx workbook builder (exceljs).
//
// The Leads worksheet carries the export columns (headers match
// Workspace display names). An All Meta Leads workbook may also
// carry extra reference worksheets (e.g. Form Questions).
// Values pass through sanitizeExcelValue (formula-injection guard).
// Date columns render as real Excel dates (per-column numFmt;
// default yyyy-mm-dd hh:mm). Freeze header row + autofilter.
// Sensible widths, no truncation.
// ============================================================

import ExcelJS from 'exceljs';

import { EXPORT_SHEET_NAME, sanitizeExcelValue } from './constants';
import { EXPORT_LISTS_SHEET_NAME } from './dropdowns';
import {
  istWallClockToDate,
  parseExportDateTime,
  toExcelISTWallClock,
} from './ist-dates';
import type { ExportColumnGroup } from './column-selection';

export interface ExportColumn {
  /** Stable key (for mapping, never displayed). */
  key: string;
  /** Display header (already resolved: overrides + formatColumnLabel). */
  header: string;
  /** Column kind for formatting/width. */
  kind: 'text' | 'date' | 'number';
  /**
   * Step-2 dialog group. Every column belongs to exactly one group
   * (`basic`: identity + form answers, no group checkbox;
   * `management`: assignment/follow-up fields, tri-state master).
   */
  group: ExportColumnGroup;
  /**
   * Explicit Excel number-format code for `date` columns. When set
   * it wins over the workbook default (`yyyy-mm-dd hh:mm`), so
   * individual columns (Submission Time, Last Contact Date) can
   * carry their own display format while the stored Date value
   * stays a real Excel date.
   */
  numFmt?: string;
  /** Preferred width override (chars). */
  width?: number;
}

export interface ExportRow {
  [key: string]: string | number | Date | boolean | null | undefined;
}

/**
 * Excel dropdown (data validation) for one export column.
 *
 * Only genuinely selectable Workspace columns receive entries —
 * never Form Answers, free text, names, phones, dates, or numbers.
 * `options` applies to every data cell in the column; `perRow`
 * (parallel to `rows`) overrides per cell for flow-specific option
 * sets, with null/undefined entries meaning "no dropdown for this
 * cell" (e.g. the row's form has no such field). Values are never
 * touched — validation only offers picks, including for cells whose
 * stored value is empty or legacy (outside the list).
 */
export interface ExportCellDropdown {
  /** Column key (matches ExportColumn.key). */
  columnKey: string;
  /** Shared options for every data cell in the column. */
  options?: readonly string[];
  /** Per-row options (parallel to rows); null = no dropdown here. */
  perRow?: ReadonlyArray<readonly string[] | null | undefined>;
}

/**
 * An extra reference worksheet appended after Leads (All Meta
 * Leads only). Plain text rows; the same header styling, frozen
 * header row and autofilter as the Leads sheet.
 */
export interface ExtraWorksheet {
  name: string;
  headers: string[];
  rows: Array<Array<string | number | Date | null | undefined>>;
  /** Preferred widths (chars) per column; header-fit applies on top. */
  widths?: number[];
}

function sheetNameOf(rawName: string | undefined): string {
  const raw = (rawName ?? '').replace(/[\[\]\:*?\/\\]/g, ' ').trim();
  return (raw || EXPORT_SHEET_NAME).slice(0, 31);
}

/** Header row styling shared by every worksheet (bold, dark, wrapped). */
function styleHeaderRow(
  ws: ExcelJS.Worksheet,
  headers: string[],
  widths: number[]
): void {
  const headerRow = ws.getRow(1);
  headerRow.font = { bold: true, color: { argb: 'FFFFFFFF' } };
  headerRow.fill = {
    type: 'pattern',
    pattern: 'solid',
    fgColor: { argb: 'FF1F2937' },
  };
  // Header cells wrap, are vertically centered + left aligned, and
  // the row is tall enough for the longest wrapped header (2–3 line
  // form-question headers stay fully visible). Autofilter arrows
  // overlay the reserved trailing space, never the text.
  headerRow.eachCell((cell) => {
    cell.alignment = { vertical: 'middle', horizontal: 'left', wrapText: true };
  });
  const headerLines = Math.max(
    1,
    ...headers.map((h, idx) => headerWrappedLineCount(h, widths[idx]))
  );
  headerRow.height = headerLines * HEADER_LINE_HEIGHT_PT;
}

/** Frozen header row + autofilter over the used columns. */
function freezeAndFilter(ws: ExcelJS.Worksheet, columnCount: number): void {
  ws.views = [{ state: 'frozen', ySplit: 1 }];
  if (columnCount > 0) {
    ws.autoFilter = {
      from: 'A1',
      to: `${columnLetter(columnCount)}1`,
    };
  }
}

function fitWidths(headers: string[], baseWidths: number[]): number[] {
  return headers.map((h, idx) => {
    const baseWidth = Math.min(Math.max(baseWidths[idx] ?? 14, 10), 50);
    return fitColumnWidthToHeader(baseWidth, h);
  });
}

/**
 * One date-kind cell value: genuine Excel date (IST wall clock),
 * null for empty, or the verbatim string when the value is not a
 * recognizable datetime. Recognized shapes — real Dates, ISO/zoned
 * instants, date-only days, and bare `YYYY-MM-DD HH:mm` wall-clock
 * readings — always resolve deterministically (never the server's
 * local timezone) and are never shifted twice: instants shift once,
 * wall-clock readings are used as-is.
 */
function exportDateCellValue(v: unknown): Date | string | null {
  if (v === null || v === undefined || v === '') return null;
  const parsed = parseExportDateTime(v);
  if (!parsed) {
    return sanitizeExcelValue(typeof v === 'string' ? v : String(v)) as string;
  }
  if (parsed.kind === 'istWall') return istWallClockToDate(parsed.wall);
  return toExcelISTWallClock(parsed.date) ?? parsed.date;
}

function columnLetter(n: number): string {
  let s = '';
  let i = n;
  while (i > 0) {
    const m = (i - 1) % 26;
    s = String.fromCharCode(65 + m) + s;
    i = Math.floor((i - 1) / 26);
  }
  return s;
}

/**
 * Normalize one option list for validation use: trimmed,
 * non-empty, order-preserving dedupe. Empty results carry no
 * dropdown.
 */
function cleanOptions(list: readonly string[] | null | undefined): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const v of list ?? []) {
    if (typeof v !== 'string') continue;
    const t = v.trim();
    if (t === '' || seen.has(t)) continue;
    seen.add(t);
    out.push(t);
  }
  return out;
}

/**
 * Excel dropdowns for selectable columns, sourced from range
 * references on a hidden helper sheet (never inline comma lists,
 * so commas/quotes/`=` inside option names stay intact and long
 * lists never hit the inline-length limit). Identical option sets
 * share one helper column; values, formats, widths, styling,
 * freeze, and autofilter are untouched. The helper sheet is
 * veryHidden, so the only visible sheets stay Leads (+ Form
 * Questions when present). No validation is added when there is
 * nothing to validate (no dropdowns, no data rows, or every list
 * empty) — those workbooks keep their exact prior structure.
 */
function applyDropdownValidations(
  workbook: ExcelJS.Workbook,
  ws: ExcelJS.Worksheet,
  columns: ExportColumn[],
  rowCount: number,
  dropdowns: ExportCellDropdown[] | undefined
): void {
  if (!dropdowns || dropdowns.length === 0 || rowCount === 0) return;
  const indexByKey = new Map<string, number>();
  columns.forEach((c, idx) => {
    if (!indexByKey.has(c.key)) indexByKey.set(c.key, idx + 1);
  });
  // Per data-cell option list (1-based column, 0-based row).
  const cellLists = new Map<string, string[]>();
  for (const d of dropdowns) {
    const col = indexByKey.get(d.columnKey);
    if (col === undefined) continue;
    const shared = cleanOptions(d.options);
    for (let r = 0; r < rowCount; r += 1) {
      const per = d.perRow?.[r];
      const list = per !== null && per !== undefined ? cleanOptions(per) : shared;
      if (list.length === 0) continue;
      cellLists.set(`${col}:${r}`, list);
    }
  }
  if (cellLists.size === 0) return;
  // Dedupe identical lists (order-sensitive) to shared ranges.
  const rangeByList = new Map<string, string>();
  const helper = workbook.addWorksheet(EXPORT_LISTS_SHEET_NAME);
  helper.state = 'veryHidden';
  let helperCol = 0;
  const rangeFor = (list: string[]): string => {
    const key = JSON.stringify(list);
    const hit = rangeByList.get(key);
    if (hit) return hit;
    helperCol += 1;
    const letter = columnLetter(helperCol);
    list.forEach((opt, i) => {
      // Same formula-injection guard as data cells: a leading
      // text marker forces text display, and the dropdown shows
      // the same text the data cells hold.
      const safe =
        typeof sanitizeExcelValue(opt) === 'string'
          ? (sanitizeExcelValue(opt) as string)
          : opt;
      helper.getRow(i + 1).getCell(helperCol).value = safe;
    });
    const ref = `'${EXPORT_LISTS_SHEET_NAME}'!$${letter}$1:$${letter}$${list.length}`;
    rangeByList.set(key, ref);
    return ref;
  };
  for (const [cellKey, list] of cellLists) {
    const [colStr, rowStr] = cellKey.split(':');
    const cell = ws.getRow(Number(rowStr) + 2).getCell(Number(colStr));
    cell.dataValidation = {
      type: 'list',
      allowBlank: true,
      formulae: [rangeFor(list)],
    };
  }
}

/** Excel row height (pt) of one wrapped Calibri-11 text line. */
const HEADER_LINE_HEIGHT_PT = 15;
/** Long headers are widened so wrapped text fits in ~this many lines. */
const HEADER_TARGET_MAX_LINES = 3;
/**
 * Characters reserved at the end of every header cell so the
 * autofilter dropdown arrow never covers header text.
 */
const HEADER_AUTOFILTER_RESERVE_CHARS = 3;
/** Floor for the usable wrap width, keeping estimates sane. */
const HEADER_MIN_USABLE_CHARS = 8;

/**
 * Estimated wrapped line count for one header at the given column
 * width (Excel character units). Explicit newlines start new lines;
 * every segment needs at least one line. Conservative by design
 * (bold headers, proportional font): the row may end up slightly
 * tall, but header text is never clipped.
 */
export function headerWrappedLineCount(
  header: string,
  columnWidthChars: number
): number {
  const usable = Math.max(
    HEADER_MIN_USABLE_CHARS,
    Math.floor(columnWidthChars) - HEADER_AUTOFILTER_RESERVE_CHARS
  );
  let lines = 0;
  for (const segment of String(header).split('\n')) {
    lines += Math.max(1, Math.ceil(segment.length / usable));
  }
  return lines;
}

/**
 * Widen a column when its header would otherwise wrap past the
 * target line count. Never narrows (data readability keeps the
 * existing default), never exceeds the workbook width cap.
 */
export function fitColumnWidthToHeader(
  baseWidthChars: number,
  header: string
): number {
  const longest = Math.max(
    ...String(header)
      .split('\n')
      .map((s) => s.length),
    0
  );
  const fitted =
    Math.ceil(longest / HEADER_TARGET_MAX_LINES) +
    HEADER_AUTOFILTER_RESERVE_CHARS;
  return Math.min(50, Math.max(baseWidthChars, fitted));
}

function defaultWidth(kind: ExportColumn['kind'], header: string): number {
  if (kind === 'date') return 20;
  const h = header.length;
  if (/phone/i.test(header)) return Math.max(16, Math.min(h + 4, 22));
  if (/name/i.test(header)) return 22;
  if (/answer|remark|note|address/i.test(header)) return 30;
  if (/table|source|campaign|ad\b/i.test(header)) return 22;
  if (/follow|stage|type|status/i.test(header)) return 16;
  return Math.max(14, Math.min(h + 6, 32));
}

/**
 * Build a genuine .xlsx buffer from columns + rows.
 * Throws when rows exceed Excel's worksheet limit.
 */
export async function buildMetaLeadsWorkbook(args: {
  columns: ExportColumn[];
  rows: ExportRow[];
  sheetName?: string;
  /**
   * Extra reference worksheets appended after Leads (All Meta
   * Leads only, e.g. Form Questions). Single-table exports omit
   * this and keep their exact single-worksheet structure.
   */
  extraSheets?: ExtraWorksheet[];
  /**
   * Excel dropdowns (data validation) for selectable columns.
   * Values, headers, order, formats, styling, freeze, and
   * autofilter are untouched — validation only offers picks.
   */
  dropdowns?: ExportCellDropdown[];
}): Promise<Buffer> {
  const { columns, rows } = args;
  if (rows.length + 1 > 1_048_576) {
    throw new Error(
      `Export has ${rows.length.toLocaleString()} rows, exceeding Excel's 1,048,575-row limit. Narrow the filters and try again.`
    );
  }
  for (const extra of args.extraSheets ?? []) {
    if (extra.rows.length + 1 > 1_048_576) {
      throw new Error(
        `Export reference sheet "${extra.name}" exceeds Excel's 1,048,575-row limit.`
      );
    }
  }
  const workbook = new ExcelJS.Workbook();
  workbook.creator = 'WACRM';
  workbook.created = new Date();
  const ws = workbook.addWorksheet(sheetNameOf(args.sheetName));

  const finalWidths = fitWidths(
    columns.map((c) => c.header),
    columns.map((c) => c.width ?? defaultWidth(c.kind, c.header))
  );
  ws.columns = columns.map((c, idx) => ({
    header: c.header,
    key: c.key,
    width: finalWidths[idx],
  }));

  styleHeaderRow(
    ws,
    columns.map((c) => c.header),
    finalWidths
  );

  for (const row of rows) {
    const values: Record<string, unknown> = {};
    for (const c of columns) {
      const v = row[c.key];
      if (c.kind === 'date') {
        values[c.key] = exportDateCellValue(v);
        continue;
      }
      if (v === null || v === undefined || v === '') {
        values[c.key] = null;
        continue;
      }
      if (c.kind === 'number' && typeof v === 'number') {
        values[c.key] = v;
        continue;
      }
      values[c.key] = sanitizeExcelValue(typeof v === 'string' ? v : String(v));
    }
    const r = ws.addRow(values);
    r.alignment = { vertical: 'top', wrapText: true };
  }

  // Date formatting (readable, locale-independent). A column with
  // an explicit numFmt keeps it; all other dates use the workbook
  // default. Values stay real Excel dates — never plain text.
  ws.eachRow((row, rowNumber) => {
    if (rowNumber === 1) return;
    columns.forEach((c, idx) => {
      if (c.kind !== 'date') return;
      const cell = row.getCell(idx + 1);
      if (cell.value instanceof Date)
        cell.numFmt = c.numFmt ?? 'yyyy-mm-dd hh:mm';
    });
  });

  freezeAndFilter(ws, columns.length);

  for (const extra of args.extraSheets ?? []) {
    const extraWs = workbook.addWorksheet(sheetNameOf(extra.name));
    const extraWidths = fitWidths(extra.headers, extra.widths ?? []);
    extraWs.columns = extra.headers.map((header, idx) => ({
      header,
      key: `col${idx}`,
      width: extraWidths[idx],
    }));
    styleHeaderRow(extraWs, extra.headers, extraWidths);
    for (const row of extra.rows) {
      const r = extraWs.addRow(
        row.map((v) => {
          if (v === null || v === undefined || v === '') return null;
          if (v instanceof Date) {
            if (Number.isNaN(v.getTime())) return String(v);
            return toExcelISTWallClock(v) ?? v;
          }
          if (typeof v === 'number') return v;
          return sanitizeExcelValue(v);
        })
      );
      r.alignment = { vertical: 'top', wrapText: true };
      r.eachCell((cell) => {
        if (cell.value instanceof Date) cell.numFmt = 'yyyy-mm-dd hh:mm';
      });
    }
    freezeAndFilter(extraWs, extra.headers.length);
  }

  // Hidden validation lists last, so user-facing sheets (Leads,
  // Form Questions) keep their order and the helper stays unseen.
  applyDropdownValidations(workbook, ws, columns, rows.length, args.dropdowns);

  const buf = await workbook.xlsx.writeBuffer();
  return Buffer.from(buf as ArrayBuffer);
}
