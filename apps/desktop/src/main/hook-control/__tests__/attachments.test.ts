import { describe, expect, it } from 'vitest';

import type { TaskAttachment } from '@cindy/slack-hook-protocol';

import { decodeAttachments, sanitizeAttachmentName } from '../attachments';

const noopLog = { warn: () => {} };

const PNG_1PX_B64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

function att(overrides: Partial<TaskAttachment> = {}): TaskAttachment {
  return { name: 'shot.png', mimeType: 'image/png', dataBase64: PNG_1PX_B64, ...overrides };
}

describe('decodeAttachments', () => {
  it('受支持图片: 归入 images, mimeType / name 透传', () => {
    const out = decodeAttachments([att()], noopLog);
    expect(out.images).toHaveLength(1);
    expect(out.files).toHaveLength(0);
    expect(out.images[0].mimeType).toBe('image/png');
    expect(out.images[0].name).toBe('shot.png');
    expect(out.images[0].bytes.length).toBeGreaterThan(0);
    expect(out.skipped).toBe(0);
  });

  it('name 原样透传(不参与落盘路径, 落盘安全在 imageCacheStore 层保证)', () => {
    const out = decodeAttachments([att({ name: '../../evil.png' })], noopLog);
    expect(out.images).toHaveLength(1);
    expect(out.images[0].name).toBe('../../evil.png');
  });

  it('非图片 MIME 归入 files(不再丢弃 —— server 已全类型转发)', () => {
    const out = decodeAttachments(
      [
        att({ name: 'spec.pdf', mimeType: 'application/pdf' }),
        att({ name: 'a.txt', mimeType: 'text/plain' }),
      ],
      noopLog,
    );
    expect(out.images).toHaveLength(0);
    expect(out.files).toHaveLength(2);
    expect(out.files[0]).toMatchObject({ name: 'spec.pdf', mimeType: 'application/pdf' });
    expect(out.files[0].bytes.length).toBeGreaterThan(0);
  });

  it('白名单外的图片格式(bmp/svg/heic)按文件分流, 不再静默丢弃', () => {
    const out = decodeAttachments(
      [
        att({ mimeType: 'image/bmp' }),
        att({ mimeType: 'image/svg+xml' }),
        att({ mimeType: 'image/heic' }),
        att({ mimeType: 'image/png' }),
      ],
      noopLog,
    );
    expect(out.images).toHaveLength(1);
    expect(out.images[0].mimeType).toBe('image/png');
    expect(out.files).toHaveLength(3);
  });

  it('image/jpg 别名归一为 image/jpeg(图片支路)', () => {
    const out = decodeAttachments([att({ mimeType: 'image/jpg' })], noopLog);
    expect(out.images).toHaveLength(1);
    expect(out.images[0].mimeType).toBe('image/jpeg');
  });

  it('空 base64 跳过, 不影响其它附件(图片与文件同规则)', () => {
    const out = decodeAttachments(
      [
        att({ dataBase64: '' }),
        att(),
        att({ name: 'x.pdf', mimeType: 'application/pdf', dataBase64: '' }),
      ],
      noopLog,
    );
    expect(out.images).toHaveLength(1);
    expect(out.files).toHaveLength(0);
    expect(out.skipped).toBe(2);
  });

  it('图文混合各自解出独立字节', () => {
    const out = decodeAttachments(
      [att(), att({ name: 'spec.pdf', mimeType: 'application/pdf' })],
      noopLog,
    );
    expect(out.images).toHaveLength(1);
    expect(out.files).toHaveLength(1);
  });
});

describe('sanitizeAttachmentName', () => {
  it('普通文件名原样保留(含中文与空格)', () => {
    expect(sanitizeAttachmentName('报告 v2.pdf')).toBe('报告 v2.pdf');
  });

  it('路径穿越: 只取 basename, 首部点号剥掉', () => {
    expect(sanitizeAttachmentName('../../evil.png')).toBe('evil.png');
    expect(sanitizeAttachmentName('..\\..\\evil.png')).toBe('evil.png');
  });

  it('Windows 保留字符与控制字符替换为下划线', () => {
    expect(sanitizeAttachmentName('a<b>:c"|d?*.txt')).toBe('a_b__c__d__.txt');
    expect(sanitizeAttachmentName('bad\u0000name.txt')).toBe('bad_name.txt');
  });

  it('Windows 设备保留名加前缀，普通相似名称不受影响', () => {
    expect(sanitizeAttachmentName('CON')).toBe('_CON');
    expect(sanitizeAttachmentName('nul.txt')).toBe('_nul.txt');
    expect(sanitizeAttachmentName('LPT9.log')).toBe('_LPT9.log');
    expect(sanitizeAttachmentName('console.txt')).toBe('console.txt');
  });

  it('空 / null / 全非法字符回退 attachment', () => {
    expect(sanitizeAttachmentName(null)).toBe('attachment');
    expect(sanitizeAttachmentName('')).toBe('attachment');
    expect(sanitizeAttachmentName('...')).toBe('attachment');
  });

  it('超长截断到 120 字符', () => {
    expect(sanitizeAttachmentName('a'.repeat(300)).length).toBe(120);
  });

  it('超长时截主名、保留扩展名(含双扩展名)', () => {
    expect(sanitizeAttachmentName(`${'a'.repeat(150)}.pdf`)).toBe(`${'a'.repeat(116)}.pdf`);
    expect(sanitizeAttachmentName(`${'a'.repeat(150)}.tar.gz`)).toBe(`${'a'.repeat(113)}.tar.gz`);
    expect(sanitizeAttachmentName(`${'a'.repeat(118)}.docx`)).toBe(`${'a'.repeat(115)}.docx`);
  });

  it('中文名按 UTF-8 字节收短，为落盘前缀留位置', () => {
    const name = sanitizeAttachmentName(`${'报'.repeat(130)}.txt`);
    expect(name).toBe(`${'报'.repeat(71)}.txt`);
    expect(Buffer.byteLength(`${'0'.repeat(36)}-${name}`)).toBeLessThanOrEqual(255);
    expect(sanitizeAttachmentName(`${'报'.repeat(71)}.txt`)).toBe(`${'报'.repeat(71)}.txt`);
  });

  it('不在表情中间截断', () => {
    expect(sanitizeAttachmentName(`${'a'.repeat(114)}😀😀.pdf`)).toBe(`${'a'.repeat(114)}😀.pdf`);
    expect(sanitizeAttachmentName(`${'a'.repeat(115)}😀.pdf`)).toBe(`${'a'.repeat(115)}.pdf`);
    expect(sanitizeAttachmentName(`${'a'.repeat(110)}👨‍👩‍👧.pdf`)).toBe(`${'a'.repeat(110)}.pdf`);
  });

  it('过长或不像扩展名的末段按普通名字截', () => {
    expect(sanitizeAttachmentName(`a.${'b'.repeat(200)}`)).toBe(`a.${'b'.repeat(118)}`);
    expect(sanitizeAttachmentName(`${'a'.repeat(119)}. notes and more`)).toBe('a'.repeat(119));
    expect(sanitizeAttachmentName('x.'.repeat(100) + 'y')).toBe(`${'x.'.repeat(58)}x.y`);
  });

  it('单个超长组合字符仍保留可读主名与扩展名', () => {
    const name = sanitizeAttachmentName(`a${'\u0301'.repeat(200)}.pdf`);
    expect(name.startsWith('a')).toBe(true);
    expect(name.endsWith('.pdf')).toBe(true);
    expect(name.length).toBeLessThanOrEqual(120);
  });

  it('超长的设备保留名加前缀后仍保留扩展名且不超限', () => {
    const name = sanitizeAttachmentName(`CON.${'a'.repeat(150)}.pdf`);
    expect(name).toBe(`_CON.${'a'.repeat(111)}.pdf`);
    expect(name.length).toBe(120);
  });
});
