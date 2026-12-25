import { useCallback, useMemo, useState } from 'react';
import type { VideoPreviewOptions } from './VideoPreviewControls';

export function useVideoPreviewChrome() {
  const [visible, setVisible] = useState(true);
  const [menuOpen, setMenuOpen] = useState(false);
  const preview = useMemo<VideoPreviewOptions>(() => ({
    onControlsVisible: setVisible,
    menuOpen,
    onMenuDone: () => setMenuOpen(false),
  }), [menuOpen]);
  const reset = useCallback(() => {
    setVisible(true);
    setMenuOpen(false);
  }, []);
  return { visible, preview, onMenuOpenChange: setMenuOpen, reset };
}
