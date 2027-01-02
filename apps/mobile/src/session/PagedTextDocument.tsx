import { useEffect, useMemo, useRef, useState } from 'react';
import { ActivityIndicator, View } from 'react-native';
import { useTranslation } from 'react-i18next';
import { ChevronLeft, ChevronRight } from 'lucide-react-native';
import { useTheme } from '@/theme';
import { PreviewIconButton, PreviewToolLabel, PreviewToolbar } from './PreviewChrome';
import { TextDocumentPreview, type TextDocumentFindController } from './TextDocumentPreview';
import { HtmlFileReader } from './HtmlFileReader';
import { MarkdownFileReader } from './MarkdownFileReader';
import { DiagramDocumentPreview } from './DiagramDocumentPreview';
import {
  createTextPageLineStarts,
  locateTextPageLine,
  readTextPage,
  searchTextPages,
  textPageRows,
  type TextPageLinePosition,
  type TextPageMatch,
  type TextPreviewPages,
} from './textPreviewPages';

const NO_EXTERNAL_IMAGES: ReadonlyMap<string, { uri: string }> = new Map();
const SEARCH_DEBOUNCE_MS = 200;

export function PagedTextDocument({ pages, name, rendered, initialLine: requestedLine, onFailure, showSource, testID }: {
  pages: TextPreviewPages;
  name: string;
  rendered?: 'markdown' | 'html' | 'diagram';
  initialLine?: number | null;
  onFailure(): void;
  showSource(): void;
  testID?: string;
}) {
  const { t } = useTranslation();
  const { colors } = useTheme();
  const initialLine = rendered === 'html' || rendered === 'diagram' ? null : requestedLine;
  const [index, setIndex] = useState(0);
  const [target, setTarget] = useState<TextPageLinePosition | null>(null);
  const [locating, setLocating] = useState(() => Number.isSafeInteger(initialLine) && (initialLine ?? 0) > 0);
  const [loaded, setLoaded] = useState<{ pages: TextPreviewPages; index: number; text: string; firstLine: number } | null>(null);
  const [htmlUrl, setHtmlUrl] = useState<string | null>(null);
  const [failed, setFailed] = useState<'page' | 'html' | null>(null);
  const [findOpen, setFindOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [searchState, setSearchState] = useState<{
    query: string;
    matches: TextPageMatch[];
    truncated: boolean;
    searching: boolean;
    failed?: boolean;
  }>({ query: '', matches: [], truncated: false, searching: false });
  const [matchIndex, setMatchIndex] = useState(0);
  const [matchShown, setMatchShown] = useState(false);
  const lineStarts = useMemo(() => createTextPageLineStarts(pages), [pages]);
  const completedLookup = useRef<{ pages: TextPreviewPages; line: number } | null>(null);
  useEffect(() => {
    if (completedLookup.current?.pages === pages && completedLookup.current.line === requestedLine) return;
    completedLookup.current = null;
    if (!Number.isSafeInteger(initialLine) || (initialLine ?? 0) <= 0) {
      setTarget(null);
      setLocating(false);
      return;
    }
    let active = true;
    const abort = new AbortController();
    setTarget(null);
    setLocating(true);
    void locateTextPageLine(pages, initialLine!, abort.signal).then(
      position => {
        if (!active) return;
        completedLookup.current = { pages, line: initialLine! };
        setTarget(position);
        if (position) {
          setLoaded({ pages, index: position.page, text: position.text, firstLine: position.firstLine });
          setIndex(position.page);
        }
        setLocating(false);
      },
      () => { if (active) setFailed('page'); },
    );
    return () => { active = false; abort.abort(); };
  }, [initialLine, pages, requestedLine]);
  const currentPage = loaded?.pages === pages && loaded.index === index ? loaded : null;
  const text = index === 0 ? pages.first : currentPage?.text ?? null;
  const rows = useMemo(() => (text === null || rendered ? undefined : textPageRows(text)), [text, rendered]);
  const lines = useMemo(() => rows?.map(row => row.text), [rows]);
  const firstLine = index === 0 ? 1 : currentPage?.firstLine ?? 0;
  const lineNumbers = useMemo(() => {
    if (!rows) return undefined;
    const numbers: (number | null)[] = [];
    let line = firstLine;
    rows.forEach((row, rowIndex) => {
      const phantomTail = rowIndex === rows.length - 1 && row.text === '' && text !== null && text.endsWith('\n');
      if (row.continued || phantomTail) {
        numbers.push(null);
        return;
      }
      numbers.push(line);
      line += 1;
    });
    return numbers;
  }, [rows, firstLine, text]);
  useEffect(() => {
    if (index === 0 || currentPage) return;
    let active = true;
    void readTextPage(pages.file, index)
      .then(async pageText => {
        const pageFirstLine = await lineStarts.firstLine(index);
        if (active) setLoaded({ pages, index, text: pageText, firstLine: pageFirstLine });
      })
      .catch(() => { if (active) setFailed('page'); });
    return () => { active = false; };
  }, [index, pages, lineStarts, currentPage]);
  useEffect(() => {
    if (!findOpen) return;
    if (!query) {
      setSearchState({ query: '', matches: [], truncated: false, searching: false });
      setMatchIndex(0);
      setMatchShown(false);
      return;
    }
    const abort = new AbortController();
    setSearchState(previous => ({ ...previous, searching: true, failed: false }));
    const timer = setTimeout(() => {
      void searchTextPages(pages, query, { signal: abort.signal }).then(
        result => {
          if (abort.signal.aborted) return;
          setSearchState({ query, matches: result.matches, truncated: result.truncated, searching: false });
          setMatchIndex(0);
          setMatchShown(false);
        },
        () => {
          if (abort.signal.aborted) return;
          setSearchState({ query, matches: [], truncated: false, searching: false, failed: true });
          setMatchIndex(0);
          setMatchShown(false);
        },
      );
    }, SEARCH_DEBOUNCE_MS);
    return () => {
      clearTimeout(timer);
      abort.abort();
    };
  }, [findOpen, query, pages]);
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
  const matches = searchState.query === query ? searchState.matches : [];
  const activeMatchIndex = matches.length ? Math.min(matchIndex, matches.length - 1) : -1;
  const activeMatch = activeMatchIndex >= 0 ? matches[activeMatchIndex]! : null;
  const activeRow = activeMatch && activeMatch.page === index ? activeMatch.row : null;
  useEffect(() => {
    if (activeRow !== null && !matchShown) setMatchShown(true);
  }, [activeRow, matchShown]);
  const goToMatch = (step: number) => {
    if (!matches.length) return;
    if (step > 0 && !matchShown && activeMatch && activeMatch.page !== index) {
      setMatchShown(true);
      setIndex(activeMatch.page);
      return;
    }
    const next = (activeMatchIndex + step + matches.length) % matches.length;
    setMatchIndex(next);
    setMatchShown(true);
    const match = matches[next]!;
    setTarget(null);
    if (match.page !== index) setIndex(match.page);
  };
  const findController: TextDocumentFindController = {
    open: findOpen,
    query,
    total: matches.length,
    current: activeMatch ? activeMatchIndex + 1 : 0,
    truncated: matches.length ? searchState.truncated : false,
    searching: searchState.searching,
    failed: searchState.query === query && !!searchState.failed,
    activeRow,
    onToggle: () => setFindOpen(open => !open),
    onQueryChange: value => { setQuery(value); setMatchIndex(0); setMatchShown(false); },
    onPrevious: () => goToMatch(-1),
    onNext: () => goToMatch(1),
    onClose: () => { setFindOpen(false); setQuery(''); setMatchShown(false); },
  };
  const loading = <View style={{ flex: 1, justifyContent: 'center' }}>
    <ActivityIndicator color={colors.textSecondary} />
  </View>;
  if (locating && rendered !== 'html' && rendered !== 'diagram') return loading;
  if (rendered === 'html') return htmlUrl
    ? <HtmlFileReader html="" previewUrl={htmlUrl} javaScriptEnabled={false} onFailure={showSource} testID={testID} />
    : loading;
  if (rendered === 'diagram') return (
    <DiagramDocumentPreview source="" name={name} file={pages.file} onFailure={showSource} />
  );
  return (
    <View style={{ flex: 1 }}>
      {text === null ? loading : rendered === 'markdown'
        ? <MarkdownFileReader key={index} markdown={text} imageSources={NO_EXTERNAL_IMAGES} targetLine={target?.page === index ? target.line : undefined} onFailure={showSource} testID={testID} />
        : <TextDocumentPreview
            key={index}
            text={text}
            lines={lines}
            lineNumbers={lineNumbers}
            initialLine={target?.page === index ? target.row + 1 : null}
            find={findController}
            page={{ number: index + 1, count: pages.count }}
            testID={testID}
          />}
      <PreviewToolbar>
        <PreviewIconButton
          icon={ChevronLeft}
          systemImage="chevron.left"
          label={t('message.attachmentPreview.previousPage')}
          disabled={index === 0 || text === null}
          onPress={() => { setTarget(null); setIndex(Math.max(0, index - 1)); }}
        />
        <PreviewToolLabel text={`${index + 1} / ${pages.count}`} />
        <PreviewIconButton
          icon={ChevronRight}
          systemImage="chevron.right"
          label={t('message.attachmentPreview.nextPage')}
          disabled={index + 1 >= pages.count || text === null}
          onPress={() => { setTarget(null); setIndex(Math.min(pages.count - 1, index + 1)); }}
        />
      </PreviewToolbar>
    </View>
  );
}
