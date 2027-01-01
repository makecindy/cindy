import { fork as forkChildProcess, type ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { deflateRawSync } from 'node:zlib';
import JSZip from 'jszip';
// eslint-disable-next-line no-restricted-imports -- tests need to spy on the Electron utilityProcess fork boundary.
import { utilityProcess } from 'electron';
import { markdownToDocxBuffer } from '@cindy/mcps/markdown-docx';
import { afterAll, describe, expect, it, vi } from 'vitest';

import { isIpcError } from '../../shared/ipc-errors';
import type { FileHandleLike, FileIdentityStat } from '../fileReadBytes';
import {
  _testHooks,
  parseDocxBufferInWorker,
  readDocxPreview,
  type DocxPreviewProcessChildLike,
  type ReadDocxPreviewDeps,
} from '../docxPreview';
import { parseDocxBuffer, respondToDocxPreviewRequest } from '../docxPreviewUtilityProcess';

const ABS = '/workspace/report.docx';
const wordNamespace = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main';
const orderedNumbering = `<w:numbering xmlns:w="${wordNamespace}">
  <w:abstractNum w:abstractNumId="0">
    <w:lvl w:ilvl="0"><w:start w:val="1"/><w:lvlText w:val="%1."/></w:lvl>
  </w:abstractNum>
  <w:num w:numId="1"><w:abstractNumId w:val="0"/></w:num>
</w:numbering>`;
const warn = vi.hoisted(() => vi.fn());
vi.mock('../logger.js', () => ({ createLogger: () => ({ warn }) }));

class FakeChild extends EventEmitter {
  posted: unknown[] = [];
  killCalls = 0;

  constructor(private readonly autoRespond = true) {
    super();
  }

  postMessage(message: unknown): void {
    this.posted.push(message);
    if (!this.autoRespond) return;
    void respondToDocxPreviewRequest(message).then((response) => {
      if (response && this.killCalls === 0) this.emit('message', response);
    });
  }

  kill(): boolean {
    this.killCalls += 1;
    return true;
  }
}

function asChild(child: FakeChild): DocxPreviewProcessChildLike {
  return child as unknown as DocxPreviewProcessChildLike;
}

function inProcessFork(): DocxPreviewProcessChildLike {
  return asChild(new FakeChild());
}

class NodeChild extends EventEmitter implements DocxPreviewProcessChildLike {
  constructor(private readonly process: ChildProcess) {
    super();
    process.on('message', (message) => this.emit('message', message));
    process.on('error', (error) => this.emit('error', 'FatalError', '', String(error)));
    process.on('exit', (code, signal) => this.emit('exit', code ?? (signal ? 1 : 0)));
  }

  postMessage(message: unknown): void {
    this.process.send(message as never);
  }

  kill(): boolean {
    return this.process.kill('SIGKILL');
  }
}

const tsxLoader = createRequire(import.meta.url).resolve('tsx');
const tsxLoaderSpecifier = pathToFileURL(tsxLoader).href;
const childProbePath = path.join(__dirname, 'fixtures', 'docxPreviewChildProbe.mjs');
const utilityModuleUrl = pathToFileURL(
  path.resolve(process.cwd(), 'src/main/docxPreviewUtilityProcess.ts'),
).href;

function realProcessFork(execArgv: string[]) {
  return () => {
    const child = forkChildProcess(childProbePath, [], {
      cwd: os.tmpdir(),
      env: { ...process.env, CINDY_DOCX_PREVIEW_MODULE: utilityModuleUrl },
      execArgv: ['--import', tsxLoaderSpecifier, ...execArgv],
      serialization: 'advanced',
      stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
    });
    return new NodeChild(child);
  };
}

async function buildZip(files: Record<string, string | Uint8Array>): Promise<Buffer> {
  const zip = new JSZip();
  for (const [name, content] of Object.entries(files)) zip.file(name, content);
  return Buffer.from(await zip.generateAsync({ type: 'arraybuffer', compression: 'DEFLATE' }));
}

function xmlEscape(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

async function buildSampleDocx(): Promise<Buffer> {
  const documentXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:body>
    <w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t>Project Report</w:t></w:r></w:p>
    <w:p><w:r><w:t>Summary &amp; next steps</w:t></w:r></w:p>
    <w:p><w:pPr><w:numPr><w:ilvl w:val="0"/><w:numId w:val="1"/></w:numPr></w:pPr><w:r><w:t>First item</w:t></w:r></w:p>
    <w:p><w:pPr><w:numPr><w:ilvl w:val="1"/><w:numId w:val="2"/></w:numPr></w:pPr><w:r><w:t>Nested bullet</w:t></w:r></w:p>
    <w:tbl>
      <w:tr><w:tc><w:p><w:r><w:t>Region</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>Amount</w:t></w:r></w:p></w:tc></w:tr>
      <w:tr><w:tc><w:p><w:r><w:t>East</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>48000</w:t></w:r></w:p></w:tc></w:tr>
    </w:tbl>
    <w:p><w:r><w:t>Thanks</w:t></w:r></w:p>
  </w:body>
</w:document>`;
  const numberingXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:numbering xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:abstractNum w:abstractNumId="0"><w:lvl w:ilvl="0"><w:start w:val="1"/><w:numFmt w:val="decimal"/><w:lvlText w:val="%1."/></w:lvl></w:abstractNum>
  <w:abstractNum w:abstractNumId="1"><w:lvl w:ilvl="1"><w:numFmt w:val="bullet"/></w:lvl></w:abstractNum>
  <w:num w:numId="1"><w:abstractNumId w:val="0"/></w:num>
  <w:num w:numId="2"><w:abstractNumId w:val="1"/></w:num>
</w:numbering>`;
  return buildZip({
    '[Content_Types].xml': '<Types/>',
    'word/document.xml': documentXml,
    'word/numbering.xml': numberingXml,
  });
}

function buildZipWithRawDeflatedEntry(
  files: Record<string, string>,
  rawEntry: { name: string; compressed: Buffer; declaredUncompressed: number },
): Buffer {
  const localParts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  let offset = 0;
  const append = (name: string, data: Buffer, method: number, declaredUncompressed: number) => {
    const nameBytes = Buffer.from(name, 'utf8');
    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(0x04034b50, 0);
    localHeader.writeUInt16LE(20, 4);
    localHeader.writeUInt16LE(method, 8);
    localHeader.writeUInt32LE(data.length, 18);
    localHeader.writeUInt32LE(declaredUncompressed, 22);
    localHeader.writeUInt16LE(nameBytes.length, 26);
    const localPart = Buffer.concat([localHeader, nameBytes, data]);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(method, 10);
    central.writeUInt32LE(data.length, 20);
    central.writeUInt32LE(declaredUncompressed, 24);
    central.writeUInt16LE(nameBytes.length, 28);
    central.writeUInt32LE(offset, 42);
    localParts.push(localPart);
    centralParts.push(Buffer.concat([central, nameBytes]));
    offset += localPart.length;
  };
  for (const [name, content] of Object.entries(files)) {
    const data = Buffer.from(content, 'utf8');
    append(name, data, 0, data.length);
  }
  append(rawEntry.name, rawEntry.compressed, 8, rawEntry.declaredUncompressed);
  const centralDirectory = Buffer.concat(centralParts);
  const totalEntries = localParts.length;
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(totalEntries, 8);
  eocd.writeUInt16LE(totalEntries, 10);
  eocd.writeUInt32LE(centralDirectory.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...localParts, centralDirectory, eocd]);
}

function buildDocxWithRawDeflatedDocument(
  compressed: Buffer,
  declaredUncompressed: number,
): Buffer {
  const name = Buffer.from('word/document.xml', 'utf8');
  const localHeader = Buffer.alloc(30);
  localHeader.writeUInt32LE(0x04034b50, 0);
  localHeader.writeUInt16LE(20, 4);
  localHeader.writeUInt16LE(8, 8);
  localHeader.writeUInt32LE(compressed.length, 18);
  localHeader.writeUInt32LE(declaredUncompressed, 22);
  localHeader.writeUInt16LE(name.length, 26);
  const local = Buffer.concat([localHeader, name, compressed]);
  const central = Buffer.alloc(46);
  central.writeUInt32LE(0x02014b50, 0);
  central.writeUInt16LE(20, 4);
  central.writeUInt16LE(20, 6);
  central.writeUInt16LE(8, 10);
  central.writeUInt32LE(compressed.length, 20);
  central.writeUInt32LE(declaredUncompressed, 24);
  central.writeUInt16LE(name.length, 28);
  const centralEntry = Buffer.concat([central, name]);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(1, 8);
  eocd.writeUInt16LE(1, 10);
  eocd.writeUInt32LE(centralEntry.length, 12);
  eocd.writeUInt32LE(local.length, 16);
  return Buffer.concat([local, centralEntry, eocd]);
}

function buildDocxWithForgedDocumentSize(actualXmlBytes: number, declaredUncompressed: number): Buffer {
  const prefix = '<w:document><w:body><w:p><w:r><w:t>';
  const suffix = '</w:t></w:r></w:p></w:body></w:document>';
  const xml = prefix + 'A'.repeat(actualXmlBytes - prefix.length - suffix.length) + suffix;
  return buildDocxWithRawDeflatedDocument(deflateRawSync(Buffer.from(xml)), declaredUncompressed);
}

function fakeStat(size: number, isFile = true): FileIdentityStat {
  return {
    dev: 1n,
    ino: 42n,
    size: BigInt(size),
    isFile: () => isFile,
  };
}

function readableHandle(bytes: Buffer): FileHandleLike {
  const st = fakeStat(bytes.byteLength);
  return {
    stat: async () => st,
    read: async (buf, offset, length, position) => {
      const slice = bytes.subarray(position, position + length);
      slice.copy(buf, offset);
      return { bytesRead: slice.length };
    },
    close: async () => undefined,
  };
}

function makeDeps(
  bytes: Buffer,
  overrides: Partial<ReadDocxPreviewDeps> = {},
): ReadDocxPreviewDeps {
  const st = fakeStat(bytes.byteLength);
  const handle: FileHandleLike = {
    stat: async () => st,
    read: async (buf, offset, length, position) => {
      const slice = bytes.subarray(position, position + length);
      slice.copy(buf, offset);
      return { bytesRead: slice.length };
    },
    close: async () => undefined,
  };
  return {
    isPathAllowed: () => true,
    realpath: async (p) => p,
    stat: async () => st,
    open: async () => handle,
    fork: inProcessFork,
    ...overrides,
  };
}

async function codeOf(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
    return 'OK';
  } catch (err) {
    if (isIpcError(err)) return err.code;
    return `NON_IPC:${String(err)}`;
  }
}

function patchZipEntryName(archive: Buffer, from: string, to: string): Buffer {
  expect(from.length).toBe(to.length);
  const fromBytes = Buffer.from(from, 'utf8');
  const toBytes = Buffer.from(to, 'utf8');
  const patched = Buffer.from(archive);
  let index = 0;
  while (index < patched.length) {
    const found = patched.indexOf(fromBytes, index);
    if (found < 0) break;
    toBytes.copy(patched, found);
    index = found + toBytes.length;
  }
  expect(patched.indexOf(fromBytes)).toBe(-1);
  return patched;
}

describe('readDocxPreview', () => {
  it.each([true, false])('decodes each XML part by its own BOM (document LE: %s)', async (le) => {
    const document = Buffer.from(
      '\uFEFF<w:document><w:body><w:p><w:pPr><w:pStyle w:val="7"/></w:pPr><w:r><w:t>条款</w:t></w:r></w:p></w:body></w:document>',
      'utf16le',
    );
    const styles = Buffer.from(
      '\uFEFF<w:styles><w:style w:styleId="7"><w:name w:val="heading 2"/><w:pPr><w:numPr><w:numId w:val="1"/></w:numPr></w:pPr></w:style></w:styles>',
      'utf16le',
    );
    const buffer = await buildZip({
      'word/document.xml': le ? document : document.swap16(),
      'word/styles.xml': le ? styles.swap16() : styles,
      'word/numbering.xml': '\uFEFF' + orderedNumbering,
    });
    expect((await parseDocxBuffer(buffer)).blocks).toEqual([
      { kind: 'heading', level: 2, text: '1. 条款' },
    ]);
  });

  it('resolves scoped default and alternate Word namespaces across document parts', async () => {
    const buffer = await buildZip({
      'word/document.xml': `<document xmlns="${wordNamespace}" xmlns:q="${wordNamespace}"><body>
        <p><pPr><pStyle q:val="7"/></pPr><r><t>q:val</t><q:t xmlns:q="urn:other">hidden</q:t><q:t>!</q:t></r></p>
      </body></document>`,
      'word/styles.xml': `<s:styles xmlns:s="${wordNamespace}"><s:style s:styleId="7">
        <s:name s:val="heading 2"/><s:pPr><s:numPr><s:numId s:val="1"/></s:numPr></s:pPr>
      </s:style></s:styles>`,
      'word/numbering.xml': Buffer.from(`\uFEFF<n:numbering xmlns:n="${wordNamespace}">
        <n:abstractNum n:abstractNumId="0"><n:lvl n:ilvl="0"><n:start n:val="1"/><n:lvlText n:val="%1."/></n:lvl></n:abstractNum>
        <n:num n:numId="1"><n:abstractNumId n:val="0"/></n:num>
      </n:numbering>`, 'utf16le'),
    });
    expect((await parseDocxBuffer(buffer)).blocks).toEqual([
      { kind: 'heading', level: 2, text: '1. q:val!' },
    ]);
  });

  it('counts only the selected block-level alternate content before numbering later clauses', async () => {
    const item = (text: string) =>
      `<w:p><w:pPr><w:numPr><w:numId w:val="1"/></w:numPr></w:pPr><w:r><w:t>${text}</w:t></w:r></w:p>`;
    const buffer = await buildZip({
      'word/document.xml': `<w:document xmlns:w="${wordNamespace}" xmlns:ext="urn:unsupported"
        xmlns:mc="http://schemas.openxmlformats.org/markup-compatibility/2006"><w:body>
        <mc:AlternateContent>
          <mc:Choice Requires="ext">${item('Choice')}</mc:Choice>
          <mc:Fallback>${item('Fallback')}</mc:Fallback>
        </mc:AlternateContent>
        ${item('Next')}
        <mc:AlternateContent>
          <mc:Choice Requires="w ext">${item('Unsupported')}</mc:Choice>
          <mc:Choice xmlns:q="${wordNamespace}" Requires="q">
            <w:tbl><w:tr><w:tc>${item('Cell')}</w:tc></w:tr></w:tbl>
          </mc:Choice>
          <mc:Choice Requires="w">${item('Later choice')}</mc:Choice>
          <mc:Fallback>${item('Duplicate')}</mc:Fallback>
        </mc:AlternateContent>
        <mc:AlternateContent>
          <mc:Choice Requires="ext">${item('No fallback')}</mc:Choice>
        </mc:AlternateContent>
        ${item('Last')}
      </w:body></w:document>`,
      'word/numbering.xml': orderedNumbering,
    });
    expect(await parseDocxBuffer(buffer)).toEqual({
      blocks: [
        { kind: 'listItem', ordered: true, level: 0, marker: '1.', text: 'Fallback' },
        { kind: 'listItem', ordered: true, level: 0, marker: '2.', text: 'Next' },
        { kind: 'table', rows: [['3. Cell']] },
        { kind: 'listItem', ordered: true, level: 0, marker: '4.', text: 'Last' },
      ],
      truncated: false,
    });
  });

  it('resolves textual alternate content inside paragraphs without reviving excluded content', async () => {
    const buffer = await buildZip({
      'word/document.xml': `<w:document xmlns:w="${wordNamespace}" xmlns:ext="urn:unsupported"
        xmlns:mc="http://schemas.openxmlformats.org/markup-compatibility/2006"><w:body>
        <w:p><w:r><w:t>Before </w:t></w:r>
          <mc:AlternateContent>
            <mc:Choice Requires="ext"><w:r><w:t>Unsupported</w:t></w:r></mc:Choice>
            <mc:Fallback>
              <w:r><w:t>Fallback</w:t></w:r>
              <w:r><w:drawing><w:txbxContent><w:p><w:r><w:t>Textbox</w:t></w:r></w:p></w:txbxContent></w:drawing></w:r>
              <w:r><w:object><w:r><w:t>Object</w:t></w:r></w:object></w:r>
              <w:r><w:instrText>PAGE</w:instrText></w:r>
              <w:del><w:r><w:t>Deleted</w:t></w:r></w:del>
              <w:r><w:t xml:space="preserve"> Tail</w:t></w:r>
            </mc:Fallback>
          </mc:AlternateContent>
          <w:r><w:t xml:space="preserve"> After</w:t></w:r>
        </w:p>
        <w:p><w:r><w:t>Left </w:t></w:r>
          <mc:AlternateContent>
            <mc:Choice Requires="w"><w:r><w:t>Choice</w:t></w:r></mc:Choice>
            <mc:Fallback><w:r><w:t>Duplicate</w:t></w:r></mc:Fallback>
          </mc:AlternateContent>
          <mc:AlternateContent>
            <mc:Choice Requires="ext"><w:r><w:t>Lost</w:t></w:r></mc:Choice>
            <mc:Fallback><w:r><w:t xml:space="preserve"> Right</w:t></w:r></mc:Fallback>
          </mc:AlternateContent>
          <w:r><w:t xml:space="preserve"> End</w:t></w:r>
        </w:p>
        <w:p><mc:AlternateContent>
          <mc:Choice Requires="w"><w:r><w:t>Only </w:t></w:r></mc:Choice>
          <mc:Fallback><w:r><w:t>Hidden fallback</w:t></w:r></mc:Fallback>
        </mc:AlternateContent><mc:AlternateContent>
          <mc:Choice Requires="ext"><w:r><w:t>Not</w:t></w:r></mc:Choice>
          <mc:Fallback><w:r><w:t>Visible</w:t></w:r></mc:Fallback>
        </mc:AlternateContent></w:p>
      </w:body></w:document>`,
    });
    const data = await parseDocxBuffer(buffer);
    expect(data.blocks).toEqual([
      { kind: 'paragraph', text: 'Before Fallback Tail After' },
      { kind: 'paragraph', text: 'Left Choice Right End' },
      { kind: 'paragraph', text: 'Only Visible' },
    ]);
    expect(data.truncated).toBe(false);
  });

  it('resolves alternate content in numbering metadata before building definitions', async () => {
    const numberingXml = `<w:numbering xmlns:w="${wordNamespace}" xmlns:ext="urn:unsupported"
      xmlns:mc="http://schemas.openxmlformats.org/markup-compatibility/2006">
      <w:abstractNum w:abstractNumId="0">
        <w:lvl w:ilvl="0">
          <mc:AlternateContent>
            <mc:Choice Requires="ext"><w:start w:val="7"/></mc:Choice>
            <mc:Fallback><w:start w:val="1"/></mc:Fallback>
          </mc:AlternateContent>
          <w:lvlText w:val="%1."/>
        </w:lvl>
      </w:abstractNum>
      <w:abstractNum w:abstractNumId="1">
        <w:lvl w:ilvl="0">
          <mc:AlternateContent>
            <mc:Choice Requires="w"><w:start w:val="3"/></mc:Choice>
            <mc:Fallback><w:start w:val="9"/></mc:Fallback>
          </mc:AlternateContent>
          <w:lvlText w:val="%1."/>
        </w:lvl>
      </w:abstractNum>
      <w:abstractNum w:abstractNumId="2">
        <w:lvl w:ilvl="0">
          <mc:AlternateContent>
            <mc:Choice Requires="ext"><w:start w:val="7"/></mc:Choice>
            <mc:Fallback>
              <mc:AlternateContent>
                <mc:Choice Requires="w"><w:start w:val="4"/></mc:Choice>
                <mc:Fallback><w:start w:val="9"/></mc:Fallback>
              </mc:AlternateContent>
            </mc:Fallback>
          </mc:AlternateContent>
          <w:lvlText w:val="%1."/>
        </w:lvl>
      </w:abstractNum>
      <w:abstractNum w:abstractNumId="3">
        <mc:AlternateContent>
          <mc:Choice Requires="ext">
            <w:lvl w:ilvl="0"><w:start w:val="7"/><w:lvlText w:val="%1."/></w:lvl>
          </mc:Choice>
        </mc:AlternateContent>
      </w:abstractNum>
      <w:num w:numId="1"><w:abstractNumId w:val="0"/></w:num>
      <w:num w:numId="2"><w:abstractNumId w:val="1"/></w:num>
      <w:num w:numId="3"><w:abstractNumId w:val="2"/></w:num>
      <w:num w:numId="4"><w:abstractNumId w:val="3"/></w:num>
    </w:numbering>`;
    const item = (numId: string, text: string) =>
      `<w:p><w:pPr><w:numPr><w:numId w:val="${numId}"/></w:numPr></w:pPr><w:r><w:t>${text}</w:t></w:r></w:p>`;
    const buffer = await buildZip({
      'word/numbering.xml': numberingXml,
      'word/document.xml': `<w:document><w:body>
        ${item('1', 'One')}${item('1', 'Two')}${item('2', 'Three')}${item('3', 'Four')}${item('4', 'No branch')}
      </w:body></w:document>`,
    });
    const data = await parseDocxBuffer(buffer);
    expect(data.blocks).toEqual([
      { kind: 'listItem', ordered: true, level: 0, text: 'One', marker: '1.' },
      { kind: 'listItem', ordered: true, level: 0, text: 'Two', marker: '2.' },
      { kind: 'listItem', ordered: true, level: 0, text: 'Three', marker: '3.' },
      { kind: 'listItem', ordered: true, level: 0, text: 'Four', marker: '4.' },
      { kind: 'listItem', ordered: true, level: 0, text: 'No branch' },
    ]);
    expect(data.numberingIncomplete).toBe(true);
  });

  it('resolves alternate content in style and default style metadata', async () => {
    const numberingXml = `<w:numbering xmlns:w="${wordNamespace}">
      <w:abstractNum w:abstractNumId="0"><w:lvl w:ilvl="0"><w:start w:val="1"/><w:lvlText w:val="%1."/></w:lvl></w:abstractNum>
      <w:abstractNum w:abstractNumId="1"><w:lvl w:ilvl="0"><w:start w:val="7"/><w:lvlText w:val="%1."/></w:lvl></w:abstractNum>
      <w:abstractNum w:abstractNumId="2"><w:lvl w:ilvl="0"><w:start w:val="3"/><w:lvlText w:val="%1."/></w:lvl></w:abstractNum>
      <w:num w:numId="1"><w:abstractNumId w:val="0"/></w:num>
      <w:num w:numId="2"><w:abstractNumId w:val="1"/></w:num>
      <w:num w:numId="3"><w:abstractNumId w:val="2"/></w:num>
    </w:numbering>`;
    const stylesXml = `<w:styles xmlns:w="${wordNamespace}" xmlns:ext="urn:unsupported"
      xmlns:mc="http://schemas.openxmlformats.org/markup-compatibility/2006">
      <w:style w:type="paragraph" w:styleId="ExplicitFallback"><w:pPr><mc:AlternateContent>
        <mc:Choice Requires="ext"><w:numPr><w:numId w:val="2"/></w:numPr></mc:Choice>
        <mc:Fallback><w:numPr><w:numId w:val="1"/></w:numPr></mc:Fallback>
      </mc:AlternateContent></w:pPr></w:style>
      <w:style w:type="paragraph" w:styleId="ExplicitSupported"><w:pPr><mc:AlternateContent>
        <mc:Choice Requires="w"><w:numPr><w:numId w:val="2"/></w:numPr></mc:Choice>
        <mc:Fallback><w:numPr><w:numId w:val="1"/></w:numPr></mc:Fallback>
      </mc:AlternateContent></w:pPr></w:style>
      <w:style w:type="paragraph" w:default="1" w:styleId="DefaultFallback"><w:pPr><mc:AlternateContent>
        <mc:Choice Requires="ext"><w:numPr><w:numId w:val="1"/></w:numPr></mc:Choice>
        <mc:Fallback><w:numPr><w:numId w:val="3"/></w:numPr></mc:Fallback>
      </mc:AlternateContent></w:pPr></w:style>
      <w:style w:type="paragraph" w:styleId="ExplicitNested"><w:pPr><mc:AlternateContent>
        <mc:Choice Requires="ext"><w:numPr><w:numId w:val="2"/></w:numPr></mc:Choice>
        <mc:Fallback><mc:AlternateContent>
          <mc:Choice Requires="w"><w:numPr><w:numId w:val="1"/></w:numPr></mc:Choice>
          <mc:Fallback><w:numPr><w:numId w:val="3"/></w:numPr></mc:Fallback>
        </mc:AlternateContent></mc:Fallback>
      </mc:AlternateContent></w:pPr></w:style>
      <w:style w:type="paragraph" w:styleId="ExplicitNoBranch"><w:pPr><mc:AlternateContent>
        <mc:Choice Requires="ext"><w:numPr><w:numId w:val="2"/></w:numPr></mc:Choice>
      </mc:AlternateContent></w:pPr></w:style>
    </w:styles>`;
    const paragraph = (text: string, styleId?: string) =>
      `<w:p>${styleId ? `<w:pPr><w:pStyle w:val="${styleId}"/></w:pPr>` : ''}<w:r><w:t>${text}</w:t></w:r></w:p>`;
    const buffer = await buildZip({
      'word/numbering.xml': numberingXml,
      'word/styles.xml': stylesXml,
      'word/document.xml': `<w:document><w:body>
        ${paragraph('Explicit fallback', 'ExplicitFallback')}
        ${paragraph('Explicit supported', 'ExplicitSupported')}
        ${paragraph('Default fallback')}
        ${paragraph('Explicit nested', 'ExplicitNested')}
        ${paragraph('No branch', 'ExplicitNoBranch')}
      </w:body></w:document>`,
    });
    const data = await parseDocxBuffer(buffer);
    expect(data.blocks).toEqual([
      { kind: 'listItem', ordered: true, level: 0, text: 'Explicit fallback', marker: '1.' },
      { kind: 'listItem', ordered: true, level: 0, text: 'Explicit supported', marker: '7.' },
      { kind: 'listItem', ordered: true, level: 0, text: 'Default fallback', marker: '3.' },
      { kind: 'listItem', ordered: true, level: 0, text: 'Explicit nested', marker: '2.' },
      { kind: 'paragraph', text: 'No branch' },
    ]);
    expect(data.numberingIncomplete).toBeFalsy();
  });

  it('ignores commented paragraphs and runs before counting and extracting text', async () => {
    const props = '<w:pPr><w:numPr><w:numId w:val="1"/></w:numPr></w:pPr>';
    const buffer = await buildZip({
      'word/document.xml': `<w:document><w:body>
        <!--<w:p>${props}<w:r><w:t>Draft</w:t></w:r></w:p>-->
        <w:p>${props}<!--<w:r><w:t>Old</w:t></w:r>--><w:r><w:t>Live</w:t></w:r></w:p>
      </w:body></w:document>`,
      'word/numbering.xml': orderedNumbering,
    });
    expect((await parseDocxBuffer(buffer)).blocks).toEqual([
      { kind: 'listItem', ordered: true, level: 0, marker: '1.', text: 'Live' },
    ]);
  });

  it.each([['EACCES', 'EACCES'], ['private-detail', 'UNKNOWN']])(
    'logs only a controlled diagnostic for fork failure %s',
    async (code, expected) => {
      warn.mockClear();
      const fork = () => {
        throw Object.assign(new Error(ABS), { code });
      };
      expect(await codeOf(parseDocxBufferInWorker(new Uint8Array(), { fork }))).toBe('INTERNAL');
      expect(warn.mock.calls).toEqual([['docx preview failed', { stage: 'fork', code: expected }]]);
    },
  );

  it.each([
    ['FatalError', 'FatalError'],
    ['private-category', 'UNKNOWN'],
  ])(
    'logs only one controlled diagnostic when the child errors with %s',
    async (type, expected) => {
      warn.mockClear();
      const buffer = await buildSampleDocx();
      const child = new FakeChild(false);
      const pending = parseDocxBufferInWorker(new Uint8Array(buffer), {
        fork: () => asChild(child),
      });
      await vi.waitFor(() => expect(child.posted).toHaveLength(1));
      child.emit('error', type, `${ABS} secret-location`, `${ABS} private report content`);
      await expect(pending).rejects.toMatchObject({
        code: 'INTERNAL',
        message: '[INTERNAL] document preview process failed',
      });
      expect(child.killCalls).toBe(1);
      expect(warn.mock.calls).toEqual([
        ['docx preview failed', { stage: 'error', code: expected }],
      ]);
      const logged = JSON.stringify(warn.mock.calls);
      expect(logged).not.toContain('report.docx');
      expect(logged).not.toContain('secret-location');
      expect(logged).not.toContain('private report content');
      expect(logged).not.toContain('private-category');
      child.emit('error', type, 'late secret-location', 'late private report content');
      expect(warn).toHaveBeenCalledTimes(1);
    },
  );

  it.each([
    ['ERR_IPC_CHANNEL_CLOSED', 'ERR_IPC_CHANNEL_CLOSED'],
    ['EPIPE', 'EPIPE'],
    ['private-detail', 'UNKNOWN'],
  ])(
    'logs only a controlled send diagnostic when postMessage fails with %s',
    async (code, expected) => {
      warn.mockClear();
      const child = new FakeChild(false);
      child.postMessage = () => {
        throw Object.assign(new Error(`${ABS} private document text`), { code });
      };
      const pending = parseDocxBufferInWorker(new Uint8Array(), { fork: () => asChild(child) });
      await expect(pending).rejects.toMatchObject({
        code: 'INTERNAL',
        message: '[INTERNAL] document preview process failed',
      });
      expect(child.killCalls).toBe(1);
      expect(warn.mock.calls).toEqual([['docx preview failed', { stage: 'send', code: expected }]]);
      const logged = JSON.stringify(warn.mock.calls);
      expect(logged).not.toContain('report.docx');
      expect(logged).not.toContain('private document text');
    },
  );

  it('throttles process failure diagnostics by stage and sanitized code at the 60s boundary', async () => {
    warn.mockClear();
    _testHooks.resetProcessWarningThrottle();
    const now = vi.spyOn(Date, 'now').mockReturnValue(1_000_000);
    const errorOf = (promise: Promise<unknown>) =>
      promise.then(
        () => {
          throw new Error('expected rejection');
        },
        (error: unknown) => error,
      );
    const failFork = (code: unknown, detail: string) =>
      errorOf(
        parseDocxBufferInWorker(new Uint8Array(), {
          fork: () => {
            throw Object.assign(new Error(`${ABS} ${detail}`), { code });
          },
        }),
      );
    try {
      const errors: unknown[] = [];
      for (let i = 0; i < 8; i += 1) {
        errors.push(await failFork('ENOENT', `secret content ${i}`));
      }
      for (const error of errors) {
        expect(isIpcError(error)).toBe(true);
        expect(error).toMatchObject({
          code: 'INTERNAL',
          message: '[INTERNAL] failed to start document preview process',
        });
      }
      expect(new Set(errors).size).toBe(8);
      expect(warn.mock.calls).toEqual([['docx preview failed', { stage: 'fork', code: 'ENOENT' }]]);
      const logged = JSON.stringify(warn.mock.calls);
      expect(logged).not.toContain(ABS);
      expect(logged).not.toContain('secret content');
      expect(logged).not.toContain('Error');

      now.mockReturnValue(1_059_999);
      await failFork('ENOENT', 'within interval');
      expect(warn).toHaveBeenCalledTimes(1);

      now.mockReturnValue(1_060_000);
      await failFork('ENOENT', 'at boundary');
      expect(warn).toHaveBeenCalledTimes(2);

      now.mockReturnValue(1_060_001);
      await failFork('EACCES', 'different allowlisted code');
      expect(warn).toHaveBeenCalledTimes(3);
      await failFork('private-detail-one', 'private code');
      expect(warn).toHaveBeenCalledTimes(4);
      expect(warn.mock.calls[3]).toEqual([
        'docx preview failed',
        { stage: 'fork', code: 'UNKNOWN' },
      ]);
      for (let i = 0; i < 20; i += 1) {
        await failFork(`private-detail-${i}`, `private range ${i}`);
      }
      expect(warn).toHaveBeenCalledTimes(4);
      expect(_testHooks.processWarningThrottleSize()).toBe(3);

      _testHooks.resetProcessWarningThrottle();
      expect(_testHooks.processWarningThrottleSize()).toBe(0);
    } finally {
      now.mockRestore();
      _testHooks.resetProcessWarningThrottle();
    }
  });

  it('keeps independent errors and cleanup while throttling child error and send diagnostics', async () => {
    warn.mockClear();
    _testHooks.resetProcessWarningThrottle();
    const now = vi.spyOn(Date, 'now').mockReturnValue(2_000_000);
    const errorOf = (promise: Promise<unknown>) =>
      promise.then(
        () => {
          throw new Error('expected rejection');
        },
        (error: unknown) => error,
      );
    try {
      const buffer = await buildSampleDocx();
      const failErrorEvent = async (type: string, detail: string) => {
        const child = new FakeChild(false);
        const outcome = errorOf(
          parseDocxBufferInWorker(new Uint8Array(buffer), { fork: () => asChild(child) }),
        );
        await vi.waitFor(() => expect(child.posted).toHaveLength(1));
        child.emit('error', type, `${ABS} ${detail}`, `${detail} report content`);
        const error = await outcome;
        expect(isIpcError(error)).toBe(true);
        expect(error).toMatchObject({
          code: 'INTERNAL',
          message: '[INTERNAL] document preview process failed',
        });
        expect(child.killCalls).toBe(1);
        return error;
      };
      const firstError = await failErrorEvent('FatalError', 'first child');
      const secondError = await failErrorEvent('FatalError', 'second child');
      expect(firstError).not.toBe(secondError);
      expect(warn.mock.calls).toEqual([
        ['docx preview failed', { stage: 'error', code: 'FatalError' }],
      ]);
      const thirdError = await failErrorEvent('private-category', 'third child');
      expect(thirdError).not.toBe(secondError);
      expect(warn).toHaveBeenCalledTimes(2);
      expect(warn.mock.calls[1]).toEqual([
        'docx preview failed',
        { stage: 'error', code: 'UNKNOWN' },
      ]);
      const errorLogs = JSON.stringify(warn.mock.calls);
      expect(errorLogs).not.toContain(ABS);
      expect(errorLogs).not.toContain('first child');
      expect(errorLogs).not.toContain('report content');
      expect(errorLogs).not.toContain('private-category');

      const failSend = async (code: string, detail: string) => {
        const child = new FakeChild(false);
        child.postMessage = () => {
          throw Object.assign(new Error(`${ABS} ${detail} document text`), { code });
        };
        const error = await errorOf(
          parseDocxBufferInWorker(new Uint8Array(), { fork: () => asChild(child) }),
        );
        expect(isIpcError(error)).toBe(true);
        expect(error).toMatchObject({
          code: 'INTERNAL',
          message: '[INTERNAL] document preview process failed',
        });
        expect(child.killCalls).toBe(1);
        return error;
      };
      const firstSend = await failSend('EPIPE', 'first send');
      const secondSend = await failSend('EPIPE', 'second send');
      expect(firstSend).not.toBe(secondSend);
      expect(warn).toHaveBeenCalledTimes(3);
      expect(warn.mock.calls[2]).toEqual([
        'docx preview failed',
        { stage: 'send', code: 'EPIPE' },
      ]);
      await failSend('ERR_IPC_CHANNEL_CLOSED', 'other send');
      expect(warn).toHaveBeenCalledTimes(4);
      expect(warn.mock.calls[3]).toEqual([
        'docx preview failed',
        { stage: 'send', code: 'ERR_IPC_CHANNEL_CLOSED' },
      ]);
      await failSend('private-send', 'third send');
      expect(warn).toHaveBeenCalledTimes(5);
      expect(warn.mock.calls[4]).toEqual([
        'docx preview failed',
        { stage: 'send', code: 'UNKNOWN' },
      ]);
      const sendLogs = JSON.stringify(warn.mock.calls.slice(2));
      expect(sendLogs).not.toContain(ABS);
      expect(sendLogs).not.toContain('document text');
      expect(sendLogs).not.toContain('private-send');
      expect(_testHooks.processWarningThrottleSize()).toBe(5);

      _testHooks.resetProcessWarningThrottle();
      expect(_testHooks.processWarningThrottleSize()).toBe(0);
    } finally {
      now.mockRestore();
      _testHooks.resetProcessWarningThrottle();
    }
  });

  it('passes only an allowlisted inflate diagnostic for corrupt compressed XML', async () => {
    warn.mockClear();
    _testHooks.resetInflateDiagnosticThrottle();
    const archive = buildDocxWithRawDeflatedDocument(Buffer.from([0xff, 0xff, 0xff, 0xff]), 64);
    const response = await respondToDocxPreviewRequest({
      id: 17,
      archive: new Uint8Array(archive),
    });
    expect(response).toEqual({
      id: 17,
      error: {
        code: 'INVALID_PARAMS',
        message: '[INVALID_PARAMS] Invalid or unsupported document archive',
        diagnostic: { stage: 'inflate', code: 'Z_DATA_ERROR' },
      },
    });
    expect(Object.keys(response?.error ?? {}).sort()).toEqual(['code', 'diagnostic', 'message']);
    const serialized = JSON.stringify(response);
    expect(serialized).not.toContain(ABS);
    expect(serialized).not.toContain('report.docx');
    expect(serialized).not.toContain('Error');
    expect(serialized).not.toContain('stack');

    expect(await codeOf(parseDocxBufferInWorker(archive, { fork: inProcessFork }))).toBe(
      'INVALID_PARAMS',
    );
    expect(warn.mock.calls).toEqual([
      ['docx preview failed', { stage: 'inflate', code: 'Z_DATA_ERROR' }],
    ]);
  });

  it('validates and throttles inflate diagnostics at the process boundary', async () => {
    warn.mockClear();
    _testHooks.resetInflateDiagnosticThrottle();
    const now = vi.spyOn(Date, 'now').mockReturnValue(1_000_000);
    try {
      const buffer = await buildSampleDocx();
      const sendFailure = async (diagnostic: unknown) => {
        const child = new FakeChild(false);
        const pending = parseDocxBufferInWorker(new Uint8Array(buffer), {
          fork: () => asChild(child),
        });
        const outcome = codeOf(pending);
        await vi.waitFor(() => expect(child.posted).toHaveLength(1));
        const posted = child.posted[0] as { id: number };
        const message = {
          id: posted.id,
          error: {
            code: 'INVALID_PARAMS',
            message: '[INVALID_PARAMS] Invalid or unsupported document archive',
            diagnostic,
          },
        };
        child.emit('message', message);
        child.emit('message', message);
        expect(await outcome).toBe('INVALID_PARAMS');
      };

      await sendFailure({ stage: 'inflate', code: 'private-detail', path: ABS, stack: 'secret' });
      expect(warn.mock.calls).toEqual([
        ['docx preview failed', { stage: 'inflate', code: 'UNKNOWN' }],
      ]);
      const logged = JSON.stringify(warn.mock.calls);
      expect(logged).not.toContain('private-detail');
      expect(logged).not.toContain('report.docx');
      expect(logged).not.toContain('secret');

      await sendFailure({ stage: 'inflate', code: 'another-private-code' });
      expect(warn).toHaveBeenCalledTimes(1);

      now.mockReturnValue(1_059_999);
      await sendFailure({ stage: 'inflate', code: 'Z_DATA_ERROR' });
      expect(warn.mock.calls).toEqual([
        ['docx preview failed', { stage: 'inflate', code: 'UNKNOWN' }],
        ['docx preview failed', { stage: 'inflate', code: 'Z_DATA_ERROR' }],
      ]);

      now.mockReturnValue(1_060_000);
      await sendFailure({ stage: 'inflate', code: 'private-detail' });
      expect(warn.mock.calls).toEqual([
        ['docx preview failed', { stage: 'inflate', code: 'UNKNOWN' }],
        ['docx preview failed', { stage: 'inflate', code: 'Z_DATA_ERROR' }],
        ['docx preview failed', { stage: 'inflate', code: 'UNKNOWN' }],
      ]);
    } finally {
      now.mockRestore();
      _testHooks.resetInflateDiagnosticThrottle();
    }
  });

  it('previews CDATA as literal character data mixed with text without decoding it twice', async () => {
    const buffer = await buildZip({
      'word/document.xml': `<w:document><w:body>
        <w:p><w:r><w:t>A &amp; <![CDATA[<w:p>&amp;B]]> C <![CDATA[&lt;D&gt;]]></w:t></w:r></w:p>
      </w:body></w:document>`,
    });
    const data = await parseDocxBufferInWorker(buffer, { fork: inProcessFork });
    expect(data.blocks).toEqual([
      { kind: 'paragraph', text: 'A & <w:p>&amp;B C &lt;D&gt;' },
    ]);
  });

  it('preserves ordered clause numbering across paragraphs and nested levels from markdownToDocxBuffer', async () => {
    const buffer = Buffer.from(
      await markdownToDocxBuffer(
        '1. 甲方付款\n\n说明段落\n\n2. 乙方交付\n   1. 子项一\n   2. 子项二\n3. 违约责任',
      ),
    );
    const data = await parseDocxBufferInWorker(buffer, { fork: inProcessFork });
    expect(data).toEqual({
      blocks: [
        { kind: 'listItem', ordered: true, level: 0, text: '甲方付款', marker: '1.' },
        { kind: 'paragraph', text: '说明段落' },
        { kind: 'listItem', ordered: true, level: 0, text: '乙方交付', marker: '2.' },
        { kind: 'listItem', ordered: true, level: 1, text: '子项一', marker: '1.' },
        { kind: 'listItem', ordered: true, level: 1, text: '子项二', marker: '2.' },
        { kind: 'listItem', ordered: true, level: 0, text: '违约责任', marker: '3.' },
      ],
      truncated: false,
    });
  });

  it('tracks multilevel contract clause numbering across paragraphs, tables, restarts, and formats', async () => {
    const numberingXml = `<w:numbering xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
      <w:abstractNum w:abstractNumId="10">
        <w:lvl w:ilvl="0"><w:start w:val="1"/><w:numFmt w:val="decimal"/><w:lvlText w:val="%1."/></w:lvl>
        <w:lvl w:ilvl="1"><w:start w:val="1"/><w:numFmt w:val="decimal"/><w:lvlText w:val="%1.%2."/></w:lvl>
        <w:lvl w:ilvl="2"><w:start w:val="1"/><w:numFmt w:val="lowerLetter"/><w:lvlText w:val="%3)"/></w:lvl>
      </w:abstractNum>
      <w:abstractNum w:abstractNumId="11">
        <w:lvl w:ilvl="0"><w:start w:val="1"/><w:numFmt w:val="chineseCounting"/><w:lvlText w:val="第%1条"/></w:lvl>
      </w:abstractNum>
      <w:abstractNum w:abstractNumId="12">
        <w:lvl w:ilvl="0"><w:start w:val="1"/><w:numFmt w:val="upperRoman"/><w:lvlText w:val="%1."/></w:lvl>
        <w:lvl w:ilvl="1"><w:start w:val="1"/><w:numFmt w:val="decimalZero"/><w:lvlText w:val="%2."/><w:lvlRestart w:val="0"/></w:lvl>
      </w:abstractNum>
      <w:abstractNum w:abstractNumId="13">
        <w:lvl w:ilvl="0"><w:start w:val="1"/><w:numFmt w:val="upperRoman"/><w:lvlText w:val="%1."/></w:lvl>
        <w:lvl w:ilvl="1"><w:start w:val="1"/><w:numFmt w:val="lowerLetter"/><w:lvlText w:val="%1.%2"/><w:isLgl/></w:lvl>
      </w:abstractNum>
      <w:num w:numId="10"><w:abstractNumId w:val="10"/></w:num>
      <w:num w:numId="11"><w:abstractNumId w:val="10"/><w:lvlOverride w:ilvl="0"><w:startOverride w:val="1"/></w:lvlOverride></w:num>
      <w:num w:numId="12"><w:abstractNumId w:val="11"/></w:num>
      <w:num w:numId="13"><w:abstractNumId w:val="12"/></w:num>
      <w:num w:numId="14"><w:abstractNumId w:val="13"/></w:num>
    </w:numbering>`;
    const li = (numId: string, ilvl: string, text: string) =>
      `<w:p><w:pPr><w:numPr><w:ilvl w:val="${ilvl}"/><w:numId w:val="${numId}"/></w:numPr></w:pPr><w:r><w:t>${text}</w:t></w:r></w:p>`;
    const documentXml = `<w:document><w:body>
      ${li('10', '0', '总则')}
      ${li('10', '1', '定义')}
      ${li('10', '2', '术语')}
      <w:p><w:r><w:t>插入说明段落</w:t></w:r></w:p>
      <w:tbl><w:tr><w:tc><w:p><w:r><w:t>表头</w:t></w:r></w:p></w:tc></w:tr></w:tbl>
      ${li('10', '1', '适用范围')}
      ${li('10', '0', '付款')}
      ${li('10', '1', '金额')}
      ${li('11', '0', '附件一重启')}
      ${li('12', '0', '保密义务')}
      ${li('12', '0', '违约救济')}
      ${li('13', '0', '甲段')}
      ${li('13', '1', '不重启一')}
      ${li('13', '0', '乙段')}
      ${li('13', '1', '不重启二')}
      ${li('14', '0', '罗马章')}
      ${li('14', '1', '法定编号子项')}
    </w:body></w:document>`;
    const buffer = await buildZip({
      'word/document.xml': documentXml,
      'word/numbering.xml': numberingXml,
    });
    const data = await parseDocxBufferInWorker(buffer, { fork: inProcessFork });
    expect(data.numberingIncomplete).toBeUndefined();
    expect(data.blocks.filter((block) => block.kind === 'listItem')).toEqual([
      { kind: 'listItem', ordered: true, level: 0, text: '总则', marker: '1.' },
      { kind: 'listItem', ordered: true, level: 1, text: '定义', marker: '1.1.' },
      { kind: 'listItem', ordered: true, level: 2, text: '术语', marker: 'a)' },
      { kind: 'listItem', ordered: true, level: 1, text: '适用范围', marker: '1.2.' },
      { kind: 'listItem', ordered: true, level: 0, text: '付款', marker: '2.' },
      { kind: 'listItem', ordered: true, level: 1, text: '金额', marker: '2.1.' },
      { kind: 'listItem', ordered: true, level: 0, text: '附件一重启', marker: '1.' },
      { kind: 'listItem', ordered: true, level: 0, text: '保密义务', marker: '第一条' },
      { kind: 'listItem', ordered: true, level: 0, text: '违约救济', marker: '第二条' },
      { kind: 'listItem', ordered: true, level: 0, text: '甲段', marker: 'I.' },
      { kind: 'listItem', ordered: true, level: 1, text: '不重启一', marker: '01.' },
      { kind: 'listItem', ordered: true, level: 0, text: '乙段', marker: 'II.' },
      { kind: 'listItem', ordered: true, level: 1, text: '不重启二', marker: '02.' },
      { kind: 'listItem', ordered: true, level: 0, text: '罗马章', marker: 'I.' },
      { kind: 'listItem', ordered: true, level: 1, text: '法定编号子项', marker: '1.1' },
    ]);
  });

  it('starts and restarts levels at zero when w:start is omitted', async () => {
    const numberingXml = `<w:numbering>
      <w:abstractNum w:abstractNumId="1">
        <w:lvl w:ilvl="0"><w:numFmt w:val="decimal"/><w:lvlText w:val="%1."/></w:lvl>
        <w:lvl w:ilvl="1"><w:numFmt w:val="decimal"/><w:lvlText w:val="%1.%2."/></w:lvl>
      </w:abstractNum>
      <w:num w:numId="1"><w:abstractNumId w:val="1"/></w:num>
    </w:numbering>`;
    const body = [0, 1, 1, 0, 1].map((level) =>
      `<w:p><w:pPr><w:numPr><w:ilvl w:val="${level}"/><w:numId w:val="1"/></w:numPr></w:pPr><w:r><w:t>Item</w:t></w:r></w:p>`,
    ).join('');
    const data = await parseDocxBuffer(await buildZip({
      'word/document.xml': `<w:document><w:body>${body}</w:body></w:document>`,
      'word/numbering.xml': numberingXml,
    }));
    expect(data.numberingIncomplete).toBeUndefined();
    expect(data.blocks.map((block) => block.kind === 'listItem' && block.marker)).toEqual([
      '0.', '0.0.', '0.1.', '1.', '1.0.',
    ]);
  });

  it('normalizes XML Schema integer spellings for numbering starts and overrides', async () => {
    const item = (numId: string, text: string) =>
      `<w:p><w:pPr><w:numPr><w:ilvl w:val="0"/><w:numId w:val="${numId}"/></w:numPr></w:pPr><w:r><w:t>${text}</w:t></w:r></w:p>`;
    const expectedBlocks = (markers: (string | undefined)[]) =>
      markers.map((marker, index) => ({
        kind: 'listItem' as const,
        ordered: true,
        level: 0,
        text: index === 0 ? 'A' : 'B',
        ...(marker === undefined ? {} : { marker }),
      }));
    const parseNumbering = async (numberingXml: string) => {
      const buffer = await buildZip({
        'word/document.xml': `<w:document xmlns:w="${wordNamespace}"><w:body>${item('1', 'A')}${item('1', 'B')}</w:body></w:document>`,
        'word/numbering.xml': numberingXml,
      });
      return parseDocxBuffer(buffer);
    };
    const parseStart = (startXml: string) =>
      parseNumbering(`<w:numbering xmlns:w="${wordNamespace}">
        <w:abstractNum w:abstractNumId="0">
          <w:lvl w:ilvl="0">${startXml}<w:numFmt w:val="decimal"/><w:lvlText w:val="%1."/></w:lvl>
        </w:abstractNum>
        <w:num w:numId="1"><w:abstractNumId w:val="0"/></w:num>
      </w:numbering>`);
    const parseOverride = (overrideXml: string) =>
      parseNumbering(`<w:numbering xmlns:w="${wordNamespace}">
        <w:abstractNum w:abstractNumId="0">
          <w:lvl w:ilvl="0"><w:start w:val="3"/><w:numFmt w:val="decimal"/><w:lvlText w:val="%1."/></w:lvl>
        </w:abstractNum>
        <w:num w:numId="1"><w:abstractNumId w:val="0"/>${overrideXml}</w:num>
      </w:numbering>`);

    for (const raw of [
      '7',
      '+7',
      '007',
      '+007',
      ' 7 ',
      '\t+007\t',
      '\n7\n',
      '\r+7\r',
      ' \t\r\n+0007 \t\r\n',
      '&#32;+&#x37;&#9;',
    ]) {
      const data = await parseStart(`<w:start w:val="${raw}"/>`);
      expect(data.blocks).toEqual(expectedBlocks(['7.', '8.']));
      expect(data.truncated).toBe(false);
      expect(data.numberingIncomplete).toBeUndefined();
    }

    for (const startXml of [
      '<w:start w:val="0"/>',
      '<w:start w:val=" +000 "/>',
      '<w:start w:val="&#32;+&#48;&#9;"/>',
      '',
    ]) {
      const data = await parseStart(startXml);
      expect(data.blocks).toEqual(expectedBlocks(['0.', '1.']));
      expect(data.truncated).toBe(false);
      expect(data.numberingIncomplete).toBeUndefined();
    }

    for (const raw of ['1000000', ' +1000000 ', '\t+0001000000\n']) {
      const data = await parseStart(`<w:start w:val="${raw}"/>`);
      expect(data.blocks).toEqual(expectedBlocks(['1000000.', '1000001.']));
      expect(data.truncated).toBe(false);
      expect(data.numberingIncomplete).toBeUndefined();
    }

    for (const raw of ['-1', ' -7 ', '-0', '1000001', ' +1000001 ', '9007199254740993']) {
      const data = await parseStart(`<w:start w:val="${raw}"/>`);
      expect(data.blocks).toEqual(expectedBlocks([undefined, undefined]));
      expect(data.numberingIncomplete).toBe(true);
    }

    for (const raw of [
      ' \t\r\n ',
      '7 0',
      ' + 7 ',
      '+',
      '-',
      '++7',
      '--7',
      '+-7',
      '7.0',
      '7.',
      '7e0',
      '7E0',
      '7pt',
      '0x7',
      '\u00a07\u00a0',
      '\u3000+7\u3000',
      '\ufeff7',
    ]) {
      const data = await parseStart(`<w:start w:val="${raw}"/>`);
      expect(data.blocks).toEqual(expectedBlocks(['0.', '1.']));
      expect(data.truncated).toBe(false);
      expect(data.numberingIncomplete).toBeUndefined();
    }

    for (const [overrideXml, markers] of [
      [
        '<w:lvlOverride w:ilvl="0"><w:startOverride w:val=" +7 "/></w:lvlOverride>',
        ['7.', '8.'],
      ],
      [
        '<w:lvlOverride w:ilvl="0"><w:startOverride w:val=" \t\r\n+0007\n\t "/></w:lvlOverride>',
        ['7.', '8.'],
      ],
      [
        '<w:lvlOverride w:ilvl="0"><w:startOverride w:val="&#32;+&#x37;&#9;"/></w:lvlOverride>',
        ['7.', '8.'],
      ],
      [
        '<w:lvlOverride w:ilvl="0"><w:lvl w:ilvl="0"><w:start w:val="\t+0004\r\n"/><w:numFmt w:val="decimal"/><w:lvlText w:val="%1."/></w:lvl></w:lvlOverride>',
        ['4.', '5.'],
      ],
      [
        '<w:lvlOverride w:ilvl="0"><w:startOverride w:val=" +7 "/><w:lvl w:ilvl="0"><w:start w:val="2"/><w:numFmt w:val="decimal"/><w:lvlText w:val="%1."/></w:lvl></w:lvlOverride>',
        ['7.', '8.'],
      ],
      [
        '<w:lvlOverride w:ilvl="0"><w:startOverride w:val=" +1000000 "/></w:lvlOverride>',
        ['1000000.', '1000001.'],
      ],
    ] as const) {
      const data = await parseOverride(overrideXml);
      expect(data.blocks).toEqual(expectedBlocks([...markers]));
      expect(data.truncated).toBe(false);
      expect(data.numberingIncomplete).toBeUndefined();
    }

    for (const overrideXml of [
      '<w:lvlOverride w:ilvl="0"><w:startOverride w:val=" \t\r\n "/></w:lvlOverride>',
      '<w:lvlOverride w:ilvl="0"><w:startOverride w:val="+ 7"/></w:lvlOverride>',
      '<w:lvlOverride w:ilvl="0"><w:startOverride w:val="++7"/></w:lvlOverride>',
      '<w:lvlOverride w:ilvl="0"><w:startOverride w:val="7.0"/></w:lvlOverride>',
      '<w:lvlOverride w:ilvl="0"><w:startOverride w:val="7e0"/></w:lvlOverride>',
      '<w:lvlOverride w:ilvl="0"><w:startOverride w:val="7pt"/></w:lvlOverride>',
      '<w:lvlOverride w:ilvl="0"><w:startOverride w:val="\u00a07"/></w:lvlOverride>',
    ]) {
      const data = await parseOverride(overrideXml);
      expect(data.blocks).toEqual(expectedBlocks(['3.', '4.']));
      expect(data.truncated).toBe(false);
      expect(data.numberingIncomplete).toBeUndefined();
    }

    for (const overrideXml of [
      '<w:lvlOverride w:ilvl="0"><w:startOverride w:val=" -7 "/></w:lvlOverride>',
      '<w:lvlOverride w:ilvl="0"><w:startOverride w:val=" +1000001 "/></w:lvlOverride>',
      '<w:lvlOverride w:ilvl="0"><w:lvl w:ilvl="0"><w:start w:val="\t-7\n"/><w:numFmt w:val="decimal"/><w:lvlText w:val="%1."/></w:lvl></w:lvlOverride>',
    ]) {
      const data = await parseOverride(overrideXml);
      expect(data.blocks).toEqual(expectedBlocks([undefined, undefined]));
      expect(data.numberingIncomplete).toBe(true);
    }

    const ilvlData = await parseNumbering(`<w:numbering xmlns:w="${wordNamespace}">
      <w:abstractNum w:abstractNumId="0">
        <w:lvl w:ilvl=" 0 "><w:start w:val="7"/><w:numFmt w:val="decimal"/><w:lvlText w:val="%1."/></w:lvl>
      </w:abstractNum>
      <w:num w:numId="1"><w:abstractNumId w:val="0"/></w:num>
    </w:numbering>`);
    expect(ilvlData.blocks).toEqual(expectedBlocks([undefined, undefined]));
    expect(ilvlData.numberingIncomplete).toBe(true);
  });

  it('rejects contiguous internal XML whitespace in numbering starts while allowing boundary whitespace', async () => {
    const item = (text: string) =>
      `<w:p><w:pPr><w:numPr><w:numId w:val="1"/></w:numPr></w:pPr><w:r><w:t>${text}</w:t></w:r></w:p>`;
    const parseStart = async (raw: string) =>
      parseDocxBuffer(
        await buildZip({
          'word/document.xml': `<w:document xmlns:w="${wordNamespace}"><w:body>${item('A')}${item('B')}</w:body></w:document>`,
          'word/numbering.xml': `<w:numbering xmlns:w="${wordNamespace}">
            <w:abstractNum w:abstractNumId="0"><w:lvl w:ilvl="0"><w:start w:val="${raw}"/><w:numFmt w:val="decimal"/><w:lvlText w:val="%1."/></w:lvl></w:abstractNum>
            <w:num w:numId="1"><w:abstractNumId w:val="0"/></w:num>
          </w:numbering>`,
        }),
      );
    const internal = await parseStart(' \t7 \t\r\n 0 \n');
    expect(internal.blocks).toEqual([
      { kind: 'listItem', ordered: true, level: 0, text: 'A', marker: '0.' },
      { kind: 'listItem', ordered: true, level: 0, text: 'B', marker: '1.' },
    ]);
    expect(internal.truncated).toBe(false);
    expect(internal.numberingIncomplete).toBeUndefined();
    const boundary = await parseStart(' \t\r\n +007 \t\r\n ');
    expect(boundary.blocks).toEqual([
      { kind: 'listItem', ordered: true, level: 0, text: 'A', marker: '7.' },
      { kind: 'listItem', ordered: true, level: 0, text: 'B', marker: '8.' },
    ]);
    expect(boundary.truncated).toBe(false);
    expect(boundary.numberingIncomplete).toBeUndefined();
  });

  describe('lvlRestart XML Schema integer spelling', () => {
    const item = (level: number, text: string) =>
      `<w:p><w:pPr><w:numPr><w:ilvl w:val="${level}"/><w:numId w:val="1"/></w:numPr></w:pPr><w:r><w:t>${text}</w:t></w:r></w:p>`;
    const parseRestart = async (
      restartVal: string | null,
      options: { onLevel?: 1 | 2; levels?: readonly number[] } = {},
    ) => {
      const { onLevel = 1, levels = [0, 1, 0, 1] } = options;
      const restartXml = restartVal === null ? '' : `<w:lvlRestart w:val="${restartVal}"/>`;
      const body = levels.map((level, index) => item(level, `Item ${index}`)).join('');
      return parseDocxBuffer(await buildZip({
        'word/document.xml': `<w:document xmlns:w="${wordNamespace}"><w:body>${body}</w:body></w:document>`,
        'word/numbering.xml': `<w:numbering xmlns:w="${wordNamespace}">
          <w:abstractNum w:abstractNumId="0">
            <w:lvl w:ilvl="0"><w:start w:val="1"/><w:numFmt w:val="decimal"/><w:lvlText w:val="%1."/></w:lvl>
            <w:lvl w:ilvl="1"><w:start w:val="1"/><w:numFmt w:val="decimal"/><w:lvlText w:val="%2."/>${onLevel === 1 ? restartXml : ''}</w:lvl>
            <w:lvl w:ilvl="2"><w:start w:val="1"/><w:numFmt w:val="decimal"/><w:lvlText w:val="%3."/>${onLevel === 2 ? restartXml : ''}</w:lvl>
          </w:abstractNum>
          <w:num w:numId="1"><w:abstractNumId w:val="0"/></w:num>
        </w:numbering>`,
      }));
    };
    const markers = (data: Awaited<ReturnType<typeof parseDocxBuffer>>) =>
      data.blocks.map((block) => (block.kind === 'listItem' ? block.marker : undefined));

    it.each([
      ['canonical zero', '0'],
      ['explicit plus zero', '+0'],
      ['space-wrapped zero', ' 0 '],
      ['tab-wrapped zero', '\t0\t'],
      ['LF-wrapped zero', '\n0\n'],
      ['CR-wrapped zero', '\r0\r'],
      ['mixed whitespace plus zero', ' \t\r\n+0\n\r\t '],
      ['character references around zero', '&#32;+&#48;&#9;'],
    ])('never restarts a level for %s', async (_label, raw) => {
      const data = await parseRestart(raw);
      expect(markers(data)).toEqual(['1.', '1.', '2.', '2.']);
      expect(data.truncated).toBe(false);
      expect(data.numberingIncomplete).toBeUndefined();
    });

    it.each([
      ['canonical nonzero', '1'],
      ['plus nonzero', '+1'],
      ['leading-zero plus nonzero', '+001'],
      ['space-wrapped nonzero', ' 1 '],
      ['mixed whitespace nonzero', ' \t\r\n+1\n\r\t '],
      ['character references around nonzero', '&#32;+&#49;&#9;'],
    ])('normalizes %s', async (_label, raw) => {
      const data = await parseRestart(raw, { onLevel: 2, levels: [0, 1, 2, 1, 2] });
      expect(markers(data)).toEqual(['1.', '1.', '1.', '2.', '2.']);
      expect(data.truncated).toBe(false);
      expect(data.numberingIncomplete).toBeUndefined();
    });

    it('keeps an explicit nonzero restart threshold', async () => {
      const data = await parseRestart(' +2 ', { onLevel: 2, levels: [0, 1, 2, 1, 2] });
      expect(markers(data)).toEqual(['1.', '1.', '1.', '2.', '1.']);
      expect(data.truncated).toBe(false);
      expect(data.numberingIncomplete).toBeUndefined();
    });

    it.each([
      ['omitted', null],
      ['empty', ''],
      ['whitespace only', ' \t\r\n '],
      ['internal space', '0 0'],
      ['internal space plus', '+ 0'],
      ['double plus', '++0'],
      ['negative', '-1'],
      ['negative zero', '-0'],
      ['decimal', '0.0'],
      ['exponent', '0e0'],
      ['non-XML whitespace', '\u00a00\u00a0'],
      ['fullwidth whitespace', '\u3000+0\u3000'],
      ['BOM prefix', '\ufeff0'],
      ['over upper bound', '1000001'],
      ['over safe integer', '9007199254740993'],
    ])('keeps default fallback semantics for %s', async (_label, raw) => {
      const data = await parseRestart(raw);
      expect(markers(data)).toEqual(['1.', '1.', '2.', '1.']);
      expect(data.truncated).toBe(false);
      expect(data.numberingIncomplete).toBeUndefined();
    });
  });

  it.each(['bullet', 'none'])('restarts decimal children under a new %s parent unless disabled', async (format) => {
    const numberingXml = `<w:numbering>
      <w:abstractNum w:abstractNumId="1">
        <w:lvl w:ilvl="0"><w:numFmt w:val="${format}"/></w:lvl>
        <w:lvl w:ilvl="1"><w:start w:val="1"/><w:numFmt w:val="decimal"/><w:lvlText w:val="%2."/></w:lvl>
        <w:lvl w:ilvl="2"><w:start w:val="1"/><w:numFmt w:val="decimal"/><w:lvlRestart w:val="0"/><w:lvlText w:val="%3)"/></w:lvl>
      </w:abstractNum>
      <w:num w:numId="1"><w:abstractNumId w:val="1"/></w:num>
    </w:numbering>`;
    const body = [0, 1, 1, 2, 0, 1, 2].map((level) =>
      `<w:p><w:pPr><w:numPr><w:ilvl w:val="${level}"/><w:numId w:val="1"/></w:numPr></w:pPr><w:r><w:t>Item</w:t></w:r></w:p>`,
    ).join('');
    const data = await parseDocxBuffer(await buildZip({
      'word/document.xml': `<w:document><w:body>${body}</w:body></w:document>`,
      'word/numbering.xml': numberingXml,
    }));
    const parent = format === 'bullet' ? undefined : '';
    expect(data.numberingIncomplete).toBeUndefined();
    expect(data.blocks.map((block) => block.kind === 'listItem' && block.marker)).toEqual([
      parent, '1.', '2.', '1)', parent, '1.', '2)',
    ]);
  });

  it.each(['bullet', 'none'])('counts %s parents referenced by legal-style children', async (format) => {
    const numberingXml = `<w:numbering>
      <w:abstractNum w:abstractNumId="1">
        <w:lvl w:ilvl="0"><w:start w:val="1"/><w:numFmt w:val="${format}"/></w:lvl>
        <w:lvl w:ilvl="1"><w:start w:val="1"/><w:numFmt w:val="decimal"/><w:isLgl/><w:lvlText w:val="%1.%2."/></w:lvl>
      </w:abstractNum>
      <w:num w:numId="1"><w:abstractNumId w:val="1"/></w:num>
    </w:numbering>`;
    const body = [0, 1, 0, 1].map((level) =>
      `<w:p><w:pPr><w:numPr><w:ilvl w:val="${level}"/><w:numId w:val="1"/></w:numPr></w:pPr><w:r><w:t>Item</w:t></w:r></w:p>`,
    ).join('');
    const data = await parseDocxBuffer(await buildZip({
      'word/document.xml': `<w:document><w:body>${body}</w:body></w:document>`,
      'word/numbering.xml': numberingXml,
    }));
    const parent = format === 'bullet' ? undefined : '';
    expect(data.numberingIncomplete).toBeUndefined();
    expect(data.blocks.map((block) => block.kind === 'listItem' && block.marker)).toEqual([
      parent, '1.1.', parent, '2.1.',
    ]);
  });

  it('advances numbering counters for numbered headings and table cells sharing a numId', async () => {
    const numberingXml = `<w:numbering xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
      <w:abstractNum w:abstractNumId="20">
        <w:lvl w:ilvl="0"><w:start w:val="1"/><w:numFmt w:val="decimal"/><w:lvlText w:val="%1."/></w:lvl>
      </w:abstractNum>
      <w:num w:numId="20"><w:abstractNumId w:val="20"/></w:num>
    </w:numbering>`;
    const documentXml = `<w:document><w:body>
      <w:p><w:pPr><w:pStyle w:val="Heading1"/><w:numPr><w:ilvl w:val="0"/><w:numId w:val="20"/></w:numPr></w:pPr><w:r><w:t>总则标题</w:t></w:r></w:p>
      <w:tbl>
        <w:tr><w:tc><w:p><w:pPr><w:numPr><w:ilvl w:val="0"/><w:numId w:val="20"/></w:numPr></w:pPr><w:r><w:t>表内条款</w:t></w:r></w:p></w:tc></w:tr>
      </w:tbl>
      <w:p><w:pPr><w:numPr><w:ilvl w:val="0"/><w:numId w:val="20"/></w:numPr></w:pPr><w:r><w:t>表后条款</w:t></w:r></w:p>
    </w:body></w:document>`;
    const buffer = await buildZip({
      'word/document.xml': documentXml,
      'word/numbering.xml': numberingXml,
    });
    const data = await parseDocxBufferInWorker(buffer, { fork: inProcessFork });
    expect(data.blocks).toEqual([
      { kind: 'heading', level: 1, text: '1. 总则标题' },
      { kind: 'table', rows: [['2. 表内条款']] },
      { kind: 'listItem', ordered: true, level: 0, text: '表后条款', marker: '3.' },
    ]);
  });

  it('keeps empty and drawing-only numbered paragraphs and automatic table columns', async () => {
    const item = (run = '') =>
      `<w:p><w:pPr><w:numPr><w:numId w:val="1"/></w:numPr></w:pPr>${run}</w:p>`;
    const row = (label: string) =>
      `<w:tr><w:tc>${item()}</w:tc><w:tc><w:p><w:r><w:t>${label}</w:t></w:r></w:p></w:tc></w:tr>`;
    const buffer = await buildZip({
      'word/document.xml': `<w:document><w:body>
        ${item('<w:r><w:t>A</w:t></w:r>')}${item()}${item('<w:r><w:drawing/></w:r>')}
        <w:tbl>${row('x')}${row('y')}</w:tbl>
        ${item('<w:r><w:t>C</w:t></w:r>')}
      </w:body></w:document>`,
      'word/numbering.xml': `<w:numbering>
        <w:abstractNum w:abstractNumId="1"><w:lvl w:ilvl="0"><w:start w:val="1"/><w:numFmt w:val="decimal"/><w:lvlText w:val="%1."/></w:lvl></w:abstractNum>
        <w:num w:numId="1"><w:abstractNumId w:val="1"/></w:num>
      </w:numbering>`,
    });
    const data = await parseDocxBufferInWorker(buffer, { fork: inProcessFork });
    expect(data.blocks).toEqual([
      { kind: 'listItem', ordered: true, level: 0, text: 'A', marker: '1.' },
      { kind: 'listItem', ordered: true, level: 0, text: '', marker: '2.' },
      { kind: 'listItem', ordered: true, level: 0, text: '', marker: '3.' },
      { kind: 'table', rows: [['4.', 'x'], ['5.', 'y']] },
      { kind: 'listItem', ordered: true, level: 0, text: 'C', marker: '6.' },
    ]);
    expect(data.numberingIncomplete).toBeUndefined();
  });

  it('skips deleted and moved-away numbered paragraphs in body and table cells without consuming numbers', async () => {
    const numberingXml = `<w:numbering>
      <w:abstractNum w:abstractNumId="1">
        <w:lvl w:ilvl="0"><w:start w:val="1"/><w:numFmt w:val="decimal"/><w:lvlText w:val="%1."/></w:lvl>
      </w:abstractNum>
      <w:num w:numId="1"><w:abstractNumId w:val="1"/></w:num>
    </w:numbering>`;
    const item = (content: string, extraPPr = '') =>
      `<w:p><w:pPr><w:numPr><w:numId w:val="1"/></w:numPr>${extraPPr}</w:pPr>${content}</w:p>`;
    const parseBody = async (body: string) =>
      parseDocxBuffer(
        new Uint8Array(
          await buildZip({
            'word/document.xml': `<w:document><w:body>${body}</w:body></w:document>`,
            'word/numbering.xml': numberingXml,
          }),
        ),
      );

    const deletedData = await parseBody(
      item('<w:r><w:t>A</w:t></w:r>') +
        item('<w:del w:id="2"><w:r><w:delText>B</w:delText></w:r></w:del>', '<w:rPr><w:del w:id="1"/></w:rPr>') +
        item('<w:r><w:t>C</w:t></w:r>'),
    );
    expect(deletedData).toEqual({
      blocks: [
        { kind: 'listItem', ordered: true, level: 0, text: 'A', marker: '1.' },
        { kind: 'listItem', ordered: true, level: 0, text: 'C', marker: '2.' },
      ],
      truncated: false,
    });

    const movedData = await parseBody(
      item('<w:r><w:t>A</w:t></w:r>') +
        item(
          '<w:moveFrom w:id="2"><w:r><w:t>B</w:t></w:r></w:moveFrom>',
          '<w:rPr><w:moveFrom w:id="1"/></w:rPr>',
        ) +
        item('<w:r><w:t>C</w:t></w:r>') +
        item(
          '<w:moveTo w:id="4"><w:r><w:t>B</w:t></w:r></w:moveTo>',
          '<w:rPr><w:moveTo w:id="3"/></w:rPr>',
        ),
    );
    expect(movedData).toEqual({
      blocks: [
        { kind: 'listItem', ordered: true, level: 0, text: 'A', marker: '1.' },
        { kind: 'listItem', ordered: true, level: 0, text: 'C', marker: '2.' },
        { kind: 'listItem', ordered: true, level: 0, text: 'B', marker: '3.' },
      ],
      truncated: false,
    });

    const tableData = await parseBody(
      '<w:tbl>' +
        '<w:tr><w:tc>' +
        item('<w:r><w:t>A</w:t></w:r>') +
        item('<w:del w:id="2"><w:r><w:delText>B</w:delText></w:r></w:del>', '<w:rPr><w:del w:id="1"/></w:rPr>') +
        item(
          '<w:moveFrom w:id="4"><w:r><w:t>D</w:t></w:r></w:moveFrom>',
          '<w:rPr><w:moveFrom w:id="3"/></w:rPr>',
        ) +
        item('<w:r><w:t>C</w:t></w:r>') +
        '</w:tc></w:tr>' +
        '<w:tr><w:trPr><w:del w:id="5"/></w:trPr><w:tc>' +
        item('<w:r><w:t>DeletedRow</w:t></w:r>') +
        '</w:tc></w:tr>' +
        '</w:tbl>',
    );
    expect(tableData).toEqual({
      blocks: [{ kind: 'table', rows: [['1. A\n2. C']] }],
      truncated: false,
    });

    const emptyAndHistoryData = await parseBody(
      item('<w:r><w:t>A</w:t></w:r>') +
        item('') +
        item(
          '',
          '<w:rPr><w:rPrChange w:id="1"><w:rPr><w:del w:id="2"/></w:rPr></w:rPrChange></w:rPr>',
        ) +
        item(
          '',
          '<w:pPrChange w:id="3"><w:pPr><w:rPr><w:moveFrom w:id="4"/></w:rPr></w:pPr></w:pPrChange>',
        ) +
        `<w:tbl><w:tr><w:tc>${item('')}</w:tc></w:tr></w:tbl>` +
        item('<w:r><w:t>C</w:t></w:r>'),
    );
    expect(emptyAndHistoryData).toEqual({
      blocks: [
        { kind: 'listItem', ordered: true, level: 0, text: 'A', marker: '1.' },
        { kind: 'listItem', ordered: true, level: 0, text: '', marker: '2.' },
        { kind: 'listItem', ordered: true, level: 0, text: '', marker: '3.' },
        { kind: 'listItem', ordered: true, level: 0, text: '', marker: '4.' },
        { kind: 'table', rows: [['5.']] },
        { kind: 'listItem', ordered: true, level: 0, text: 'C', marker: '6.' },
      ],
      truncated: false,
    });
  });

  it('flags ambiguous shared templates but honors an explicit restart', async () => {
    const item = (id: number, text: string) =>
      `<w:p><w:pPr><w:numPr><w:numId w:val="${id}"/></w:numPr></w:pPr><w:r><w:t>${text}</w:t></w:r></w:p>`;
    const buffer = await buildZip({
      'word/document.xml': `<w:document><w:body>
        ${item(1, 'A')}${item(1, 'B')}${item(2, 'C')}${item(2, 'D')}${item(3, 'E')}${item(3, 'F')}
      </w:body></w:document>`,
      'word/numbering.xml': `<w:numbering>
        <w:abstractNum w:abstractNumId="1"><w:lvl w:ilvl="0"><w:start w:val="1"/><w:numFmt w:val="decimal"/><w:lvlText w:val="%1."/></w:lvl></w:abstractNum>
        <w:num w:numId="1"><w:abstractNumId w:val="1"/></w:num>
        <w:num w:numId="2"><w:abstractNumId w:val="1"/></w:num>
        <w:num w:numId="3"><w:abstractNumId w:val="1"/><w:lvlOverride w:ilvl="0"><w:startOverride w:val="7"/></w:lvlOverride></w:num>
      </w:numbering>`,
    });
    const data = await parseDocxBufferInWorker(buffer, { fork: inProcessFork });
    expect(data.numberingIncomplete).toBe(true);
    expect(data.blocks).toEqual([
      { kind: 'listItem', ordered: true, level: 0, text: 'A', marker: '1.' },
      { kind: 'listItem', ordered: true, level: 0, text: 'B', marker: '2.' },
      { kind: 'listItem', ordered: true, level: 0, text: 'C' },
      { kind: 'listItem', ordered: true, level: 0, text: 'D' },
      { kind: 'listItem', ordered: true, level: 0, text: 'E', marker: '7.' },
      { kind: 'listItem', ordered: true, level: 0, text: 'F', marker: '8.' },
    ]);
  });

  it('marks unresolvable numbering incomplete instead of guessing numbers', async () => {
    const numberingXml = `<w:numbering xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
      <w:abstractNum w:abstractNumId="30">
        <w:lvl w:ilvl="0"><w:start w:val="1"/><w:numFmt w:val="cardinalText"/><w:lvlText w:val="%1."/></w:lvl>
      </w:abstractNum>
      <w:abstractNum w:abstractNumId="31">
        <w:numStyleLink w:val="CustomListStyle"/>
      </w:abstractNum>
      <w:abstractNum w:abstractNumId="32">
        <w:lvl w:ilvl="0"><w:start w:val="1"/><w:numFmt w:val="decimal"/></w:lvl>
      </w:abstractNum>
      <w:num w:numId="30"><w:abstractNumId w:val="30"/></w:num>
      <w:num w:numId="31"><w:abstractNumId w:val="31"/></w:num>
      <w:num w:numId="32"><w:abstractNumId w:val="32"/></w:num>
    </w:numbering>`;
    const li = (numId: string, text: string) =>
      `<w:p><w:pPr><w:numPr><w:ilvl w:val="0"/><w:numId w:val="${numId}"/></w:numPr></w:pPr><w:r><w:t>${text}</w:t></w:r></w:p>`;
    const buffer = await buildZip({
      'word/document.xml': `<w:document><w:body>
        ${li('30', '未知格式')}
        ${li('31', '样式链接')}
        ${li('32', '缺模板')}
      </w:body></w:document>`,
      'word/numbering.xml': numberingXml,
    });
    const data = await parseDocxBufferInWorker(buffer, { fork: inProcessFork });
    expect(data.numberingIncomplete).toBe(true);
    expect(data.blocks).toEqual([
      { kind: 'listItem', ordered: true, level: 0, text: '未知格式' },
      { kind: 'listItem', ordered: true, level: 0, text: '样式链接' },
      { kind: 'listItem', ordered: true, level: 0, text: '缺模板' },
    ]);
  });

  it.each(['1', 'on', 'true', 'off', 'false', '0'])(
    'honors lvlText val over null=%s for continuous visible numbering',
    async (nullValue) => {
      const item = (text: string) =>
        `<w:p><w:pPr><w:numPr><w:numId w:val="1"/></w:numPr></w:pPr><w:r><w:t>${text}</w:t></w:r></w:p>`;
      const buffer = await buildZip({
        'word/numbering.xml': `<w:numbering>
          <w:abstractNum w:abstractNumId="0"><w:lvl w:ilvl="0"><w:start w:val="1"/><w:numFmt w:val="decimal"/><w:lvlText w:val="%1." w:null="${nullValue}"/></w:lvl></w:abstractNum>
          <w:num w:numId="1"><w:abstractNumId w:val="0"/></w:num>
        </w:numbering>`,
        'word/document.xml': `<w:document><w:body>${item('First clause')}${item('Second clause')}</w:body></w:document>`,
      });
      const data = await parseDocxBuffer(buffer);
      expect(data.blocks).toEqual([
        { kind: 'listItem', ordered: true, level: 0, text: 'First clause', marker: '1.' },
        { kind: 'listItem', ordered: true, level: 0, text: 'Second clause', marker: '2.' },
      ]);
      expect(data.numberingIncomplete).toBeFalsy();
    },
  );

  it('keeps hidden lvlText markers empty without skipping counters or emitting NUL', async () => {
    const hiddenVariants = [
      '<w:lvlText w:null="1"/>',
      '<w:lvlText w:null="on"/>',
      '<w:lvlText w:null="true"/>',
      '<w:lvlText w:val="" w:null="1"/>',
      '<w:lvlText w:val="" w:null="on"/>',
      '<w:lvlText w:val="" w:null="true"/>',
      '<w:lvlText w:null="off"/>',
      '<w:lvlText w:null="false"/>',
      '<w:lvlText w:null="0"/>',
      '<w:lvlText w:val="" w:null="off"/>',
      '<w:lvlText w:val="" w:null="false"/>',
      '<w:lvlText w:val="" w:null="0"/>',
    ];
    const item = (level: number, text: string) =>
      `<w:p><w:pPr><w:numPr><w:ilvl w:val="${level}"/><w:numId w:val="1"/></w:numPr></w:pPr><w:r><w:t>${text}</w:t></w:r></w:p>`;
    for (const lvlTextXml of hiddenVariants) {
      const buffer = await buildZip({
        'word/numbering.xml': `<w:numbering>
          <w:abstractNum w:abstractNumId="0">
            <w:lvl w:ilvl="0"><w:start w:val="1"/><w:numFmt w:val="decimal"/>${lvlTextXml}</w:lvl>
            <w:lvl w:ilvl="1"><w:start w:val="1"/><w:numFmt w:val="decimal"/><w:lvlText w:val="%1.%2."/></w:lvl>
          </w:abstractNum>
          <w:num w:numId="1"><w:abstractNumId w:val="0"/></w:num>
        </w:numbering>`,
        'word/document.xml': `<w:document><w:body>
          ${item(0, 'Hidden one')}
          ${item(1, 'Child one')}
          ${item(0, 'Hidden two')}
          ${item(1, 'Child two')}
        </w:body></w:document>`,
      });
      const data = await parseDocxBuffer(buffer);
      expect(data.blocks).toEqual([
        { kind: 'listItem', ordered: true, level: 0, text: 'Hidden one', marker: '' },
        { kind: 'listItem', ordered: true, level: 1, text: 'Child one', marker: '1.1.' },
        { kind: 'listItem', ordered: true, level: 0, text: 'Hidden two', marker: '' },
        { kind: 'listItem', ordered: true, level: 1, text: 'Child two', marker: '2.1.' },
      ]);
      expect(data.numberingIncomplete).toBeFalsy();
      expect(JSON.stringify(data)).not.toContain('\\u0000');
    }
  });

  it('applies hidden and visible lvlText overrides while preserving numbering references', async () => {
    const item = (numId: string, level: number, text: string) =>
      `<w:p><w:pPr><w:numPr><w:ilvl w:val="${level}"/><w:numId w:val="${numId}"/></w:numPr></w:pPr><w:r><w:t>${text}</w:t></w:r></w:p>`;
    const buffer = await buildZip({
      'word/numbering.xml': `<w:numbering>
        <w:abstractNum w:abstractNumId="0">
          <w:lvl w:ilvl="0"><w:start w:val="1"/><w:numFmt w:val="decimal"/><w:lvlText w:val="%1." w:null="1"/></w:lvl>
          <w:lvl w:ilvl="1"><w:start w:val="1"/><w:numFmt w:val="decimal"/><w:lvlText w:val="%1.%2."/></w:lvl>
        </w:abstractNum>
        <w:abstractNum w:abstractNumId="1">
          <w:lvl w:ilvl="0"><w:start w:val="1"/><w:numFmt w:val="decimal"/><w:lvlText w:null="on"/></w:lvl>
        </w:abstractNum>
        <w:num w:numId="1">
          <w:abstractNumId w:val="0"/>
          <w:lvlOverride w:ilvl="0"><w:lvl w:ilvl="0"><w:start w:val="1"/><w:numFmt w:val="decimal"/><w:lvlText w:null="on"/></w:lvl></w:lvlOverride>
        </w:num>
        <w:num w:numId="2">
          <w:abstractNumId w:val="1"/>
          <w:lvlOverride w:ilvl="0"><w:lvl w:ilvl="0"><w:start w:val="1"/><w:numFmt w:val="decimal"/><w:lvlText w:val="%1." w:null="false"/></w:lvl></w:lvlOverride>
        </w:num>
      </w:numbering>`,
      'word/document.xml': `<w:document><w:body>
        ${item('1', 0, 'Hidden override one')}
        ${item('1', 1, 'Child one')}
        ${item('1', 0, 'Hidden override two')}
        ${item('1', 1, 'Child two')}
        ${item('2', 0, 'Visible override one')}
        ${item('2', 0, 'Visible override two')}
      </w:body></w:document>`,
    });
    const data = await parseDocxBuffer(buffer);
    expect(data.blocks).toEqual([
      { kind: 'listItem', ordered: true, level: 0, text: 'Hidden override one', marker: '' },
      { kind: 'listItem', ordered: true, level: 1, text: 'Child one', marker: '1.1.' },
      { kind: 'listItem', ordered: true, level: 0, text: 'Hidden override two', marker: '' },
      { kind: 'listItem', ordered: true, level: 1, text: 'Child two', marker: '2.1.' },
      { kind: 'listItem', ordered: true, level: 0, text: 'Visible override one', marker: '1.' },
      { kind: 'listItem', ordered: true, level: 0, text: 'Visible override two', marker: '2.' },
    ]);
    expect(data.numberingIncomplete).toBeFalsy();
    expect(JSON.stringify(data)).not.toContain('\\u0000');
  });

  it.each([
    [
      'double-quoted self-closing',
      '<w:lvlText w:val="Clause %1 > "/>',
      'Clause 1 > ',
      'Clause 2 > ',
    ],
    [
      'single-quoted normal',
      "<w:lvlText w:val='Clause %1 > '></w:lvlText>",
      'Clause 1 > ',
      'Clause 2 > ',
    ],
    [
      'escaped entity self-closing',
      '<w:lvlText w:val="Clause %1 &gt; "/>',
      'Clause 1 > ',
      'Clause 2 > ',
    ],
    [
      'escaped entity single-quoted normal',
      "<w:lvlText w:val='Clause %1 &gt; '></w:lvlText>",
      'Clause 1 > ',
      'Clause 2 > ',
    ],
    [
      'double-quoted value with apostrophe',
      '<w:lvlText w:val="Clause %1 > \'first\' "/>',
      "Clause 1 > 'first' ",
      "Clause 2 > 'first' ",
    ],
    [
      'single-quoted value with double quote',
      '<w:lvlText w:val=\'Clause %1 > "first" \'></w:lvlText>',
      'Clause 1 > "first" ',
      'Clause 2 > "first" ',
    ],
    ['null before val', '<w:lvlText w:null="1" w:val="%1 > "/>', '1 > ', '2 > '],
    ['val before null false', '<w:lvlText w:val="%1 > " w:null="false"/>', '1 > ', '2 > '],
    ['earlier attribute with >', '<w:lvlText w:rsidR="x > y" w:val="%1."/>', '1.', '2.'],
  ])(
    'reads lvlText tags with quoted > safely (%s)',
    async (_name, lvlTextXml, expectedFirst, expectedSecond) => {
      const item = (text: string) =>
        `<w:p><w:pPr><w:numPr><w:numId w:val="1"/></w:numPr></w:pPr><w:r><w:t>${text}</w:t></w:r></w:p>`;
      const buffer = await buildZip({
        'word/numbering.xml': `<w:numbering>
          <w:abstractNum w:abstractNumId="0"><w:lvl w:ilvl="0"><w:start w:val="1"/><w:numFmt w:val="decimal"/>${lvlTextXml}</w:lvl></w:abstractNum>
          <w:num w:numId="1"><w:abstractNumId w:val="0"/></w:num>
        </w:numbering>`,
        'word/document.xml': `<w:document><w:body>${item('First clause')}${item('Second clause')}</w:body></w:document>`,
      });
      const data = await parseDocxBuffer(buffer);
      expect(data.blocks).toEqual([
        { kind: 'listItem', ordered: true, level: 0, text: 'First clause', marker: expectedFirst },
        { kind: 'listItem', ordered: true, level: 0, text: 'Second clause', marker: expectedSecond },
      ]);
      expect(data.numberingIncomplete).toBeFalsy();
    },
  );

  it('keeps empty lvlText within its own tag across siblings, child levels, and overrides', async () => {
    const item = (numId: string, level: number, text: string) =>
      `<w:p><w:pPr><w:numPr><w:ilvl w:val="${level}"/><w:numId w:val="${numId}"/></w:numPr></w:pPr><w:r><w:t>${text}</w:t></w:r></w:p>`;
    const buffer = await buildZip({
      'word/numbering.xml': `<w:numbering>
        <w:abstractNum w:abstractNumId="0">
          <w:lvl w:ilvl="0"><w:start w:val="1"/><w:numFmt w:val="decimal"/><w:lvlText w:null="on" w:rsidR="x > y" /><w:lvlRestart w:val="0"/><w:lvlJc w:val="left"/></w:lvl>
          <w:lvl w:ilvl="1"><w:start w:val="1"/><w:numFmt w:val="decimal"/><w:lvlText w:val="%1.%2 &gt; "/></w:lvl>
        </w:abstractNum>
        <w:abstractNum w:abstractNumId="1">
          <w:lvl w:ilvl="0"><w:start w:val="1"/><w:numFmt w:val="decimal"/><w:lvlText w:val="abstract %1 > "/></w:lvl>
        </w:abstractNum>
        <w:num w:numId="1"><w:abstractNumId w:val="0"/></w:num>
        <w:num w:numId="2">
          <w:abstractNumId w:val="1"/>
          <w:lvlOverride w:ilvl="0"><w:lvl w:ilvl="0"><w:start w:val="1"/><w:numFmt w:val="decimal"/><w:lvlText w:val="%1 > override"/></w:lvl></w:lvlOverride>
        </w:num>
      </w:numbering>`,
      'word/document.xml': `<w:document><w:body>
        ${item('1', 0, 'Hidden one')}
        ${item('1', 1, 'Child one')}
        ${item('1', 0, 'Hidden two')}
        ${item('1', 1, 'Child two')}
        ${item('2', 0, 'Override one')}
        ${item('2', 0, 'Override two')}
      </w:body></w:document>`,
    });
    const data = await parseDocxBuffer(buffer);
    expect(data.blocks).toEqual([
      { kind: 'listItem', ordered: true, level: 0, text: 'Hidden one', marker: '' },
      { kind: 'listItem', ordered: true, level: 1, text: 'Child one', marker: '1.1 > ' },
      { kind: 'listItem', ordered: true, level: 0, text: 'Hidden two', marker: '' },
      { kind: 'listItem', ordered: true, level: 1, text: 'Child two', marker: '2.1 > ' },
      { kind: 'listItem', ordered: true, level: 0, text: 'Override one', marker: '1 > override' },
      { kind: 'listItem', ordered: true, level: 0, text: 'Override two', marker: '2 > override' },
    ]);
    expect(data.numberingIncomplete).toBeFalsy();
  });

  it('keeps absent lvlText incomplete without borrowing sibling or override templates', async () => {
    const item = (numId: string, level: number, text: string) =>
      `<w:p><w:pPr><w:numPr><w:ilvl w:val="${level}"/><w:numId w:val="${numId}"/></w:numPr></w:pPr><w:r><w:t>${text}</w:t></w:r></w:p>`;
    const buffer = await buildZip({
      'word/numbering.xml': `<w:numbering>
        <w:abstractNum w:abstractNumId="0">
          <w:lvl w:ilvl="0"><w:start w:val="1"/><w:numFmt w:val="decimal"/><w:lvlRestart w:val="0"/></w:lvl>
          <w:lvl w:ilvl="1"><w:start w:val="1"/><w:numFmt w:val="decimal"/><w:lvlText w:val="%1.%2 > "/></w:lvl>
        </w:abstractNum>
        <w:abstractNum w:abstractNumId="1">
          <w:lvl w:ilvl="0"><w:start w:val="1"/><w:numFmt w:val="decimal"/><w:lvlText w:val="abstract %1 > "/></w:lvl>
        </w:abstractNum>
        <w:num w:numId="1"><w:abstractNumId w:val="0"/></w:num>
        <w:num w:numId="2">
          <w:abstractNumId w:val="1"/>
          <w:lvlOverride w:ilvl="0"><w:lvl w:ilvl="0"><w:start w:val="1"/><w:numFmt w:val="decimal"/><w:lvlText w:val="override %1 > "/></w:lvl></w:lvlOverride>
        </w:num>
      </w:numbering>`,
      'word/document.xml': `<w:document><w:body>
        ${item('1', 0, 'Missing template')}
        ${item('1', 1, 'Child level')}
        ${item('2', 0, 'Override one')}
        ${item('2', 0, 'Override two')}
      </w:body></w:document>`,
    });
    const data = await parseDocxBuffer(buffer);
    expect(data.blocks).toEqual([
      { kind: 'listItem', ordered: true, level: 0, text: 'Missing template' },
      { kind: 'listItem', ordered: true, level: 1, text: 'Child level', marker: '1.1 > ' },
      { kind: 'listItem', ordered: true, level: 0, text: 'Override one', marker: 'override 1 > ' },
      { kind: 'listItem', ordered: true, level: 0, text: 'Override two', marker: 'override 2 > ' },
    ]);
    expect(data.numberingIncomplete).toBe(true);
  });

  it('reads long lvlText tags with > in an earlier attribute', async () => {
    const padding = 'x'.repeat(100_000);
    const item = (text: string) =>
      `<w:p><w:pPr><w:numPr><w:numId w:val="1"/></w:numPr></w:pPr><w:r><w:t>${text}</w:t></w:r></w:p>`;
    const buffer = await buildZip({
      'word/numbering.xml': `<w:numbering>
        <w:abstractNum w:abstractNumId="0"><w:lvl w:ilvl="0"><w:start w:val="1"/><w:numFmt w:val="decimal"/><w:lvlText w:rsidR="${padding} > y" w:val="%1 > "/></w:lvl></w:abstractNum>
        <w:num w:numId="1"><w:abstractNumId w:val="0"/></w:num>
      </w:numbering>`,
      'word/document.xml': `<w:document><w:body>${item('First clause')}${item('Second clause')}</w:body></w:document>`,
    });
    const data = await parseDocxBuffer(buffer);
    expect(data.blocks).toEqual([
      { kind: 'listItem', ordered: true, level: 0, text: 'First clause', marker: '1 > ' },
      { kind: 'listItem', ordered: true, level: 0, text: 'Second clause', marker: '2 > ' },
    ]);
    expect(data.numberingIncomplete).toBeFalsy();
  });

  it.each([
    ['decimal', '&#55;'],
    ['hex', '&#x37;'],
    ['zero-padded hex', '&#x0037;'],
  ])('decodes %s character references in numbering start values', async (_name, startValue) => {
    const item = (text: string) =>
      `<w:p><w:pPr><w:numPr><w:numId w:val="1"/></w:numPr></w:pPr><w:r><w:t>${text}</w:t></w:r></w:p>`;
    const buffer = await buildZip({
      'word/numbering.xml': `<w:numbering>
        <w:abstractNum w:abstractNumId="0"><w:lvl w:ilvl="0"><w:start w:val="${startValue}"/><w:numFmt w:val="decimal"/><w:lvlText w:val="%1."/></w:lvl></w:abstractNum>
        <w:num w:numId="1"><w:abstractNumId w:val="0"/></w:num>
      </w:numbering>`,
      'word/document.xml': `<w:document><w:body>${item('First clause')}${item('Second clause')}</w:body></w:document>`,
    });
    expect(await parseDocxBuffer(buffer)).toEqual({
      blocks: [
        { kind: 'listItem', ordered: true, level: 0, text: 'First clause', marker: '7.' },
        { kind: 'listItem', ordered: true, level: 0, text: 'Second clause', marker: '8.' },
      ],
      truncated: false,
    });
  });

  it('matches escaped style ids, basedOn links, and style-linked numbering', async () => {
    const paragraph = (text: string, styleId: string) =>
      `<w:p><w:pPr><w:pStyle w:val="${styleId}"/></w:pPr><w:r><w:t>${text}</w:t></w:r></w:p>`;
    const buffer = await buildZip({
      'word/styles.xml': `<w:styles>
        <w:style w:type="paragraph" w:styleId="Contract&#66;ase">
          <w:pPr><w:numPr><w:numId w:val="&#49;"/></w:numPr></w:pPr>
        </w:style>
        <w:style w:type="paragraph" w:styleId="Contract&#x44;erived">
          <w:basedOn w:val="Contract&#66;ase"/>
          <w:pPr><w:numPr><w:ilvl w:val="&#49;"/></w:numPr></w:pPr>
        </w:style>
      </w:styles>`,
      'word/numbering.xml': `<w:numbering>
        <w:abstractNum w:abstractNumId="&#48;">
          <w:lvl w:ilvl="&#48;">
            <w:start w:val="&#x37;"/>
            <w:numFmt w:val="dec&#x69;mal"/>
            <w:pStyle w:val="Contract&#66;ase"/>
            <w:lvlText w:val="%1&#x2e;"/>
          </w:lvl>
        </w:abstractNum>
        <w:num w:numId="&#49;"><w:abstractNumId w:val="&#x30;"/></w:num>
      </w:numbering>`,
      'word/document.xml': `<w:document><w:body>
        ${paragraph('Plain id', 'ContractDerived')}
        ${paragraph('Decimal id', 'ContractDeriv&#101;d')}
        ${paragraph('Hex id', 'Contract&#x44;erived')}
      </w:body></w:document>`,
    });
    expect(await parseDocxBufferInWorker(buffer, { fork: inProcessFork })).toEqual({
      blocks: [
        { kind: 'listItem', ordered: true, level: 0, text: 'Plain id', marker: '7.' },
        { kind: 'listItem', ordered: true, level: 0, text: 'Decimal id', marker: '8.' },
        { kind: 'listItem', ordered: true, level: 0, text: 'Hex id', marker: '9.' },
      ],
      truncated: false,
    });
  });

  it('decodes attribute character references once with quotes, literal >, and adjacent attributes', async () => {
    const item = (text: string) =>
      `<w:p><w:pPr><w:numPr><w:numId w:val="1"/></w:numPr></w:pPr><w:r><w:t>${text}</w:t></w:r></w:p>`;
    const buffer = await buildZip({
      'word/numbering.xml': `<w:numbering>
        <w:abstractNum w:abstractNumId="0"><w:lvl w:ilvl="0">
          <w:start w:val="1"/>
          <w:numFmt w:val="decimal"/>
          <w:lvlText w:rsidR="x > y" w:val="%1 &amp;#55; &amp;gt; &quot;q&quot; &apos;a&apos; >" w:rsidRDefault="z > w"/>
        </w:lvl></w:abstractNum>
        <w:num w:numId="1"><w:abstractNumId w:val="0"/></w:num>
      </w:numbering>`,
      'word/document.xml': `<w:document><w:body>${item('First clause')}${item('Second clause')}</w:body></w:document>`,
    });
    const data = await parseDocxBuffer(buffer);
    expect(data.blocks).toEqual([
      {
        kind: 'listItem',
        ordered: true,
        level: 0,
        text: 'First clause',
        marker: '1 &#55; &gt; "q" \'a\' >',
      },
      {
        kind: 'listItem',
        ordered: true,
        level: 0,
        text: 'Second clause',
        marker: '2 &#55; &gt; "q" \'a\' >',
      },
    ]);
    expect(data.numberingIncomplete).toBeFalsy();
  });

  it('handles missing, empty, malformed, and out-of-range attribute references safely', async () => {
    const item = (level: number, text: string) =>
      `<w:p><w:pPr><w:numPr><w:ilvl w:val="${level}"/><w:numId w:val="1"/></w:numPr></w:pPr><w:r><w:t>${text}</w:t></w:r></w:p>`;
    const buffer = await buildZip({
      'word/numbering.xml': `<w:numbering>
        <w:abstractNum w:abstractNumId="0">
          <w:lvl w:ilvl="0">
            <w:start w:val="&#x110000;"/>
            <w:numFmt w:val="&#999999999999;decimal"/>
            <w:lvlText w:val="%1&#x110000;&#999999999999;&#0;&#xD800;&#xFFFF;[&#;][&#x;][&#-1;][&#55][&unknown;]"/>
          </w:lvl>
          <w:lvl w:ilvl="1">
            <w:start w:val=""/>
            <w:lvlText w:val=""/>
          </w:lvl>
          <w:lvl w:ilvl="2"><w:lvlText/></w:lvl>
        </w:abstractNum>
        <w:num w:numId="1"><w:abstractNumId w:val="0"/></w:num>
      </w:numbering>`,
      'word/document.xml': `<w:document><w:body>
        ${item(0, 'First clause')}${item(0, 'Second clause')}${item(1, 'Empty')}${item(2, 'Missing')}
      </w:body></w:document>`,
    });
    const data = await parseDocxBuffer(buffer);
    expect(data.blocks).toEqual([
      {
        kind: 'listItem',
        ordered: true,
        level: 0,
        text: 'First clause',
        marker: '0[&#;][&#x;][&#-1;][&#55][&unknown;]',
      },
      {
        kind: 'listItem',
        ordered: true,
        level: 0,
        text: 'Second clause',
        marker: '1[&#;][&#x;][&#-1;][&#55][&unknown;]',
      },
      { kind: 'listItem', ordered: true, level: 1, text: 'Empty', marker: '' },
      { kind: 'listItem', ordered: true, level: 2, text: 'Missing', marker: '' },
    ]);
    expect(data.numberingIncomplete).toBeFalsy();
  });

  it('enforces marker length limits on decoded lvlText attributes', async () => {
    const item = (text: string) =>
      `<w:p><w:pPr><w:numPr><w:numId w:val="1"/></w:numPr></w:pPr><w:r><w:t>${text}</w:t></w:r></w:p>`;
    const parseMarker = async (count: number) =>
      parseDocxBuffer(
        await buildZip({
          'word/numbering.xml': `<w:numbering>
            <w:abstractNum w:abstractNumId="0"><w:lvl w:ilvl="0"><w:start w:val="1"/><w:numFmt w:val="decimal"/><w:lvlText w:val="${'&amp;'.repeat(count)}"/></w:lvl></w:abstractNum>
            <w:num w:numId="1"><w:abstractNumId w:val="0"/></w:num>
          </w:numbering>`,
          'word/document.xml': `<w:document><w:body>${item('Clause')}</w:body></w:document>`,
        }),
      );
    expect(await parseMarker(64)).toEqual({
      blocks: [{ kind: 'listItem', ordered: true, level: 0, text: 'Clause', marker: '&'.repeat(64) }],
      truncated: false,
    });
    expect(await parseMarker(65)).toEqual({
      blocks: [{ kind: 'listItem', ordered: true, level: 0, text: 'Clause' }],
      truncated: false,
      numberingIncomplete: true,
    });
  });

  it('skips deleted table rows from w:trPr w:del while keeping active rows and trPrChange history', async () => {
    const documentXml = `<w:document><w:body><w:tbl>
      <w:tr><w:tc><w:p><w:r><w:t>保留行</w:t></w:r></w:p></w:tc></w:tr>
      <w:tr>
        <w:trPr><w:del w:id="1" w:author="a" w:date="2026-01-01T00:00:00Z"/></w:trPr>
        <w:tc><w:p><w:r><w:t>已删除行</w:t></w:r></w:p></w:tc>
      </w:tr>
      <w:tr>
        <w:trPr><w:trPrChange w:id="2"><w:trPr><w:del w:id="3"/></w:trPr></w:trPrChange></w:trPr>
        <w:tc><w:p><w:r><w:t>历史修订行</w:t></w:r></w:p></w:tc>
      </w:tr>
      <w:tr>
        <w:tc>
          <w:tbl>
            <w:tr><w:trPr><w:del w:id="4"/></w:trPr><w:tc><w:p><w:r><w:t>内表删除行</w:t></w:r></w:p></w:tc></w:tr>
            <w:tr><w:tc><w:p><w:r><w:t>内表保留行</w:t></w:r></w:p></w:tc></w:tr>
          </w:tbl>
        </w:tc>
      </w:tr>
    </w:tbl></w:body></w:document>`;
    const buffer = await buildZip({ 'word/document.xml': documentXml });
    const data = await parseDocxBufferInWorker(buffer, { fork: inProcessFork });
    expect(data.blocks).toEqual([
      {
        kind: 'table',
        rows: [['保留行'], ['历史修订行'], ['内表保留行']],
      },
    ]);
  });

  it('skips deleted cells in outer and nested tables without counting them or dropping historical revisions', async () => {
    const item = (text: string) =>
      `<w:p><w:pPr><w:numPr><w:numId w:val="1"/></w:numPr></w:pPr><w:r><w:t>${text}</w:t></w:r></w:p>`;
    const documentXml = `<w:document><w:body>
      <w:tbl><w:tr>
        <w:tc><w:tcPr><w:cellDel w:id="1"/></w:tcPr>${item('Removed')}</w:tc>
        <w:tc>
          <w:tcPr><w:tcPrChange w:id="2"><w:tcPr><w:cellDel w:id="3"/></w:tcPr></w:tcPrChange></w:tcPr>
          ${item('Kept')}
          <w:tbl><w:tr>
            <w:tc><w:tcPr><w:cellDel w:id="4"/></w:tcPr>${item('Removed nested')}</w:tc>
            <w:tc><w:p><w:r><w:t>Nested</w:t></w:r></w:p></w:tc>
          </w:tr></w:tbl>
          <w:p/>
        </w:tc>
      </w:tr></w:tbl>
      ${item('After')}
    </w:body></w:document>`;
    const data = await parseDocxBuffer(await buildZip({
      'word/document.xml': documentXml,
      'word/numbering.xml': `<w:numbering>
        <w:abstractNum w:abstractNumId="1"><w:lvl w:ilvl="0"><w:start w:val="1"/><w:numFmt w:val="decimal"/><w:lvlText w:val="%1."/></w:lvl></w:abstractNum>
        <w:num w:numId="1"><w:abstractNumId w:val="1"/></w:num>
      </w:numbering>`,
    }));
    expect(data.blocks).toEqual([
      { kind: 'table', rows: [['1. Kept\nNested']] },
      { kind: 'listItem', ordered: true, level: 0, text: 'After', marker: '2.' },
    ]);
  });

  it('preserves table gridSpan and row-leading placeholders without shifting later cells', async () => {
    const cell = (text: string, properties = '') =>
      `<w:tc>${properties ? `<w:tcPr>${properties}</w:tcPr>` : ''}<w:p><w:r><w:t>${text}</w:t></w:r></w:p></w:tc>`;
    const buffer = await buildZip({
      'word/document.xml': `<w:document><w:body>
        <w:tbl>
          <w:tr>${cell('Label')}${cell('Q1')}${cell('Q2')}</w:tr>
          <w:tr>${cell('Combined', '<w:gridSpan w:val="2"/>')}${cell('999')}</w:tr>
          <w:tr><w:trPr><w:gridBefore w:val="1"/></w:trPr>${cell('Shifted')}</w:tr>
          <w:tr>${cell('Missing')}</w:tr>
        </w:tbl>
      </w:body></w:document>`,
    });
    const data = await parseDocxBufferInWorker(buffer, { fork: inProcessFork });
    expect(data.blocks).toEqual([
      {
        kind: 'table',
        rows: [
          ['Label', 'Q1', 'Q2'],
          ['Combined', '999'],
          ['', 'Shifted'],
          ['Missing'],
        ],
        columnSpans: [
          [1, 1, 1],
          [2, 1],
          [1, 1],
          [1],
        ],
      },
    ]);
  });

  it('bounds malformed and extreme table spans and keeps numeric cell text intact', async () => {
    const cell = (text: string, properties = '') =>
      `<w:tc>${properties ? `<w:tcPr>${properties}</w:tcPr>` : ''}<w:p><w:r><w:t>${text}</w:t></w:r></w:p></w:tc>`;
    const spanBuffer = await buildZip({
      'word/document.xml': `<w:document><w:body>
        <w:tbl>
          <w:tr>${cell('00123', '<w:gridSpan w:val="abc"/>')}${cell('Huge', '<w:gridSpan w:val="999999999999999999999"/>')}${cell('999')}</w:tr>
        </w:tbl>
      </w:body></w:document>`,
    });
    const spanData = await parseDocxBufferInWorker(spanBuffer, { fork: inProcessFork });
    const spanTable = spanData.blocks[0];
    expect(spanTable.kind).toBe('table');
    if (spanTable.kind !== 'table') throw new Error('expected table');
    expect(spanTable.rows[0]).toEqual(['00123', 'Huge']);
    expect(spanTable.columnSpans?.[0]).toEqual([1, 49]);
    expect(spanData.truncated).toBe(true);

    const gridBeforeBuffer = await buildZip({
      'word/document.xml': `<w:document><w:body>
        <w:tbl>
          <w:tr><w:trPr><w:gridBefore w:val="999999999999999999999"/></w:trPr>${cell('After')}</w:tr>
        </w:tbl>
      </w:body></w:document>`,
    });
    const gridBeforeData = await parseDocxBufferInWorker(gridBeforeBuffer, {
      fork: inProcessFork,
    });
    expect(gridBeforeData).toEqual({
      blocks: [{ kind: 'table', rows: [Array(50).fill('')] }],
      truncated: true,
    });
  });

  it('counts gridBefore placeholders against a small global cell budget and truncates rows', async () => {
    const cell = (text: string) =>
      `<w:tc><w:p><w:r><w:t>${text}</w:t></w:r></w:p></w:tc>`;
    const row = (leading: number, cells: string) =>
      `<w:tr>${leading > 0 ? `<w:trPr><w:gridBefore w:val="${leading}"/></w:trPr>` : ''}${cells}</w:tr>`;
    const buffer = await buildZip({
      'word/document.xml': `<w:document><w:body>
        <w:tbl>${row(2, cell('A') + cell('B'))}${row(3, cell('Dropped'))}</w:tbl>
        <w:tbl>${row(0, cell('Later'))}</w:tbl>
      </w:body></w:document>`,
    });
    const data = await parseDocxBuffer(buffer, { tableCellLimit: 5 });
    expect(data).toEqual({
      blocks: [
        {
          kind: 'table',
          rows: [
            ['', '', 'A', 'B'],
            [''],
          ],
        },
      ],
      truncated: true,
    });
  });

  it('counts real cells across tables against a small global cell budget at the exact boundary', async () => {
    const cell = (text: string) =>
      `<w:tc><w:p><w:r><w:t>${text}</w:t></w:r></w:p></w:tc>`;
    const buffer = await buildZip({
      'word/document.xml': `<w:document><w:body>
        <w:tbl>
          <w:tr><w:trPr><w:gridBefore w:val="1"/></w:trPr>${cell('A')}${cell('B')}</w:tr>
        </w:tbl>
        <w:tbl>
          <w:tr>${cell('C')}</w:tr>
          <w:tr>${cell('D')}</w:tr>
        </w:tbl>
      </w:body></w:document>`,
    });
    expect(await parseDocxBuffer(buffer, { tableCellLimit: 3 })).toEqual({
      blocks: [
        {
          kind: 'table',
          rows: [['', 'A', 'B']],
        },
      ],
      truncated: true,
    });
  });

  it('keeps projected table columns at or under fifty across spans and gridBefore', async () => {
    const cell = (text: string, span?: number) =>
      `<w:tc>${span ? `<w:tcPr><w:gridSpan w:val="${span}"/></w:tcPr>` : ''}<w:p><w:r><w:t>${text}</w:t></w:r></w:p></w:tc>`;
    const exactBuffer = await buildZip({
      'word/document.xml': `<w:document><w:body>
        <w:tbl>
          <w:tr>${cell('A', 20)}${cell('B', 30)}</w:tr>
          <w:tr><w:trPr><w:gridBefore w:val="1"/></w:trPr>${cell('C', 20)}${cell('D', 29)}</w:tr>
          <w:tr>${Array.from({ length: 50 }, () => cell('U')).join('')}</w:tr>
        </w:tbl>
      </w:body></w:document>`,
    });
    const exact = await parseDocxBuffer(exactBuffer);
    expect(exact.truncated).toBe(false);
    const exactTable = exact.blocks[0];
    expect(exactTable.kind).toBe('table');
    if (exactTable.kind !== 'table') throw new Error('expected table');
    expect(exactTable.rows).toHaveLength(3);
    expect(exactTable.columnSpans).toEqual([
      [20, 30],
      [1, 20, 29],
      Array(50).fill(1),
    ]);

    const overBuffer = await buildZip({
      'word/document.xml': `<w:document><w:body>
        <w:tbl>
          <w:tr><w:trPr><w:gridBefore w:val="2"/></w:trPr>${cell('A', 30)}${cell('B', 30)}</w:tr>
        </w:tbl>
      </w:body></w:document>`,
    });
    expect(await parseDocxBuffer(overBuffer)).toEqual({
      blocks: [
        {
          kind: 'table',
          rows: [['', '', 'A', 'B']],
          columnSpans: [[1, 1, 30, 18]],
        },
      ],
      truncated: true,
    });

    const wideBuffer = await buildZip({
      'word/document.xml': `<w:document><w:body>
        <w:tbl><w:tr>${Array.from({ length: 50 }, () => cell('Wide', 50)).join('')}</w:tr></w:tbl>
      </w:body></w:document>`,
    });
    expect(await parseDocxBuffer(wideBuffer)).toEqual({
      blocks: [
        {
          kind: 'table',
          rows: [['Wide']],
          columnSpans: [[50]],
        },
      ],
      truncated: true,
    });

    const unspannedBuffer = await buildZip({
      'word/document.xml': `<w:document><w:body>
        <w:tbl><w:tr>${Array.from({ length: 51 }, () => cell('U')).join('')}</w:tr></w:tbl>
      </w:body></w:document>`,
    });
    expect(await parseDocxBuffer(unspannedBuffer)).toEqual({
      blocks: [
        {
          kind: 'table',
          rows: [Array(50).fill('U')],
        },
      ],
      truncated: true,
    });
  });

  it('ignores old paragraph properties inside w:pPrChange', async () => {
    const documentXml = `<w:document><w:body>
      <w:p>
        <w:pPr>
          <w:pPrChange w:id="1">
            <w:pPr><w:pStyle w:val="Heading1"/><w:outlineLvl w:val="0"/><w:numPr><w:numId w:val="1"/></w:numPr></w:pPr>
          </w:pPrChange>
        </w:pPr>
        <w:r><w:t>现为正文</w:t></w:r>
      </w:p>
      <w:p>
        <w:pPr>
          <w:pStyle w:val="Heading2"/>
          <w:pPrChange w:id="2"><w:pPr><w:pStyle w:val="Heading1"/></w:pPr></w:pPrChange>
        </w:pPr>
        <w:r><w:t>现为二级标题</w:t></w:r>
      </w:p>
    </w:body></w:document>`;
    const stylesXml = `<w:styles>
      <w:style w:type="paragraph" w:styleId="CustomBody">
        <w:name w:val="Body"/>
        <w:pPr><w:pPrChange w:id="3"><w:pPr><w:outlineLvl w:val="0"/></w:pPr></w:pPrChange></w:pPr>
      </w:style>
    </w:styles>`;
    const buffer = await buildZip({
      'word/document.xml': documentXml + '',
      'word/styles.xml': stylesXml,
    });
    const data = await parseDocxBufferInWorker(buffer, { fork: inProcessFork });
    expect(data.blocks).toEqual([
      { kind: 'paragraph', text: '现为正文' },
      { kind: 'heading', level: 2, text: '现为二级标题' },
    ]);
  });

  it('preserves w:noBreakHyphen and bounds malformed or repeated occurrences', async () => {
    const buffer = await buildZip({
      'word/document.xml':
        '<w:document><w:body><w:p><w:r><w:t>A</w:t><w:noBreakHyphen/><w:t>100</w:t></w:r></w:p></w:body></w:document>',
    });
    const data = await parseDocxBufferInWorker(buffer, { fork: inProcessFork });
    expect(data.blocks).toEqual([{ kind: 'paragraph', text: 'A\u2011100' }]);

    expect(
      await codeOf(previewBody('<w:p><w:r><w:noBreakHyphen>bad</w:r></w:p>')),
    ).toBe('INVALID_PARAMS');
  });

  it('resolves style-linked numbering levels and respects explicit paragraph levels', async () => {
    const buffer = await buildZip({
      'word/styles.xml': `<w:styles>
        <w:style w:type="paragraph" w:styleId="Heading1"><w:pPr><w:numPr><w:numId w:val="4"/></w:numPr></w:pPr></w:style>
        <w:style w:type="paragraph" w:styleId="Heading2"><w:pPr><w:numPr><w:numId w:val="4"/></w:numPr></w:pPr></w:style>
      </w:styles>`,
      'word/numbering.xml': `<w:numbering>
        <w:abstractNum w:abstractNumId="7">
          <w:lvl w:ilvl="0"><w:start w:val="1"/><w:pStyle w:val="Heading1"/><w:lvlText w:val="%1."/></w:lvl>
          <w:lvl w:ilvl="1"><w:start w:val="1"/><w:pStyle w:val="Heading2"/><w:lvlText w:val="%1.%2."/></w:lvl>
        </w:abstractNum>
        <w:num w:numId="4"><w:abstractNumId w:val="7"/></w:num>
      </w:numbering>`,
      'word/document.xml': `<w:document><w:body>
        <w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t>总则</w:t></w:r></w:p>
        <w:p><w:pPr><w:pStyle w:val="Heading2"/></w:pPr><w:r><w:t>定义</w:t></w:r></w:p>
        <w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t>付款</w:t></w:r></w:p>
        <w:p><w:pPr><w:pStyle w:val="Heading2"/><w:numPr><w:ilvl w:val="0"/><w:numId w:val="4"/></w:numPr></w:pPr><w:r><w:t>附件</w:t></w:r></w:p>
      </w:body></w:document>`,
    });
    const data = await parseDocxBufferInWorker(buffer, { fork: inProcessFork });
    expect(data.blocks).toEqual([
      { kind: 'heading', level: 1, text: '1. 总则' },
      { kind: 'heading', level: 2, text: '1.1. 定义' },
      { kind: 'heading', level: 1, text: '2. 付款' },
      { kind: 'heading', level: 2, text: '3. 附件' },
    ]);
    expect(data.numberingIncomplete).toBeFalsy();
  });

  it('inherits numbering through basedOn styles while preserving local overrides', async () => {
    const paragraph = (id: string, text: string) =>
      `<w:p><w:pPr><w:pStyle w:val="${id}"/></w:pPr><w:r><w:t>${text}</w:t></w:r></w:p>`;
    const buffer = await buildZip({
      'word/styles.xml': `<w:styles>
        <w:style w:type="paragraph" w:styleId="Base"><w:pPr><w:numPr><w:numId w:val="1"/><w:ilvl w:val="0"/></w:numPr></w:pPr></w:style>
        <w:style w:type="paragraph" w:styleId="Derived"><w:basedOn w:val="Base"/></w:style>
        <w:style w:type="paragraph" w:styleId="LevelOverride"><w:basedOn w:val="Base"/><w:pPr><w:numPr><w:ilvl w:val="1"/></w:numPr></w:pPr></w:style>
        <w:style w:type="paragraph" w:styleId="NumberingOverride"><w:basedOn w:val="Base"/><w:pPr><w:numPr><w:numId w:val="2"/></w:numPr></w:pPr></w:style>
        <w:style w:type="paragraph" w:styleId="Cleared"><w:basedOn w:val="Base"/><w:pPr><w:numPr><w:numId w:val="0"/></w:numPr></w:pPr></w:style>
      </w:styles>`,
      'word/numbering.xml': `<w:numbering>
        <w:abstractNum w:abstractNumId="0">
          <w:lvl w:ilvl="0"><w:start w:val="1"/><w:lvlText w:val="%1."/></w:lvl>
          <w:lvl w:ilvl="1"><w:start w:val="1"/><w:lvlText w:val="%1.%2."/></w:lvl>
        </w:abstractNum>
        <w:abstractNum w:abstractNumId="1">
          <w:lvl w:ilvl="0"><w:start w:val="1"/><w:lvlText w:val="%1)"/></w:lvl>
        </w:abstractNum>
        <w:num w:numId="1"><w:abstractNumId w:val="0"/></w:num>
        <w:num w:numId="2"><w:abstractNumId w:val="1"/></w:num>
      </w:numbering>`,
      'word/document.xml': `<w:document><w:body>
        ${paragraph('Derived', '继承')}${paragraph('Derived', '再继承')}
        ${paragraph('LevelOverride', '覆盖层级')}${paragraph('NumberingOverride', '覆盖编号')}
        ${paragraph('Cleared', '清除编号')}
        <w:p><w:pPr><w:numPr><w:ilvl w:val="0"/><w:numId w:val="1"/></w:numPr></w:pPr><w:r><w:t>显式</w:t></w:r></w:p>
      </w:body></w:document>`,
    });
    const data = await parseDocxBufferInWorker(buffer, { fork: inProcessFork });
    expect(data.blocks).toEqual([
      { kind: 'listItem', ordered: true, level: 0, text: '继承', marker: '1.' },
      { kind: 'listItem', ordered: true, level: 0, text: '再继承', marker: '2.' },
      { kind: 'listItem', ordered: true, level: 1, text: '覆盖层级', marker: '2.1.' },
      { kind: 'listItem', ordered: true, level: 0, text: '覆盖编号', marker: '1)' },
      { kind: 'paragraph', text: '清除编号' },
      { kind: 'listItem', ordered: true, level: 0, text: '显式', marker: '3.' },
    ]);
  });

  it('handles missing and cyclic basedOn styles without dropping their own numbering', async () => {
    const paragraph = (id: string, text: string) =>
      `<w:p><w:pPr><w:pStyle w:val="${id}"/></w:pPr><w:r><w:t>${text}</w:t></w:r></w:p>`;
    const buffer = await buildZip({
      'word/styles.xml': `<w:styles>
        <w:style w:type="paragraph" w:styleId="MissingBase"><w:basedOn w:val="Absent"/><w:pPr><w:numPr><w:numId w:val="1"/><w:ilvl w:val="0"/></w:numPr></w:pPr></w:style>
        <w:style w:type="paragraph" w:styleId="CycleA"><w:basedOn w:val="CycleB"/><w:pPr><w:numPr><w:numId w:val="1"/><w:ilvl w:val="0"/></w:numPr></w:pPr></w:style>
        <w:style w:type="paragraph" w:styleId="CycleB"><w:basedOn w:val="CycleA"/></w:style>
      </w:styles>`,
      'word/numbering.xml': orderedNumbering,
      'word/document.xml': `<w:document><w:body>
        ${paragraph('MissingBase', '未定义基样式')}${paragraph('CycleA', '环样式')}${paragraph('CycleB', '环继承')}
      </w:body></w:document>`,
    });
    const data = await parseDocxBufferInWorker(buffer, { fork: inProcessFork });
    expect(data.blocks).toEqual([
      { kind: 'listItem', ordered: true, level: 0, text: '未定义基样式', marker: '1.' },
      { kind: 'listItem', ordered: true, level: 0, text: '环样式', marker: '2.' },
      { kind: 'listItem', ordered: true, level: 0, text: '环继承', marker: '3.' },
    ]);
  });

  it('resolves style-linked numbering levels through basedOn chain with local style priority', async () => {
    const paragraph = (id: string, text: string) =>
      `<w:p><w:pPr><w:pStyle w:val="${id}"/></w:pPr><w:r><w:t>${text}</w:t></w:r></w:p>`;
    const buffer = await buildZip({
      'word/styles.xml': `<w:styles>
        <w:style w:type="paragraph" w:styleId="Heading1"><w:name w:val="heading 1"/><w:pPr><w:numPr><w:numId w:val="4"/></w:numPr></w:pPr></w:style>
        <w:style w:type="paragraph" w:styleId="Heading2"><w:name w:val="heading 2"/><w:pPr><w:numPr><w:numId w:val="4"/></w:numPr></w:pPr></w:style>
        <w:style w:type="paragraph" w:styleId="Derived"><w:basedOn w:val="Heading2"/></w:style>
        <w:style w:type="paragraph" w:styleId="OwnLinked"><w:basedOn w:val="Heading2"/></w:style>
      </w:styles>`,
      'word/numbering.xml': `<w:numbering>
        <w:abstractNum w:abstractNumId="7">
          <w:lvl w:ilvl="0"><w:start w:val="1"/><w:pStyle w:val="Heading1"/><w:lvlText w:val="%1."/></w:lvl>
          <w:lvl w:ilvl="1"><w:start w:val="1"/><w:pStyle w:val="Heading2"/><w:lvlText w:val="%1.%2."/></w:lvl>
          <w:lvl w:ilvl="2"><w:start w:val="1"/><w:pStyle w:val="OwnLinked"/><w:lvlText w:val="%3)"/></w:lvl>
        </w:abstractNum>
        <w:num w:numId="4"><w:abstractNumId w:val="7"/></w:num>
      </w:numbering>`,
      'word/document.xml': `<w:document><w:body>
        ${paragraph('Heading1', 'Parent')}
        ${paragraph('Derived', 'Child')}
        ${paragraph('Heading1', 'Next')}
        ${paragraph('OwnLinked', 'Local')}
      </w:body></w:document>`,
    });
    const data = await parseDocxBufferInWorker(buffer, { fork: inProcessFork });
    expect(data.blocks).toEqual([
      { kind: 'heading', level: 1, text: '1. Parent' },
      { kind: 'heading', level: 2, text: '1.1. Child' },
      { kind: 'heading', level: 1, text: '2. Next' },
      { kind: 'heading', level: 2, text: '1) Local' },
    ]);
    expect(data.numberingIncomplete).toBeFalsy();
  });

  it('matches style-linked levels through cyclic chains and handles missing or unlinked parents', async () => {
    const paragraph = (id: string, text: string) =>
      `<w:p><w:pPr><w:pStyle w:val="${id}"/></w:pPr><w:r><w:t>${text}</w:t></w:r></w:p>`;
    const buffer = await buildZip({
      'word/styles.xml': `<w:styles>
        <w:style w:type="paragraph" w:styleId="Heading1"><w:name w:val="heading 1"/><w:pPr><w:numPr><w:numId w:val="1"/></w:numPr></w:pPr></w:style>
        <w:style w:type="paragraph" w:styleId="CycleA"><w:basedOn w:val="CycleB"/><w:pPr><w:numPr><w:numId w:val="1"/></w:numPr></w:pPr></w:style>
        <w:style w:type="paragraph" w:styleId="CycleB"><w:basedOn w:val="CycleA"/></w:style>
        <w:style w:type="paragraph" w:styleId="MissingBase"><w:basedOn w:val="Absent"/><w:pPr><w:numPr><w:numId w:val="1"/></w:numPr></w:pPr></w:style>
      </w:styles>`,
      'word/numbering.xml': `<w:numbering>
        <w:abstractNum w:abstractNumId="2">
          <w:lvl w:ilvl="0"><w:start w:val="1"/><w:pStyle w:val="Heading1"/><w:lvlText w:val="%1."/></w:lvl>
          <w:lvl w:ilvl="1"><w:start w:val="1"/><w:pStyle w:val="CycleB"/><w:lvlText w:val="%1.%2."/></w:lvl>
        </w:abstractNum>
        <w:num w:numId="1"><w:abstractNumId w:val="2"/></w:num>
      </w:numbering>`,
      'word/document.xml': `<w:document><w:body>
        ${paragraph('Heading1', 'Root')}
        ${paragraph('CycleA', 'Cyclic')}
        ${paragraph('MissingBase', 'Missing')}
      </w:body></w:document>`,
    });
    const data = await parseDocxBufferInWorker(buffer, { fork: inProcessFork });
    expect(data.blocks).toEqual([
      { kind: 'heading', level: 1, text: '1. Root' },
      { kind: 'listItem', ordered: true, level: 1, text: 'Cyclic', marker: '1.1.' },
      { kind: 'listItem', ordered: true, level: 0, text: 'Missing', marker: '2.' },
    ]);
    expect(data.numberingIncomplete).toBeFalsy();
  });

  it('applies the default paragraph style and its basedOn inheritance when pStyle is omitted', async () => {
    const paragraph = (text: string, properties = '') =>
      `<w:p>${properties ? `<w:pPr>${properties}</w:pPr>` : ''}<w:r><w:t>${text}</w:t></w:r></w:p>`;
    const buffer = await buildZip({
      'word/styles.xml': `<w:styles>
        <w:style w:type="paragraph" w:default="1" w:styleId="DefaultClause"><w:basedOn w:val="NumberedBase"/></w:style>
        <w:style w:type="paragraph" w:styleId="NumberedBase"><w:pPr><w:numPr><w:numId w:val="1"/><w:ilvl w:val="0"/></w:numPr></w:pPr></w:style>
      </w:styles>`,
      'word/numbering.xml': orderedNumbering,
      'word/document.xml': `<w:document><w:body>
        ${paragraph('Default clause')}
        ${paragraph('Disabled clause', '<w:numPr><w:numId w:val="0"/></w:numPr>')}
        ${paragraph('Explicit clause', '<w:numPr><w:numId w:val="1"/><w:ilvl w:val="0"/></w:numPr>')}
      </w:body></w:document>`,
    });
    const data = await parseDocxBufferInWorker(buffer, { fork: inProcessFork });
    expect(data.blocks).toEqual([
      { kind: 'listItem', ordered: true, level: 0, text: 'Default clause', marker: '1.' },
      { kind: 'paragraph', text: 'Disabled clause' },
      { kind: 'listItem', ordered: true, level: 0, text: 'Explicit clause', marker: '2.' },
    ]);
    expect(data.numberingIncomplete).toBeFalsy();
  });

  it('counts self-closing, empty, and whitespace paragraphs inheriting default numbering', async () => {
    const buffer = await buildZip({
      'word/styles.xml': `<w:styles>
        <w:style w:type="paragraph" w:default="1" w:styleId="DefaultClause"><w:pPr><w:numPr><w:numId w:val="1"/><w:ilvl w:val="0"/></w:numPr></w:pPr></w:style>
      </w:styles>`,
      'word/numbering.xml': orderedNumbering,
      'word/document.xml': `<w:document><w:body>
        <w:p/>
        <w:p></w:p>
        <w:p>   </w:p>
        <w:p><w:pPr><w:numPr><w:numId w:val="0"/></w:numPr></w:pPr></w:p>
        <w:p><w:r><w:t>After</w:t></w:r></w:p>
      </w:body></w:document>`,
    });
    const data = await parseDocxBufferInWorker(buffer, { fork: inProcessFork });
    expect(data.blocks).toEqual([
      { kind: 'listItem', ordered: true, level: 0, text: '', marker: '1.' },
      { kind: 'listItem', ordered: true, level: 0, text: '', marker: '2.' },
      { kind: 'listItem', ordered: true, level: 0, text: '', marker: '3.' },
      { kind: 'listItem', ordered: true, level: 0, text: 'After', marker: '4.' },
    ]);
    expect(data.truncated).toBe(false);
    expect(data.numberingIncomplete).toBeFalsy();
  });

  it('keeps unnumbered empty paragraphs omitted and explicit cancellation uncounted', async () => {
    const withoutDefault = await buildZip({
      'word/document.xml': `<w:document><w:body>
        <w:p/>
        <w:p></w:p>
        <w:p>   </w:p>
        <w:p><w:r><w:t>After</w:t></w:r></w:p>
      </w:body></w:document>`,
    });
    expect(await parseDocxBuffer(withoutDefault)).toEqual({
      blocks: [{ kind: 'paragraph', text: 'After' }],
      truncated: false,
    });

    const cancelledDefault = await buildZip({
      'word/styles.xml': `<w:styles>
        <w:style w:type="paragraph" w:default="1" w:styleId="DefaultClause"><w:pPr><w:numPr><w:numId w:val="1"/><w:ilvl w:val="0"/></w:numPr></w:pPr></w:style>
      </w:styles>`,
      'word/numbering.xml': orderedNumbering,
      'word/document.xml': `<w:document><w:body>
        <w:p/>
        <w:p><w:pPr><w:numPr><w:numId w:val="0"/></w:numPr></w:pPr></w:p>
        <w:p><w:r><w:t>After</w:t></w:r></w:p>
      </w:body></w:document>`,
    });
    expect((await parseDocxBuffer(cancelledDefault)).blocks).toEqual([
      { kind: 'listItem', ordered: true, level: 0, text: '', marker: '1.' },
      { kind: 'listItem', ordered: true, level: 0, text: 'After', marker: '2.' },
    ]);
  });

  it('ignores document-default outline levels when classifying headings', async () => {
    const stylesXml = `<w:styles xmlns:w="${wordNamespace}">
      <w:docDefaults>
        <w:pPrDefault><w:pPr><w:outlineLvl w:val="0"/></w:pPr></w:pPrDefault>
      </w:docDefaults>
      <w:style w:type="paragraph" w:default="1" w:styleId="Normal"></w:style>
      <w:style w:type="paragraph" w:styleId="StyledHeading"><w:pPr><w:outlineLvl w:val="1"/></w:pPr></w:style>
    </w:styles>`;
    const buffer = await buildZip({
      'word/styles.xml': stylesXml,
      'word/document.xml': `<w:document><w:body>
        <w:p><w:r><w:t>Body paragraph</w:t></w:r></w:p>
        <w:p><w:pPr><w:outlineLvl w:val="2"/></w:pPr><w:r><w:t>Direct heading</w:t></w:r></w:p>
        <w:p><w:pPr><w:pStyle w:val="StyledHeading"/></w:pPr><w:r><w:t>Style heading</w:t></w:r></w:p>
      </w:body></w:document>`,
    });
    expect((await parseDocxBuffer(buffer)).blocks).toEqual([
      { kind: 'paragraph', text: 'Body paragraph' },
      { kind: 'heading', level: 3, text: 'Direct heading' },
      { kind: 'heading', level: 2, text: 'Style heading' },
    ]);
  });

  it('keeps heading numbering mixed with document-default numbering without default heading classification', async () => {
    const stylesXml = `<w:styles xmlns:w="${wordNamespace}">
      <w:docDefaults>
        <w:pPrDefault><w:pPr>
          <w:numPr><w:numId w:val="1"/><w:ilvl w:val="0"/></w:numPr>
          <w:outlineLvl w:val="0"/>
        </w:pPr></w:pPrDefault>
      </w:docDefaults>
      <w:style w:type="paragraph" w:default="1" w:styleId="Normal"></w:style>
    </w:styles>`;
    const buffer = await buildZip({
      'word/styles.xml': stylesXml,
      'word/numbering.xml': orderedNumbering,
      'word/document.xml': `<w:document><w:body>
        <w:p><w:r><w:t>Body before</w:t></w:r></w:p>
        <w:p><w:pPr><w:outlineLvl w:val="0"/><w:numPr><w:numId w:val="1"/><w:ilvl w:val="0"/></w:numPr></w:pPr><w:r><w:t>Numbered heading</w:t></w:r></w:p>
        <w:p><w:r><w:t>Body after</w:t></w:r></w:p>
      </w:body></w:document>`,
    });
    const data = await parseDocxBuffer(buffer);
    expect(data.blocks).toEqual([
      { kind: 'listItem', ordered: true, level: 0, text: 'Body before', marker: '1.' },
      { kind: 'heading', level: 1, text: '2. Numbered heading' },
      { kind: 'listItem', ordered: true, level: 0, text: 'Body after', marker: '3.' },
    ]);
    expect(data.numberingIncomplete).toBeFalsy();
  });

  it('applies document-default paragraph numbering beneath styles and direct properties', async () => {
    const numberingXml = `<w:numbering xmlns:w="${wordNamespace}">
      <w:abstractNum w:abstractNumId="0"><w:lvl w:ilvl="0"><w:start w:val="1"/><w:lvlText w:val="%1."/></w:lvl></w:abstractNum>
      <w:abstractNum w:abstractNumId="1"><w:lvl w:ilvl="0"><w:start w:val="5"/><w:lvlText w:val="%1."/></w:lvl></w:abstractNum>
      <w:num w:numId="1"><w:abstractNumId w:val="0"/></w:num>
      <w:num w:numId="2"><w:abstractNumId w:val="1"/></w:num>
    </w:numbering>`;
    const stylesXml = `<w:styles xmlns:w="${wordNamespace}">
      <w:docDefaults>
        <w:rPrDefault><w:rPr/></w:rPrDefault>
        <w:pPrDefault><w:pPr><w:numPr><w:numId w:val="1"/><w:ilvl w:val="0"/></w:numPr></w:pPr></w:pPrDefault>
      </w:docDefaults>
      <w:style w:type="paragraph" w:default="1" w:styleId="Normal"></w:style>
      <w:style w:type="paragraph" w:styleId="Base"><w:pPr><w:numPr><w:numId w:val="2"/></w:numPr></w:pPr></w:style>
      <w:style w:type="paragraph" w:styleId="Derived"><w:basedOn w:val="Base"/></w:style>
      <w:style w:type="paragraph" w:styleId="Cleared"><w:basedOn w:val="Base"/><w:pPr><w:numPr><w:numId w:val="0"/></w:numPr></w:pPr></w:style>
    </w:styles>`;
    const paragraph = (text: string, styleId?: string, properties = '') =>
      `<w:p>${styleId || properties ? `<w:pPr>${styleId ? `<w:pStyle w:val="${styleId}"/>` : ''}${properties}</w:pPr>` : ''}<w:r><w:t>${text}</w:t></w:r></w:p>`;
    const buffer = await buildZip({
      'word/numbering.xml': numberingXml,
      'word/styles.xml': stylesXml,
      'word/document.xml': `<w:document><w:body>
        ${paragraph('Default clause')}
        ${paragraph('Cancelled', undefined, '<w:numPr><w:numId w:val="0"/></w:numPr>')}
        <w:p/>
        ${paragraph('Direct override', 'Derived', '<w:numPr><w:numId w:val="1"/><w:ilvl w:val="0"/></w:numPr>')}
        ${paragraph('Style inherited', 'Derived')}
        ${paragraph('Style cleared', 'Cleared')}
      </w:body></w:document>`,
    });
    const data = await parseDocxBuffer(buffer);
    expect(data.blocks).toEqual([
      { kind: 'listItem', ordered: true, level: 0, text: 'Default clause', marker: '1.' },
      { kind: 'paragraph', text: 'Cancelled' },
      { kind: 'listItem', ordered: true, level: 0, text: '', marker: '2.' },
      { kind: 'listItem', ordered: true, level: 0, text: 'Direct override', marker: '3.' },
      { kind: 'listItem', ordered: true, level: 0, text: 'Style inherited', marker: '5.' },
      { kind: 'paragraph', text: 'Style cleared' },
    ]);
    expect(data.truncated).toBe(false);
    expect(data.numberingIncomplete).toBeFalsy();
  });

  it('distinguishes skipped style metadata from missing styles in numbering completeness', async () => {
    const stylesXml = `<w:styles>
      <w:style w:type="paragraph" w:styleId="Styled"><w:pPr><w:numPr><w:numId w:val="1"/></w:numPr></w:pPr></w:style>${' '.repeat(600)}</w:styles>`;
    const documentXml = `<w:document><w:body>
      <w:p><w:pPr><w:pStyle w:val="Styled"/></w:pPr><w:r><w:t>Styled clause</w:t></w:r></w:p>
      <w:p><w:pPr><w:numPr><w:numId w:val="1"/></w:numPr></w:pPr><w:r><w:t>Direct clause</w:t></w:r></w:p>
    </w:body></w:document>`;
    const skippedBuffer = await buildZip({
      'word/styles.xml': stylesXml,
      'word/numbering.xml': orderedNumbering,
      'word/document.xml': documentXml,
    });
    const missingBuffer = await buildZip({
      'word/numbering.xml': orderedNumbering,
      'word/document.xml': documentXml,
    });
    const metadataXmlLimit = Buffer.byteLength(orderedNumbering) + 32;
    expect(Buffer.byteLength(stylesXml)).toBeGreaterThan(metadataXmlLimit);
    const skippedData = await parseDocxBuffer(skippedBuffer, { metadataXmlLimit });
    expect(skippedData).toEqual({
      blocks: [
        { kind: 'paragraph', text: 'Styled clause' },
        { kind: 'listItem', ordered: true, level: 0, text: 'Direct clause', marker: '1.' },
      ],
      truncated: false,
      numberingIncomplete: true,
    });
    const missingData = await parseDocxBuffer(missingBuffer, { metadataXmlLimit });
    expect(missingData).toEqual({
      blocks: [
        { kind: 'paragraph', text: 'Styled clause' },
        { kind: 'listItem', ordered: true, level: 0, text: 'Direct clause', marker: '1.' },
      ],
      truncated: false,
    });
  });

  it('ignores non-paragraph default styles and documents without styles.xml', async () => {
    const paragraph = (text: string, properties = '') =>
      `<w:p>${properties ? `<w:pPr>${properties}</w:pPr>` : ''}<w:r><w:t>${text}</w:t></w:r></w:p>`;
    const documentXml = `<w:document><w:body>
      ${paragraph('Plain clause')}
      ${paragraph('Direct clause', '<w:numPr><w:numId w:val="1"/></w:numPr>')}
    </w:body></w:document>`;
    const withCharacterDefault = await buildZip({
      'word/styles.xml': `<w:styles>
        <w:style w:type="character" w:default="1" w:styleId="CharacterDefault"><w:pPr><w:numPr><w:numId w:val="1"/></w:numPr></w:pPr></w:style>
      </w:styles>`,
      'word/numbering.xml': orderedNumbering,
      'word/document.xml': documentXml,
    });
    const withoutStyles = await buildZip({
      'word/numbering.xml': orderedNumbering,
      'word/document.xml': documentXml,
    });
    for (const buffer of [withCharacterDefault, withoutStyles]) {
      const data = await parseDocxBufferInWorker(buffer, { fork: inProcessFork });
      expect(data.blocks).toEqual([
        { kind: 'paragraph', text: 'Plain clause' },
        { kind: 'listItem', ordered: true, level: 0, text: 'Direct clause', marker: '1.' },
      ]);
      expect(data.numberingIncomplete).toBeFalsy();
    }
  });

  it('falls back to the numbered default paragraph style when an explicit style is unresolved', async () => {
    const buffer = await buildZip({
      'word/styles.xml': `<w:styles>
        <w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/><w:pPr><w:numPr><w:numId w:val="1"/><w:ilvl w:val="0"/></w:numPr></w:pPr></w:style>
      </w:styles>`,
      'word/numbering.xml': orderedNumbering,
      'word/document.xml': `<w:document><w:body>
        <w:p><w:pPr><w:pStyle w:val="Missing"/></w:pPr><w:r><w:t>First clause</w:t></w:r></w:p>
        <w:p><w:pPr><w:numPr><w:numId w:val="1"/></w:numPr></w:pPr><w:r><w:t>Second clause</w:t></w:r></w:p>
      </w:body></w:document>`,
    });
    const data = await parseDocxBufferInWorker(buffer, { fork: inProcessFork });
    expect(data).toEqual({
      blocks: [
        { kind: 'listItem', ordered: true, level: 0, text: 'First clause', marker: '1.' },
        { kind: 'listItem', ordered: true, level: 0, text: 'Second clause', marker: '2.' },
      ],
      truncated: false,
    });
  });

  it('limits unresolved style fallback to paragraph defaults while preserving explicit styles and direct overrides', async () => {
    const paragraph = (text: string, styleId?: string, extra = '') =>
      `<w:p>${styleId || extra ? `<w:pPr>${styleId ? `<w:pStyle w:val="${styleId}"/>` : ''}${extra}</w:pPr>` : ''}<w:r><w:t>${text}</w:t></w:r></w:p>`;
    const numberingXml = `<w:numbering xmlns:w="${wordNamespace}">
      <w:abstractNum w:abstractNumId="0"><w:lvl w:ilvl="0"><w:start w:val="1"/><w:numFmt w:val="decimal"/><w:lvlText w:val="%1."/></w:lvl></w:abstractNum>
      <w:abstractNum w:abstractNumId="1"><w:lvl w:ilvl="0"><w:start w:val="5"/><w:numFmt w:val="decimal"/><w:lvlText w:val="%1)"/></w:lvl></w:abstractNum>
      <w:num w:numId="1"><w:abstractNumId w:val="0"/></w:num>
      <w:num w:numId="2"><w:abstractNumId w:val="1"/></w:num>
    </w:numbering>`;
    const buffer = await buildZip({
      'word/styles.xml': `<w:styles>
        <w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:pPr><w:numPr><w:numId w:val="1"/><w:ilvl w:val="0"/></w:numPr></w:pPr></w:style>
        <w:style w:type="paragraph" w:styleId="Explicit"><w:pPr><w:numPr><w:numId w:val="2"/><w:ilvl w:val="0"/></w:numPr></w:pPr></w:style>
        <w:style w:type="paragraph" w:styleId="Plain"><w:name w:val="Plain"/></w:style>
        <w:style w:type="character" w:styleId="CharacterOnly"><w:pPr><w:numPr><w:numId w:val="2"/><w:ilvl w:val="0"/></w:numPr></w:pPr></w:style>
      </w:styles>`,
      'word/numbering.xml': numberingXml,
      'word/document.xml': `<w:document><w:body>
        ${paragraph('Missing', 'Missing')}
        ${paragraph('Explicit', 'Explicit')}
        ${paragraph('Plain', 'Plain')}
        ${paragraph('Character only', 'CharacterOnly')}
        ${paragraph('Cancelled', 'Missing', '<w:numPr><w:numId w:val="0"/></w:numPr>')}
        ${paragraph('Omitted')}
        ${paragraph('Direct override', 'Missing', '<w:numPr><w:numId w:val="1"/><w:ilvl w:val="0"/></w:numPr>')}
        ${paragraph('Missing heading', 'Heading2')}
      </w:body></w:document>`,
    });
    const data = await parseDocxBufferInWorker(buffer, { fork: inProcessFork });
    expect(data.blocks).toEqual([
      { kind: 'listItem', ordered: true, level: 0, text: 'Missing', marker: '1.' },
      { kind: 'listItem', ordered: true, level: 0, text: 'Explicit', marker: '5)' },
      { kind: 'paragraph', text: 'Plain' },
      { kind: 'listItem', ordered: true, level: 0, text: 'Character only', marker: '2.' },
      { kind: 'paragraph', text: 'Cancelled' },
      { kind: 'listItem', ordered: true, level: 0, text: 'Omitted', marker: '3.' },
      { kind: 'listItem', ordered: true, level: 0, text: 'Direct override', marker: '4.' },
      { kind: 'heading', level: 2, text: '5. Missing heading' },
    ]);
    expect(data.numberingIncomplete).toBeFalsy();

    const documentDefaultBuffer = await buildZip({
      'word/styles.xml': `<w:styles>
        <w:docDefaults><w:pPrDefault><w:pPr><w:numPr><w:numId w:val="1"/><w:ilvl w:val="0"/></w:numPr></w:pPr></w:pPrDefault></w:docDefaults>
        <w:style w:type="paragraph" w:default="1" w:styleId="Normal"/>
      </w:styles>`,
      'word/numbering.xml': numberingXml,
      'word/document.xml': `<w:document><w:body>
        ${paragraph('Document default', 'Missing')}
        ${paragraph('Direct default override', 'Missing', '<w:numPr><w:numId w:val="1"/></w:numPr>')}
        ${paragraph('Cancelled default', 'Missing', '<w:numPr><w:numId w:val="0"/></w:numPr>')}
      </w:body></w:document>`,
    });
    expect((await parseDocxBuffer(documentDefaultBuffer)).blocks).toEqual([
      { kind: 'listItem', ordered: true, level: 0, text: 'Document default', marker: '1.' },
      { kind: 'listItem', ordered: true, level: 0, text: 'Direct default override', marker: '2.' },
      { kind: 'paragraph', text: 'Cancelled default' },
    ]);

    const withoutDefaultBuffer = await buildZip({
      'word/styles.xml': `<w:styles>
        <w:style w:type="paragraph" w:styleId="Other"><w:pPr><w:numPr><w:numId w:val="2"/></w:numPr></w:pPr></w:style>
      </w:styles>`,
      'word/numbering.xml': numberingXml,
      'word/document.xml': `<w:document><w:body>
        ${paragraph('Unresolved plain', 'Missing')}
        ${paragraph('Direct missing', 'Missing', '<w:numPr><w:numId w:val="1"/></w:numPr>')}
        ${paragraph('Named heading', 'Heading2')}
      </w:body></w:document>`,
    });
    expect((await parseDocxBuffer(withoutDefaultBuffer)).blocks).toEqual([
      { kind: 'paragraph', text: 'Unresolved plain' },
      { kind: 'listItem', ordered: true, level: 0, text: 'Direct missing', marker: '1.' },
      { kind: 'heading', level: 2, text: 'Named heading' },
    ]);

    const withoutStylesBuffer = await buildZip({
      'word/numbering.xml': numberingXml,
      'word/document.xml': `<w:document><w:body>
        ${paragraph('No styles plain', 'Missing')}
        ${paragraph('No styles direct', 'Missing', '<w:numPr><w:numId w:val="1"/></w:numPr>')}
      </w:body></w:document>`,
    });
    expect((await parseDocxBuffer(withoutStylesBuffer)).blocks).toEqual([
      { kind: 'paragraph', text: 'No styles plain' },
      { kind: 'listItem', ordered: true, level: 0, text: 'No styles direct', marker: '1.' },
    ]);
  });

  it('resolves numeric heading styles and style-only numbering without guessing from IDs', async () => {
    const paragraph = (id: string, text: string, extra = '') =>
      `<w:p><w:pPr><w:pStyle w:val="${id}"/>${extra}</w:pPr><w:r><w:t>${text}</w:t></w:r></w:p>`;
    const buffer = await buildZip({
      'word/styles.xml': `<w:styles>
        <w:style w:type="paragraph" w:styleId="1"><w:name w:val="heading 1"/></w:style>
        <w:style w:type="paragraph" w:styleId="2"><w:name w:val="章节"/><w:pPr><w:outlineLvl w:val="1"/></w:pPr></w:style>
        <w:style w:type="paragraph" w:styleId="3"><w:name w:val="正文"/></w:style>
        <w:style w:type="paragraph" w:styleId="ListBullet"><w:pPr><w:numPr><w:numId w:val="4"/></w:numPr></w:pPr></w:style>
      </w:styles>`,
      'word/document.xml': `<w:document><w:body>
        ${paragraph('1', '第一章')}${paragraph('2', '第一节')}${paragraph('3', '说明')}
        ${paragraph('ListBullet', '要点')}${paragraph('ListBullet', '取消编号', '<w:numPr><w:numId w:val="0"/></w:numPr>')}
      </w:body></w:document>`,
    });
    const data = await parseDocxBufferInWorker(buffer, { fork: inProcessFork });
    expect(data.blocks).toEqual([
      { kind: 'heading', level: 1, text: '第一章' },
      { kind: 'heading', level: 2, text: '第一节' },
      { kind: 'paragraph', text: '说明' },
      { kind: 'listItem', ordered: false, level: 0, text: '要点' },
      { kind: 'paragraph', text: '取消编号' },
    ]);
  });

  afterAll(() => {
    _testHooks.terminateActiveWorker();
  });

  it('extracts headings, paragraphs, lists, and tables from a docx archive', async () => {
    const buffer = await buildSampleDocx();
    const data = await readDocxPreview({ filePath: ABS }, makeDeps(buffer));
    expect(data).toEqual({
      blocks: [
        { kind: 'heading', level: 1, text: 'Project Report' },
        { kind: 'paragraph', text: 'Summary & next steps' },
        { kind: 'listItem', ordered: true, level: 0, text: 'First item', marker: '1.' },
        { kind: 'listItem', ordered: false, level: 1, text: 'Nested bullet' },
        {
          kind: 'table',
          rows: [
            ['Region', 'Amount'],
            ['East', '48000'],
          ],
        },
        { kind: 'paragraph', text: 'Thanks' },
      ],
      truncated: false,
    });
  });

  it('ignores embedded objects, deleted text, field codes, and text boxes while keeping run order', async () => {
    const documentXml = `<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:mc="http://schemas.openxmlformats.org/markup-compatibility/2006">
  <w:body>
    <w:p>
      <w:r><w:t xml:space="preserve">Hello </w:t></w:r>
      <w:del><w:r><w:delText>removed</w:delText></w:r></w:del>
      <w:r><w:instrText>HYPERLINK "https://example.invalid"</w:instrText></w:r>
      <w:r><w:t>${xmlEscape('world')}</w:t></w:r>
      <w:r><w:drawing><w:txbxContent><w:p><w:r><w:t>textbox</w:t></w:r></w:p></w:txbxContent></w:drawing></w:r>
    </w:p>
    <w:p><w:pPr><w:pStyle w:val="Heading2"/></w:pPr><w:r><w:t>Section</w:t></w:r></w:p>
    <w:p><w:pPr><w:outlineLvl w:val="2"/></w:pPr><w:r><w:t>Subsection</w:t></w:r></w:p>
  </w:body>
</w:document>`;
    const buffer = await buildZip({ 'word/document.xml': documentXml });
    const data = await parseDocxBufferInWorker(buffer, { fork: inProcessFork });
    expect(data.blocks).toEqual([
      { kind: 'paragraph', text: 'Hello world' },
      { kind: 'heading', level: 2, text: 'Section' },
      { kind: 'heading', level: 3, text: 'Subsection' },
    ]);
    expect(data.truncated).toBe(false);
  });

  it('rejects invalid params, disallowed paths, and oversized files without parsing', async () => {
    const valid = await buildSampleDocx();
    expect(await codeOf(readDocxPreview(null, makeDeps(valid)))).toBe('INVALID_PARAMS');
    expect(
      await codeOf(readDocxPreview({ filePath: 'relative.docx' }, makeDeps(valid))),
    ).toBe('INVALID_PARAMS');
    expect(
      await codeOf(
        readDocxPreview({ filePath: ABS }, makeDeps(valid, { isPathAllowed: () => false })),
      ),
    ).toBe('PERMISSION_DENIED');
    const largeStat = fakeStat(30 * 1024 * 1024 + 1);
    const oversized = await codeOf(
      readDocxPreview(
        { filePath: ABS },
        makeDeps(valid, {
          stat: async () => largeStat,
          open: async () => ({
            stat: async () => largeStat,
            read: async () => ({ bytesRead: 0 }),
            close: async () => undefined,
          }),
        }),
      ),
    );
    expect(oversized).toBe('PRECONDITION_FAILED');
  });

  it('returns controlled errors for non-zip, corrupt, incomplete, and path-traversal archives', async () => {
    expect(
      await codeOf(readDocxPreview({ filePath: ABS }, makeDeps(Buffer.from('not-a-zip')))),
    ).toBe('INVALID_PARAMS');

    const corruptZip = Buffer.from(await buildZip({ 'word/document.xml': '<w:document><w:body>' }));
    corruptZip[corruptZip.length - 30] ^= 0xff;
    expect(await codeOf(parseDocxBufferInWorker(corruptZip, { fork: inProcessFork }))).toBe(
      'INVALID_PARAMS',
    );

    const missingDocument = await buildZip({ 'word/styles.xml': '<w:styles/>' });
    expect(await codeOf(parseDocxBufferInWorker(missingDocument, { fork: inProcessFork }))).toBe(
      'INVALID_PARAMS',
    );

    const missingBody = await buildZip({ 'word/document.xml': '<w:document><w:p/></w:document>' });
    expect(await codeOf(parseDocxBufferInWorker(missingBody, { fork: inProcessFork }))).toBe(
      'INVALID_PARAMS',
    );

    const traversal = await buildZip({
      'word/document.xml': '<w:document><w:body/></w:document>',
      'xx/evil.txt': 'payload',
    });
    expect(
      await codeOf(
        parseDocxBufferInWorker(patchZipEntryName(traversal, 'xx/evil.txt', '../evil.txt'), {
          fork: inProcessFork,
        }),
      ),
    ).toBe('INVALID_PARAMS');
  });

  it('rejects archives with abnormal compression ratios or too many entries', async () => {
    const ratioBomb = await buildZip({
      'word/document.xml': '<w:document><w:body/></w:document>',
      'word/media/pad.bin': 'A'.repeat(2 * 1024 * 1024),
    });
    expect(await codeOf(parseDocxBufferInWorker(ratioBomb, { fork: inProcessFork }))).toBe(
      'PRECONDITION_FAILED',
    );

    const files: Record<string, string> = {
      'word/document.xml': '<w:document><w:body/></w:document>',
    };
    for (let i = 0; i < 4097; i += 1) files[`word/media/${i}.txt`] = '';
    const tooManyEntries = await buildZip(files);
    expect(await codeOf(parseDocxBufferInWorker(tooManyEntries, { fork: inProcessFork }))).toBe(
      'PRECONDITION_FAILED',
    );
  });

  it('allows small repetitive documents whose compression ratio exceeds 100', async () => {
    const rowXml =
      '<w:tr>' +
      ['Item', 'Active', 'Standard', 'OK']
        .map((cell) => `<w:tc><w:p><w:r><w:t>${cell}</w:t></w:r></w:p></w:tc>`)
        .join('') +
      '</w:tr>';
    const buffer = await buildZip({
      'word/document.xml': `<w:document><w:body><w:tbl>${rowXml.repeat(200)}</w:tbl></w:body></w:document>`,
    });
    const data = await parseDocxBufferInWorker(buffer, { fork: inProcessFork });
    expect(data.truncated).toBe(false);
    expect(data.blocks).toHaveLength(1);
    expect(data.blocks[0]).toEqual({
      kind: 'table',
      rows: Array.from({ length: 200 }, () => ['Item', 'Active', 'Standard', 'OK']),
    });
  });

  it('returns an empty block list for a self-closing empty body element', async () => {
    const buffer = await buildZip({
      'word/document.xml': '<w:document><w:body/></w:document>',
    });
    const data = await parseDocxBufferInWorker(buffer, { fork: inProcessFork });
    expect(data).toEqual({ blocks: [], truncated: false });
  });

  it('rejects forged size headers without inflating the document past its limit', async () => {
    warn.mockClear();
    const bomb = buildDocxWithForgedDocumentSize(30 * 1024 * 1024, 1000);
    expect(bomb.byteLength).toBeLessThan(1024 * 1024);
    expect(await codeOf(parseDocxBufferInWorker(bomb, { fork: inProcessFork }))).toBe(
      'PRECONDITION_FAILED',
    );
    expect(warn).not.toHaveBeenCalled();
  });

  async function previewBody(body: string) {
    const zip = new JSZip();
    zip.file('word/document.xml', `<w:document><w:body>${body}</w:body></w:document>`);
    const bytes = await zip.generateAsync({ type: 'uint8array', compression: 'STORE' });
    return parseDocxBufferInWorker(bytes, { fork: inProcessFork });
  }

  it.each(['br', 'cr', 'tab', 'noBreakHyphen'])('bounds repeated w:%s entries', async (tag) => {
    const controls = `<w:${tag}/>`.repeat(500_000);
    const data = await previewBody(`<w:p><w:r><w:t>A</w:t>${controls}<w:t>B</w:t></w:r></w:p>`);
    expect(data.truncated).toBe(true);
    const expected = tag === 'noBreakHyphen' ? `A${'\u2011'.repeat(49_999)}` : 'A';
    expect(data.blocks).toEqual([{ kind: 'paragraph', text: expected }]);
  });

  it('bounds empty cells across tables and only truncates when another cell is encountered', async () => {
    const cell = '<w:tc><w:p/></w:tc>';
    const row = `<w:tr>${cell.repeat(50)}</w:tr>`;
    const first = `<w:tbl>${row.repeat(499)}</w:tbl>`;
    const full = `${first}<w:tbl>${row}</w:tbl>`;
    expect((await previewBody(full)).truncated).toBe(false);
    const data = await previewBody(`${full}<w:tbl><w:tr>${cell}</w:tr></w:tbl>`);
    expect(data.truncated).toBe(true);
    expect(data.blocks).toHaveLength(2);
    expect(data.blocks[1]).toEqual({ kind: 'table', rows: [Array(50).fill('')] });
  });

  it('counts inline controls and cell paragraph separators toward the character limit', async () => {
    const prefix = 'A'.repeat(499_994);
    const data = await previewBody(
      `<w:tbl><w:tr><w:tc><w:p><w:r><w:t>${prefix}</w:t><w:tab/><w:t>B</w:t></w:r></w:p>` +
        '<w:p><w:r><w:t>C</w:t><w:br/><w:t>DE</w:t></w:r></w:p></w:tc></w:tr></w:tbl>',
    );
    expect(data.truncated).toBe(true);
    expect(data.blocks).toEqual([{ kind: 'table', rows: [[`${prefix}\tB\nC\nD`]] }]);
  });

  it('rejects an unclosed paragraph inside a table cell', async () => {
    const body = '<w:tbl><w:tr><w:tc><w:p><w:r><w:t>X</w:t></w:r></w:tc></w:tr></w:tbl>';
    expect(await codeOf(previewBody(body))).toBe('INVALID_PARAMS');
  });

  it.each(['<w:t>oops', '<w:tab ', '<w:br>', '<w:t>oops</w:r><w:r><w:t>next</w:t>'])(
    'rejects malformed run content %s and still previews the next document',
    async (content) => {
      expect(await codeOf(previewBody(`<w:p><w:r>${content}</w:r></w:p>`))).toBe('INVALID_PARAMS');
      expect(await previewBody('<w:p><w:r><w:t>OK</w:t></w:r></w:p>')).toEqual({
        blocks: [{ kind: 'paragraph', text: 'OK' }],
        truncated: false,
      });
    },
  );

  it('truncates large document output at bounded block text limits', async () => {
    let seed = 0x12345678;
    const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
    const nextChar = () => {
      seed = (seed * 1664525 + 1013904223) >>> 0;
      return alphabet[seed % alphabet.length];
    };
    const paragraphs = Array.from({ length: 40 }, (_, index) => {
      let text = '';
      for (let i = 0; i < 20_000; i += 1) text += nextChar();
      return `<w:p><w:r><w:t>${index}:${text}</w:t></w:r></w:p>`;
    }).join('');
    const buffer = await buildZip({
      'word/document.xml': `<w:document><w:body>${paragraphs}</w:body></w:document>`,
    });
    const data = await parseDocxBufferInWorker(buffer, { fork: inProcessFork });
    expect(data.truncated).toBe(true);
    expect(data.blocks.length).toBeLessThan(40);
    const totalChars = data.blocks.reduce((sum, block) => {
      if (block.kind === 'table') return sum;
      return sum + block.text.length;
    }, 0);
    expect(totalChars).toBeLessThanOrEqual(500_000);
  });

  it('forks the packaged preview entry with a restricted environment, heap limit, and stdio', async () => {
    const buffer = await buildSampleDocx();
    const calls: Array<{
      entry: string;
      args: string[] | undefined;
      options: Record<string, unknown> | undefined;
    }> = [];
    const forkSpy = vi
      .spyOn(utilityProcess, 'fork')
      .mockImplementation(((entry: string, args?: string[], options?: Record<string, unknown>) => {
        calls.push({ entry, args, options });
        return asChild(new FakeChild()) as never;
      }) as typeof utilityProcess.fork);
    const previous = process.env.DOCX_PREVIEW_TEST_TOKEN;
    process.env.DOCX_PREVIEW_TEST_TOKEN = 'secret';
    try {
      const data = await readDocxPreview(
        { filePath: ABS },
        makeDeps(buffer, { fork: undefined }),
      );
      expect(data.blocks[0]).toEqual({ kind: 'heading', level: 1, text: 'Project Report' });
    } finally {
      if (previous === undefined) delete process.env.DOCX_PREVIEW_TEST_TOKEN;
      else process.env.DOCX_PREVIEW_TEST_TOKEN = previous;
      forkSpy.mockRestore();
    }

    expect(calls).toHaveLength(1);
    expect(calls[0].entry).toBe(
      path.join(process.cwd(), 'src', 'main', 'docxPreviewUtilityProcess.js'),
    );
    expect(calls[0].args).toEqual([]);
    const options = calls[0].options as {
      env: Record<string, string | undefined>;
      cwd: string;
      execArgv: string[];
      stdio: string;
      serviceName: string;
    };
    expect(options.cwd).toBe(os.tmpdir());
    expect(options.execArgv).toEqual(['--max-old-space-size=128', '--max-semi-space-size=8']);
    expect(options.stdio).toBe('ignore');
    expect(options.serviceName).toBe('cindy-docx-preview');
    expect(options.env.DOCX_PREVIEW_TEST_TOKEN).toBeUndefined();
    for (const key of Object.keys(options.env)) {
      expect(['PATH', 'SystemRoot', 'WINDIR', 'TMPDIR', 'TEMP', 'TMP', 'LANG', 'LC_ALL']).toContain(
        key,
      );
    }
  });

  it('keeps the worker queue capped at four previews and serves later documents after drain', async () => {
    const buffer = await buildSampleDocx();
    const children: FakeChild[] = [];
    const fork = () => {
      const child = new FakeChild(false);
      children.push(child);
      return asChild(child);
    };
    const pending = Array.from({ length: 4 }, () =>
      parseDocxBufferInWorker(new Uint8Array(buffer), { fork }),
    );
    const outcomes = pending.map(codeOf);
    expect(await codeOf(parseDocxBufferInWorker(new Uint8Array(buffer), { fork }))).toBe(
      'PRECONDITION_FAILED',
    );
    for (let index = 0; index < 4; index += 1) {
      await vi.waitFor(() => expect(children).toHaveLength(index + 1));
      const child = children[index];
      await vi.waitFor(() => expect(child.posted).toHaveLength(1));
      const posted = child.posted[0] as { id: number };
      child.emit('message', {
        id: posted.id,
        error: { code: 'INVALID_PARAMS', message: '[INVALID_PARAMS] drained' },
      });
    }
    expect(await Promise.all(outcomes)).toEqual([
      'INVALID_PARAMS',
      'INVALID_PARAMS',
      'INVALID_PARAMS',
      'INVALID_PARAMS',
    ]);
    const next = await parseDocxBufferInWorker(buffer, { fork: inProcessFork });
    expect(next.blocks[0]).toEqual({ kind: 'heading', level: 1, text: 'Project Report' });
  });

  it('reserves preview capacity before reading and rejects busy retries without file I/O', async () => {
    const buffer = await buildSampleDocx();
    const pendingOpens = Array.from({ length: 5 }, () =>
      Promise.withResolvers<FileHandleLike>(),
    );
    let openCalls = 0;
    const deps = makeDeps(buffer, {
      fork: inProcessFork,
      open: () => {
        const index = openCalls;
        openCalls += 1;
        return index < pendingOpens.length
          ? pendingOpens[index].promise
          : Promise.resolve(readableHandle(buffer));
      },
    });
    const active = pendingOpens.slice(0, 4).map(() => readDocxPreview({ filePath: ABS }, deps));
    await vi.waitFor(() => expect(openCalls).toBe(4));
    for (let i = 0; i < 8; i += 1) {
      expect(await codeOf(readDocxPreview({ filePath: ABS }, deps))).toBe('PRECONDITION_FAILED');
    }
    expect(openCalls).toBe(4);

    pendingOpens[0].resolve(readableHandle(buffer));
    const firstData = await active[0];
    expect(firstData.blocks[0]).toEqual({
      kind: 'heading',
      level: 1,
      text: 'Project Report',
    });
    expect(openCalls).toBe(4);

    const next = readDocxPreview({ filePath: ABS }, deps);
    await vi.waitFor(() => expect(openCalls).toBe(5));
    expect(await codeOf(readDocxPreview({ filePath: ABS }, deps))).toBe('PRECONDITION_FAILED');
    expect(openCalls).toBe(5);
    for (let i = 1; i < pendingOpens.length; i += 1) {
      pendingOpens[i].resolve(readableHandle(buffer));
    }
    await expect(Promise.all([...active.slice(1), next])).resolves.toHaveLength(4);
    expect(openCalls).toBe(5);
  });

  it('releases reserved preview capacity after read, parse, timeout, fork, and child failures', async () => {
    const buffer = await buildSampleDocx();
    const readFailure = makeDeps(buffer, {
      fork: inProcessFork,
      open: async () => ({
        stat: async () => fakeStat(buffer.byteLength),
        read: async () => {
          throw new Error('read failed');
        },
        close: async () => undefined,
      }),
    });
    expect(await codeOf(readDocxPreview({ filePath: ABS }, readFailure))).toBe('INTERNAL');
    expect(
      await codeOf(
        readDocxPreview(
          { filePath: ABS },
          makeDeps(buffer, { fork: inProcessFork, isPathAllowed: () => false }),
        ),
      ),
    ).toBe('PERMISSION_DENIED');
    expect(
      await codeOf(
        readDocxPreview(
          { filePath: ABS },
          makeDeps(buffer, {
            fork: inProcessFork,
            realpath: async () => {
              throw new Error('missing');
            },
          }),
        ),
      ),
    ).toBe('NOT_FOUND');
    await expect(
      readDocxPreview(
        { filePath: ABS },
        makeDeps(buffer, {
          parseDocx: async () => {
            throw new Error('parse failed');
          },
        }),
      ),
    ).rejects.toThrow('parse failed');

    vi.useFakeTimers();
    try {
      const child = new FakeChild(false);
      const pending = readDocxPreview(
        { filePath: ABS },
        makeDeps(buffer, { fork: () => asChild(child), timeoutMs: 500 }),
      );
      const outcome = codeOf(pending);
      await vi.advanceTimersByTimeAsync(0);
      expect(child.posted).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(500);
      expect(await outcome).toBe('PRECONDITION_FAILED');
      expect(child.killCalls).toBe(1);
    } finally {
      vi.useRealTimers();
    }

    expect(
      await codeOf(
        readDocxPreview(
          { filePath: ABS },
          makeDeps(buffer, {
            fork: () => {
              throw Object.assign(new Error('fork failed'), { code: 'EACCES' });
            },
          }),
        ),
      ),
    ).toBe('INTERNAL');
    for (const kind of ['error', 'exit'] as const) {
      const child = new FakeChild(false);
      const pending = readDocxPreview(
        { filePath: ABS },
        makeDeps(buffer, { fork: () => asChild(child) }),
      );
      const outcome = codeOf(pending);
      await vi.waitFor(() => expect(child.posted).toHaveLength(1));
      if (kind === 'error') child.emit('error', 'FatalError', '', '');
      else child.emit('exit', 134);
      expect(await outcome).toBe('INTERNAL');
    }
    const sendChild = new FakeChild(false);
    sendChild.postMessage = () => {
      throw Object.assign(new Error('send failed'), { code: 'EPIPE' });
    };
    expect(
      await codeOf(
        readDocxPreview(
          { filePath: ABS },
          makeDeps(buffer, { fork: () => asChild(sendChild) }),
        ),
      ),
    ).toBe('INTERNAL');

    const pendingOpens = Array.from({ length: 4 }, () =>
      Promise.withResolvers<FileHandleLike>(),
    );
    let openCalls = 0;
    const fullDeps = makeDeps(buffer, {
      fork: inProcessFork,
      open: () => {
        const index = openCalls;
        openCalls += 1;
        return pendingOpens[index].promise;
      },
    });
    const active = pendingOpens.map(() => readDocxPreview({ filePath: ABS }, fullDeps));
    await vi.waitFor(() => expect(openCalls).toBe(4));
    for (const pending of pendingOpens) pending.resolve(readableHandle(buffer));
    await expect(Promise.all(active)).resolves.toHaveLength(4);
  });

  it('shares preview capacity between direct parsing and file entry and recovers after failures', async () => {
    const buffer = await buildSampleDocx();
    const children: FakeChild[] = [];
    const fork = () => {
      const child = new FakeChild(false);
      children.push(child);
      return asChild(child);
    };
    const pendingOpens = Array.from({ length: 2 }, () =>
      Promise.withResolvers<FileHandleLike>(),
    );
    let openCalls = 0;
    const deps = makeDeps(buffer, {
      fork: inProcessFork,
      open: () => pendingOpens[openCalls++].promise,
    });
    const files = pendingOpens.map(() => readDocxPreview({ filePath: ABS }, deps));
    await vi.waitFor(() => expect(openCalls).toBe(2));
    const direct = Array.from({ length: 2 }, () =>
      parseDocxBufferInWorker(new Uint8Array(buffer), { fork }),
    );
    const directOutcomes = direct.map(codeOf);
    await vi.waitFor(() => expect(children).toHaveLength(1));
    expect(await codeOf(readDocxPreview({ filePath: ABS }, deps))).toBe('PRECONDITION_FAILED');
    expect(openCalls).toBe(2);
    for (let i = 0; i < 2; i += 1) {
      await vi.waitFor(() => expect(children).toHaveLength(i + 1));
      const child = children[i];
      await vi.waitFor(() => expect(child.posted).toHaveLength(1));
      const posted = child.posted[0] as { id: number };
      child.emit('message', {
        id: posted.id,
        error: { code: 'INVALID_PARAMS', message: '[INVALID_PARAMS] failed' },
      });
    }
    expect(await Promise.all(directOutcomes)).toEqual(['INVALID_PARAMS', 'INVALID_PARAMS']);

    const retried = Array.from({ length: 2 }, () =>
      parseDocxBufferInWorker(new Uint8Array(buffer), { fork }),
    );
    const retriedOutcomes = retried.map(codeOf);
    const selfReserved = {
      fork: () => {
        throw new Error('should not fork while full');
      },
      reserved: true,
    };
    const reservedAttempt = codeOf(parseDocxBufferInWorker(buffer, selfReserved));
    for (let i = 2; i < 4; i += 1) {
      await vi.waitFor(() => expect(children).toHaveLength(i + 1));
      const child = children[i];
      await vi.waitFor(() => expect(child.posted).toHaveLength(1));
      const posted = child.posted[0] as { id: number };
      child.emit('message', {
        id: posted.id,
        error: { code: 'INVALID_PARAMS', message: '[INVALID_PARAMS] failed' },
      });
    }
    expect(await Promise.all(retriedOutcomes)).toEqual(['INVALID_PARAMS', 'INVALID_PARAMS']);
    for (const pending of pendingOpens) pending.resolve(readableHandle(buffer));
    await expect(Promise.all(files)).resolves.toHaveLength(2);
    expect(await reservedAttempt).toBe('PRECONDITION_FAILED');
  });

  it('fails the current preview on timeout, kills the child, and serves the next document', async () => {
    const buffer = await buildSampleDocx();
    const child = new FakeChild(false);
    vi.useFakeTimers();
    try {
      const pending = readDocxPreview(
        { filePath: ABS },
        makeDeps(buffer, { fork: () => asChild(child), timeoutMs: 500 }),
      );
      const outcome = codeOf(pending);
      await vi.advanceTimersByTimeAsync(0);
      expect(child.posted).toHaveLength(1);
      expect(child.killCalls).toBe(0);
      await vi.advanceTimersByTimeAsync(500);
      expect(await outcome).toBe('PRECONDITION_FAILED');
      expect(child.killCalls).toBe(1);
    } finally {
      vi.useRealTimers();
    }

    const next = await readDocxPreview({ filePath: ABS }, makeDeps(buffer));
    expect(next.blocks[0]).toEqual({ kind: 'heading', level: 1, text: 'Project Report' });
  });

  it.each(['error', 'exit'] as const)(
    'fails the current preview when the child emits %s and starts a new child for the next document',
    async (event) => {
      const buffer = await buildSampleDocx();
      const child = new FakeChild(false);
      let forkCalls = 0;
      const fork = () => {
        forkCalls += 1;
        return forkCalls === 1 ? asChild(child) : inProcessFork();
      };
      const pending = readDocxPreview({ filePath: ABS }, makeDeps(buffer, { fork }));
      const outcome = codeOf(pending);
      await vi.waitFor(() => expect(child.posted).toHaveLength(1));
      if (event === 'error') child.emit('error', 'FatalError', '', '');
      else child.emit('exit', 134);

      expect(await outcome).toBe('INTERNAL');
      expect(child.killCalls).toBe(1);

      const next = await readDocxPreview({ filePath: ABS }, makeDeps(buffer, { fork }));
      expect(next.blocks[0]).toEqual({ kind: 'heading', level: 1, text: 'Project Report' });
      expect(forkCalls).toBe(2);
    },
  );

  it('rejects an invalid child payload and kills the child', async () => {
    const buffer = await buildSampleDocx();
    const child = new FakeChild(false);
    const pending = parseDocxBufferInWorker(new Uint8Array(buffer), {
      fork: () => asChild(child),
    });
    const outcome = codeOf(pending);
    await vi.waitFor(() => expect(child.posted).toHaveLength(1));
    const posted = child.posted[0] as { id: number };
    child.emit('message', { id: posted.id, data: { blocks: 'not-blocks', truncated: false } });
    expect(await outcome).toBe('INTERNAL');
    expect(child.killCalls).toBe(1);

    const badMarkerChild = new FakeChild(false);
    const badMarkerPending = parseDocxBufferInWorker(new Uint8Array(buffer), {
      fork: () => asChild(badMarkerChild),
    });
    const badMarkerOutcome = codeOf(badMarkerPending);
    await vi.waitFor(() => expect(badMarkerChild.posted).toHaveLength(1));
    const badPosted = badMarkerChild.posted[0] as { id: number };
    badMarkerChild.emit('message', {
      id: badPosted.id,
      data: {
        blocks: [{ kind: 'listItem', ordered: true, level: 0, text: 'x', marker: '1'.repeat(65) }],
        truncated: false,
      },
    });
    expect(await badMarkerOutcome).toBe('INTERNAL');
    expect(badMarkerChild.killCalls).toBe(1);

    const badSpanChild = new FakeChild(false);
    const badSpanPending = parseDocxBufferInWorker(new Uint8Array(buffer), {
      fork: () => asChild(badSpanChild),
    });
    const badSpanOutcome = codeOf(badSpanPending);
    await vi.waitFor(() => expect(badSpanChild.posted).toHaveLength(1));
    const badSpanPosted = badSpanChild.posted[0] as { id: number };
    badSpanChild.emit('message', {
      id: badSpanPosted.id,
      data: {
        blocks: [{ kind: 'table', rows: [['A']], columnSpans: [[51]] }],
        truncated: false,
      },
    });
    expect(await badSpanOutcome).toBe('INTERNAL');
    expect(badSpanChild.killCalls).toBe(1);
  });

  it('keeps the main process alive and serves later documents after rejecting a forged-size archive in the child', async () => {
    const bomb = buildDocxWithForgedDocumentSize(30 * 1024 * 1024, 1000);
    const fork = realProcessFork(['--max-old-space-size=128', '--max-semi-space-size=8']);
    expect(
      await codeOf(parseDocxBufferInWorker(new Uint8Array(bomb), { fork, timeoutMs: 30_000 })),
    ).toBe('PRECONDITION_FAILED');

    const normal = await buildSampleDocx();
    const data = await parseDocxBufferInWorker(new Uint8Array(normal), {
      fork,
      timeoutMs: 30_000,
    });
    expect(data.blocks[0]).toEqual({ kind: 'heading', level: 1, text: 'Project Report' });
  }, 120_000);

  it('parses quote-aware style attribute boundaries for styled and following direct numbering', async () => {
    const numberingXml = `<w:numbering xmlns:w="${wordNamespace}">
      <w:abstractNum w:abstractNumId="0"><w:lvl w:ilvl="0"><w:start w:val="1"/><w:numFmt w:val="decimal"/><w:lvlText w:val="%1."/></w:lvl></w:abstractNum>
      <w:abstractNum w:abstractNumId="1"><w:lvl w:ilvl="0"><w:start w:val="3"/><w:numFmt w:val="decimal"/><w:lvlText w:val="%1."/></w:lvl></w:abstractNum>
      <w:abstractNum w:abstractNumId="2"><w:lvl w:ilvl="0"><w:start w:val="7"/><w:numFmt w:val="decimal"/><w:lvlText w:val="%1."/></w:lvl></w:abstractNum>
      <w:num w:numId="1"><w:abstractNumId w:val="0"/></w:num>
      <w:num w:numId="2"><w:abstractNumId w:val="1"/></w:num>
      <w:num w:numId="3"><w:abstractNumId w:val="2"/></w:num>
    </w:numbering>`;
    const stylesXml = `<w:styles xmlns:w="${wordNamespace}">
      <w:style w:type="paragraph" w:styleId="Noise"><w:name w:val="Noise > Branch"/><w:pPr><w:numPr><w:numId w:val="999"/></w:numPr></w:pPr></w:style>
      <w:style w:type="paragraph" w:styleId="Parent &amp; Base"><w:name w:val="Base &gt; Clauses"/><w:pPr><w:numPr><w:numId w:val="2"/></w:numPr></w:pPr></w:style>
      <w:style w:type="paragraph" w:styleId="Child"><w:name w:val="Clauses > Special"/><w:basedOn w:val="Parent &amp; Base"/></w:style>
      <w:style w:type="paragraph" w:styleId="Styled"><w:name data-label="a > b" w:val="Clauses > Special"/><w:pPr><w:numPr><w:numId w:val="1"/></w:numPr><w:pPrChange w:author="a > b"><w:pPr data-old="x > y"><w:numPr><w:numId w:val="999"/></w:numPr></w:pPr></w:pPrChange></w:pPr></w:style>
      <w:style w:type="paragraph" w:styleId="Single"><w:name w:val='Single > Quote'/><w:pPr><w:numPr><w:numId w:val="3"/></w:numPr></w:pPr></w:style>
    </w:styles>`;
    const paragraph = (text: string, styleId?: string, numId?: string) =>
      `<w:p><w:pPr>${styleId ? `<w:pStyle w:val="${styleId}"/>` : ''}${numId ? `<w:numPr><w:numId w:val="${numId}"/></w:numPr>` : ''}</w:pPr><w:r><w:t>${text}</w:t></w:r></w:p>`;
    const buffer = await buildZip({
      'word/numbering.xml': numberingXml,
      'word/styles.xml': stylesXml,
      'word/document.xml': `<w:document><w:body>
        ${paragraph('Styled clause', 'Styled')}
        ${paragraph('Direct one', undefined, '1')}
        ${paragraph('Child clause', 'Child')}
        ${paragraph('Direct two', undefined, '2')}
        ${paragraph('Single clause', 'Single')}
      </w:body></w:document>`,
    });
    const data = await parseDocxBuffer(buffer);
    expect(data).toEqual({
      blocks: [
        { kind: 'listItem', ordered: true, level: 0, text: 'Styled clause', marker: '1.' },
        { kind: 'listItem', ordered: true, level: 0, text: 'Direct one', marker: '2.' },
        { kind: 'listItem', ordered: true, level: 0, text: 'Child clause', marker: '3.' },
        { kind: 'listItem', ordered: true, level: 0, text: 'Direct two', marker: '4.' },
        { kind: 'listItem', ordered: true, level: 0, text: 'Single clause', marker: '7.' },
      ],
      truncated: false,
    });
  });

  it('parses quoted greater-than boundaries in nested tables, paragraph properties, and runs', async () => {
    const buffer = await buildZip({
      'word/numbering.xml': orderedNumbering,
      'word/document.xml': `<w:document><w:body>
        <w:p data-label="p > tag"><w:pPr data-label="p > pr"><w:numPr data-label='x " > y'><w:numId data-before="a > b" w:val="1"/></w:numPr></w:pPr>
          <w:r><w:t data-before="a > b">One</w:t><w:tab data-label="a > b"/><w:t>Two</w:t></w:r>
        </w:p>
        <w:tbl data-label="t > b"><w:tr data-label="r > x"><w:tc data-label="c > y">
          <w:tcPr data-label="tc > pr"><w:gridSpan w:val="1"/></w:tcPr>
          <w:p data-label="p > c"><w:pPr><w:numPr><w:numId w:val="1"/></w:numPr></w:pPr><w:r><w:t>InCell</w:t></w:r></w:p>
        </w:tc></w:tr></w:tbl>
      </w:body></w:document>`,
    });
    expect(await parseDocxBuffer(buffer)).toEqual({
      blocks: [
        { kind: 'listItem', ordered: true, level: 0, text: 'One\tTwo', marker: '1.' },
        { kind: 'table', rows: [['2. InCell']] },
      ],
      truncated: false,
    });
  });

  it('enforces textLengthLimit before appending cell separators and numbered markers', async () => {
    const numberingXml = `<w:numbering xmlns:w="${wordNamespace}">
      <w:abstractNum w:abstractNumId="0"><w:lvl w:ilvl="0"><w:start w:val="1"/><w:numFmt w:val="decimal"/><w:lvlText w:val=""/></w:lvl></w:abstractNum>
      <w:abstractNum w:abstractNumId="1"><w:lvl w:ilvl="0"><w:start w:val="1"/><w:numFmt w:val="none"/><w:lvlText w:val="%1."/></w:lvl></w:abstractNum>
      <w:abstractNum w:abstractNumId="2"><w:lvl w:ilvl="0"><w:start w:val="1"/><w:numFmt w:val="decimal"/><w:lvlText w:val="%1."/></w:lvl></w:abstractNum>
      <w:num w:numId="1"><w:abstractNumId w:val="0"/></w:num>
      <w:num w:numId="2"><w:abstractNumId w:val="1"/></w:num>
      <w:num w:numId="3"><w:abstractNumId w:val="2"/></w:num>
    </w:numbering>`;
    const makeDoc = (body: string) =>
      `<w:document xmlns:w="${wordNamespace}"><w:body>${body}</w:body></w:document>`;
    const plain = (text: string) => `<w:p><w:r><w:t>${text}</w:t></w:r></w:p>`;
    const numbered = (text: string, numId?: string) =>
      `<w:p>${numId ? `<w:pPr><w:numPr><w:numId w:val="${numId}"/></w:numPr></w:pPr>` : ''}${text ? `<w:r><w:t>${text}</w:t></w:r>` : ''}</w:p>`;
    const singleCell = (content: string) => `<w:tbl><w:tr><w:tc>${content}</w:tc></w:tr></w:tbl>`;

    const cellBuffer = await buildZip({
      'word/numbering.xml': numberingXml,
      'word/document.xml': makeDoc(singleCell(plain('A') + plain('B'))),
    });
    expect(await parseDocxBuffer(cellBuffer, { textLengthLimit: 3 })).toEqual({
      blocks: [{ kind: 'table', rows: [['A\nB']] }],
      truncated: false,
    });
    expect(await parseDocxBuffer(cellBuffer, { textLengthLimit: 2 })).toEqual({
      blocks: [{ kind: 'table', rows: [['A']] }],
      truncated: true,
    });

    const paragraphBuffer = await buildZip({
      'word/document.xml': makeDoc(plain('A') + plain('B')),
    });
    expect(await parseDocxBuffer(paragraphBuffer, { textLengthLimit: 2 })).toEqual({
      blocks: [
        { kind: 'paragraph', text: 'A' },
        { kind: 'paragraph', text: 'B' },
      ],
      truncated: false,
    });
    expect(await parseDocxBuffer(paragraphBuffer, { textLengthLimit: 1 })).toEqual({
      blocks: [{ kind: 'paragraph', text: 'A' }],
      truncated: true,
    });

    const cellsBuffer = await buildZip({
      'word/document.xml': makeDoc(`<w:tbl><w:tr><w:tc>${plain('A')}</w:tc><w:tc>${plain('B')}</w:tc></w:tr></w:tbl>`),
    });
    expect(await parseDocxBuffer(cellsBuffer, { textLengthLimit: 2 })).toEqual({
      blocks: [{ kind: 'table', rows: [['A', 'B']] }],
      truncated: false,
    });
    expect(await parseDocxBuffer(cellsBuffer, { textLengthLimit: 1 })).toEqual({
      blocks: [{ kind: 'table', rows: [['A', '']] }],
      truncated: true,
    });

    const emptyNumberedBuffer = await buildZip({
      'word/numbering.xml': numberingXml,
      'word/document.xml': makeDoc(
        singleCell(numbered('', '1') + numbered('', '1') + numbered('', '2')),
      ),
    });
    expect(await parseDocxBuffer(emptyNumberedBuffer, { textLengthLimit: 2 })).toEqual({
      blocks: [{ kind: 'table', rows: [['\n\n']] }],
      truncated: false,
    });
    expect(await parseDocxBuffer(emptyNumberedBuffer, { textLengthLimit: 1 })).toEqual({
      blocks: [{ kind: 'table', rows: [['\n']] }],
      truncated: true,
    });

    const numberedBuffer = await buildZip({
      'word/numbering.xml': numberingXml,
      'word/document.xml': makeDoc(singleCell(numbered('A', '3'))),
    });
    expect(await parseDocxBuffer(numberedBuffer, { textLengthLimit: 4 })).toEqual({
      blocks: [{ kind: 'table', rows: [['1. A']] }],
      truncated: false,
    });
    expect(await parseDocxBuffer(numberedBuffer, { textLengthLimit: 3 })).toEqual({
      blocks: [{ kind: 'table', rows: [['A']] }],
      truncated: true,
    });
  });

  it('charges body list markers against the shared text budget with truncation semantics', async () => {
    const numberingXml = `<w:numbering xmlns:w="${wordNamespace}">
      <w:abstractNum w:abstractNumId="0"><w:lvl w:ilvl="0"><w:start w:val="1"/><w:numFmt w:val="decimal"/><w:lvlText w:val="%1."/></w:lvl></w:abstractNum>
      <w:abstractNum w:abstractNumId="1"><w:lvl w:ilvl="0"><w:start w:val="1"/><w:numFmt w:val="decimal"/><w:lvlText w:val="LONG."/></w:lvl></w:abstractNum>
      <w:abstractNum w:abstractNumId="2"><w:lvl w:ilvl="0"><w:start w:val="1"/><w:numFmt w:val="none"/><w:lvlText w:val="%1."/></w:lvl></w:abstractNum>
      <w:abstractNum w:abstractNumId="3"><w:lvl w:ilvl="0"><w:start w:val="1"/><w:numFmt w:val="bullet"/><w:lvlText w:val="%1."/></w:lvl></w:abstractNum>
      <w:abstractNum w:abstractNumId="4"><w:lvl w:ilvl="0"><w:start w:val="1"/><w:numFmt w:val="decimal"/><w:lvlText w:val="%2."/></w:lvl></w:abstractNum>
      <w:num w:numId="1"><w:abstractNumId w:val="0"/></w:num>
      <w:num w:numId="2"><w:abstractNumId w:val="1"/></w:num>
      <w:num w:numId="3"><w:abstractNumId w:val="2"/></w:num>
      <w:num w:numId="4"><w:abstractNumId w:val="3"/></w:num>
      <w:num w:numId="5"><w:abstractNumId w:val="4"/></w:num>
    </w:numbering>`;
    const paragraph = (text: string, numId?: string, properties = '') =>
      `<w:p>${numId || properties ? `<w:pPr>${numId ? `<w:numPr><w:numId w:val="${numId}"/></w:numPr>` : ''}${properties}</w:pPr>` : ''}${text ? `<w:r><w:t>${text}</w:t></w:r>` : ''}</w:p>`;
    const heading = (text: string, numId: string) =>
      `<w:p><w:pPr><w:pStyle w:val="Heading1"/><w:numPr><w:numId w:val="${numId}"/></w:numPr></w:pPr><w:r><w:t>${text}</w:t></w:r></w:p>`;
    const singleCell = (content: string) => `<w:tbl><w:tr><w:tc>${content}</w:tc></w:tr></w:tbl>`;
    const bufferFor = (body: string) =>
      buildZip({
        'word/numbering.xml': numberingXml,
        'word/document.xml': `<w:document xmlns:w="${wordNamespace}"><w:body>${body}</w:body></w:document>`,
      });

    const twoItemsBuffer = await bufferFor(paragraph('A', '1') + paragraph('B', '1'));
    expect(await parseDocxBuffer(twoItemsBuffer, { textLengthLimit: 6 })).toEqual({
      blocks: [
        { kind: 'listItem', ordered: true, level: 0, text: 'A', marker: '1.' },
        { kind: 'listItem', ordered: true, level: 0, text: 'B', marker: '2.' },
      ],
      truncated: false,
    });
    expect(await parseDocxBuffer(twoItemsBuffer, { textLengthLimit: 5 })).toEqual({
      blocks: [
        { kind: 'listItem', ordered: true, level: 0, text: 'A', marker: '1.' },
        { kind: 'listItem', ordered: true, level: 0, text: 'B' },
      ],
      truncated: true,
    });

    const longMarkerBuffer = await bufferFor(paragraph('A', '2'));
    expect(await parseDocxBuffer(longMarkerBuffer, { textLengthLimit: 6 })).toEqual({
      blocks: [{ kind: 'listItem', ordered: true, level: 0, text: 'A', marker: 'LONG.' }],
      truncated: false,
    });
    expect(await parseDocxBuffer(longMarkerBuffer, { textLengthLimit: 5 })).toEqual({
      blocks: [{ kind: 'listItem', ordered: true, level: 0, text: 'A' }],
      truncated: true,
    });

    const emptyTailBuffer = await bufferFor(paragraph('A', '1') + paragraph('', '1'));
    expect(await parseDocxBuffer(emptyTailBuffer, { textLengthLimit: 5 })).toEqual({
      blocks: [
        { kind: 'listItem', ordered: true, level: 0, text: 'A', marker: '1.' },
        { kind: 'listItem', ordered: true, level: 0, text: '', marker: '2.' },
      ],
      truncated: false,
    });
    expect(await parseDocxBuffer(emptyTailBuffer, { textLengthLimit: 4 })).toEqual({
      blocks: [
        { kind: 'listItem', ordered: true, level: 0, text: 'A', marker: '1.' },
        { kind: 'listItem', ordered: true, level: 0, text: '' },
      ],
      truncated: true,
    });

    const markerlessBuffer = await bufferFor(
      `<w:p><w:r><w:t>P</w:t></w:r></w:p>` +
        paragraph('H', '3') +
        paragraph('B', '4') +
        paragraph('M', '5') +
        paragraph('D', '1'),
    );
    expect(await parseDocxBuffer(markerlessBuffer, { textLengthLimit: 7 })).toEqual({
      blocks: [
        { kind: 'paragraph', text: 'P' },
        { kind: 'listItem', ordered: false, level: 0, text: 'H', marker: '' },
        { kind: 'listItem', ordered: false, level: 0, text: 'B' },
        { kind: 'listItem', ordered: true, level: 0, text: 'M' },
        { kind: 'listItem', ordered: true, level: 0, text: 'D', marker: '1.' },
      ],
      truncated: false,
      numberingIncomplete: true,
    });
    expect(await parseDocxBuffer(markerlessBuffer, { textLengthLimit: 6 })).toEqual({
      blocks: [
        { kind: 'paragraph', text: 'P' },
        { kind: 'listItem', ordered: false, level: 0, text: 'H', marker: '' },
        { kind: 'listItem', ordered: false, level: 0, text: 'B' },
        { kind: 'listItem', ordered: true, level: 0, text: 'M' },
        { kind: 'listItem', ordered: true, level: 0, text: 'D' },
      ],
      truncated: true,
      numberingIncomplete: true,
    });

    const sharedBuffer = await bufferFor(
      `<w:p><w:r><w:t>AA</w:t></w:r></w:p>` +
        paragraph('B', '1') +
        heading('H', '1') +
        singleCell(paragraph('C', '1')),
    );
    expect(await parseDocxBuffer(sharedBuffer, { textLengthLimit: 13 })).toEqual({
      blocks: [
        { kind: 'paragraph', text: 'AA' },
        { kind: 'listItem', ordered: true, level: 0, text: 'B', marker: '1.' },
        { kind: 'heading', level: 1, text: '2. H' },
        { kind: 'table', rows: [['3. C']] },
      ],
      truncated: false,
    });
    expect(await parseDocxBuffer(sharedBuffer, { textLengthLimit: 12 })).toEqual({
      blocks: [
        { kind: 'paragraph', text: 'AA' },
        { kind: 'listItem', ordered: true, level: 0, text: 'B', marker: '1.' },
        { kind: 'heading', level: 1, text: '2. H' },
        { kind: 'table', rows: [['C']] },
      ],
      truncated: true,
    });
  });

  it('applies Ignorable and ProcessContent by namespace URI and lexical scope', async () => {
    const mcNamespace = 'http://schemas.openxmlformats.org/markup-compatibility/2006';
    const buffer = await buildZip({
      'word/numbering.xml': orderedNumbering,
      'word/document.xml': `<w:document xmlns:w="${wordNamespace}" xmlns:mc="${mcNamespace}"
        xmlns:i1="urn:ext" xmlns:alias="urn:ext" xmlns:p="urn:ext" xmlns:wild="urn:wild"
        mc:Ignorable="w i1 p wild" mc:ProcessContent="i1:wrap wild:* w:p">
        <w:body>
          <w:p><w:r><w:t>Visible start</w:t></w:r></w:p>
          <alias:block><w:p><w:pPr><w:numPr><w:numId w:val="1"/></w:numPr></w:pPr><w:r><w:t>Hidden alias</w:t></w:r></w:p>
            <w:tbl><w:tr><w:tc><w:p><w:r><w:t>Hidden cell</w:t></w:r></w:p></w:tc></w:tr></w:tbl>
          </alias:block>
          <p:rebound xmlns:p="urn:keep"><w:p><w:r><w:t>Rebound kept</w:t></w:r></w:p></p:rebound>
          <p:after><w:p><w:r><w:t>Hidden after rebind</w:t></w:r></w:p></p:after>
          <alias:wrap><w:p><w:pPr><w:numPr><w:numId w:val="1"/></w:numPr></w:pPr><w:r><w:t>Unwrapped alias</w:t></w:r></w:p></alias:wrap>
          <wild:outer><wild:inner><w:p><w:r><w:t>Wildcard unwrap</w:t></w:r></w:p></wild:inner></wild:outer>
          <self:wrap xmlns:self="urn:self" mc:Ignorable="self" mc:ProcessContent="self:wrap">
            <w:p><w:r><w:t>Self unwrap</w:t></w:r></w:p>
          </self:wrap>
          <self:block xmlns:self="urn:self" mc:Ignorable="self" mc:ProcessContent="self:wrap">
            <w:p><w:r><w:t>Self hidden</w:t></w:r></w:p>
          </self:block>
          <w:p xmlns:t="urn:t" mc:Ignorable="t">
            <t:hidden><w:r><w:t>Hidden inside</w:t></w:r></t:hidden>
            <w:r><w:t>Inside scope</w:t></w:r>
          </w:p>
          <ta:shell xmlns:ta="urn:t"><w:p><w:r><w:t>After scope exit</w:t></w:r></w:p></ta:shell>
          <mc:AlternateContent>
            <mc:Choice Requires="w">
              <i1:block><w:p><w:r><w:t>Choice hidden</w:t></w:r></w:p></i1:block>
              <w:p><w:r><w:t>Choice visible</w:t></w:r></w:p>
            </mc:Choice>
            <mc:Fallback><w:p><w:r><w:t>Fallback unused</w:t></w:r></w:p></mc:Fallback>
          </mc:AlternateContent>
          <mc:AlternateContent>
            <mc:Choice Requires="i1">
              <alias:wrap><w:p><w:r><w:t>Unselected choice</w:t></w:r></w:p></alias:wrap>
            </mc:Choice>
            <mc:Fallback>
              <alias:wrap><w:p><w:r><w:t>Fallback visible</w:t></w:r></w:p></alias:wrap>
            </mc:Fallback>
          </mc:AlternateContent>
        </w:body>
      </w:document>`,
    });
    expect(await parseDocxBuffer(buffer)).toEqual({
      blocks: [
        { kind: 'paragraph', text: 'Visible start' },
        { kind: 'paragraph', text: 'Rebound kept' },
        { kind: 'listItem', ordered: true, level: 0, text: 'Unwrapped alias', marker: '1.' },
        { kind: 'paragraph', text: 'Wildcard unwrap' },
        { kind: 'paragraph', text: 'Self unwrap' },
        { kind: 'paragraph', text: 'Inside scope' },
        { kind: 'paragraph', text: 'After scope exit' },
        { kind: 'paragraph', text: 'Choice visible' },
        { kind: 'paragraph', text: 'Fallback visible' },
      ],
      truncated: false,
    });
  });

  it('does not charge ignored subtrees against text, table cell, or metadata budgets', async () => {
    const mcNamespace = 'http://schemas.openxmlformats.org/markup-compatibility/2006';
    const documentBuffer = await buildZip({
      'word/document.xml': `<w:document xmlns:w="${wordNamespace}" xmlns:mc="${mcNamespace}"
        xmlns:ext="urn:ext" xmlns:alias="urn:ext" mc:Ignorable="ext" mc:ProcessContent="ext:wrap">
        <w:body>
          <alias:hidden>
            <w:p><w:r><w:t>${'H'.repeat(40)}</w:t></w:r></w:p>
            <w:tbl><w:tr><w:tc><w:p><w:r><w:t>Hidden cell</w:t></w:r></w:p></w:tc></w:tr></w:tbl>
          </alias:hidden>
          <w:tbl><w:tr><w:tc><w:p><w:r><w:t>Ok</w:t></w:r></w:p></w:tc></w:tr></w:tbl>
        </w:body>
      </w:document>`,
    });
    expect(
      await parseDocxBuffer(documentBuffer, { textLengthLimit: 2, tableCellLimit: 1 }),
    ).toEqual({
      blocks: [{ kind: 'table', rows: [['Ok']] }],
      truncated: false,
    });

    const metadataBuffer = await buildZip({
      'word/numbering.xml': `<w:numbering xmlns:w="${wordNamespace}" xmlns:mce="${mcNamespace}"
        xmlns:ext="urn:ext" xmlns:alias="urn:ext" mce:Ignorable="ext" mce:ProcessContent="ext:wrap">
        <ext:wrap><w:abstractNum w:abstractNumId="0"><w:lvl w:ilvl="0"><w:start w:val="1"/><w:numFmt w:val="decimal"/><w:lvlText w:val="%1."/></w:lvl></w:abstractNum></ext:wrap>
        <alias:hidden><w:abstractNum w:abstractNumId="0"><w:lvl w:ilvl="0"><w:start w:val="7"/><w:numFmt w:val="decimal"/><w:lvlText w:val="%1."/></w:lvl></w:abstractNum></alias:hidden>
        <w:num w:numId="1"><w:abstractNumId w:val="0"/></w:num>
      </w:numbering>`,
      'word/styles.xml': `<w:styles xmlns:w="${wordNamespace}" xmlns:mce="${mcNamespace}"
        xmlns:ext="urn:ext" xmlns:alias="urn:ext" mce:Ignorable="ext" mce:ProcessContent="ext:wrap">
        <ext:wrap><w:style w:type="paragraph" w:styleId="Chosen"><w:name w:val="Chosen"/><w:pPr><w:numPr><w:numId w:val="1"/></w:numPr></w:pPr></w:style></ext:wrap>
        <alias:hidden><w:style w:type="paragraph" w:styleId="Chosen"><w:name w:val="Chosen"/><w:pPr><w:numPr><w:numId w:val="999"/></w:numPr></w:pPr></w:style></alias:hidden>
      </w:styles>`,
      'word/document.xml': `<w:document xmlns:w="${wordNamespace}"><w:body>
        <w:p><w:pPr><w:pStyle w:val="Chosen"/></w:pPr><w:r><w:t>Meta styled</w:t></w:r></w:p>
        <w:p><w:pPr><w:numPr><w:numId w:val="1"/></w:numPr></w:pPr><w:r><w:t>Meta direct</w:t></w:r></w:p>
      </w:body></w:document>`,
    });
    expect(await parseDocxBuffer(metadataBuffer)).toEqual({
      blocks: [
        { kind: 'listItem', ordered: true, level: 0, text: 'Meta styled', marker: '1.' },
        { kind: 'listItem', ordered: true, level: 0, text: 'Meta direct', marker: '2.' },
      ],
      truncated: false,
    });
  });

  describe('document metadata relationships', () => {
    const relationshipsNamespace = 'http://schemas.openxmlformats.org/package/2006/relationships';
    const stylesRelationshipType =
      'http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles';
    const numberingRelationshipType =
      'http://schemas.openxmlformats.org/officeDocument/2006/relationships/numbering';
    const strictStylesRelationshipType =
      'http://purl.oclc.org/ooxml/officeDocument/relationships/styles';
    const strictNumberingRelationshipType =
      'http://purl.oclc.org/ooxml/officeDocument/relationships/numbering';
    const strictWordNamespace = 'http://purl.oclc.org/ooxml/wordprocessingml/main';

    const relationshipPart = (...relationships: string[]) =>
      `<Relationships xmlns="${relationshipsNamespace}">${relationships.join('')}</Relationships>`;
    const relationship = (
      id: string,
      type: string,
      target: string,
      targetMode?: string,
    ) =>
      `<Relationship Id="${id}" Type="${type}" Target="${target}"${targetMode ? ` TargetMode="${targetMode}"` : ''}/>`;
    const stylesPart = (numId: string, namespace = wordNamespace) =>
      `<w:styles xmlns:w="${namespace}"><w:style w:type="paragraph" w:styleId="Clause"><w:pPr><w:numPr><w:numId w:val="${numId}"/></w:numPr></w:pPr></w:style></w:styles>`;
    const numberingPart = (numId: string, start: number, namespace = wordNamespace) =>
      `<w:numbering xmlns:w="${namespace}"><w:abstractNum w:abstractNumId="0"><w:lvl w:ilvl="0"><w:start w:val="${start}"/><w:numFmt w:val="decimal"/><w:lvlText w:val="%1."/></w:lvl></w:abstractNum><w:num w:numId="${numId}"><w:abstractNumId w:val="0"/></w:num></w:numbering>`;
    const styledDirectDocument = (namespace = wordNamespace) =>
      `<w:document xmlns:w="${namespace}"><w:body><w:p><w:pPr><w:pStyle w:val="Clause"/></w:pPr><w:r><w:t>Styled clause</w:t></w:r></w:p><w:p><w:pPr><w:numPr><w:numId w:val="1"/></w:numPr></w:pPr><w:r><w:t>Direct clause</w:t></w:r></w:p></w:body></w:document>`;
    const directDocument = () =>
      `<w:document xmlns:w="${wordNamespace}"><w:body><w:p><w:pPr><w:numPr><w:numId w:val="1"/></w:numPr></w:pPr><w:r><w:t>Direct clause</w:t></w:r></w:p></w:body></w:document>`;

    it('keeps style and direct numbering continuous through a renamed styles relationship target', async () => {
      const buffer = await buildZip({
        'word/_rels/document.xml.rels': relationshipPart(
          relationship('rIdStyles', stylesRelationshipType, 'paragraph-styles.xml'),
        ),
        'word/paragraph-styles.xml': stylesPart('1'),
        'word/_rels/paragraph-styles.xml': stylesPart('2'),
        'word/numbering.xml': numberingPart('1', 1),
        'word/document.xml': styledDirectDocument(),
      });
      expect(await parseDocxBuffer(buffer)).toEqual({
        blocks: [
          { kind: 'listItem', ordered: true, level: 0, text: 'Styled clause', marker: '1.' },
          { kind: 'listItem', ordered: true, level: 0, text: 'Direct clause', marker: '2.' },
        ],
        truncated: false,
      });
    });

    it('loads renamed numbering through its relationship while keeping canonical styles', async () => {
      const buffer = await buildZip({
        'word/_rels/document.xml.rels': relationshipPart(
          relationship('rIdNumbering', numberingRelationshipType, 'numbering-custom.xml'),
        ),
        'word/styles.xml': stylesPart('1'),
        'word/numbering.xml': numberingPart('2', 50),
        'word/numbering-custom.xml': numberingPart('1', 1),
        'word/document.xml': styledDirectDocument(),
      });
      expect(await parseDocxBuffer(buffer)).toEqual({
        blocks: [
          { kind: 'listItem', ordered: true, level: 0, text: 'Styled clause', marker: '1.' },
          { kind: 'listItem', ordered: true, level: 0, text: 'Direct clause', marker: '2.' },
        ],
        truncated: false,
      });
    });

    it('prefers explicit relationship targets over canonical default metadata files', async () => {
      const buffer = await buildZip({
        'word/_rels/document.xml.rels': relationshipPart(
          relationship('rIdStyles', stylesRelationshipType, 'paragraph-styles.xml'),
          relationship('rIdNumbering', numberingRelationshipType, 'numbering-custom.xml'),
        ),
        'word/styles.xml': stylesPart('2'),
        'word/numbering.xml': numberingPart('2', 50),
        'word/paragraph-styles.xml': stylesPart('1'),
        'word/numbering-custom.xml': numberingPart('1', 1),
        'word/document.xml': styledDirectDocument(),
      });
      expect(await parseDocxBuffer(buffer)).toEqual({
        blocks: [
          { kind: 'listItem', ordered: true, level: 0, text: 'Styled clause', marker: '1.' },
          { kind: 'listItem', ordered: true, level: 0, text: 'Direct clause', marker: '2.' },
        ],
        truncated: false,
      });
    });

    it('accepts canonical relationship targets and missing relationship parts', async () => {
      const expected = {
        blocks: [
          { kind: 'listItem', ordered: true, level: 0, text: 'Styled clause', marker: '1.' },
          { kind: 'listItem', ordered: true, level: 0, text: 'Direct clause', marker: '2.' },
        ],
        truncated: false,
      };
      const withRelationships = await buildZip({
        'word/_rels/document.xml.rels': relationshipPart(
          relationship('rIdStyles', stylesRelationshipType, 'styles.xml'),
          relationship('rIdNumbering', numberingRelationshipType, 'numbering.xml'),
        ),
        'word/styles.xml': stylesPart('1'),
        'word/numbering.xml': numberingPart('1', 1),
        'word/document.xml': styledDirectDocument(),
      });
      const withoutRelationships = await buildZip({
        'word/styles.xml': stylesPart('1'),
        'word/numbering.xml': numberingPart('1', 1),
        'word/document.xml': styledDirectDocument(),
      });
      expect(await parseDocxBuffer(withRelationships)).toEqual(expected);
      expect(await parseDocxBuffer(withoutRelationships)).toEqual(expected);
    });

    it('resolves prefixed strict relationships in subdirectories relative to the main document', async () => {
      const buffer = await buildZip({
        'word/_rels/document.xml.rels': `<pr:Relationships xmlns:pr="${relationshipsNamespace}"><pr:Relationship Id="rIdStyles" Type="${strictStylesRelationshipType}" Target="meta/custom-styles.xml" TargetMode="Internal"/><pr:Relationship Id="rIdNumbering" Type="${strictNumberingRelationshipType}" Target="../shared/custom-numbering.xml"/></pr:Relationships>`,
        'word/meta/custom-styles.xml': stylesPart('1', strictWordNamespace),
        'shared/custom-numbering.xml': numberingPart('1', 1, strictWordNamespace),
        'word/document.xml': styledDirectDocument(strictWordNamespace),
      });
      expect(await parseDocxBuffer(buffer)).toEqual({
        blocks: [
          { kind: 'listItem', ordered: true, level: 0, text: 'Styled clause', marker: '1.' },
          { kind: 'listItem', ordered: true, level: 0, text: 'Direct clause', marker: '2.' },
        ],
        truncated: false,
      });
    });

    it('resolves package-root relationship targets', async () => {
      const buffer = await buildZip({
        'word/_rels/document.xml.rels': relationshipPart(
          relationship('rIdStyles', stylesRelationshipType, '/shared/package-styles.xml'),
          relationship('rIdNumbering', numberingRelationshipType, '/shared/package-numbering.xml'),
        ),
        'shared/package-styles.xml': stylesPart('1'),
        'shared/package-numbering.xml': numberingPart('1', 1),
        'word/document.xml': styledDirectDocument(),
      });
      expect(await parseDocxBuffer(buffer)).toEqual({
        blocks: [
          { kind: 'listItem', ordered: true, level: 0, text: 'Styled clause', marker: '1.' },
          { kind: 'listItem', ordered: true, level: 0, text: 'Direct clause', marker: '2.' },
        ],
        truncated: false,
      });
    });

    it('decodes relationship entities and quotes once before resolving targets', async () => {
      const buffer = await buildZip({
        'word/_rels/document.xml.rels': `<Relationships xmlns="${relationshipsNamespace}">
          <Relationship Id="rIdStyles" Type="${stylesRelationshipType.replace('styles', 'sty&#108;es')}" Target='paragraph&amp;gt;styles.xml'/>
          <Relationship Id="rIdNumbering" Type="${numberingRelationshipType.replace('numbering', 'num&#98;ering')}" Target="numbering&quot;custom&apos;.xml" TargetMode="Intern&#97;l"/>
        </Relationships>`,
        'word/paragraph&gt;styles.xml': stylesPart('1'),
        'word/paragraph>styles.xml': stylesPart('2'),
        'word/numbering"custom\'.xml': numberingPart('1', 1),
        'word/numbering.xml': numberingPart('1', 50),
        'word/document.xml': styledDirectDocument(),
      });
      expect(await parseDocxBuffer(buffer)).toEqual({
        blocks: [
          { kind: 'listItem', ordered: true, level: 0, text: 'Styled clause', marker: '1.' },
          { kind: 'listItem', ordered: true, level: 0, text: 'Direct clause', marker: '2.' },
        ],
        truncated: false,
      });
    });

    it.each([
      ['missing target', 'missing-styles.xml'],
      ['escaping target', '../../word/styles.xml'],
      ['backslash target', '..\\word\\styles.xml'],
    ])(
      'does not fall back to canonical styles for an explicit %s',
      async (_name, target) => {
        const buffer = await buildZip({
          'word/_rels/document.xml.rels': relationshipPart(
            relationship('rIdStyles', stylesRelationshipType, target),
          ),
          'word/styles.xml': stylesPart('1'),
          'word/numbering.xml': numberingPart('1', 1),
          'word/document.xml': styledDirectDocument(),
        });
        expect(await parseDocxBuffer(buffer)).toEqual({
          blocks: [
            { kind: 'paragraph', text: 'Styled clause' },
            { kind: 'listItem', ordered: true, level: 0, text: 'Direct clause', marker: '1.' },
          ],
          truncated: false,
          numberingIncomplete: true,
        });
      },
    );

    it('does not fall back to canonical numbering for a missing explicit target', async () => {
      const buffer = await buildZip({
        'word/_rels/document.xml.rels': relationshipPart(
          relationship('rIdNumbering', numberingRelationshipType, 'missing-numbering.xml'),
        ),
        'word/numbering.xml': numberingPart('1', 1),
        'word/document.xml': directDocument(),
      });
      expect(await parseDocxBuffer(buffer)).toEqual({
        blocks: [{ kind: 'listItem', ordered: false, level: 0, text: 'Direct clause' }],
        truncated: false,
        numberingIncomplete: true,
      });
    });

    it('keeps malformed explicit target metadata incomplete without falling back', async () => {
      const buffer = await buildZip({
        'word/_rels/document.xml.rels': relationshipPart(
          relationship('rIdStyles', stylesRelationshipType, 'broken-styles.xml'),
        ),
        'word/broken-styles.xml': '<w:styles><w:style',
        'word/styles.xml': stylesPart('1'),
        'word/numbering.xml': numberingPart('1', 1),
        'word/document.xml': styledDirectDocument(),
      });
      expect(await parseDocxBuffer(buffer)).toEqual({
        blocks: [
          { kind: 'paragraph', text: 'Styled clause' },
          { kind: 'listItem', ordered: true, level: 0, text: 'Direct clause', marker: '1.' },
        ],
        truncated: false,
        numberingIncomplete: true,
      });
    });

    it('reports duplicate relationship uncertainty without choosing a target', async () => {
      const styleBuffer = await buildZip({
        'word/_rels/document.xml.rels': relationshipPart(
          relationship('rIdStylesA', stylesRelationshipType, 'first-styles.xml'),
          relationship('rIdStylesB', stylesRelationshipType, 'second-styles.xml'),
        ),
        'word/first-styles.xml': stylesPart('1'),
        'word/second-styles.xml': stylesPart('1'),
        'word/styles.xml': stylesPart('1'),
        'word/numbering.xml': numberingPart('1', 1),
        'word/document.xml': styledDirectDocument(),
      });
      expect(await parseDocxBuffer(styleBuffer)).toEqual({
        blocks: [
          { kind: 'paragraph', text: 'Styled clause' },
          { kind: 'listItem', ordered: true, level: 0, text: 'Direct clause', marker: '1.' },
        ],
        truncated: false,
        numberingIncomplete: true,
      });

      const numberingBuffer = await buildZip({
        'word/_rels/document.xml.rels': relationshipPart(
          relationship('rIdNumberingA', numberingRelationshipType, 'first-numbering.xml'),
          relationship('rIdNumberingB', numberingRelationshipType, 'second-numbering.xml'),
        ),
        'word/first-numbering.xml': numberingPart('1', 1),
        'word/second-numbering.xml': numberingPart('1', 1),
        'word/numbering.xml': numberingPart('1', 1),
        'word/document.xml': directDocument(),
      });
      expect(await parseDocxBuffer(numberingBuffer)).toEqual({
        blocks: [{ kind: 'listItem', ordered: false, level: 0, text: 'Direct clause' }],
        truncated: false,
        numberingIncomplete: true,
      });
    });

    it('does not follow external metadata relationships or fall back to canonical styles', async () => {
      const buffer = await buildZip({
        'word/_rels/document.xml.rels': relationshipPart(
          relationship(
            'rIdStyles',
            stylesRelationshipType,
            'https://example.invalid/styles.xml',
            'External',
          ),
          relationship(
            'rIdLink',
            'http://schemas.openxmlformats.org/officeDocument/2006/relationships/hyperlink',
            'https://example.invalid/link',
            'External',
          ),
        ),
        'word/styles.xml': stylesPart('1'),
        'word/numbering.xml': numberingPart('1', 1),
        'word/document.xml': styledDirectDocument(),
      });
      expect(await parseDocxBuffer(buffer)).toEqual({
        blocks: [
          { kind: 'paragraph', text: 'Styled clause' },
          { kind: 'listItem', ordered: true, level: 0, text: 'Direct clause', marker: '1.' },
        ],
        truncated: false,
        numberingIncomplete: true,
      });
    });

    it.each([
      ['empty settings', `<w:settings xmlns:w="${wordNamespace}"/>`],
      [
        'nested style',
        `<w:settings xmlns:w="${wordNamespace}"><w:style w:type="paragraph" w:styleId="Clause"><w:pPr><w:numPr><w:numId w:val="1"/></w:numPr></w:pPr></w:style></w:settings>`,
      ],
    ])(
      'ignores an explicit styles target that is a w:settings part with %s',
      async (_name, settingsXml) => {
        const buffer = await buildZip({
          'word/_rels/document.xml.rels': relationshipPart(
            relationship('rIdStyles', stylesRelationshipType, 'settings.xml'),
          ),
          'word/settings.xml': settingsXml,
          'word/styles.xml': stylesPart('1'),
          'word/numbering.xml': numberingPart('1', 1),
          'word/document.xml': styledDirectDocument(),
        });
        expect(await parseDocxBuffer(buffer)).toEqual({
          blocks: [
            { kind: 'paragraph', text: 'Styled clause' },
            { kind: 'listItem', ordered: true, level: 0, text: 'Direct clause', marker: '1.' },
          ],
          truncated: false,
          numberingIncomplete: true,
        });
      },
    );

    it('ignores an explicit styles target in a foreign namespace without default fallback', async () => {
      const buffer = await buildZip({
        'word/_rels/document.xml.rels': relationshipPart(
          relationship('rIdStyles', stylesRelationshipType, 'foreign-styles.xml'),
        ),
        'word/foreign-styles.xml': '<s:styles xmlns:s="urn:not-word"><s:style s:type="paragraph" s:styleId="Clause"><s:pPr><s:numPr><s:numId s:val="1"/></s:numPr></s:pPr></s:style></s:styles>',
        'word/styles.xml': stylesPart('1'),
        'word/numbering.xml': numberingPart('1', 1),
        'word/document.xml': styledDirectDocument(),
      });
      expect(await parseDocxBuffer(buffer)).toEqual({
        blocks: [
          { kind: 'paragraph', text: 'Styled clause' },
          { kind: 'listItem', ordered: true, level: 0, text: 'Direct clause', marker: '1.' },
        ],
        truncated: false,
        numberingIncomplete: true,
      });
    });

    it('ignores an explicit numbering target with a wrong root while keeping styles', async () => {
      const buffer = await buildZip({
        'word/_rels/document.xml.rels': relationshipPart(
          relationship('rIdStyles', stylesRelationshipType, 'styles.xml'),
          relationship('rIdNumbering', numberingRelationshipType, 'settings-numbering.xml'),
        ),
        'word/settings-numbering.xml': `<w:settings xmlns:w="${wordNamespace}"><w:abstractNum w:abstractNumId="0"><w:lvl w:ilvl="0"><w:start w:val="7"/><w:numFmt w:val="decimal"/><w:lvlText w:val="%1."/></w:lvl></w:abstractNum><w:num w:numId="1"><w:abstractNumId w:val="0"/></w:num></w:settings>`,
        'word/styles.xml': stylesPart('1'),
        'word/numbering.xml': numberingPart('1', 1),
        'word/document.xml': styledDirectDocument(),
      });
      expect(await parseDocxBuffer(buffer)).toEqual({
        blocks: [
          { kind: 'listItem', ordered: false, level: 0, text: 'Styled clause' },
          { kind: 'listItem', ordered: false, level: 0, text: 'Direct clause' },
        ],
        truncated: false,
        numberingIncomplete: true,
      });
    });

    it('accepts explicit metadata parts with default or prefixed Word namespaces', async () => {
      const buffer = await buildZip({
        'word/_rels/document.xml.rels': relationshipPart(
          relationship('rIdStyles', stylesRelationshipType, 'default-styles.xml'),
          relationship('rIdNumbering', strictNumberingRelationshipType, 'prefixed-numbering.xml'),
        ),
        'word/default-styles.xml': `<styles xmlns="${wordNamespace}"><style type="paragraph" styleId="Clause"><pPr><numPr><numId val="1"/></numPr></pPr></style></styles>`,
        'word/prefixed-numbering.xml': `<n:numbering xmlns:n="${strictWordNamespace}"><n:abstractNum n:abstractNumId="0"><n:lvl n:ilvl="0"><n:start n:val="1"/><n:numFmt n:val="decimal"/><n:lvlText n:val="%1."/></n:lvl></n:abstractNum><n:num n:numId="1"><n:abstractNumId n:val="0"/></n:num></n:numbering>`,
        'word/document.xml': styledDirectDocument(),
      });
      expect(await parseDocxBuffer(buffer)).toEqual({
        blocks: [
          { kind: 'listItem', ordered: true, level: 0, text: 'Styled clause', marker: '1.' },
          { kind: 'listItem', ordered: true, level: 0, text: 'Direct clause', marker: '2.' },
        ],
        truncated: false,
      });
    });

    it('bounds relationship parts and explicit targets by the metadata XML limit', async () => {
      const relationshipsXml = relationshipPart(
        relationship('rIdStyles', stylesRelationshipType, 'paragraph-styles.xml'),
      );
      const paddedRelationshipsXml = relationshipsXml.replace('</Relationships>', `${' '.repeat(400)}</Relationships>`);
      const smallStylesXml = stylesPart('1');
      const smallNumberingXml = numberingPart('1', 1);
      const relationshipLimit = Buffer.byteLength(paddedRelationshipsXml) - 1;
      expect(Buffer.byteLength(paddedRelationshipsXml)).toBeGreaterThan(relationshipLimit);
      expect(Buffer.byteLength(smallStylesXml)).toBeLessThanOrEqual(relationshipLimit);
      expect(Buffer.byteLength(smallNumberingXml)).toBeLessThanOrEqual(relationshipLimit);
      const relationshipLimitBuffer = await buildZip({
        'word/_rels/document.xml.rels': paddedRelationshipsXml,
        'word/paragraph-styles.xml': smallStylesXml,
        'word/styles.xml': smallStylesXml,
        'word/numbering.xml': smallNumberingXml,
        'word/document.xml': styledDirectDocument(),
      });
      expect(
        await parseDocxBuffer(relationshipLimitBuffer, { metadataXmlLimit: relationshipLimit }),
      ).toEqual({
        blocks: [
          { kind: 'paragraph', text: 'Styled clause' },
          { kind: 'listItem', ordered: false, level: 0, text: 'Direct clause' },
        ],
        truncated: false,
        numberingIncomplete: true,
      });

      const oversizedStylesXml = stylesPart('1') + ' '.repeat(400);
      const targetLimit =
        Math.max(Buffer.byteLength(relationshipsXml), Buffer.byteLength(smallNumberingXml)) + 32;
      expect(Buffer.byteLength(oversizedStylesXml)).toBeGreaterThan(targetLimit);
      const targetLimitBuffer = await buildZip({
        'word/_rels/document.xml.rels': relationshipsXml,
        'word/paragraph-styles.xml': oversizedStylesXml,
        'word/styles.xml': smallStylesXml,
        'word/numbering.xml': smallNumberingXml,
        'word/document.xml': styledDirectDocument(),
      });
      expect(await parseDocxBuffer(targetLimitBuffer, { metadataXmlLimit: targetLimit })).toEqual({
        blocks: [
          { kind: 'paragraph', text: 'Styled clause' },
          { kind: 'listItem', ordered: true, level: 0, text: 'Direct clause', marker: '1.' },
        ],
        truncated: false,
        numberingIncomplete: true,
      });
    });

    it('reports linked styles inflate diagnostics on successful previews with throttling', async () => {
      warn.mockClear();
      _testHooks.resetInflateDiagnosticThrottle();
      const now = vi.spyOn(Date, 'now').mockReturnValue(6_000_000);
      try {
        const archive = buildZipWithRawDeflatedEntry(
          {
            'word/_rels/document.xml.rels': relationshipPart(
              relationship('rIdStyles', stylesRelationshipType, 'linked-styles.xml'),
            ),
            'word/numbering.xml': numberingPart('1', 1),
            'word/document.xml': styledDirectDocument(),
          },
          {
            name: 'word/linked-styles.xml',
            compressed: Buffer.from([0xff, 0xff, 0xff, 0xff]),
            declaredUncompressed: 64,
          },
        );
        const expectedData = {
          blocks: [
            { kind: 'paragraph', text: 'Styled clause' },
            { kind: 'listItem', ordered: true, level: 0, text: 'Direct clause', marker: '1.' },
          ],
          truncated: false,
          numberingIncomplete: true,
        };
        const response = await respondToDocxPreviewRequest({
          id: 31,
          archive: new Uint8Array(archive),
        });
        expect(response).toEqual({
          id: 31,
          data: expectedData,
          diagnostic: { stage: 'inflate', code: 'Z_DATA_ERROR' },
        });
        expect(Object.keys(response ?? {}).sort()).toEqual(['data', 'diagnostic', 'id']);
        expect(Object.keys(response?.data ?? {}).sort()).toEqual([
          'blocks',
          'numberingIncomplete',
          'truncated',
        ]);
        expect(JSON.stringify(response?.diagnostic)).not.toContain('linked-styles');
        expect(JSON.stringify(response?.diagnostic)).not.toContain('Styled clause');
        expect(JSON.stringify(response?.diagnostic)).not.toContain('Error');

        expect(await parseDocxBufferInWorker(archive, { fork: inProcessFork })).toEqual(
          expectedData,
        );
        expect(warn.mock.calls).toEqual([
          ['docx preview failed', { stage: 'inflate', code: 'Z_DATA_ERROR' }],
        ]);
        const logged = JSON.stringify(warn.mock.calls);
        expect(logged).not.toContain('linked-styles.xml');
        expect(logged).not.toContain('Styled clause');

        now.mockReturnValue(6_059_999);
        await parseDocxBufferInWorker(archive, { fork: inProcessFork });
        expect(warn).toHaveBeenCalledTimes(1);
        now.mockReturnValue(6_060_000);
        await parseDocxBufferInWorker(archive, { fork: inProcessFork });
        expect(warn).toHaveBeenCalledTimes(2);
      } finally {
        now.mockRestore();
        _testHooks.resetInflateDiagnosticThrottle();
      }
    });

    it('reports linked numbering and relationship-part inflate diagnostics on success', async () => {
      warn.mockClear();
      _testHooks.resetInflateDiagnosticThrottle();
      const corrupt = {
        compressed: Buffer.from([0xff, 0xff, 0xff, 0xff]),
        declaredUncompressed: 64,
      };
      const numberingArchive = buildZipWithRawDeflatedEntry(
        {
          'word/_rels/document.xml.rels': relationshipPart(
            relationship('rIdNumbering', numberingRelationshipType, 'linked-numbering.xml'),
          ),
          'word/styles.xml': stylesPart('1'),
          'word/document.xml': styledDirectDocument(),
        },
        { name: 'word/linked-numbering.xml', ...corrupt },
      );
      expect(
        await respondToDocxPreviewRequest({ id: 32, archive: new Uint8Array(numberingArchive) }),
      ).toEqual({
        id: 32,
        data: {
          blocks: [
            { kind: 'listItem', ordered: false, level: 0, text: 'Styled clause' },
            { kind: 'listItem', ordered: false, level: 0, text: 'Direct clause' },
          ],
          truncated: false,
          numberingIncomplete: true,
        },
        diagnostic: { stage: 'inflate', code: 'Z_DATA_ERROR' },
      });

      _testHooks.resetInflateDiagnosticThrottle();
      const relsArchive = buildZipWithRawDeflatedEntry(
        {
          'word/styles.xml': stylesPart('1'),
          'word/numbering.xml': numberingPart('1', 1),
          'word/document.xml': styledDirectDocument(),
        },
        { name: 'word/_rels/document.xml.rels', ...corrupt },
      );
      expect(
        await respondToDocxPreviewRequest({ id: 33, archive: new Uint8Array(relsArchive) }),
      ).toEqual({
        id: 33,
        data: {
          blocks: [
            { kind: 'paragraph', text: 'Styled clause' },
            { kind: 'listItem', ordered: false, level: 0, text: 'Direct clause' },
          ],
          truncated: false,
          numberingIncomplete: true,
        },
        diagnostic: { stage: 'inflate', code: 'Z_DATA_ERROR' },
      });
      await parseDocxBufferInWorker(relsArchive, { fork: inProcessFork });
      expect(warn.mock.calls).toEqual([
        ['docx preview failed', { stage: 'inflate', code: 'Z_DATA_ERROR' }],
      ]);
      _testHooks.resetInflateDiagnosticThrottle();
    });

    it('sanitizes success diagnostics at the worker boundary and stays quiet on success', async () => {
      warn.mockClear();
      _testHooks.resetInflateDiagnosticThrottle();
      const normal = await buildZip({
        'word/_rels/document.xml.rels': relationshipPart(
          relationship('rIdStyles', stylesRelationshipType, 'styles.xml'),
          relationship('rIdNumbering', numberingRelationshipType, 'numbering.xml'),
        ),
        'word/styles.xml': stylesPart('1'),
        'word/numbering.xml': numberingPart('1', 1),
        'word/document.xml': styledDirectDocument(),
      });
      expect(await parseDocxBufferInWorker(normal, { fork: inProcessFork })).toEqual({
        blocks: [
          { kind: 'listItem', ordered: true, level: 0, text: 'Styled clause', marker: '1.' },
          { kind: 'listItem', ordered: true, level: 0, text: 'Direct clause', marker: '2.' },
        ],
        truncated: false,
      });
      expect(warn).not.toHaveBeenCalled();

      const child = new FakeChild(false);
      const pending = parseDocxBufferInWorker(new Uint8Array(normal), {
        fork: () => asChild(child),
      });
      await vi.waitFor(() => expect(child.posted).toHaveLength(1));
      const posted = child.posted[0] as { id: number };
      child.emit('message', {
        id: posted.id,
        data: {
          blocks: [{ kind: 'paragraph', text: 'Visible body' }],
          truncated: false,
          numberingIncomplete: true,
        },
        diagnostic: {
          stage: 'inflate',
          code: 'private-code',
          path: ABS,
          message: 'Visible body error',
          extra: 'private-extra',
        },
      });
      expect(await pending).toEqual({
        blocks: [{ kind: 'paragraph', text: 'Visible body' }],
        truncated: false,
        numberingIncomplete: true,
      });
      expect(warn.mock.calls).toEqual([
        ['docx preview failed', { stage: 'inflate', code: 'UNKNOWN' }],
      ]);
      const logged = JSON.stringify(warn.mock.calls);
      expect(logged).not.toContain('private-code');
      expect(logged).not.toContain('report.docx');
      expect(logged).not.toContain('Visible body');
      expect(logged).not.toContain('private-extra');
    });

    describe('package main document relationships', () => {
      const packageOfficeDocumentType =
        'http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument';
      const strictPackageOfficeDocumentType =
        'http://purl.oclc.org/ooxml/officeDocument/relationships/officeDocument';

      it('resolves a package-root main document and its derived metadata relationships', async () => {
        const buffer = await buildZip({
          '_rels/.rels': relationshipPart(
            relationship('rIdMain', packageOfficeDocumentType, 'document.xml'),
          ),
          '_rels/document.xml.rels': relationshipPart(
            relationship('rIdStyles', stylesRelationshipType, 'meta/root-styles.xml'),
            relationship('rIdNumbering', numberingRelationshipType, 'root-numbering.xml'),
          ),
          'document.xml': styledDirectDocument(),
          'meta/root-styles.xml': stylesPart('1'),
          'root-numbering.xml': numberingPart('1', 1),
          'word/_rels/document.xml.rels': relationshipPart(
            relationship('rIdStyles', stylesRelationshipType, 'decoy-styles.xml'),
          ),
          'word/document.xml': `<w:document xmlns:w="${wordNamespace}"><w:body><w:p><w:r><w:t>Decoy</w:t></w:r></w:p></w:body></w:document>`,
          'word/decoy-styles.xml': stylesPart('1'),
          'word/styles.xml': stylesPart('1'),
          'word/numbering.xml': numberingPart('1', 1),
        });
        expect(await parseDocxBuffer(buffer)).toEqual({
          blocks: [
            { kind: 'listItem', ordered: true, level: 0, text: 'Styled clause', marker: '1.' },
            { kind: 'listItem', ordered: true, level: 0, text: 'Direct clause', marker: '2.' },
          ],
          truncated: false,
        });
      });

      it('resolves renamed and subdirectory main documents with strict relationships', async () => {
        const buffer = await buildZip({
          '_rels/.rels': `<pr:Relationships xmlns:pr="${relationshipsNamespace}"><pr:Relationship Id="rIdMain" Type="${strictPackageOfficeDocumentType}" Target="/word/deep/main.xml" TargetMode="Internal"/><pr:Relationship Id="rIdLink" Type="http://example.invalid/type" Target="https://example.invalid/x" TargetMode="External"/></pr:Relationships>`,
          'word/deep/main.xml': styledDirectDocument(strictWordNamespace),
          'word/deep/_rels/main.xml.rels': relationshipPart(
            relationship('rIdStyles', strictStylesRelationshipType, '../meta/strict-styles.xml'),
            relationship(
              'rIdNumbering',
              strictNumberingRelationshipType,
              '/shared/strict-numbering.xml',
            ),
          ),
          'word/meta/strict-styles.xml': stylesPart('1', strictWordNamespace),
          'shared/strict-numbering.xml': numberingPart('1', 1, strictWordNamespace),
          'word/document.xml': `<w:document xmlns:w="${wordNamespace}"><w:body><w:p><w:r><w:t>Decoy</w:t></w:r></w:p></w:body></w:document>`,
          'word/styles.xml': stylesPart('1'),
          'word/numbering.xml': numberingPart('1', 1),
        });
        expect(await parseDocxBuffer(buffer)).toEqual({
          blocks: [
            { kind: 'listItem', ordered: true, level: 0, text: 'Styled clause', marker: '1.' },
            { kind: 'listItem', ordered: true, level: 0, text: 'Direct clause', marker: '2.' },
          ],
          truncated: false,
        });
      });

      it('keeps default compatibility and accepts a normal package officeDocument relationship', async () => {
        const expected = {
          blocks: [
            { kind: 'listItem', ordered: true, level: 0, text: 'Styled clause', marker: '1.' },
            { kind: 'listItem', ordered: true, level: 0, text: 'Direct clause', marker: '2.' },
          ],
          truncated: false,
        };
        const withoutPackageRelationships = await buildZip({
          'word/styles.xml': stylesPart('1'),
          'word/numbering.xml': numberingPart('1', 1),
          'word/document.xml': styledDirectDocument(),
        });
        const normalPackageRelationships = await buildZip({
          '_rels/.rels': relationshipPart(
            relationship('rIdMain', packageOfficeDocumentType, 'word/document.xml'),
            relationship(
              'rIdLink',
              'http://schemas.openxmlformats.org/officeDocument/2006/relationships/hyperlink',
              'https://example.invalid/link',
              'External',
            ),
          ),
          'word/_rels/document.xml.rels': relationshipPart(
            relationship('rIdStyles', stylesRelationshipType, 'styles.xml'),
            relationship('rIdNumbering', numberingRelationshipType, 'numbering.xml'),
          ),
          'word/styles.xml': stylesPart('1'),
          'word/numbering.xml': numberingPart('1', 1),
          'word/document.xml': styledDirectDocument(),
        });
        expect(await parseDocxBuffer(withoutPackageRelationships)).toEqual(expected);
        expect(await parseDocxBuffer(normalPackageRelationships)).toEqual(expected);
      });

      it('rejects invalid package main-document relationships with controlled errors', async () => {
        const packageRelationship = (target: string, targetMode?: string) =>
          relationshipPart(
            relationship('rIdMain', packageOfficeDocumentType, target, targetMode),
          );
        const wrongRoot = await buildZip({
          '_rels/.rels': packageRelationship('main.xml'),
          'main.xml': `<w:settings xmlns:w="${wordNamespace}"><w:document><w:body><w:p><w:r><w:t>Hidden</w:t></w:r></w:p></w:body></w:document></w:settings>`,
          'word/document.xml': styledDirectDocument(),
        });
        expect(await codeOf(parseDocxBuffer(wrongRoot))).toBe('INVALID_PARAMS');

        const foreignNamespace = await buildZip({
          '_rels/.rels': packageRelationship('main.xml'),
          'main.xml': '<x:document xmlns:x="urn:not-word"><x:body><x:p><x:r><x:t>Hidden</x:t></x:r></x:p></x:body></x:document>',
          'word/document.xml': styledDirectDocument(),
        });
        expect(await codeOf(parseDocxBuffer(foreignNamespace))).toBe('INVALID_PARAMS');

        const duplicateRelationship = await buildZip({
          '_rels/.rels': relationshipPart(
            relationship('rIdA', packageOfficeDocumentType, 'document.xml'),
            relationship('rIdB', packageOfficeDocumentType, 'document.xml'),
          ),
          'document.xml': styledDirectDocument(),
        });
        expect(await codeOf(parseDocxBuffer(duplicateRelationship))).toBe('INVALID_PARAMS');

        const external = await buildZip({
          '_rels/.rels': packageRelationship('main.xml', 'External'),
          'main.xml': styledDirectDocument(),
        });
        expect(await codeOf(parseDocxBuffer(external))).toBe('INVALID_PARAMS');

        const missing = await buildZip({
          '_rels/.rels': packageRelationship('missing.xml'),
          'word/document.xml': styledDirectDocument(),
        });
        expect(await codeOf(parseDocxBuffer(missing))).toBe('INVALID_PARAMS');

        const wrongPackageNamespace = await buildZip({
          '_rels/.rels': `<Relationships xmlns="urn:not-opc"><Relationship Id="rIdMain" Type="${packageOfficeDocumentType}" Target="document.xml"/></Relationships>`,
          'document.xml': styledDirectDocument(),
          'word/document.xml': styledDirectDocument(),
        });
        expect(await codeOf(parseDocxBuffer(wrongPackageNamespace))).toBe('INVALID_PARAMS');

        const duplicateEntry = buildZipWithRawDeflatedEntry(
          {
            '_rels/.rels': packageRelationship('word/document.xml'),
            'word/document.xml': styledDirectDocument(),
          },
          {
            name: 'word/document.xml',
            compressed: deflateRawSync(Buffer.from(styledDirectDocument())),
            declaredUncompressed: Buffer.byteLength(styledDirectDocument()),
          },
        );
        expect(await codeOf(parseDocxBuffer(duplicateEntry))).toBe('INVALID_PARAMS');

        const oversizedMain = buildZipWithRawDeflatedEntry(
          { '_rels/.rels': packageRelationship('document.xml') },
          {
            name: 'document.xml',
            compressed: deflateRawSync(Buffer.from('<w:document><w:body/></w:document>')),
            declaredUncompressed: 16 * 1024 * 1024 + 1,
          },
        );
        expect(await codeOf(parseDocxBuffer(oversizedMain))).toBe('PRECONDITION_FAILED');
      });
    });
  });
});
