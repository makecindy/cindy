import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

import { interceptHtmlNavigation } from '@/session/htmlNavigationPolicy';
import { pathDisplayName } from '@/session/chatPathCandidate';
import { isHtmlFilePreviewCandidate } from '@/session/filePreview';

function readSource(rel: string): string {
  return readFileSync(resolve(process.cwd(), rel), 'utf8').replace(/\r\n/g, '\n');
}

const source = readSource('app/files/preview/[sessionId].tsx');

describe('remote file preview pager wiring', () => {
  it.each(['app/files/[sessionId].tsx', 'app/files/preview/[sessionId].tsx'])('cancels the in-flight export on blur and on Cancel, including the phone download and share sheet, in %s', (path) => {
    const routeSource = readSource(path);
    expect(routeSource).toContain('useFocusEffect(useCallback(() => cancelExport, [cancelExport]));');
    expect(routeSource).toMatch(/onCancel(Notice)?[=:] ?\{? ?cancelExport/);
    expect(routeSource).toMatch(/await import\('expo-sharing'\);\n\s*if \(run\.cancelled\) return;\n\s*await sharing\.shareAsync/);
    expect(routeSource).toMatch(/run\.abort\.abort\(\);/);
    expect(routeSource).toMatch(/downloadRemoteMediaShareTemp\(url, mime, item\.name, run\.abort\.signal\)/);
  });

  it.each(['app/files/[sessionId].tsx', 'app/files/preview/[sessionId].tsx'])('passes the route device ID into the source gate for %s', (path) => {
    const routeSource = readSource(path).split('export default function ')[1]?.split('\n}\n')[0] ?? '';
    if (path.includes('/preview/')) {
      expect(routeSource).toContain('const params = useLocalSearchParams<PreviewRouteParams>()');
      expect(routeSource).toContain('const { sessionId, deviceId, relPath, absPath } = params');
    } else {
      expect(routeSource).toContain('const { sessionId, deviceId } = useLocalSearchParams<');
    }
    expect(routeSource).toContain('deviceId={readRouteString(deviceId) ?? undefined}');
  });

  it('exposes source readiness only on the visible loaded text page', () => {
    const textPage = source.slice(source.indexOf('function TextPreviewPage('), source.indexOf('function ImagePreviewPage('));
    const sourceList = textPage.match(/<TextDocumentPreview\s[\s\S]*?text=\{previewText\}[\s\S]*?lines=\{previewLines \?\? undefined\}[\s\S]*?testID=\{visible \? 'filePreview.sourceReady' : undefined\}/);
    expect(sourceList).not.toBeNull();
    expect(textPage).toMatch(/<PagedTextDocument\s[\s\S]*?pages=\{state.pages\}[\s\S]*?testID=\{visible \? 'filePreview.sourceReady' : undefined\}/);
    const loadingBranch = textPage.indexOf("state.status === 'loading' ? (");
    const unavailableBranch = textPage.indexOf("state.status === 'unavailable' ? (");
    expect(loadingBranch).toBeGreaterThanOrEqual(0);
    expect(unavailableBranch).toBeGreaterThan(loadingBranch);
    expect(textPage.indexOf(sourceList![0])).toBeGreaterThan(unavailableBranch);
  });

  it('reserves horizontal gestures for the PDF WebView', () => {
    expect(source).toContain("current.previewKind === 'pdf' && PDF_PREVIEWS_INLINE");
  });

  it('HTML 渲染态同样让出外层横滑,让内层 WebView 能横向平移', () => {
    expect(source).toMatch(/scrollEnabled=\{[^}]*!\(current.previewKind === 'pdf' && PDF_PREVIEWS_INLINE\) && htmlPanPageKey !== current.key && markdownPagerPageKey !== current.key\}/);
    const markdownReader = readSource('src/session/MarkdownFileReader.tsx');
    expect(markdownReader).toContain('injectedJavaScript={onPageSwipe ? MARKDOWN_FILE_PAGER_SCRIPT : undefined}');
    expect(markdownReader).toContain('onMessage={onPageSwipe || onImagePress ? handleMessage : undefined}');
    expect(source).toContain('setHtmlPanPageKey((prev) => (wants ? key : (prev === key ? null : prev)))');
    expect(source).toContain("visible && richKind === 'html' && richView === 'rendered'");
    expect(source).toContain("htmlSnapshot.foreground && (!!website || (!!htmlSnapshot.preview && !htmlError))");
    expect(source).toContain("visible && richKind === 'html' && richView === 'rendered' && !website");
    expect(source).toContain('return () => onHtmlPanChange?.(item.key, false)');
  });

  it('keeps ordinary PDF gestures out of WebView remount and reload triggers', () => {
    expect(source).toContain("item.previewKind === 'pdf' ? item.key : `${item.key}:${recoveryEpoch}`");
    expect(source).not.toContain('keyExtractor={(item) => `${item.key}:${pageIndex}');
    expect(source).not.toContain('<WebView key=');
    expect(source).toContain('const pdfSource = useMemo(() => (url ? { uri: url } : null), [url]);');
    expect(source).toContain('<PdfDocumentPreview uri={pdfSource.uri} />');
    const reader = readSource('src/session/PdfDocumentPreview.tsx');
    expect(reader).toContain('key={webViewKey}');
    expect(reader).toContain('JSON.stringify([uri, retry, colors.surface, colors.textPrimary])');
    expect(reader).toContain('useDocumentPreviewTransfer(previewData, html, web, usesPdfRanges(previewData))');
    expect(reader).toContain('source={{ html }}');
    expect(reader).toContain('injectedJavaScript={MARKDOWN_FILE_PAGER_SCRIPT}');
    expect(reader).not.toContain('navigation.count > 1 ? MARKDOWN_FILE_PAGER_SCRIPT');
    const document = reader.slice(reader.indexOf('const html = useMemo('), reader.indexOf('const command ='));
    expect(document).toContain('[previewData, pdfRuntime, colors.surface, colors.textPrimary]');
    expect(document).not.toMatch(/\b(?:status|zoom|page)\b/);
  });

  it('retries a failed PDF after device recovery without remounting a loaded WebView', () => {
    expect(source).toContain('requestedAtRecoveryEpochRef.current >= recoveryEpoch');
    expect(source).toContain('setRequestEpoch((epoch) => epoch + 1)');
  });

  it('gives the audio/video player a definite height inside the preview page', () => {
    expect(source).toMatch(/avPlayer: \{[^}]*\bflex: 1\b[^}]*\}/);
    expect(source).toContain('style={styles.avPlayer}');
  });

  it('pins every link of the player height chain, not just avPlayer (review P2)', () => {
    expect(source).toContain('<View style={{ width: pageWidth }}>');
    expect(source).toMatch(/avPage: \{[^}]*\bflex: 1\b[^}]*\}/);
    expect(source).toMatch(/safeArea: \{[^}]*\bflex: 1\b[^}]*\}/);
    const playerSource = readSource('src/session/mediaPlayerWebView.tsx');
    expect(playerSource).toContain("style={{ backgroundColor: 'transparent', flex: 1 }}");
  });

  it('pauses the audio/video player when its preview page becomes inactive', () => {
    const filePage = source.slice(source.indexOf('function FilePreviewPage('), source.indexOf('function AvPreviewPage('));
    expect(filePage).toMatch(/<AvPreviewPage[^>]*visible=\{visible\}[^>]*\/>/);
    const avPage = source.slice(source.indexOf('function AvPreviewPage('), source.indexOf('function PdfPreviewPage('));
    expect(avPage).toMatch(/<RemoteMediaPlayerWebView[^>]*visible=\{visible\}[^>]*\/>/);
    expect(avPage).toMatch(/<NativeVideoPlayer[^>]*visible=\{visible\}[^>]*\/>/);
    const playerSource = readSource('src/session/mediaPlayerWebView.tsx');
    expect(playerSource).toContain('if (lifecycleRef.current.onVisibilityChange(visible)) pausePlayback();');
    const nativeSource = readSource('src/session/NativeVideoPlayer.tsx');
    expect(nativeSource).toContain('if (lifecycleRef.current.onVisibilityChange(visible)) player.pause();');
  });

  it('plays video with the system player and keeps it filling the page', () => {
    const avPage = source.slice(source.indexOf('function AvPreviewPage('), source.indexOf('function PdfPreviewPage('));
    expect(avPage).toContain("if (kind === 'video' && !nativeFailed && !url.startsWith('data:')) {");
    expect(avPage).toContain('onError={handleNativePlaybackError}');
    expect(avPage).toContain('setNativeFailed(true);');
    const nativeSource = readSource('src/session/NativeVideoPlayer.tsx');
    expect(nativeSource).toMatch(/stage: \{[^}]*\bflex: 1\b[^}]*\}/);
    expect(nativeSource).toContain('nativeControls');
  });

  it('shows real upload progress while the computer stages audio/video', () => {
    const avPage = source.slice(source.indexOf('function AvPreviewPage('), source.indexOf('function PdfPreviewPage('));
    expect(avPage).toContain('if (!cancelled) setProgress(measure(uploaded, total));');
    expect(avPage).toContain('formatTransferProgress(progress)');
  });
});

const htmlReaderSource = readSource('src/session/HtmlFileReader.tsx');
const source_reader = htmlReaderSource;
const navPolicySource = readSource('src/session/htmlNavigationPolicy.ts');

describe('HTML 渲染态的 WebView 约束', () => {
  it('显式给 baseUrl,不吃两端默认值不一致(Android 空串会吞掉页内锚点)', () => {
    expect(htmlReaderSource).toContain("useAndroidLargeHtmlSource(previewUrl ? '' : guardedHtml, {");
    expect(htmlReaderSource).toContain("baseUrl: 'about:blank'");
    expect(htmlReaderSource).toContain('const source = previewUrl ? { uri: previewUrl } : largeHtml.source;');
    expect(htmlReaderSource).toContain('source={source}');
  });

  it('回调是唯一导航决策点:originWhitelist 不得收窄', () => {
    expect(htmlReaderSource).toContain('onShouldStartLoadWithRequest={interceptNavigation}');
    expect(htmlReaderSource).toContain('interceptHtmlNavigation(request, documentSettledRef.current, bootstrapUrlRef.current)');
    expect(htmlReaderSource).toContain("originWhitelist={['*']}");
    expect(htmlReaderSource).not.toContain("originWhitelist={['about:blank']}");
  });

  it('Android 多窗口必须关闭:window.open / target=_blank 不经过导航回调', () => {
    expect(htmlReaderSource).toContain('setSupportMultipleWindows={false}');
  });

  it('Android 关掉 file:// 读取能力(不可信页面不得探测 app 沙盒)', () => {
    expect(htmlReaderSource).toContain('allowFileAccess={false}');
  });

  it('零出网信道:连用户点击的 http(s) 外链也不外送', () => {
    expect(htmlReaderSource).toContain("import { StyleSheet, View } from 'react-native';");
    expect(htmlReaderSource).not.toMatch(/\bLinking\.\w/);
    const decision = /export function interceptHtmlNavigation[\s\S]*?\n\}/.exec(navPolicySource);
    expect(decision, '未找到导航决策函数').not.toBeNull();
    expect(decision![0].trimEnd().endsWith('return false;\n}')).toBe(true);
    expect(navPolicySource).not.toMatch(/if\s*\(.*startsWith\('about:'\).*\)\s*return true/);
    expect(navPolicySource).not.toMatch(/^import \{[^}]*\} from 'react-native'/m);
    expect(htmlReaderSource).not.toMatch(/onMessage\s*=/);
  });

  it('可执行 WebView 只为真正可见的当前页挂载', () => {
    expect(source).toContain('!visible ? (');
    expect(source).toContain('<HtmlSnapshotReader preview={htmlSnapshot.preview}');
    expect(source).toContain('testID="filePreview.htmlOffscreen"');
    expect(source).not.toMatch(/active\s*\?\s*\(\s*<HtmlFileReader/);
  });

  it('挂载门含屏级焦点,本屏被压栈后脚本不再跑', () => {
    expect(source).toContain('visible={screenFocused && index === pageIndex}');
    expect(source).toContain('const screenFocused = useIsFocused()');
    expect(source).toMatch(/import \{[^}]*useIsFocused[^}]*\} from 'expo-router'/);
  });
});

describe('HTML 生成物的渲染态接线', () => {
  it('rendered HTML uses a complete snapshot while source mode retains the text reader', () => {
    expect(source).toContain('content: richKind ? content : undefined');
    expect(source).toContain('useHtmlSnapshot(');
    expect(source).toContain('<HtmlSnapshotReader preview={htmlSnapshot.preview}');
    expect(source).not.toContain('useHtmlLocalResources(');
  });

  it('failed snapshots show recovery without publishing a partially fetched page', () => {
    expect(source).toContain('testID="filePreview.htmlError"');
    expect(source).toContain("t('files.preview.htmlSnapshotTooLarge')");
    expect(source).toContain('onPress: htmlSnapshot.retry');
    expect(readSource('src/session/HtmlFileReader.tsx')).toContain('{preview ? <WebView');
    expect(readSource('src/session/useHtmlSnapshot.ts')).toContain('const current = enabled && foreground');
  });

  it('downloads stop on source mode, invisibility, background, and source identity changes', () => {
    const hook = readSource('src/session/useHtmlSnapshot.ts');
    expect(hook).toContain('if (!enabled || !foreground) {');
    expect(hook).toContain('controller.abort()');
    expect(hook).toContain('preview?.close()');
    expect(hook).toContain('[absPath, enabled, foreground, prepare, epoch]');
    expect(source).toContain("visible && richKind === 'html' && richView === 'rendered'");
  });

  it('markdown 与 HTML 共用同一套双态机(不再是 markdown 专用)', () => {
    expect(source).toContain("const richKind = richTextKindOf(item.relPath)");
    expect(source).toContain("useState<'rendered' | 'source'>(richKind ? 'rendered' : 'source')");
    expect(source).toContain("const canRenderRich = richKind === 'html' || (richKind !== null && (state.status === 'paged' || typeof ready?.content === 'string'))");
  });

  it('进 WebView 的判定必须吃 relPath(真实路径),不得吃 name(展示名)', () => {
    expect(source).toContain('richTextKindOf(item.relPath)');
    expect(source).toContain('avKindFor(item.relPath)');
    expect(source).not.toContain('richTextKindOf(item.name)');
    expect(source).not.toContain('avKindFor(item.name)');
    expect(source).not.toMatch(/richTextKindOf\(\s*pathDisplayName/);
    expect(source).not.toMatch(/isHtmlFilePreviewCandidate\(\s*pathDisplayName/);
  });

  it('行为级证据:pathDisplayName 会削掉尾随反斜杠,足以让非 HTML 文件冒充 HTML', () => {
    const posixTrailingBackslash = '/repo/report.html\\';
    expect(pathDisplayName(posixTrailingBackslash)).toBe('report.html');
    expect(isHtmlFilePreviewCandidate(pathDisplayName(posixTrailingBackslash))).toBe(true);
    expect(isHtmlFilePreviewCandidate(posixTrailingBackslash)).toBe(false);
    expect(isHtmlFilePreviewCandidate('/repo/report.html')).toBe(true);
    expect(isHtmlFilePreviewCandidate(pathDisplayName('/repo/report.html'))).toBe(true);
    expect(isHtmlFilePreviewCandidate('C:\\proj\\report.html')).toBe(true);
  });

  it('HTML 判定取共享层口径,不在页面里另写一份扩展名表', () => {
    expect(source).toContain('isHtmlFilePreviewCandidate');
    expect(source).not.toMatch(/\/\\\.\(html\|htm/);
  });
});

describe('导航门:只放行同文档锚点与首份文档加载(review P1)', () => {
  it('同文档锚点放行 —— 不替换文档,CSP 与能力剥离都还在', () => {
    for (const settled of [false, true]) {
      expect(interceptHtmlNavigation({ url: 'about:blank#toc' } as never, settled)).toBe(true);
      expect(interceptHtmlNavigation({ url: 'about:blank#a/b' } as never, settled)).toBe(true);
    }
  });

  it('首份文档加载放行一次,上闩之后 about:blank 一律拒绝', () => {
    expect(interceptHtmlNavigation({ url: 'about:blank' } as never, false)).toBe(true);
    expect(interceptHtmlNavigation({ url: '' } as never, false)).toBe(true);
    expect(interceptHtmlNavigation({ url: 'about:blank' } as never, true)).toBe(false);
    expect(interceptHtmlNavigation({ url: '' } as never, true)).toBe(false);
  });

  it('其它 about: 形态一律拒绝(不再整段放行)', () => {
    for (const settled of [false, true]) {
      for (const url of ['about:srcdoc', 'about:config', 'about:blank?x=1', 'ABOUT:BLANK']) {
        expect(interceptHtmlNavigation({ url } as never, settled)).toBe(false);
      }
    }
  });

  it('http(s) / 自定义 scheme / file 一律拒绝,与闩状态无关', () => {
    for (const settled of [false, true]) {
      for (const url of [
        'https://evil.example/?d=x', 'http://x', 'file:///etc/passwd',
        'tel:123', 'mailto:a@b.c', 'intent://x', 'javascript:alert(1)',
      ]) {
        expect(interceptHtmlNavigation({ url } as never, settled)).toBe(false);
      }
    }
  });

  it('闩由 onLoadEnd 合上,换 html 时重置(渲染期比对,不用弱 key)', () => {
    const htmlFileReader = source_reader.slice(source_reader.indexOf('export function HtmlFileReader('));
    expect(htmlFileReader).toContain('if (!renderer.isCurrent()) return;');
    expect(htmlFileReader).toContain('documentSettledRef.current = true;');
    expect(htmlFileReader).toContain('lastSourceKeyRef.current.html !== guardedHtml');
    expect(htmlFileReader).toContain('lastSourceKeyRef.current.bootstrapUrl !== largeHtml.bootstrapUrl');
    expect(htmlFileReader).toContain('documentSettledRef.current = false');
    expect(htmlFileReader).not.toContain('key={guardedHtml.length}');
  });

  it('opens HTML straight into the pending browser chrome instead of the classic header', () => {
    const pending = source.slice(source.indexOf('if (!current || !siblings) {'), source.indexOf("const htmlBrowser = richTextKindOf(current.relPath) === 'html';"));
    const shell = pending.slice(pending.indexOf("if (richTextKindOf(pendingPath) === 'html')"), pending.indexOf('<PreviewNav'));
    expect(shell).toContain('<HtmlBrowserChrome');
    expect(shell).toMatch(/\bpending\b\s*\n\s*loading=\{!error\}/);
    for (const chrome of ['src/session/HtmlBrowserChrome.ios.tsx', 'src/session/HtmlBrowserChrome.tsx']) {
      const text = readSource(chrome);
      const edit = text.slice(text.lastIndexOf('<', text.indexOf('testID="filePreview.browser.editAddress"')), text.indexOf('testID="filePreview.browser.editAddress"') + 200);
      expect(edit, chrome).toMatch(/disabled(\(p\.pending === true\)|=\{p\.pending\})/);
      const more = text.slice(text.indexOf('"filePreview.browser.more"') - 200, text.indexOf('"filePreview.browser.more"') + 200);
      expect(more, chrome).toMatch(/p\.pending/);
    }
  });
});
