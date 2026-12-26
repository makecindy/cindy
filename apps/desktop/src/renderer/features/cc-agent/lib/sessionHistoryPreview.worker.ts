import { markdownPreviewText } from '../../../../shared/markdownPreviewText';

self.addEventListener('message', (event: MessageEvent<string>) => {
  self.postMessage(markdownPreviewText(event.data));
});
