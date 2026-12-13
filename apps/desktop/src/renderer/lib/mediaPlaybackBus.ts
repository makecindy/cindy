const registered = new Set<HTMLMediaElement>();

function pauseOthers(active: HTMLMediaElement): void {
  for (const el of registered) {
    if (el === active) continue;
    if (!el.paused) {
      try {
        el.pause();
      } catch {
      }
    }
  }
}

function releaseDetachedMedia(el: HTMLMediaElement): void {
  if (el.isConnected) return;
  const sources = Array.from(el.querySelectorAll('source[src]'));
  if (!el.srcObject && !el.hasAttribute('src') && sources.length === 0) return;
  try {
    el.srcObject = null;
    el.removeAttribute('src');
    for (const source of sources) source.removeAttribute('src');
    el.load();
  } catch {
  }
}

export function registerMedia(el: HTMLMediaElement): () => void {
  const onPlay = (): void => {
    pauseOthers(el);
  };
  registered.add(el);
  el.addEventListener('play', onPlay);
  return () => {
    el.pause();
    releaseDetachedMedia(el);
    el.removeEventListener('play', onPlay);
    registered.delete(el);
  };
}

export function stopAllMedia(): void {
  for (const el of registered) {
    if (!el.paused) {
      try {
        el.pause();
      } catch {
      }
    }
  }
}

export function __resetMediaBusForTests(): void {
  registered.clear();
}
