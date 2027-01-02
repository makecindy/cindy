import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { setMainLocale } from '../../../i18n.desktop';
import { materializeTaskImageMarkdown } from '../../../cindy-media/taskImageMarkdown';
import { materializeLocalMarkdownImageRefs, materializeLocalMarkdownImages } from '../localMarkdownImages';

const PNG_BYTES = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const tempRoots: string[] = [];
async function makeTempRoot(): Promise<string> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-im-local-image-'));
  tempRoots.push(root);
  return root;
}
function makeDeps(mediaAbsPath: string) {
  return {
    realpath: (value: string) => fs.realpath(value),
    stat: (value: string) => fs.stat(value),
    readFile: (value: string) => fs.readFile(value),
    materialize: vi.fn(async (_sessionId: string, text: string, _options?: { skipUrls?: ReadonlySet<string> }) => text),
    resolveMediaUrl: vi.fn(() => ({ absPath: mediaAbsPath })),
  };
}
afterEach(async () => {
  for (const root of tempRoots.splice(0)) await fs.rm(root, { recursive: true, force: true });
});


beforeEach(() => setMainLocale('zh-CN'));
afterEach(() => setMainLocale('en'));

describe('materializeLocalMarkdownImages', () => {
  it('uses the common importer before collecting and deduplicating managed images', async () => {
    const workingDir = await makeTempRoot();
    const media = path.join(workingDir, 'stored.png');
    await fs.writeFile(media, PNG_BYTES);
    const deps = makeDeps(media);
    const text = `完成\n![测试图片](${workingDir}/generated.png)`;
    deps.materialize.mockResolvedValue(
      '完成\n![测试图片](cindy-media://blobs/test.png)\n![重复](cindy-media://blobs/test.png)',
    );
    expect(
      await materializeLocalMarkdownImages({ text, workingDir, sessionId: 'session-1' }, deps),
    ).toEqual({
      absPaths: [await fs.realpath(media)],
      text: '完成\n测试图片\n重复',
    });
    expect(deps.materialize).toHaveBeenCalledWith('session-1', text);
  });

  it('does not fall back to reading local paths when the common importer rejects them', async () => {
    const workingDir = await makeTempRoot();
    const deps = makeDeps(path.join(workingDir, 'unused.png'));
    deps.realpath = vi.fn(deps.realpath);
    const text = `![outside](${workingDir}/outside.png)\n![scratch](xdt-image:///private/tmp/other-task.png)`;
    expect(
      await materializeLocalMarkdownImages({ text, workingDir, sessionId: 's' }, deps),
    ).toEqual({
      absPaths: [],
      text: 'outside\nscratch\n\n有 2 张图片未能作为附件发送。',
    });
    expect(deps.realpath).not.toHaveBeenCalled();
  });

  it('reports omitted images at the attachment limit without exposing internal URLs', async () => {
    const workingDir = await makeTempRoot();
    const first = path.join(workingDir, 'first.png');
    const second = path.join(workingDir, 'second.png');
    await fs.writeFile(first, PNG_BYTES);
    await fs.writeFile(second, PNG_BYTES);
    const deps = makeDeps(first);
    deps.resolveMediaUrl.mockImplementation((url?: string) => ({
      absPath: url?.includes('second') ? second : first,
    }));
    const result = await materializeLocalMarkdownImages(
      {
        text: '![first](cindy-media://blobs/first.png)\n![second](cindy-media://blobs/second.png)',
        workingDir,
        sessionId: 's',
        maxImages: 1,
      },
      deps,
    );
    expect(result).toEqual({
      absPaths: [await fs.realpath(first)],
      text: 'first\nsecond\n\n有 1 张图片未能作为附件发送。',
    });
  });

  it('returns the omitted count apart from the text on request', async () => {
    const workingDir = await makeTempRoot();
    const media = path.join(workingDir, 'stored.png');
    await fs.writeFile(media, PNG_BYTES);
    const collect = (text: string) => materializeLocalMarkdownImages(
      { text, workingDir, sessionId: 's', separateUnsentCount: true }, makeDeps(media),
    );
    expect(await collect(`![ok](cindy-media://blobs/a.png)\n![gone](${workingDir}/gone.png)`)).toEqual({
      absPaths: [await fs.realpath(media)], text: 'ok\ngone', unsentImages: 1,
    });
    expect(await collect('![ok](cindy-media://blobs/a.png)')).toEqual({
      absPaths: [await fs.realpath(media)], text: 'ok', unsentImages: 0,
    });
  });

  it('counts one omitted file once when two addresses resolve to it', async () => {
    const workingDir = await makeTempRoot();
    const media = path.join(workingDir, 'stored.png');
    await fs.writeFile(media, PNG_BYTES);
    expect(await materializeLocalMarkdownImages({
      text: '![a](cindy-media://blobs/a.png)\n![b](xdt-image://task/a.png)', workingDir, sessionId: 's',
      maxImages: 0, separateUnsentCount: true,
    }, makeDeps(media))).toEqual({ absPaths: [], text: 'a\nb', unsentImages: 1 });
  });

  it('identifies collected images that the text also failed to send', async () => {
    const workingDir = await makeTempRoot();
    const gone = path.join(workingDir, 'gone.png');
    const other = path.join(workingDir, 'other.png');
    expect(await materializeLocalMarkdownImages({
      text: `![a](cindy-media://blobs/a.png)\n![b](xdt-image://task/a.png)\n![c](${workingDir}/./gone.png)\n![d](${workingDir}/new.png)`,
      workingDir, sessionId: 's', existingAbsPaths: [other, gone], separateUnsentCount: true,
    }, makeDeps(gone))).toEqual({ absPaths: [], text: 'a\nb\nc\nd', unsentImages: 2, unsentAbsPaths: [gone] });
  });

  it('identifies a collected image by its original path when its folder is linked', async () => {
    const workingDir = await makeTempRoot();
    const store = path.join(workingDir, 'store');
    const linked = path.join(workingDir, 'linked');
    await fs.mkdir(store);
    await fs.writeFile(path.join(store, 'a.png'), PNG_BYTES);
    await fs.symlink(store, linked, 'junction');
    const collected = path.join(linked, 'a.png');
    expect(await materializeLocalMarkdownImages({
      text: `![a](${collected})`, workingDir, sessionId: 's', existingAbsPaths: [collected], separateUnsentCount: true,
    }, makeDeps(collected))).toEqual({ absPaths: [], text: 'a', unsentImages: 1, unsentAbsPaths: [collected] });
  });

  it('rejects non-image bytes in managed storage', async () => {
    const workingDir = await makeTempRoot();
    const media = path.join(workingDir, 'fake.png');
    await fs.writeFile(media, 'not an image');
    expect(
      await materializeLocalMarkdownImages(
        {
          text: '![fake](cindy-media://blobs/test.png)',
          workingDir,
          sessionId: 's',
        },
        makeDeps(media),
      ),
    ).toEqual({ absPaths: [], text: 'fake\n\n有 1 张图片未能作为附件发送。' });
  });

  it('leaves examples in code and remote image links alone', async () => {
    const text = '`![example](/tmp/a.png)`\n\n![web](https://example.org/a.png)';
    const deps = makeDeps('/unused');
    expect(
      await materializeLocalMarkdownImages({ text, workingDir: '/work', sessionId: 's' }, deps),
    ).toEqual({ absPaths: [], text });
    expect(deps.resolveMediaUrl).not.toHaveBeenCalled();
  });

  it('normalizes existing tool-result paths before deduplication', async () => {
    const canonical = path.join(path.sep, 'canonical', 'store', 'a.png');
    const alias = path.join(path.sep, 'alias', 'store', 'a.png');
    const realpath = vi.fn(async (value: string) => (value === alias ? canonical : value));
    const deps = {
      ...makeDeps(alias),
      realpath,
      stat: vi.fn(async () => ({ isFile: () => true, size: PNG_BYTES.length })),
      readFile: async () => PNG_BYTES,
    };
    expect(
      await materializeLocalMarkdownImages(
        {
          text: '![图片](cindy-media://blobs/test.png)',
          workingDir: '/work',
          sessionId: 's',
          existingAbsPaths: [alias],
        },
        deps,
      ),
    ).toEqual({ absPaths: [], text: '图片' });
    expect(realpath).toHaveBeenCalledWith(alias);
    expect(deps.stat).not.toHaveBeenCalled();
  });

  it('does not spend image quota or report unsent for already-delivered images skipped by caller', async () => {
    const workingDir = await makeTempRoot();
    const delivered = path.join(workingDir, 'delivered.png');
    const fresh = path.join(workingDir, 'fresh.png');
    await fs.writeFile(delivered, PNG_BYTES);
    await fs.writeFile(fresh, PNG_BYTES);
    const deps = makeDeps(fresh);
    deps.resolveMediaUrl.mockImplementation((url?: string) => ({
      absPath: url?.includes('delivered') ? delivered : fresh,
    }));

    const result = await materializeLocalMarkdownImages(
      {
        text: '![sent](cindy-media://blobs/delivered.png)\n![new](cindy-media://blobs/fresh.png)',
        workingDir,
        sessionId: 's',
        maxImages: 1,
        separateUnsentCount: true,
        skipAbsPath: (absPath) => absPath === delivered || absPath === path.resolve(delivered),
      },
      deps,
    );

    expect(result).toEqual({
      absPaths: [await fs.realpath(fresh)],
      text: 'sent\nnew',
      unsentImages: 0,
    });
  });

  it('skips already-delivered local paths and xdt-image URLs before materialize rewrites them into new blobs', async () => {
    const workingDir = await makeTempRoot();
    const delivered = path.join(workingDir, 'delivered.png');
    const fresh = path.join(workingDir, 'fresh.png');
    const deliveredBlob = path.join(workingDir, 'delivered-blob.png');
    const freshBlob = path.join(workingDir, 'fresh-blob.png');
    await fs.writeFile(delivered, PNG_BYTES);
    await fs.writeFile(fresh, PNG_BYTES);
    await fs.writeFile(deliveredBlob, PNG_BYTES);
    await fs.writeFile(freshBlob, PNG_BYTES);
    const deliveredReal = await fs.realpath(delivered);
    const xdtUrl = `xdt-image://${delivered.startsWith('/') ? delivered : `/${delivered}`}`;
    const deps = makeDeps(freshBlob);
    const importedSources: string[] = [];
    deps.materialize.mockImplementation(async (_sessionId, text, options) => {
      const { text: rewritten } = await materializeTaskImageMarkdown(text, {
        ...(options?.skipUrls ? { skipUrl: (url) => options.skipUrls!.has(url) } : {}),
        importImage: async (source) => {
          importedSources.push(source);
          return source === fresh ? 'cindy-media://blobs/new-fresh.png' : 'cindy-media://blobs/new-delivered.png';
        },
      });
      return rewritten;
    });
    deps.resolveMediaUrl.mockImplementation((url?: string) => ({
      absPath: url?.includes('fresh') ? freshBlob : deliveredBlob,
    }));

    const result = await materializeLocalMarkdownImages(
      {
        text: `![abs](${delivered})\n![xdt](${xdtUrl})\n![new](${fresh})`,
        workingDir,
        sessionId: 's',
        maxImages: 1,
        separateUnsentCount: true,
        skipAbsPath: (absPath) => absPath === delivered || absPath === deliveredReal,
      },
      deps,
    );

    expect(result).toEqual({
      absPaths: [await fs.realpath(freshBlob)],
      text: 'abs\nxdt\nnew',
      unsentImages: 0,
    });
    expect(importedSources).toEqual([fresh]);
    expect(deps.materialize).toHaveBeenCalledWith(
      's',
      `![abs](${delivered})\n![xdt](${xdtUrl})\n![new](${fresh})`,
      { skipUrls: new Set([delivered, xdtUrl]) },
    );
  });

  it('skips percent-encoded delivered local paths before materialize without touching network paths', async () => {
    const workingDir = await makeTempRoot();
    const delivered = path.join(workingDir, 'my pic.png');
    const fresh = path.join(workingDir, 'fresh.png');
    const freshBlob = path.join(workingDir, 'fresh-blob.png');
    await fs.writeFile(delivered, PNG_BYTES);
    await fs.writeFile(fresh, PNG_BYTES);
    await fs.writeFile(freshBlob, PNG_BYTES);
    const deliveredReal = await fs.realpath(delivered);
    const encodedDelivered = delivered.replace('my pic.png', 'my%20pic.png');
    const realpath = vi.fn((value: string) => fs.realpath(value));
    const deps = {
      ...makeDeps(freshBlob),
      realpath,
    };
    deps.materialize.mockImplementation(async (_sessionId, text) =>
      text.replaceAll(fresh, 'cindy-media://blobs/fresh.png'),
    );

    const result = await materializeLocalMarkdownImages(
      {
        text: `![enc](${encodedDelivered})\n![sentNet](//delivered.invalid/share/ok.png)\n![net](//attacker.invalid/share/a.png)\n![new](${fresh})`,
        workingDir,
        sessionId: 's',
        maxImages: 1,
        separateUnsentCount: true,
        skipAbsPath: (absPath) =>
          absPath === delivered || absPath === deliveredReal || absPath === '//delivered.invalid/share/ok.png',
      },
      deps,
    );

    expect(result).toEqual({
      absPaths: [await fs.realpath(freshBlob)],
      text: 'enc\nsentNet\nnet\nnew',
      unsentImages: 1,
    });
    expect(deps.materialize).toHaveBeenCalledWith(
      's',
      `![enc](${encodedDelivered})\n![sentNet](//delivered.invalid/share/ok.png)\n![net](//attacker.invalid/share/a.png)\n![new](${fresh})`,
      { skipUrls: new Set([encodedDelivered, '//delivered.invalid/share/ok.png']) },
    );
    expect(realpath).not.toHaveBeenCalledWith('//attacker.invalid/share/a.png');
    expect(realpath).not.toHaveBeenCalledWith('//delivered.invalid/share/ok.png');
  });

  it('preserves markdown structure so a delivered image followed by four spaces does not turn the next image into a code block', async () => {
    const workingDir = await makeTempRoot();
    const sent = path.join(workingDir, 'sent.png');
    const fresh = path.join(workingDir, 'fresh.png');
    const freshBlob = path.join(workingDir, 'fresh-blob.png');
    await fs.writeFile(sent, PNG_BYTES);
    await fs.writeFile(fresh, PNG_BYTES);
    await fs.writeFile(freshBlob, PNG_BYTES);
    const sentReal = await fs.realpath(sent);
    const deps = makeDeps(freshBlob);
    const importedSources: string[] = [];
    deps.materialize.mockImplementation(async (_sessionId, text, options) => {
      const { text: rewritten } = await materializeTaskImageMarkdown(text, {
        ...(options?.skipUrls ? { skipUrl: (url) => options.skipUrls!.has(url) } : {}),
        importImage: async (source) => {
          importedSources.push(source);
          return 'cindy-media://blobs/fresh.png';
        },
      });
      return rewritten;
    });

    const result = await materializeLocalMarkdownImages(
      {
        text: `![](${sent})    ![new](${fresh})`,
        workingDir,
        sessionId: 's',
        maxImages: 1,
        separateUnsentCount: true,
        skipAbsPath: (absPath) => absPath === sent || absPath === sentReal,
      },
      deps,
    );

    expect(result).toEqual({
      absPaths: [await fs.realpath(freshBlob)],
      text: '    new',
      unsentImages: 0,
    });
    expect(importedSources).toEqual([fresh]);
    expect(result.text).not.toContain(sent);
    expect(result.text).not.toContain(fresh);
  });

  it('skips delivered managed URLs by raw sourceUrl even when resolveMediaUrl throws', async () => {
    const workingDir = await makeTempRoot();
    const deliveredUrl = 'cindy-media://blobs/already-sent.png';
    const deps = makeDeps(path.join(workingDir, 'unused.png'));
    deps.resolveMediaUrl.mockImplementation(() => {
      throw new Error('media blob removed');
    });

    const result = await materializeLocalMarkdownImages(
      {
        text: `![sent caption](${deliveredUrl})`,
        workingDir,
        sessionId: 's',
        maxImages: 1,
        separateUnsentCount: true,
        skipAbsPath: (_absPath, sourceUrl) => sourceUrl === deliveredUrl,
      },
      deps,
    );

    expect(result).toEqual({
      absPaths: [],
      text: 'sent caption',
      unsentImages: 0,
    });
    expect(deps.resolveMediaUrl).not.toHaveBeenCalled();
  });
});

describe('materializeLocalMarkdownImageRefs', () => {
  it('keeps imported images in place for card channels and captions the rest', async () => {
    const materialize = vi.fn(async () => '前文\n![预览](cindy-media://blobs/a.png)\n![失败](/tmp/gone.png)\n后文');
    expect(
      await materializeLocalMarkdownImageRefs(
        { text: '前文\n![预览](/tmp/a.png)\n![失败](/tmp/gone.png)\n后文', sessionId: 's' },
        { materialize },
      ),
    ).toBe('前文\n![预览](cindy-media://blobs/a.png)\n失败\n后文\n\n有 1 张图片未能作为附件发送。');
    expect(materialize).toHaveBeenCalledWith('s', '前文\n![预览](/tmp/a.png)\n![失败](/tmp/gone.png)\n后文');
  });

  it('drops image titles so card uploaders receive a bare managed URL', async () => {
    const materialize = vi.fn(async () => '![预览](cindy-media://blobs/a.png "预览图")');
    expect(
      await materializeLocalMarkdownImageRefs(
        { text: '![预览](/tmp/a.png "预览图")', sessionId: 's' },
        { materialize },
      ),
    ).toBe('![预览](cindy-media://blobs/a.png)');
  });
});
