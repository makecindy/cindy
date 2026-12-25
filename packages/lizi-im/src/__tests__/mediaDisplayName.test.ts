import { describe, expect, it } from 'vitest';

import { mediaDisplayName } from '../media.js';

describe('mediaDisplayName', () => {
  it('keeps short non-media display names unchanged', () => {
    expect(mediaDisplayName('report.pdf', 'Quarterly Report')).toBe('Quarterly Report');
    expect(mediaDisplayName('report.pdf', 'report.pdf')).toBe('report.pdf');
  });

  it('preserves extension when shortening long non-media filenames', () => {
    const pdf = mediaDisplayName('report.pdf', `${'r'.repeat(210)}.pdf`);
    expect(pdf).toBe(`${'r'.repeat(196)}.pdf`);
    expect(pdf.length).toBeLessThanOrEqual(200);
    expect(Buffer.byteLength(pdf)).toBeLessThanOrEqual(255);

    const archive = mediaDisplayName('bundle.tar.gz', `${'a'.repeat(197)}.tar.gz`);
    expect(archive).toBe(`${'a'.repeat(197)}.gz`);
  });

  it('caps UTF-8 byte length while preserving extension on CJK document names', () => {
    const cjk = mediaDisplayName('summary.docx', `${'报'.repeat(90)}.docx`);
    expect(cjk).toBe(`${'报'.repeat(83)}.docx`);
    expect(Buffer.byteLength(cjk)).toBeLessThanOrEqual(255);
  });

  it('never splits UTF-16 surrogate pairs when truncating non-media filenames', () => {
    const withExt = mediaDisplayName('notes.pdf', `${'a'.repeat(195)}😀😀.pdf`);
    expect(withExt).toBe(`${'a'.repeat(195)}.pdf`);
    expect(withExt.isWellFormed()).toBe(true);

    const withoutExt = mediaDisplayName('README', `${'a'.repeat(199)}😀b`);
    expect(withoutExt).toBe('a'.repeat(199));
    expect(withoutExt.isWellFormed()).toBe(true);
  });

  it('falls back to attachment stem when truncated prefix is only dots or spaces', () => {
    expect(mediaDisplayName('notes.pdf', `${'.'.repeat(210)}.pdf`)).toBe('attachment.pdf');
  });

  it('continues preserving media extension on image and video files', () => {
    expect(mediaDisplayName('clip.mp4', 'demo')).toBe('demo.mp4');
    const longImg = mediaDisplayName('photo.png', `${'p'.repeat(210)}.png`);
    expect(longImg).toBe(`${'p'.repeat(196)}.png`);
  });
});
