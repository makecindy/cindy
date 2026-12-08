import { mailTextParagraphs, safeMailDocument, type MailInlineImage } from '@cindy/maker-shared/mail-text-edit';
import { restoreMailPreviewPaint } from './mailPreviewAppearance';

export function mailBodySerializer(doc: Document, source: string, images: () => readonly MailInlineImage[] = () => []) {
  const head = safeMailDocument(source).match(/<head>([\s\S]*?)<\/head>/)?.[1] ?? '';
  return () => {
    const inert = doc.createElement('template').content.ownerDocument;
    const body = inert.importNode(doc.body, true) as HTMLElement;
    restoreMailPreviewPaint(body);
    const copies = [body, ...body.querySelectorAll('*')];
    copies.forEach(copy => {
      const image = images().find(image => image.cid === copy.getAttribute('data-cindy-mail-cid'));
      if (image) copy.setAttribute('src', `cid:${image.cid}`);
      copy.removeAttribute('contenteditable');
      copy.removeAttribute('spellcheck');
    });
    for (const span of body.querySelectorAll('[data-cindy-mail-run]')) {
      const walker = inert.createTreeWalker(span, 4 );
      const texts: Text[] = [];
      while (walker.nextNode()) texts.push(walker.currentNode as Text);
      for (const node of texts) {
        if (!node.data.includes('\n')) continue;
        const parts = node.data.split('\n');
        node.replaceWith(...parts.flatMap((text, i) => i
          ? [inert.createElement('br'), inert.createTextNode(text)]
          : [inert.createTextNode(text)]));
      }
      span.replaceWith(...span.childNodes);
    }
    const html = safeMailDocument(`<html><head>${head}</head>${body.outerHTML}</html>`)
      .replace(/ data-cindy-mail-cid="[^"]*"/g, '');
    const text = mailTextParagraphs(html).map(p => p.text).join('\n\n');
    return html.length <= 64000 && text.length <= 16000 && !text.includes('\0') ? { html, text } : null;
  };
}
