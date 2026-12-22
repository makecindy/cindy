import type { LoginDocument } from '../cloud-settings-client/cloudLoginDocumentCore.js';

interface ContentWindow {
  id: number;
  mainFrame: object;
  isDestroyed(): boolean;
  isFocused(): boolean;
}

interface TrustedRoomWindow {
  document: LoginDocument;
  sender: ContentWindow;
  role: 'main' | 'secondary';
  visible(): boolean;
  focusGeneration: number;
}

export function captureRoomForeground(
  document: LoginDocument, current: (id: number) => TrustedRoomWindow | null,
) {
  const window = current(document.id);
  if (!window || window.document !== document || window.sender.isDestroyed()) throw Error('DOCUMENT_CHANGED');
  const { sender, focusGeneration } = window;
  const { mainFrame } = sender;
  const { revision, id } = document;
  const active = window.visible() && sender.isFocused();
  return () => {
    document.assertCurrent();
    const live = current(id);
    if (!live || live.document !== document || live.document.revision !== revision ||
      live.sender !== sender || sender.id !== id || sender.isDestroyed() || !mainFrame || sender.mainFrame !== mainFrame)
      throw Error('DOCUMENT_CHANGED');
    if (!active || live.focusGeneration !== focusGeneration || !live.visible() || !sender.isFocused()
      || (live.role !== 'main' && live.role !== 'secondary')) throw Error('FOREGROUND_REQUIRED');
  };
}
