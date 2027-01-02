import { withoutNetworkFileKey } from '../../shared/networkPath';

const TRANSFER_FORMATS = ['text/html', 'text/uri-list', 'text/plain'];
const withoutIssuedKey = (text: string) => withoutNetworkFileKey(text, window.electronAPI?.networkFileKey);

function copyNativeSelection(event: ClipboardEvent, data: DataTransfer): void {
  const selection = document.getSelection();
  if (!selection || selection.rangeCount === 0) return;
  const holder = document.createElement('div');
  holder.append(selection.getRangeAt(0).cloneContents());
  const html = withoutIssuedKey(holder.innerHTML);
  if (html === holder.innerHTML) return;
  data.setData('text/html', html);
  data.setData('text/plain', withoutIssuedKey(selection.toString()));
  event.preventDefault();
}

function filterTransfer(event: ClipboardEvent | DragEvent): void {
  const data = 'clipboardData' in event ? event.clipboardData : event.dataTransfer;
  if (!data) return;
  if ('clipboardData' in event && !event.defaultPrevented) {
    copyNativeSelection(event, data);
    return;
  }
  for (const format of TRANSFER_FORMATS) {
    const value = data.getData(format);
    const filtered = withoutIssuedKey(value);
    if (filtered !== value) data.setData(format, filtered);
  }
}

export function installNetworkFileKeyTransferFilter(): () => void {
  document.addEventListener('copy', filterTransfer);
  document.addEventListener('dragstart', filterTransfer);
  return () => {
    document.removeEventListener('copy', filterTransfer);
    document.removeEventListener('dragstart', filterTransfer);
  };
}
