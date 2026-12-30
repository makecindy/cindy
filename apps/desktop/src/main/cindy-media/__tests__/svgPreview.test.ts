import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import sharp from 'sharp';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createSvgPreviewRenderer, svgPreviewEnv } from '../svgPreview.js';
import { renderSvgPreview } from '../svgPreviewProcess.js';

describe('SVG preview rendering', () => {
  let dir: string;
  beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'svg-preview-')); });
  afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });

  const render = async (attributes: string, body = '<rect width="50%" height="50%" fill="#f00"/>') => {
    const file = path.join(dir, 'original.svg');
    fs.writeFileSync(file, `<svg xmlns="http://www.w3.org/2000/svg" ${attributes}>${body}</svg>`);
    return renderSvgPreview(file);
  };

  it.each([
    ['an icon without a size', 'viewBox="0 0 24 24"', 1024, 1024],
    ['an icon sized in em', 'viewBox="0 0 24 24" width="1em" height="1em"', 1024, 1024],
    ['a picture of a usual size', 'viewBox="0 0 1536 1024" width="1536" height="1024"', 1536, 1024],
    ['a 4K picture', 'viewBox="0 0 3840 2160" width="3840" height="2160"', 2048, 1152],
  ])('gives %s a PNG that is large enough to look at', async (_label, attributes, width, height) => {
    expect(await sharp(await render(attributes)).metadata()).toMatchObject({ format: 'png', width, height, hasAlpha: true });
  });

  it('does not read other files the document points to', async () => {
    const picture = path.join(dir, 'secret.png');
    await sharp({ create: { width: 64, height: 64, channels: 3, background: '#00f' } }).png().toFile(picture);
    const image = await render('viewBox="0 0 64 64"', `<image href="secret.png" width="64" height="64"/><image href="file://${picture}" width="64" height="64"/>`);
    expect((await sharp(image).stats()).channels.map(channel => channel.max)).toEqual([0, 0, 0, 0]);
  });
});

describe('SVG preview process', () => {
  const child = () => Object.assign(new EventEmitter(), { postMessage: vi.fn(), kill: vi.fn() });
  afterEach(() => { vi.useRealTimers(); vi.unstubAllEnvs(); });

  it('renders one file per process and ends it afterwards', async () => {
    const process = child();
    const preview = createSvgPreviewRenderer(() => process)('/media/original.svg');
    expect(process.postMessage).toHaveBeenCalledExactlyOnceWith('/media/original.svg');
    process.emit('message', new Uint8Array([1, 2, 3]));
    expect(await preview).toEqual(Buffer.from([1, 2, 3]));
    expect(process.kill).toHaveBeenCalled();
  });

  it.each(['message', 'error', 'exit'])('gives up without a picture on %s', async (event) => {
    const process = child();
    const preview = createSvgPreviewRenderer(() => process)('/media/original.svg');
    process.emit(event, null);
    expect(await preview).toBeNull();
    expect(process.kill).toHaveBeenCalled();
  });

  it('ends a process that never answers', async () => {
    vi.useFakeTimers();
    const process = child();
    const preview = createSvgPreviewRenderer(() => process)('/media/original.svg');
    await vi.runAllTimersAsync();
    expect(await preview).toBeNull();
    expect(process.kill).toHaveBeenCalled();
  });

  it('does not hand credentials from the environment to the process', () => {
    vi.stubEnv('CINDY_TEST_SECRET', 'token');
    expect(svgPreviewEnv()).not.toHaveProperty('CINDY_TEST_SECRET');
    expect(svgPreviewEnv()).toHaveProperty('PATH');
  });

  it('is packaged next to the main process', () => {
    expect(fs.readFileSync('forge.config.ts', 'utf8')).toContain("entry: 'src/main/cindy-media/svgPreviewProcess.ts'");
    expect(fs.readFileSync('src/main/cindy-media/svgPreview.desktop.ts', 'utf8')).toContain("'svgPreviewProcess.js'");
  });
});
