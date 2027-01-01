import { beforeEach, describe, expect, it, vi } from 'vitest';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { RichAnswerStream, richMediaSource, richRepeat, richRepeatScope, splitRichAnswer } from '@cindy/maker-shared/rich-answer';
const f = vi.hoisted(() => ({ realpath: vi.fn(), stat: vi.fn(), canRead: vi.fn(), resolve: vi.fn(), materialize: vi.fn(), db: {} }));
vi.mock('node:fs/promises', () => ({ default: { stat: f.stat, realpath: f.realpath } }));
vi.mock('../../cindy-media/taskImageDelivery.js', () => ({ materializeTaskImageTextResult: f.materialize }));
vi.mock('../../cindy-media/ledger.js', () => ({ sessionCanRead: f.canRead }));
vi.mock('../../cindy-media/blobStore.desktop.js', async original => ({ ...await original<typeof import('../../cindy-media/blobStore.desktop.js')>(), resolveSafe: f.resolve }));
vi.mock('../../localDb/client/current.js', () => ({ getDbClient: () => ({ drizzle: f.db }) }));
import { materializeTaskImageMarkdown } from '../../cindy-media/taskImageMarkdown.js';
import { prepareChatReplyImages } from '../chatServerReplyImages.js';
const url = `cindy-media://blobs/${'a'.repeat(64)}.png`;
const other = `cindy-media://blobs/${'b'.repeat(64)}.png`;
const rich = (...ops: Record<string, unknown>[]) => '```cindy-ui\n' + ops.map((op, i) =>
  JSON.stringify({ version: 1, seq: i + 1, op: 'create', id: `n${i}`, ...op })).join('\n') + '\n```';
const components = (text: string) => new RichAnswerStream().update(
  splitRichAnswer(text).find(part => part.kind === 'rich')!.source, true,
);
describe('generated reply image attachments', () => {
  beforeEach(() => {
    vi.resetAllMocks(); f.realpath.mockImplementation(async (source: string) => source); f.canRead.mockResolvedValue(true);
    f.resolve.mockReturnValue({ absPath: path.resolve('fixture', 'image.png'), mimeType: 'image/png' });
    f.stat.mockResolvedValue({ isFile: () => true, size: 3 });
    f.materialize.mockImplementation(async (_session, text) => ({ text, replacements: new Map(), failures: [] }));
  });
  it('imports local task images and deduplicates only rendered references', async () => {
    f.materialize.mockResolvedValue({ text: `![First](${url}) ![Again](${url})`, replacements: new Map([['xdt-image:///task/generated.png', url]]), failures: [] });
    const source = '![First](xdt-image:///task/generated.png) ![Again](xdt-image:///task/generated.png)';
    const result = await prepareChatReplyImages(source, 'lane', vi.fn());
    expect(f.materialize).toHaveBeenCalledExactlyOnceWith('lane', '![](<xdt-image:///task/generated.png>)\n![](<xdt-image:///task/generated.png>)', undefined, { requireWorkingDir: true });
    expect(result.text).toBe('First Again');
    expect(result.attachments).toEqual([expect.objectContaining({ url, path: null, category: 'image', size: 3 })]);
    expect(f.canRead).toHaveBeenCalledExactlyOnceWith('a'.repeat(64), 'lane', f.db);
  });
  it('retains original positions when importing images changes URL lengths', async () => {
    const local = 'xdt-image:///task/chart.png';
    const second = `cindy-media://blobs/${'b'.repeat(64)}.png`;
    const source = `report ![chart](${local}) data ![next](${second})`;
    f.materialize.mockResolvedValue({ text: source.replace(local, url), replacements: new Map([[local, url]]), failures: [] });
    const result = await prepareChatReplyImages(source, 'lane', vi.fn());
    expect(result.attachments.map(a => a.sourceOffset)).toEqual([source.indexOf('![chart]'), source.indexOf('![next]')]);
  });
  it('leaves text, code samples, external images and unreferenced definitions unchanged', async () => {
    const text = `Hello \`![sample](${url})\`\n![web](https://example.test/image.png)\n\n[unused]: ${url}`;
    expect(await prepareChatReplyImages(text, 'lane', vi.fn())).toEqual({ text, attachments: [] });
    expect(f.stat).not.toHaveBeenCalled(); expect(f.canRead).not.toHaveBeenCalled();
  });
  it.each([true, false])('preserves a near-limit rich reply with no private sources verbatim (uploads enabled: %s)', async allowUploads => {
    const events = Array.from({ length: 170 }, (_, index) => JSON.stringify({
      seq: index + 1, op: 'create', id: `node-${index}`, kind: 'text', props: { text: 'Daily update.' },
    }));
    const source = 'Before\r\n~~~CINDY-UI  \r\n' + events.join('\r\n') + '\r\n~~~\r\nAfter';
    expect(source.length).toBeGreaterThan(15_000);
    expect(source.length).toBeLessThanOrEqual(16_000);
    expect(await prepareChatReplyImages(source, 'lane', vi.fn(), [], undefined, [], allowUploads))
      .toEqual({ text: source, attachments: [] });
  });

  it('keeps an incomplete form invalid while removing its image source', async () => {
    const source = rich(
      { seq: 2, kind: 'button', props: { label: 'Send', send: 'Confirm' } },
      { seq: 3, kind: 'image', props: { src: url, alt: 'Diagram' } },
    );
    const result = await prepareChatReplyImages(source, 'lane', vi.fn());
    expect(components(result.text).issues).toBe(components(source).issues);
    expect(components(result.text).nodes.get('n0')?.props).toEqual({ label: 'Send', send: 'Confirm' });
    expect(result.text).not.toContain(url);
    expect(result.attachments).toEqual([]);
  });

  it('preserves an unchanged incomplete rich block and redacts a separate inline rich block', async () => {
    const incomplete = rich({ seq: 2, kind: 'button', props: { send: 'Confirm' } });
    const image = JSON.stringify({ seq: 1, op: 'create', id: 'image', kind: 'image', props: { src: url } });
    const source = incomplete + '\r\n\r\n~~~cindy-ui ' + image + '  ~~~\r\nAfter';
    const result = await prepareChatReplyImages(source, 'lane', vi.fn(), [], undefined, [], false);
    expect(result.text).toBe(incomplete + '\r\n\r\n~~~cindy-ui ' + image.replace(JSON.stringify({ src: url }), '{}') + '  ~~~\r\nAfter');
    expect(components(result.text).issues).toBeGreaterThan(0);
  });
  it.each(['foreign', 'invalid', 'video', 'legacy', 'unimported'])('skips an unavailable image and preserves alt text: %s', async kind => {
    if (kind === 'foreign') f.canRead.mockResolvedValue(false);
    if (kind === 'video') f.resolve.mockReturnValue({ absPath: path.resolve('fixture', 'video.mp4'), mimeType: 'video/mp4' });
    const ref = kind === 'invalid' ? url + '?other=1' : kind === 'legacy' ? 'xdt-image://lane/image.png'
      : kind === 'unimported' ? 'xdt-image:///outside/image.png' : url;
    if (kind === 'unimported') f.materialize.mockResolvedValue({ text: `![image](${ref})`, replacements: new Map(), failures: [ref] });
    const result = await prepareChatReplyImages(`![image](${ref})`, 'lane', vi.fn());
    expect(result).toEqual({ attachments: [], text: 'image', unavailableImages: 1 });
    expect(f.stat).not.toHaveBeenCalled();
  });
  it('caps unique attachments at 20 and preserves body text for the rest', async () => {
    const images = Array.from({ length: 21 }, (_, i) => `![image](cindy-media://blobs/${i.toString(16).padStart(64, '0')}.png)`);
    expect((await prepareChatReplyImages(images.slice(0, 20).join(' '), 'lane', vi.fn())).attachments).toHaveLength(20);
    const over = await prepareChatReplyImages(images.join(' '), 'lane', vi.fn());
    expect(over.attachments).toHaveLength(20);
    expect(over.unavailableImages).toBe(1);
    expect(over.text).not.toContain('cindy-media://');
  });
  it.each(['//attacker/share/image.png', 'xdt-file:///%2Fattacker/share/image.png'])('skips network image sources before metadata lookup: %s', async source => {
    const text = `![image](<${source}>)`;
    f.materialize.mockResolvedValue({ text, replacements: new Map(), failures: [source] });
    const result = await prepareChatReplyImages(text, 'lane', vi.fn());
    expect(result).toEqual({ attachments: [], text: 'image', unavailableImages: 1 });
    expect(f.realpath).not.toHaveBeenCalled();
  });
  it('strips local and managed images without reading disk when local images are disabled', async () => {
    const source = `Before ![local](/tmp/secret.png) ![managed](${url}) ![web](https://example.test/ok.png) after`;
    const result = await prepareChatReplyImages(source, 'lane', vi.fn(), [], undefined, ['secret.jpg'], false);
    expect(result).toEqual({
      attachments: [],
      text: 'Before local managed ![web](https://example.test/ok.png) after',
    });
    expect(f.realpath).not.toHaveBeenCalled();
    expect(f.materialize).not.toHaveBeenCalled();
    expect(f.canRead).not.toHaveBeenCalled();
    expect(f.stat).not.toHaveBeenCalled();
  });

  it.each([true, false])('redacts private Markdown image targets and shared definitions (uploads enabled: %s)', async allowUploads => {
    const source = 'See ![Diagram](FiLe://fake-user:fake-pass@localhost/image.png), ![Draft][draft], '
      + '![Share](//fake-server/share.png) and ![Web](https://example.test/ok.png).\n\n'
      + '[Draft link][draft]\n\n[draft]: sandbox:/fake/private.png';
    const result = await prepareChatReplyImages(source, 'lane', vi.fn(), [], undefined, [], allowUploads);
    expect(result.text.trim()).toBe('See Diagram, Draft, Share and ![Web](https://example.test/ok.png).\n\nDraft link');
    expect(result.attachments).toEqual([]);
    expect(f.realpath).not.toHaveBeenCalled();
    expect(f.stat).not.toHaveBeenCalled();
    expect(f.canRead).not.toHaveBeenCalled();
  });

  it('removes private component sources and keeps public images and surrounding text with uploads disabled', async () => {
    const web = 'https://example.test/ok.png';
    const privateSource = 'file://user:pass@localhost/image.png';
    const source = `Before\n${rich(
      { kind: 'image', props: { src: privateSource, alt: 'Diagram' } },
      { op: 'patch', id: 'n0', props: { src: web } },
      { kind: 'audio', props: { src: 'xdt-audio:///private/sample.mp3', caption: 'Recording' } },
      { kind: 'image', props: { src: url, alt: 'Managed' } },
    )}\nAfter`;
    const result = await prepareChatReplyImages(source, 'lane', vi.fn(), [], undefined, [], false);
    const doc = components(result.text);
    expect(doc.issues).toBe(0);
    expect(doc.nodes.get('n0')?.props).toEqual({ src: web, alt: 'Diagram' });
    expect(doc.nodes.get('n2')?.props).toEqual({ caption: 'Recording' });
    expect(doc.nodes.get('n3')?.props).toEqual({ alt: 'Managed' });
    expect(result.text).not.toContain(privateSource);
    expect(result.text).toMatch(/^Before\n[\s\S]*\nAfter$/);
    expect(result.attachments).toEqual([]);
    expect(f.realpath).not.toHaveBeenCalled();
    expect(f.canRead).not.toHaveBeenCalled();
  });

  it('removes private sources from annotation images as well', async () => {
    const web = 'https://example.test/ok.png';
    const privateSource = 'file:///private/scan.png';
    const source = rich(
      { kind: 'annotate', props: { src: privateSource, label: 'Scan' } },
      { op: 'patch', id: 'n0', props: { label: 'Marked scan' } },
      { kind: 'annotate', props: { src: web, label: 'Web' } },
    );
    const result = await prepareChatReplyImages(source, 'lane', vi.fn(), [], undefined, [], false);
    const doc = components(result.text);
    expect(doc.issues).toBe(0);
    expect(doc.nodes.get('n0')?.props).toEqual({ label: 'Marked scan' });
    expect(doc.nodes.get('n2')?.props).toEqual({ src: web, label: 'Web' });
    expect(result.text).not.toContain(privateSource);
  });

  it.each(['realpath', 'stat'] as const)('propagates transient %s errors so image delivery can retry', async operation => {
    const error = Object.assign(new Error('temporary I/O failure'), { code: 'EIO', syscall: operation });
    f[operation].mockRejectedValueOnce(error);
    const source = operation === 'realpath' ? path.resolve('fixture', 'image.png') : url;
    await expect(prepareChatReplyImages(`![image](${source})`, 'lane', vi.fn())).rejects.toBe(error);
  });

  it.each([true, false])('keeps public rich-media bindings without reading or uploading them (uploads enabled: %s)', async allowUploads => {
    const publicBase = 'https://example.test';
    const binding = { ref: 'item.image' };
    const video = { op: 'concat', args: [publicBase, '/', { ref: 'item.video' }] };
    const privateLiteral = 'file://user:pass@localhost/image.png';
    const source = rich(
      { kind: 'repeat', props: { items: [{ image: `${publicBase}/chart.png`, video: 'clip.mp4', audio: 'track.mp3' }], as: 'item' } },
      { kind: 'image', parent: 'n0', props: { src: binding } },
      { kind: 'video', parent: 'n0', props: { src: video } },
      { kind: 'audio', parent: 'n0', props: { src: { op: 'concat', args: [`${publicBase}/`, { ref: 'item.audio' }] } } },
      { kind: 'image', parent: 'n0', props: { src: { op: 'if', args: [{ ref: 'useLocal' }, privateLiteral, `${publicBase}/safe.png`] } } },
    );
    const result = await prepareChatReplyImages(source, 'lane', vi.fn(), [], undefined, [], allowUploads);
    const doc = components(result.text);
    const { items, as } = richRepeat(doc.nodes.get('n0')!, {});
    const values = richRepeatScope({}, as, items[0]!, 0, items.length);
    expect(doc.nodes.get('n1')?.props.src).toEqual(binding);
    expect(doc.nodes.get('n2')?.props.src).toEqual(video);
    expect(['n1', 'n2', 'n3'].map(id => richMediaSource(doc.nodes.get(id)!, values))).toEqual(
      ['chart.png', 'clip.mp4', 'track.mp3'].map(name => `${publicBase}/${name}`),
    );
    expect(doc.nodes.get('n4')?.props.src).toBeUndefined();
    expect(result.text).not.toContain(privateLiteral);
    expect(result.attachments).toEqual([]);
    expect(f.realpath).not.toHaveBeenCalled();
    expect(f.materialize).not.toHaveBeenCalled();
  });

  it('delivers the same managed image from Markdown, components, or both without duplication', async () => {
    const component = rich({ kind: 'image', props: { src: url, alt: 'Diagram' } });
    for (const source of [`![Diagram](${url})`, component, `${component}\n![Diagram](${url})`]) {
      const result = await prepareChatReplyImages(source, 'lane', vi.fn());
      expect(result.attachments).toEqual([expect.objectContaining({ url, category: 'image' })]);
    }
  });
  it('walks the final tree in display order after patch, move and subtree removal', async () => {
    const source = rich(
      { kind: 'stack' },
      { parent: 'n0', kind: 'image', props: { src: url } },
      { id: 'removed', parent: 'n0', kind: 'image', props: { src: 'cindy-media://invalid' } },
      { op: 'remove', id: 'removed' },
      { op: 'patch', id: 'n1', props: { src: other } },
      { kind: 'image', props: { src: url } },
      { op: 'move', id: 'n5', parent: 'root', index: 0 },
    );
    const result = await prepareChatReplyImages(source, 'lane', vi.fn());
    expect(result.attachments.map(image => image.url)).toEqual([url, other]);
    expect(components(result.text).roots).toEqual(['n5', 'n0']);
    expect(result.text).not.toContain('cindy-media://');
    expect(f.canRead.mock.calls.map(call => call[0])).toEqual(['a'.repeat(64), 'b'.repeat(64)]);
  });
  it('neutralizes private media in nested drafts and clears earlier public sources when patched', async () => {
    const privateSource = 'file:///fake/private.png';
    const source = rich(
      { kind: 'stack', props: { children: [{ kind: 'stack', children: [
        { id: 'nested', kind: 'image', props: { src: privateSource, alt: 'Nested image' } },
      ] }] } },
      { kind: 'image', props: { src: 'https://example.test/public.png', alt: 'Published image' } },
      { op: 'patch', id: 'n1', props: { src: privateSource } },
    );
    const result = await prepareChatReplyImages(source, 'lane', vi.fn(), [], undefined, [], false);
    const doc = components(result.text);
    expect(doc.issues).toBe(0);
    expect(doc.nodes.get('nested')?.props).toEqual({ alt: 'Nested image' });
    expect(doc.nodes.get('n1')?.props).toEqual({ src: '', alt: 'Published image' });
    expect(result.text).not.toContain(privateSource);
  });
  it('delivers a task-owned video once and omits it when the task loses ownership', async () => {
    const video = url.replace('.png', '.mp4');
    const source = rich({ kind: 'video', props: { src: video } }, { kind: 'video', props: { src: video } });
    f.resolve.mockReturnValue({ absPath: path.resolve('fixture', 'video.mp4'), mimeType: 'video/mp4' });
    const result = await prepareChatReplyImages(source, 'lane', vi.fn());
    expect(result.attachments).toEqual([expect.objectContaining({ url: video, mimeType: 'video/mp4', path: null })]);
    f.canRead.mockResolvedValue(false);
    expect(await prepareChatReplyImages(source, 'lane', vi.fn())).toEqual({
      attachments: [],
      text: rich({ kind: 'video', props: {} }, { kind: 'video', props: {} }),
      unavailableImages: 1,
    });
  });
  it('ignores code/text/src examples while collecting real image nodes', async () => {
    const source = rich(
      { kind: 'code', props: { text: `![example](${other})`, src: other } },
      { kind: 'text', props: { text: `![example](${other})`, src: other } },
      { kind: 'video', props: { src: other } },
      { kind: 'image', props: { src: url } },
    );
    expect((await prepareChatReplyImages(source, 'lane', vi.fn())).attachments.map(image => image.url)).toEqual([url]);
  });
  it('imports a component local path through the existing importer and deduplicates it with Markdown', async () => {
    const sourcePath = path.resolve('fixture', 'generated [image] & copy.png');
    const importImage = vi.fn().mockResolvedValue(url);
    f.materialize.mockImplementation(async (_session, text) => materializeTaskImageMarkdown(text, { importImage }));
    const component = rich({ kind: 'image', props: { src: sourcePath, alt: 'Diagram' } });
    const result = await prepareChatReplyImages(component + `\n![Again](${url})`, 'lane', vi.fn());
    expect(importImage).toHaveBeenCalledExactlyOnceWith(sourcePath);
    expect(result.attachments.map(image => image.url)).toEqual([url]);
    expect(components(result.text).nodes.get('n0')?.props).toEqual({ alt: 'Diagram' });
    expect(result.text).toMatch(/\nAgain$/);
  });
  it.each(['encoded', 'literal spaces', 'localhost'])('imports a component file URL with %s through the existing checks', async form => {
    const sourcePath = path.resolve('fixture', '图片 [copy] #1 %.png');
    const fileUrl = pathToFileURL(sourcePath).href;
    const src = form === 'literal spaces' ? fileUrl.replace(/%20/g, ' ')
      : form === 'localhost' ? fileUrl.replace('file:///', 'file://localhost/') : fileUrl;
    const importImage = vi.fn().mockResolvedValue(url);
    f.materialize.mockImplementation(async (_session, text) => materializeTaskImageMarkdown(text, { importImage }));
    const result = await prepareChatReplyImages(rich({ kind: 'image', props: { src } }) + `\n![Again](${url})`, 'lane', vi.fn());
    expect(importImage).toHaveBeenCalledExactlyOnceWith(sourcePath);
    expect(result.attachments).toEqual([expect.objectContaining({ url, sourcePaths: [sourcePath], category: 'image' })]);
    expect(f.canRead).toHaveBeenCalledExactlyOnceWith('a'.repeat(64), 'lane', f.db);
  });
  it.each([
    'file://attacker/share/image.png', 'file:////attacker/share/image.png',
    'file:///image%2Fescape.png', 'file:///image%ZZ.png', 'file:///image%00.png',
    'file://user:pass@localhost/image.png', 'file:relative.png',
    'file:///image.png?remoteHostId=other', 'file:///image.png#fragment',
  ])('skips an unsafe or malformed component file URL before any file access: %s', async src => {
    const result = await prepareChatReplyImages(rich({ kind: 'image', props: { src, alt: 'Diagram' } }), 'lane', vi.fn());
    expect(result.attachments).toEqual([]);
    expect(result.unavailableImages).toBe(1);
    expect(result.text).not.toContain(src);
    expect(components(result.text).nodes.get('n0')?.props).toEqual({ alt: 'Diagram' });
    expect(f.realpath).not.toHaveBeenCalled();
    expect(f.materialize).not.toHaveBeenCalled();
    expect(f.stat).not.toHaveBeenCalled();
  });
  it('omits an imported component file URL when the existing task ledger denies the blob', async () => {
    const sourcePath = path.resolve('fixture', 'private image.png');
    f.materialize.mockImplementation(async (_session, text) => materializeTaskImageMarkdown(text, { importImage: async () => url }));
    f.canRead.mockResolvedValue(false);
    const result = await prepareChatReplyImages(rich({ kind: 'image', props: { src: pathToFileURL(sourcePath).href } }), 'lane', vi.fn());
    expect(result.attachments).toEqual([]);
    expect(result.unavailableImages).toBe(1);
    expect(f.stat).not.toHaveBeenCalled();
  });
  it('keeps literal path characters from injecting extra image references during import', async () => {
    const sourcePath = path.resolve('fixture', 'literal &<>.png') + `\n![](${other})`;
    const importImage = vi.fn().mockResolvedValue(url);
    f.materialize.mockImplementation(async (_session, text) => materializeTaskImageMarkdown(text, { importImage }));
    const result = await prepareChatReplyImages(rich({ kind: 'image', props: { src: sourcePath } }), 'lane', vi.fn());
    expect(importImage).toHaveBeenCalledExactlyOnceWith(sourcePath);
    expect(result.attachments.map(image => image.url)).toEqual([url]);
  });
  it('never collects components inside code examples or a malformed document', async () => {
    const component = rich({ kind: 'image', props: { src: url } });
    const example = `\`\`\`\`md\n${component}\n\`\`\`\``;
    expect(await prepareChatReplyImages(example, 'lane', vi.fn())).toEqual({ text: example, attachments: [] });
    const malformed = await prepareChatReplyImages(component.replace('"seq":1', '"seq":2'), 'lane', vi.fn());
    expect(malformed.attachments).toEqual([]);
    expect(malformed.text).not.toContain(url);
    expect(f.stat).not.toHaveBeenCalled();
  });
  it.each(['foreign', 'missing', 'directory', 'empty', 'large', 'mime', 'invalid'])(
    'omits invalid component images behind existing validation: %s', async kind => {
      if (kind === 'foreign') f.canRead.mockResolvedValue(false);
      if (kind === 'missing') f.stat.mockRejectedValue(Object.assign(new Error('missing'), { code: 'ENOENT', syscall: 'stat' }));
      if (['directory', 'empty', 'large'].includes(kind)) f.stat.mockResolvedValue({
        isFile: () => kind !== 'directory', size: kind === 'empty' ? 0 : kind === 'large' ? 100 * 1024 * 1024 + 1 : 3,
      });
      if (kind === 'mime') f.resolve.mockReturnValue({ absPath: path.resolve('fixture', 'video.mp4'), mimeType: 'video/mp4' });
      const result = await prepareChatReplyImages(rich({ kind: 'image', props: { src: kind === 'invalid' ? url + '?invalid' : url } }), 'lane', vi.fn());
      expect(result.attachments).toEqual([]);
      expect(result.unavailableImages).toBe(1);
    },
  );
  it('caps the shared attachment limit across Markdown and component images', async () => {
    const markdown = Array.from({ length: 20 }, (_, i) => `![](cindy-media://blobs/${i.toString(16).padStart(64, '0')}.png)`).join('\n');
    const result = await prepareChatReplyImages(markdown + '\n' + rich({ kind: 'image', props: { src: url } }), 'lane', vi.fn());
    expect(result.attachments).toHaveLength(20);
    expect(result.unavailableImages).toBe(1);
  });
  it.each(['missing', 'empty', 'large'])('removes a %s image referenced by both Markdown and a component regardless of order', async kind => {
    const markdown = '![Diagram](' + url + ')';
    const component = rich({ kind: 'image', props: { src: url, alt: 'Diagram' } });
    for (const source of [markdown + '\n\n' + component, component + '\n\n' + markdown]) {
      if (kind === 'missing') f.stat.mockRejectedValueOnce(Object.assign(new Error('missing'), { code: 'ENOENT', syscall: 'stat' }));
      else f.stat.mockResolvedValueOnce({ isFile: () => true, size: kind === 'empty' ? 0 : 100 * 1024 * 1024 + 1 });
      const reply = await prepareChatReplyImages(source, 'lane', vi.fn());
      expect(reply).toMatchObject({ attachments: [], unavailableImages: 1 });
      expect(reply.text).not.toContain(url);
      expect(reply.text).toContain('Diagram');
    }
  });
  it('does not touch local sources when the session has no local workspace, but preserves readable managed media', async () => {
    const text = '![Local](/fixture/screenshot.png) ![Managed](' + url + ')';
    const reply = await prepareChatReplyImages(text, 'lane', vi.fn(), [], undefined, [], true, false);
    expect(reply).toMatchObject({ text: 'Local Managed', attachments: [expect.objectContaining({ url })], unavailableImages: 1 });
    expect(f.realpath).not.toHaveBeenCalled();
    expect(f.materialize).not.toHaveBeenCalled();
  });
  it('stops after an execution changes during authorization', async () => {
    let current = true; f.canRead.mockImplementation(async () => { current = false; return true; });
    await expect(prepareChatReplyImages(`![image](${url})`, 'lane', () => { if (!current) throw new Error('STALE_EXECUTOR'); })).rejects.toThrow('STALE_EXECUTOR');
    expect(f.stat).not.toHaveBeenCalled();
  });

  it('strips private local and managed images inside cindy-draft when local images are disabled', async () => {
    const source = `Intro\n\n\`\`\`cindy-draft title="Draft" width=narrow\n![local](/Users/alice/secret.png) ![managed](${url}) ![web](https://example.test/ok.png)\n\`\`\`\n\nOutro`;
    const result = await prepareChatReplyImages(source, 'lane', vi.fn(), [], undefined, [], false);
    expect(result).toEqual({
      attachments: [],
      text: 'Intro\n\n```cindy-draft title="Draft" width=narrow\nlocal managed ![web](https://example.test/ok.png)\n```\n\nOutro',
    });
    expect(f.realpath).not.toHaveBeenCalled();
    expect(f.materialize).not.toHaveBeenCalled();
    expect(f.canRead).not.toHaveBeenCalled();
    expect(f.stat).not.toHaveBeenCalled();
  });

  it('collects and imports local images inside cindy-draft with accurate offsets and strips raw media links', async () => {
    const local = 'xdt-image:///task/draft-chart.png';
    const source = `Intro\n\n\`\`\`cindy-draft title="Report"\nParagraph ![chart](${local}) end.\n\`\`\`\n\nOutro`;
    f.materialize.mockResolvedValue({
      text: `![](<${url}>)`,
      replacements: new Map([[local, url]]),
      failures: [],
    });
    const result = await prepareChatReplyImages(source, 'lane', vi.fn());
    expect(f.materialize).toHaveBeenCalledExactlyOnceWith(
      'lane',
      `![](<${local}>)`,
      undefined,
      { requireWorkingDir: true },
    );
    expect(result.attachments).toEqual([
      expect.objectContaining({
        url,
        category: 'image',
        sourceOffset: source.indexOf('![chart]'),
      }),
    ]);
    expect(result.text).toBe('Intro\n\n```cindy-draft title="Report"\nParagraph chart end.\n```\n\nOutro');
  });
});
