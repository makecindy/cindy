import type { ViewInstance } from 'react-native';
import { useContext, useEffect, useMemo, useRef, useState } from 'react';
import { Keyboard, View } from 'react-native';
import { applyMailInlineEdits, mailInlineDocument, mailReadingDocument, mailReadingThemeScript, mailInlineBindingScript, mailInlineRefreshScript, type MailInlineImage } from '@cindy/maker-shared/mail-text-edit';
import { useTranslation } from 'react-i18next';
import { WebView } from 'react-native-webview';
import { useWebViewLifetime } from '@/session/useWebViewLifetime';
import {
  interceptHtmlNavigation,
  isAndroidLargeHtmlDocumentUrl,
} from '@/session/htmlNavigationPolicy';
import {
  isAndroidLargeHtmlErrorEvent,
  useAndroidLargeHtmlSource,
} from '@/session/androidLargeHtmlSource';
import { useBotGroupRemoteMedia } from '@/session/useBotGroupRemoteMedia';
import { MessageListRevealContext } from '@/session/messageListReveal';
import { useTheme } from '@/theme';
import { PluginNotice } from './PluginNotice';

const MAIL_FIT_SCRIPT = `(function(){
  var root=document.documentElement,body=document.body;if(!body)return;
  if(!window.__cindyMailFit){
    // iOS zooms into focused text under 16px; the frame would then clip the enlarged
    // content. The page owns scrolling and sizing, so the document never zooms.
    var viewport=document.querySelector('meta[name=viewport]');
    if(viewport)viewport.setAttribute('content','width=device-width,initial-scale=1,maximum-scale=1');
    var queued=false;
    var measure=function(){
      queued=false;
      body.style.zoom='';
      var width=root.clientWidth||window.innerWidth,wide=Math.max(root.scrollWidth,body.scrollWidth);
      // Before native layout the frame can be 0 wide; text would wrap per character.
      if(!width)return;
      var zoom=width>0&&wide>width+1?width/wide:1;
      if(zoom<1)body.style.zoom=String(zoom);
      var range=document.createRange();range.selectNodeContents(body);
      var css=getComputedStyle(body),end=(parseFloat(css.marginBottom)||0)+(parseFloat(css.paddingBottom)||0);
      var height=Math.ceil(range.getBoundingClientRect().bottom+window.scrollY+end*zoom);
      window.ReactNativeWebView.postMessage(JSON.stringify({type:'mail-size',height:height}));
    };
    window.__cindyMailFit=function(){if(!queued){queued=true;requestAnimationFrame(measure)}};
    document.addEventListener('load',window.__cindyMailFit,true);
    document.addEventListener('error',window.__cindyMailFit,true);
    document.addEventListener('input',window.__cindyMailFit);
    window.addEventListener('resize',window.__cindyMailFit);
    // The page or chat owns scrolling; WebKit's caret reveal must not shift the document.
    window.addEventListener('scroll',function(){if(window.scrollX||window.scrollY)window.scrollTo(0,0)});
    if(document.fonts)document.fonts.ready.then(window.__cindyMailFit);
    setTimeout(window.__cindyMailFit,500);
  }
  window.__cindyMailFit();
})();true;`;

const MAIL_CARET_SCRIPT = `(function(){
  if(window.__cindyMailCaret)return;window.__cindyMailCaret=true;var queued=false;
  var send=function(){
    queued=false;var sel=document.getSelection();
    var node=sel&&sel.rangeCount?sel.getRangeAt(0):null;
    var run=document.activeElement&&document.activeElement.closest&&document.activeElement.closest('[data-cindy-mail-run]');
    if(!node||!run)return;
    var rect=node.getClientRects()[0]||node.getBoundingClientRect();
    if(!rect||(!rect.height&&!rect.top))rect=run.getBoundingClientRect();
    window.ReactNativeWebView.postMessage(JSON.stringify({type:'mail-caret',top:rect.top,bottom:rect.bottom}));
  };
  var queue=function(){if(!queued){queued=true;requestAnimationFrame(send)}};
  document.addEventListener('selectionchange',queue);document.addEventListener('input',queue);
  document.addEventListener('focusin',queue);
})();true;`;

export function MobileMailHtmlPreview({ html, images = [], deviceId, disabled, onChange }: {
  html: string; images?: { cid: string; url: string }[]; deviceId: string;
  disabled?: boolean; onChange?: (html: string, text: string) => void;
}) {
  const resolve = useBotGroupRemoteMedia(deviceId);
  const [resolved, setResolved] = useState<{ binding: string; urls: Record<string, string> }>();
  const binding = JSON.stringify([deviceId, images]);
  useEffect(() => {
    let active = true;
    const urls: Record<string, string> = {};
    let previewBytes = 0;
    void (async () => {
      for (const image of images) {
        if (!active || previewBytes > 8 * 1024 * 1024) return;
        try {
          const media = await resolve({ kind: 'image', url: image.url, thumbnail: true, previewable: true });
          if (!active) return;
          if (media.url.startsWith('data:image/')) urls[image.cid] = media.url;
          else {
            const response = await fetch(media.url);
            const blob = await response.blob();
            if (blob.size > 2 * 1024 * 1024) continue;
            urls[image.cid] = await new Promise<string>((done, reject) => {
              const reader = new FileReader();
              reader.onload = () => done(String(reader.result)); reader.onerror = reject;
              reader.readAsDataURL(blob);
            });
          }
          if (active) setResolved({ binding, urls: { ...urls } });
          previewBytes += urls[image.cid]?.length || 0;
        } catch { }
      }
    })();
    return () => { active = false; };
  }, [binding, resolve]);
  const urls = resolved?.binding === binding ? resolved.urls : {};
  const previewImages = Object.entries(urls).map(([cid, url]) => ({ cid, url }));
  return <MobileMailFrame html={html} images={previewImages} disabled={disabled} onChange={onChange} />;
}
function MobileMailFrame({ html, images, disabled, onChange }: {
  html: string; images: MailInlineImage[]; disabled?: boolean; onChange?: (html: string, text: string) => void;
}) {
  const web = useRef<WebView>(null), frame = useRef<ViewInstance>(null);
  const [height, setHeight] = useState<number>();
  const reveal = useContext(MessageListRevealContext);
  const caret = useRef<{ top: number; bottom: number } | undefined>(undefined);
  const { t } = useTranslation();
  const { mode, colors } = useTheme();
  const model = useRef({ source: html, emitted: html, received: html, edits: {} as Record<string, string>, revision: 0 });
  if (model.current.received !== html) {
    if (html !== model.current.emitted) model.current = { source: html, emitted: html, received: html, edits: {}, revision: model.current.revision + 1 };
    else model.current.received = html;
  }
  const revision = model.current.revision;
  const [recovery, setRecovery] = useState<{ revision: number; attempt: number; failed: boolean }>();
  const currentRecovery = recovery?.revision === revision ? recovery : undefined;
  const attempt = currentRecovery?.attempt ?? 0;
  const renderer = useWebViewLifetime(revision, attempt);
  const editable = Boolean(onChange);
  const revealCaret = () => {
    const rect = caret.current;
    if (!rect || !reveal || !renderer.isCurrent()) return;
    frame.current?.measureInWindow((_x, y) => {
      if (renderer.isCurrent() && Number.isFinite(y)) reveal({ top: y + rect.top, bottom: y + rect.bottom });
    });
  };
  const revealRef = useRef(revealCaret); revealRef.current = revealCaret;
  useEffect(() => {
    if (!editable) return;
    const sub = Keyboard.addListener('keyboardDidShow', () => setTimeout(() => revealRef.current(), 50));
    const hide = Keyboard.addListener('keyboardDidHide', () => { caret.current = undefined; });
    return () => { sub.remove(); hide.remove(); };
  }, [editable]);
  const documentHtml = useMemo(
    () => (editable ? mailInlineDocument : mailReadingDocument)(model.current.source, images),
    [revision, editable, attempt],
  );
  const largeHtml = useAndroidLargeHtmlSource(
    currentRecovery?.failed ? '' : documentHtml,
    { csp: MAIL_PREVIEW_CSP, baseUrl: 'about:blank', reloadKey: `${revision}:${attempt}` },
  );
  const settled = useRef(false), lastSource = useRef(largeHtml.source);
  if (lastSource.current !== largeHtml.source) { lastSource.current = largeHtml.source; settled.current = false; }
  const appearance = editable ? '' : mailReadingThemeScript(mode === 'dark', { surface: colors.surface, text: colors.textPrimary });
  const refresh = mailInlineRefreshScript(Boolean(onChange) && !disabled, images) + appearance + MAIL_FIT_SCRIPT + (editable ? MAIL_CARET_SCRIPT : '');
  useEffect(() => { web.current?.injectJavaScript(refresh); }, [refresh]);
  if (currentRecovery?.failed) return <PluginNotice
    compact
    icon="warning"
    title={t('files.preview.readFailed')}
    actions={[{
      label: t('message.attachmentPreview.retry'),
      onPress: () => setRecovery(current => current === currentRecovery ? { revision, attempt: attempt + 1, failed: false } : current),
    }]}
  />;
  return <View ref={frame} collapsable={false} style={{ width: '100%' }}>{largeHtml.source ? <WebView key={`${revision}:${attempt}`} ref={web} source={largeHtml.source} javaScriptEnabled
    originWhitelist={['*']} onShouldStartLoadWithRequest={request => interceptHtmlNavigation(request, settled.current, largeHtml.bootstrapUrl)}
    setSupportMultipleWindows={false} allowFileAccess={false} mediaCapturePermissionGrantType="deny"
    keyboardDisplayRequiresUserAction scrollEnabled={false} bounces={false}
    automaticallyAdjustContentInsets={false} contentInsetAdjustmentBehavior="never"
    showsVerticalScrollIndicator={false} showsHorizontalScrollIndicator={false}
    onRenderProcessGone={() => {
      if (!renderer.finish()) return;
      caret.current = undefined;
      setHeight(undefined);
      model.current.source = model.current.emitted;
      model.current.edits = {};
      setRecovery(attempt === 0 ? { revision, attempt: 1, failed: false } : { revision, attempt, failed: true });
    }}
    onLoadEnd={event => {
      if (!renderer.isCurrent() || isAndroidLargeHtmlErrorEvent(event)) return;
      const loadedUrl = event?.nativeEvent?.url;
      if (largeHtml.bootstrapUrl && loadedUrl && !isAndroidLargeHtmlDocumentUrl(loadedUrl, largeHtml.bootstrapUrl)) return;
      settled.current = true;
      largeHtml.markLoaded(loadedUrl);
      web.current?.injectJavaScript(mailInlineBindingScript(revision) + refresh);
    }}
    onError={largeHtml.bootstrapUrl ? event => {
      if (!renderer.isCurrent()) return;
      largeHtml.markLoadError({
        url: event?.nativeEvent?.url,
        code: event?.nativeEvent?.code,
        description: event?.nativeEvent?.description,
      });
    } : undefined}
    onHttpError={largeHtml.bootstrapUrl ? event => {
      if (!renderer.isCurrent()) return;
      largeHtml.markLoadError({
        url: event?.nativeEvent?.url,
        statusCode: event?.nativeEvent?.statusCode,
        description: event?.nativeEvent?.description,
      });
    } : undefined}
    onMessage={event => {
      if (!renderer.isCurrent() || event.nativeEvent.data.length > 100000) return;
      try {
        const data = JSON.parse(event.nativeEvent.data);
        if (data.type === 'mail-caret') {
          if (editable && typeof data.top === 'number' && typeof data.bottom === 'number' && Number.isFinite(data.top) && Number.isFinite(data.bottom)) {
            caret.current = { top: data.top, bottom: data.bottom };
            revealCaret();
          }
          return;
        }
        if (data.type === 'mail-size') {
          if (typeof data.height === 'number' && data.height > 0 && data.height <= 1_000_000) {
            const next = Math.ceil(data.height);
            setHeight(old => old !== undefined && Math.abs(old - next) <= 1 ? old : next);
          }
          return;
        }
        if (disabled || !onChange) return;
        if (data.type !== 'mail-text' || data.documentId !== model.current.revision || typeof data.id !== 'string' || typeof data.text !== 'string') return;
        const edits = { ...model.current.edits, [data.id]: data.text };
        const next = applyMailInlineEdits(model.current.source, edits);
        if (!next) return;
        model.current.edits = edits; model.current.emitted = next.html;
        onChange(next.html, next.text);
      } catch { }
    }} containerStyle={{ flex: 0, width: '100%', height: height ?? MAIL_FIT_INITIAL_HEIGHT }} style={{ flex: 1 }} /> : <View style={{ width: '100%', height: height ?? MAIL_FIT_INITIAL_HEIGHT }} />}</View>;
}
const MAIL_FIT_INITIAL_HEIGHT = 160;
const MAIL_PREVIEW_CSP = "default-src 'none'; script-src 'none'; img-src data: cindy-media:; style-src 'unsafe-inline'; form-action 'none'; base-uri 'none'";
