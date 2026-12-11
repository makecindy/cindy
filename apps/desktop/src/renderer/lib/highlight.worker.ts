import hljs from 'highlight.js';

type HighlightRequest = { id: string; code: string; lang: string };
type HighlightResponse =
  | { id: string; ok: true; html: string }
  | { id: string; ok: false; error: string };

self.addEventListener('message', (event: MessageEvent<HighlightRequest>) => {
  const { id, code, lang } = event.data || ({} as HighlightRequest);
  if (!id) return;

  try {
    const language = lang && hljs.getLanguage(lang) ? lang : undefined;
    const html = language
      ? hljs.highlight(code, { language, ignoreIllegals: true }).value
      : hljs.highlightAuto(code).value;
    const response: HighlightResponse = { id, ok: true, html };
    (self as unknown as Worker).postMessage(response);
  } catch (err) {
    const response: HighlightResponse = {
      id,
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    };
    (self as unknown as Worker).postMessage(response);
  }
});

export {};
