import ExcelJS from 'exceljs';
import { describe, expect, it } from 'vitest';

import { pastedTable, previewEmails, readEmailFile } from '../audience/audienceEmailImport';

describe('plugin visibility email import', () => {
  it('excludes existing members, selected addresses and duplicates before counting', () => {
    const preview = previewEmails(' A@example.test，b@example.test；bad\nC@example.test\tc@EXAMPLE.test ', {
      members: [{ email: 'a@example.test' }, { email: null }], emails: ['B@example.test'],
    });
    expect(preview).toMatchObject({ added: ['c@example.test'], invalid: ['bad'], duplicates: 3, total: 2 });
  });

  it('limits pasted spreadsheet data to its email column and refuses ambiguous tables', () => {
    const draft = { members: [], emails: [] };
    const row = 'Lee\ta@example.test\tlead@example.test';
    const paste = (text: string) => previewEmails(pastedTable(text) ?? text, draft);
    expect(paste('姓名\t邮箱\t主管\n' + row).added).toEqual(['a@example.test']);
    expect(() => paste('姓名\t邮箱\tEmail\n' + row)).toThrow();
    expect(() => paste('姓名\t员工\t主管\n' + row)).toThrow();
    expect(() => paste('aa@example.test,bb@example.test\ncc@example.test,dd@example.test')).toThrow();
    expect(paste('Email\na@example.test').invalid).toEqual([]);
    expect(paste('a@example.test, b@example.test').added).toEqual(['a@example.test', 'b@example.test']);
    expect(paste('a@example.test\r\n b@example.test\r\n').added).toEqual(['a@example.test', 'b@example.test']);
  });

  it('imports all 5,000 CSV addresses and counts existing rules without truncation', async () => {
    const rows = Array.from({ length: 5000 }, (_, index) => 'user' + index + '@example.test');
    const file = new File([['email', ...rows].join('\r\n')], 'members.csv');
    const addresses = await readEmailFile(file);
    expect(previewEmails(addresses, { members: [], emails: [] })).toMatchObject({ total: 5000, added: rows });
    expect(previewEmails(addresses, { members: [], emails: [rows[0]!] })).toMatchObject({ total: 5000, duplicates: 1 });
    expect(previewEmails(addresses, { members: [], emails: ['another@example.test'] })).toMatchObject({ total: 5001 });
    expect(previewEmails('broken@ ' + 'a'.repeat(320) + '@example.test', { members: [], emails: [] }).added).toEqual([]);
  });

  it.each([',', ';', '\t'])('requires the same unique column for pasted and uploaded tables (%s)', async separator => {
    const data = 'a@example.test' + separator + 'lead@example.test';
    const ambiguous = '员工邮箱' + separator + '主管邮箱\r\n' + data;
    expect(() => pastedTable(ambiguous)).toThrow();
    await expect(readEmailFile(new File([ambiguous], 'test.csv'))).rejects.toThrow();
    const named = '邮箱' + separator + '主管邮箱\r\n' + data;
    expect(pastedTable(named)).toBe('a@example.test');
    expect(await readEmailFile(new File([named], 'test.csv'))).toBe('a@example.test');
  });

  it('keeps pasted tables separate from the addresses before and after them', async () => {
    const table = pastedTable('\n姓名\t邮箱\t主管\nLee\ta@example.test\tlead@example.test')!;
    const list = await readEmailFile(new File(['b@example.test'], 'list.csv'));
    const draft = { members: [], emails: [] };
    expect(previewEmails(table, draft).added).toEqual(['a@example.test']);
    expect(previewEmails('first@example.test\n' + table + '\n' + list, draft).added)
      .toEqual(['first@example.test', 'a@example.test', 'b@example.test']);
    expect(previewEmails(table.trim() + '\n' + list, draft).added).toEqual(['a@example.test', 'b@example.test']);
  });

  it('never extracts a different address from a malformed file cell', async () => {
    const workbook = new ExcelJS.Workbook();
    const bad = 'ann e@example.test';
    workbook.addWorksheet('Contacts').addRows([['Email'], [bad], ['ok@example.test']]);
    for (const file of [
      new File(['Email\n' + bad + '\nok@example.test'], 'list.csv'),
      new File([await workbook.xlsx.writeBuffer()], 'list.xlsx'),
    ]) {
      const result = previewEmails(await readEmailFile(file), { members: [], emails: [] });
      expect(result.added).toEqual(['ok@example.test']);
      expect(result.invalid).toEqual([bad]);
    }
    await expect(readEmailFile(new File(['Email\n"ann"e@example.test'], 'list.csv'))).rejects.toThrow();
  });

  it('skips addresses with empty domain labels', () => {
    const invalid = ['hello@example..test', 'hello@example.test.', 'hello@.example.test'];
    expect(previewEmails(invalid.join('\n'), { members: [], emails: [] })).toMatchObject({ added: [], invalid });
  });

  it('reads a single column or only the designated CSV column and rejects ambiguous lists', async () => {
    const csv = (text: string) => readEmailFile(new File([text], 'list.CSV'));
    expect(await csv('a@example.test\r\nb@example.test')).toBe('a@example.test\nb@example.test');
    expect(await csv('\ufeff姓名,邮箱,主管\r\n"Lee, Mia","a@example.test",lead@example.test\r\n')).toBe('a@example.test');
    expect(await csv('Name;Email;Manager\r\nLee;a@example.test;lead@example.test')).toBe('a@example.test');
    await expect(csv('a@example.test,other@example.test')).rejects.toThrow();
    await expect(csv('Email\na"li"ce@example.test')).rejects.toThrow();
    await expect(csv('Email,邮箱\na@example.test,b@example.test')).rejects.toThrow();
    await expect(csv('Email\n"address@example.test')).rejects.toThrow();
    await expect(csv(' '.repeat(1024 * 1024 + 1))).rejects.toThrow();
  });

  it('detects CSV separators outside quoted fields in the first nonempty logical row', async () => {
    const draft = { members: [], emails: [] };
    const paste = (text: string) => previewEmails(pastedTable(text) ?? text, draft);
    const inputs = [
      '\r\n"Last, ""First""";Email;Manager\r\nLee;a@example.test;lead@example.test',
      '\n"Last,\r\nFirst";Email;Manager\r\nLee;a@example.test;lead@example.test',
      '\r\n"Last,\tFirst";Email;Manager\r\nLee;a@example.test;lead@example.test',
    ];
    for (const input of inputs) {
      expect(paste(input).added).toEqual(['a@example.test']);
      expect(await readEmailFile(new File([input], 'quoted.csv'))).toBe('a@example.test');
    }

    const ambiguous = '"Last, First";Email;工作邮箱\r\nLee;a@example.test;lead@example.test';
    expect(() => pastedTable(ambiguous)).toThrow();
    await expect(readEmailFile(new File([ambiguous], 'ambiguous.csv'))).rejects.toThrow();
  });

  it('ignores delimiters in empty leading rows while keeping leading tabs on the header row', async () => {
    const inputs = [
      '\t\t\r\n \t \nName,Email\nLee,value1',
      '\t\t\r\n \t \nName;Email\nLee;value1',
      '\tName\tEmail\r\n\tLee\tvalue1',
    ];
    for (const input of inputs) {
      expect(pastedTable(input)).toBe('value1');
      expect(await readEmailFile(new File([input], 'leading.csv'))).toBe('value1');
    }
  });

  it('ignores empty quoted records, including quoted line breaks, before the header', async () => {
    const inputs = [
      '""\r\nName;Email\r\nLee;value1',
      '"   "\r\nName\tEmail\r\nLee\tvalue1',
      ';""\r\nName;Email\r\nLee;value1',
      '\t"   "\r\nName\tEmail\r\nLee\tvalue1',
      ';"  \r\n "\r\nName;Email\r\nLee;value1',
    ];
    for (const input of inputs) {
      expect(pastedTable(input)).toBe('value1');
      expect(await readEmailFile(new File([input], 'quoted-empty.csv'))).toBe('value1');
    }
  });

  it('reads only the email column in the first Excel worksheet', async () => {
    const workbook = new ExcelJS.Workbook();
    workbook.addWorksheet('Contacts').addRows([['Manager', 'Email'], ['lead@example.test', 'a@example.test']]);
    workbook.addWorksheet('Other').addRow(['other@example.test']);
    const file = new File([await workbook.xlsx.writeBuffer()], 'contacts.xlsx');
    expect(await readEmailFile(file)).toBe('a@example.test');
    await expect(readEmailFile(new File(['broken'], 'broken.xlsx'))).rejects.toThrow();
  });
});
