import { useEffect, useState } from 'react';

import { isWindowHidden } from '@/lib/hiddenAnimationGate';

export function isWindowVisiblyFocused(): boolean {
  return document.visibilityState === 'visible' && document.hasFocus();
}

export function isDocumentVisible(): boolean {
  return document.visibilityState === 'visible';
}

export function useWindowVisible(enabled = true): boolean {
  const [visible, setVisible] = useState(() => {
    if (!enabled) return false;
    if (typeof document === 'undefined') return true;
    return isWindowVisiblyFocused();
  });

  useEffect(() => {
    if (!enabled) {
      setVisible(false);
      return undefined;
    }
    const update = () => {
      setVisible(isWindowVisiblyFocused());
    };
    update();
    document.addEventListener('visibilitychange', update);
    window.addEventListener('focus', update);
    window.addEventListener('blur', update);
    return () => {
      document.removeEventListener('visibilitychange', update);
      window.removeEventListener('focus', update);
      window.removeEventListener('blur', update);
    };
  }, [enabled]);

  return visible;
}

export function useDocumentVisible(enabled = true): boolean {
  const [visible, setVisible] = useState(() => {
    if (!enabled) return false;
    if (typeof document === 'undefined') return true;
    return isDocumentVisible();
  });

  useEffect(() => {
    if (!enabled) {
      setVisible(false);
      return undefined;
    }
    const update = () => {
      setVisible(isDocumentVisible());
    };
    update();
    document.addEventListener('visibilitychange', update);
    return () => {
      document.removeEventListener('visibilitychange', update);
    };
  }, [enabled]);

  return visible;
}

export function isWindowShown(): boolean {
  return isDocumentVisible() && !isWindowHidden();
}

export function useWindowShown(enabled = true): boolean {
  const [shown, setShown] = useState(() => enabled && (typeof document === 'undefined' || isWindowShown()));

  useEffect(() => {
    if (!enabled) {
      setShown(false);
      return;
    }
    let windowHidden = isWindowHidden();
    const update = () => setShown(isDocumentVisible() && !windowHidden);
    const offHidden = window.electronAPI?.onWindowHiddenChange?.((hidden) => {
      windowHidden = hidden;
      update();
    });
    update();
    document.addEventListener('visibilitychange', update);
    return () => {
      offHidden?.();
      document.removeEventListener('visibilitychange', update);
    };
  }, [enabled]);

  return shown;
}
