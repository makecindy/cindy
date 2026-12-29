import { useCallback, useMemo, useState } from 'react';
import type { VideoPreviewOptions } from './VideoPreviewControls';

export function useVideoPreviewChrome() {
  const [visible, setVisible] = useState(true);
  const [menuOpen, setMenuOpen] = useState(false);
  const [railPinned, setRailPinned] = useState(false);
  const onMenuOpenChange = useCallback((open: boolean, source?: 'rail') => {
    if (source === 'rail') setRailPinned(open);
    else setMenuOpen(open);
  }, []);
  const held = menuOpen || railPinned;
  const preview = useMemo<VideoPreviewOptions>(() => ({
    onControlsVisible: setVisible,
    menuOpen: held,
    onMenuDone: () => setMenuOpen(false),
  }), [held]);
  const reset = useCallback(() => {
    setVisible(true);
    setMenuOpen(false);
  }, []);
  return { visible, preview, onMenuOpenChange, reset };
}
