import { describe, expect, it } from 'vitest';
import {
  describeTextPreviewFailure,
  formatByteSize,
  isHtmlFilePreviewCandidate,
  isTextFilePreviewCandidate,
  nonTextFilePreviewStatusText,
  remoteFilePreviewKind,
  textPreviewStatusText,
  type TextFilePreviewState,
} from '../filePreview.js';

describe('file preview shared model', () => {
  it('recognizes Solidity source without admitting an unknown extension', () => {
    expect(remoteFilePreviewKind('Contract.SOL')).toBe('text');
    expect(remoteFilePreviewKind('Contract.sol.zip')).toBe('binary');
  });
  it.each(['Directory.Build.props', 'App.CSPROJ.USER', '.globalconfig', 'Page.razor', 'Page.axaml',
    'Module.vb', 'script.csx', 'query.gql', 'api.http', 'schema.thrift', 'schema.avsc'])(
    'recognizes .NET text file %s', name => expect(remoteFilePreviewKind(name)).toBe('text'),
  );
  it('does not classify NuGet zip packages as text', () => {
    expect(remoteFilePreviewKind('package.nupkg')).toBe('binary');
  });
  it('formats preview status without implying eager file reads', () => {
    expect(textPreviewStatusText({ status: 'idle' }, true)).toContain('按需读取远程文本预览');
    expect(textPreviewStatusText({ status: 'loading' }, true)).toBe('正在从远程电脑读取文本预览');
    expect(textPreviewStatusText({ status: 'ready', data: 'hello', size: 1024 }, true)).toBe('已加载文本预览 · 1.0 KB');
    expect(textPreviewStatusText({ status: 'unavailable', message: 'blocked', size: 0 }, true)).toBe('blocked');
    expect(textPreviewStatusText({ status: 'idle' }, false)).toContain('无法从远程电脑读取预览');
  });

  it('marks HTML generated artifacts as render-first previews without leaving the text channel', () => {
    expect(isHtmlFilePreviewCandidate('/repo/report.html')).toBe(true);
    expect(isHtmlFilePreviewCandidate('/repo/report.htm')).toBe(true);
    expect(isHtmlFilePreviewCandidate('/repo/REPORT.HTML')).toBe(true);
    expect(isTextFilePreviewCandidate('/repo/report.html')).toBe(true);
    expect(remoteFilePreviewKind('/repo/report.html')).toBe('text');

    expect(isHtmlFilePreviewCandidate('/repo/notes.md')).toBe(false);
    expect(isHtmlFilePreviewCandidate('/repo/index.html.bak')).toBe(false);
    expect(isHtmlFilePreviewCandidate('/repo/archive.zip')).toBe(false);
    expect(isHtmlFilePreviewCandidate('')).toBe(false);
    expect(isHtmlFilePreviewCandidate('/repo/page.xhtml')).toBe(false);
    expect(isTextFilePreviewCandidate('/repo/page.xhtml')).toBe(true);
  });

  it('入参只吃真实文件名,`?` / `#` 一律按合法字符处理(review P2)', () => {
    expect(isHtmlFilePreviewCandidate('/repo/notes.html#readme.txt')).toBe(false);
    expect(isHtmlFilePreviewCandidate('/repo/report.html?draft')).toBe(false);
    expect(isHtmlFilePreviewCandidate('/repo/report.htm#notes')).toBe(false);
    expect(isHtmlFilePreviewCandidate('/repo/report#draft.html')).toBe(true);
    expect(isHtmlFilePreviewCandidate('/repo/report?v=1.html')).toBe(true);
    expect(isHtmlFilePreviewCandidate('/repo/report.html ')).toBe(false);
    expect(isHtmlFilePreviewCandidate('/repo/payload.htm\t')).toBe(false);
    expect(isHtmlFilePreviewCandidate('/repo/report.html')).toBe(true);
    expect(isHtmlFilePreviewCandidate('/repo/report.html\\')).toBe(false);
    expect(isHtmlFilePreviewCandidate('report.html\\')).toBe(false);
    expect(isHtmlFilePreviewCandidate('/repo/report.html/')).toBe(false);
    expect(isHtmlFilePreviewCandidate('C:\\proj\\report.html')).toBe(true);
  });

  it('入参按真实文件名处理,`?` / `#` 不再被当 URL 语法截断(review P1)', () => {
    expect(remoteFilePreviewKind('/repo/report#draft.html')).toBe('text');
    expect(remoteFilePreviewKind('/repo/report?v=1.html')).toBe('text');
    expect(isHtmlFilePreviewCandidate('/repo/report#draft.html')).toBe(true);
    expect(isHtmlFilePreviewCandidate('/repo/report?v=1.html')).toBe(true);
    expect(remoteFilePreviewKind('/repo/notes.html#readme.txt')).toBe('text');
    expect(remoteFilePreviewKind('/repo/data.zip?x=1')).toBe('binary');
  });

  it('only treats desktop text-like files as remote text preview candidates', () => {
    expect(remoteFilePreviewKind('/repo/notes.md')).toBe('text');
    expect(remoteFilePreviewKind('/repo/Makefile')).toBe('text');
    expect(remoteFilePreviewKind('/repo/spec.pdf')).toBe('pdf');
    expect(remoteFilePreviewKind('/repo/workflow.drawio')).toBe('drawio');
    expect(remoteFilePreviewKind('/repo/workflow.drawio.svg')).toBe('drawio');
    expect(remoteFilePreviewKind('/repo/sheet.xlsx')).toBe('office');
    expect(remoteFilePreviewKind('/repo/archive.zip')).toBe('binary');
    expect(remoteFilePreviewKind('')).toBe('unknown');
    expect(isTextFilePreviewCandidate('/repo/notes.md')).toBe(true);
    expect(isTextFilePreviewCandidate('/repo/spec.pdf')).toBe(false);
  });

  it('keeps non-text file fallbacks explicit instead of exposing the text-read action', () => {
    expect(nonTextFilePreviewStatusText('pdf')).toContain('PDF 文件暂不在手机版内嵌预览');
    expect(nonTextFilePreviewStatusText('drawio')).toContain('Draw.io 文件暂不在手机版内嵌预览');
    expect(nonTextFilePreviewStatusText('office')).toContain('Office 文件暂不在手机版内嵌预览');
    expect(nonTextFilePreviewStatusText('binary')).toContain('当前文件不是文本格式');
    expect(nonTextFilePreviewStatusText('unknown')).toContain('当前文件类型无法确认');
    expect(textPreviewStatusText({ status: 'idle' }, false, 'pdf')).toContain('PDF 文件暂不在手机版内嵌预览');
    expect(textPreviewStatusText({ status: 'idle' }, false, 'drawio')).toContain('Draw.io 文件暂不在手机版内嵌预览');
  });

  it('keeps remote preview failure reasons actionable', () => {
    expect(describeTextPreviewFailure({
      success: false,
      reason: 'oversize',
      size: 8 * 1024 * 1024,
      limitMb: 5,
    })).toContain('文件超过远程预览上限');
    expect(describeTextPreviewFailure({ success: false, reason: 'forbidden', size: 0 })).toBe('被控电脑拒绝读取这个路径。');
    expect(describeTextPreviewFailure({ success: false, reason: 'not_found', size: 0 })).toBe('被控电脑上没有找到这个文件。');
    expect(describeTextPreviewFailure({ success: false, reason: 'read_failed', size: 0, error: 'EACCES' })).toBe('读取失败: EACCES');
    expect(describeTextPreviewFailure({ success: false, size: 128, error: 'binary file' })).toBe('binary file');
  });

  it('keeps the state union intentionally narrow', () => {
    const state: TextFilePreviewState = { status: 'ready', data: 'ok', size: 2 };
    expect(textPreviewStatusText(state, true)).toContain('已加载文本预览');
  });

  it('picks the byte unit from the rounded label, not from the raw byte count', () => {
    expect(formatByteSize(1024 * 1024 - 1)).toBe('1.0 MB');
    expect(formatByteSize(1024 * 1024 * 1024 - 1)).toBe('1.0 GB');
    expect(formatByteSize(1023)).toBe('1023 B');
    expect(formatByteSize(1024)).toBe('1.0 KB');
    expect(formatByteSize(1024 * 1023)).toBe('1023.0 KB');
    expect(formatByteSize(1024 * 1024)).toBe('1.0 MB');
    expect(formatByteSize(18700)).toBe('18.3 KB');
    expect(formatByteSize(0)).toBe('');
    expect(formatByteSize(-5)).toBe('');
    expect(formatByteSize(Number.NaN)).toBe('');
  });

  it('keeps the remote preview failure text on the carried unit', () => {
    expect(describeTextPreviewFailure({
      success: false,
      reason: 'oversize',
      size: 1024 * 1024 - 1,
      limitMb: 1,
    })).toBe('文件超过远程预览上限 · 1 MB · 当前 1.0 MB');
    expect(textPreviewStatusText({ status: 'ready', data: 'x', size: 1024 * 1024 * 1024 - 1 }, true))
      .toBe('已加载文本预览 · 1.0 GB');
  });
});
