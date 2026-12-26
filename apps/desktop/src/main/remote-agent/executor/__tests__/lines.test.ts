import { PassThrough } from 'node:stream';

import { expect, it } from 'vitest';

import { onLines } from '../lines';

it('splits only on LF and CRLF across chunk boundaries', async () => {
  const stream = new PassThrough();
  const lines: string[] = [];
  const done = onLines(stream, (line) => {
    lines.push(line);
  });
  const emoji = Buffer.from('😀\r\n', 'utf8');
  stream.write(Buffer.concat([
    Buffer.from('first\r'),
    Buffer.from('\nneedle a\u2028b\u2029c\nx\ry\n'),
    emoji.subarray(0, 2),
  ]));
  stream.end(Buffer.concat([emoji.subarray(2), Buffer.from('last')]));

  await done;
  expect(lines).toEqual(['first', 'needle a\u2028b\u2029c', 'x\ry', '😀', 'last']);
});

it('does not emit an extra line after a trailing newline', async () => {
  const stream = new PassThrough();
  const lines: string[] = [];
  const done = onLines(stream, (line) => {
    lines.push(line);
  });
  stream.end('a\n\nb\n');

  await done;
  expect(lines).toEqual(['a', '', 'b']);
});

it('preserves an isolated CR at EOF while stripping CRLF delimiters', async () => {
  const stream = new PassThrough();
  const lines: string[] = [];
  const done = onLines(stream, (line) => { lines.push(line); });
  stream.write('first\r');
  stream.write('\nsecond\r');
  stream.end();

  await done;
  expect(lines).toEqual(['first', 'second\r']);
});

it('stops reading when the callback returns false', async () => {
  const stream = new PassThrough();
  const lines: string[] = [];
  const done = onLines(stream, (line) => {
    lines.push(line);
    return false;
  });
  stream.end('first\nsecond\n');

  await expect(done).resolves.toBeUndefined();
  expect(lines).toEqual(['first']);
  expect(stream.destroyed).toBe(true);
});

it('rejects when the stream errors', async () => {
  const stream = new PassThrough();
  const done = onLines(stream, () => undefined);
  const error = new Error('boom');
  stream.destroy(error);

  await expect(done).rejects.toBe(error);
});

it('rejects when the stream closes before end', async () => {
  const stream = new PassThrough();
  const done = onLines(stream, () => undefined);
  stream.destroy();

  await expect(done).rejects.toMatchObject({ code: 'ERR_STREAM_PREMATURE_CLOSE' });
});
