import { isAudienceEmail } from '@cindy/plugin-protocol/audience-draft';

const header = /^(?:e-?mail(?: address)?|邮箱(?:地址)?|電子郵件|電子郵箱|电子邮(?:件|箱)|工作邮箱|企业邮箱)$/i;

export function previewEmails(text: string, draft: {
  emails: readonly string[];
  members: readonly { email: string | null }[];
}) {
  const seen = new Set(draft.emails.map(email => email.toLowerCase()));
  for (const member of draft.members) {
    if (member.email) seen.add(member.email.toLowerCase());
  }
  const added: string[] = [];
  const invalid: string[] = [];
  let duplicates = 0;
  for (const value of pastedValues(text)) {
    if (!value) continue;
    const email = value.toLowerCase();
    if (!isAudienceEmail(email) || /[<>",;，；、]|\.\.|^\.|\.$|\.@|@\./.test(email)) invalid.push(value);
    else if (seen.has(email)) duplicates++;
    else {
      seen.add(email);
      added.push(email);
    }
  }
  return { added, invalid, duplicates, total: draft.emails.length + added.length };
}

const listSeparator = /[\s,;，；、]/;

function editableList(cells: string[]) {
  return cells.map(cell => listSeparator.test(cell) || cell.includes('"')
    ? '"' + cell.replaceAll('"', '""') + '"' : cell).join('\n');
}

export function pastedTable(text: string) {
  if (!text.includes('\t') && !/[\r\n]/.test(text.trim())) return null;
  return editableList(emailColumn(csvRows(text)));
}

function pastedValues(text: string) {
  try {
    return csvRows(text, listSeparator).flat();
  } catch {
    return [text];
  }
}

function csvRows(text: string, delimiter?: RegExp): string[][] {
  const separator = delimiter ?? detectedSeparator(text);
  const rows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let quoted = false;
  let closed = false;
  for (let i = 0; i < text.length; i++) {
    const char = text.charAt(i);
    const newline = char === '\r' || char === '\n';
    const boundary = newline || separator.test(char);
    if (closed && !boundary) throw new Error('Unexpected text after quote');
    if (char === '"') {
      if (quoted && text[i + 1] === '"') {
        field += '"';
        i++;
      } else {
        if (!quoted && field !== '') throw new Error('Unexpected quote in CSV');
        quoted = !quoted;
        closed = !quoted;
      }
    } else if (!quoted && boundary) {
      row.push(field.trim());
      field = '';
      closed = false;
      if (newline) {
        rows.push(row);
        row = [];
      }
    } else field += char;
  }
  if (quoted) throw new Error('Invalid CSV');
  rows.push([...row, field.trim()]);
  return rows;
}

function detectedSeparator(text: string): RegExp {
  let hasTab = false;
  let hasComma = false;
  let hasSemicolon = false;
  let quoted = false;
  let hasContent = false;
  for (let i = 0; i < text.length; i++) {
    const char = text.charAt(i);
    if (char === '"') {
      if (quoted && text[i + 1] === '"') {
        hasContent = true;
        i++;
      } else quoted = !quoted;
    } else if (!quoted && (char === '\r' || char === '\n')) {
      if (hasContent) break;
      hasTab = false;
      hasComma = false;
      hasSemicolon = false;
      if (char === '\r' && text[i + 1] === '\n') i++;
    } else {
      if (quoted) {
        if (char.trim()) hasContent = true;
      } else if (char === '\t') hasTab = true;
      else if (char === ',') hasComma = true;
      else if (char === ';') hasSemicolon = true;
      else if (char.trim()) hasContent = true;
    }
  }
  if (hasTab) return /\t/;
  if (hasSemicolon && !hasComma) return /;/;
  return /,/;
}

async function excelRows(data: ArrayBuffer) {
  const { default: ExcelJS } = await import('exceljs');
  const workbook = new ExcelJS.Workbook();
  await workbook.xlsx.load(data);
  const rows: string[][] = [];
  workbook.worksheets[0]?.eachRow(row => {
    const cells: string[] = [];
    row.eachCell((cell, col) => { cells[col - 1] = cell.text.trim(); });
    rows.push(cells);
  });
  return rows;
}

export async function readEmailFile(file: Pick<File, 'name' | 'size' | 'arrayBuffer'>): Promise<string> {
  if (file.size > 1024 * 1024 || !/\.(xlsx|csv)$/i.test(file.name)) throw new Error('Invalid file');
  const data = await file.arrayBuffer();
  const rows = /\.xlsx$/i.test(file.name)
    ? await excelRows(data)
    : csvRows(new TextDecoder('utf-8', { fatal: true }).decode(data));
  return editableList(emailColumn(rows));
}

function emailColumn(input: string[][]): string[] {
  const rows = input.filter(row => row.some(Boolean));
  const columns = rows[0]?.flatMap((cell, index) => header.test(cell) ? [index] : []) ?? [];
  if (columns.length > 1 || (!columns.length && rows.some(row => row.length > 1))) {
    throw new Error('Ambiguous email column');
  }
  const addresses = rows.slice(columns.length).map(row => row[columns[0] ?? 0]).filter(Boolean);
  if (!addresses.length) throw new Error('Empty email column');
  return addresses;
}
