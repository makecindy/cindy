import { useEffect, useMemo, useState } from 'react';
import { ActivityIndicator, View } from 'react-native';
import { useTranslation } from 'react-i18next';
import { ChevronLeft, ChevronRight } from 'lucide-react-native';
import { useTheme } from '@/theme';
import { PreviewIconButton, PreviewToolLabel, PreviewToolbar } from './PreviewChrome';
import { TextDocumentPreview } from './TextDocumentPreview';
import { HtmlFileReader } from './HtmlFileReader';
import { MarkdownFileReader } from './MarkdownFileReader';
import { DiagramDocumentPreview } from './DiagramDocumentPreview';
import { readTextPage, textPageLines, type TextPreviewPages } from './textPreviewPages';

const NO_EXTERNAL_IMAGES: ReadonlyMap<string, { uri: string }> = new Map();

export function PagedTextDocument({ pages, name, rendered, onFailure, showSource, testID }: {
  pages: TextPreviewPages;
  name: string;
  rendered?: 'markdown' | 'html' | 'diagram';
  onFailure(): void;
  showSource(): void;
  testID?: string;
}) {
  const { t } = useTranslation();
  const { colors } = useTheme();
  const [index, setIndex] = useState(0);
  const [loaded, setLoaded] = useState<{ index: number; text: string } | null>(null);
  const [htmlUrl, setHtmlUrl] = useState<string | null>(null);
  const [failed, setFailed] = useState<'page' | 'html' | null>(null);
  const text = index === 0 ? pages.first : loaded?.index === index ? loaded.text : null;
  const lines = useMemo(() => text === null || rendered ? undefined : textPageLines(text), [text, rendered]);
  useEffect(() => {
    if (index === 0) return;
    let active = true;
    void readTextPage(pages.file, index).then(
      text => { if (active) setLoaded({ index, text }); },
      () => { if (active) setFailed('page'); },
    );
    return () => { active = false; };
  }, [index, pages]);
  useEffect(() => {
    if (rendered !== 'html') return;
    const abort = new AbortController();
    void import('./staticHtmlPreview')
      .then(({ startStaticHtmlPreview }) => startStaticHtmlPreview(pages.file, abort.signal))
      .then(url => { if (!abort.signal.aborted) setHtmlUrl(url); })
      .catch(() => { if (!abort.signal.aborted) setFailed('html'); });
    return () => { abort.abort(); setHtmlUrl(null); };
  }, [pages, rendered]);
  useEffect(() => {
    if (!failed) return;
    setFailed(null);
    if (failed === 'html') showSource();
    else onFailure();
  }, [failed, showSource, onFailure]);
  const loading = <View style={{ flex: 1, justifyContent: 'center' }}>
    <ActivityIndicator color={colors.textSecondary} />
  </View>;
  if (rendered === 'html') return htmlUrl
    ? <HtmlFileReader html="" previewUrl={htmlUrl} javaScriptEnabled={false} onFailure={showSource} testID={testID} />
    : loading;
  if (rendered === 'diagram') return (
    <DiagramDocumentPreview source="" name={name} file={pages.file} onFailure={showSource} />
  );
  return (
    <View style={{ flex: 1 }}>
      {text === null ? loading : rendered === 'markdown'
        ? <MarkdownFileReader key={index} markdown={text} imageSources={NO_EXTERNAL_IMAGES} onFailure={showSource} testID={testID} />
        : <TextDocumentPreview key={index} text={text} lines={lines} testID={testID} />}
      <PreviewToolbar>
        <PreviewIconButton
          icon={ChevronLeft}
          systemImage="chevron.left"
          label={t('message.attachmentPreview.previousPage')}
          disabled={index === 0 || text === null}
          onPress={() => setIndex(Math.max(0, index - 1))}
        />
        <PreviewToolLabel text={`${index + 1} / ${pages.count}`} />
        <PreviewIconButton
          icon={ChevronRight}
          systemImage="chevron.right"
          label={t('message.attachmentPreview.nextPage')}
          disabled={index + 1 >= pages.count || text === null}
          onPress={() => setIndex(Math.min(pages.count - 1, index + 1))}
        />
      </PreviewToolbar>
    </View>
  );
}
