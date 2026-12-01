// Chromium can dispatch fullscreenchange on either side of the Escape keydown.
export function trackFullscreenEscape(ownsFullscreen: () => boolean) {
  let fullscreen = ownsFullscreen();
  let exitedAt = -Infinity;
  let handledExit = false;

  const onFullscreenChange = () => {
    const next = ownsFullscreen();
    if (fullscreen && !next) exitedAt = handledExit ? -Infinity : performance.now();
    fullscreen = next;
    handledExit = false;
  };
  const onKeyUp = (event: KeyboardEvent) => {
    if (event.key === 'Escape') exitedAt = -Infinity;
  };

  document.addEventListener('fullscreenchange', onFullscreenChange);
  window.addEventListener('keyup', onKeyUp, true);
  return {
    shouldYield() {
      const ownsCurrentFullscreen = ownsFullscreen();
      if (!fullscreen && !ownsCurrentFullscreen && performance.now() - exitedAt >= 250) return false;
      exitedAt = -Infinity;
      handledExit = fullscreen || ownsCurrentFullscreen;
      return true;
    },
    dispose() {
      document.removeEventListener('fullscreenchange', onFullscreenChange);
      window.removeEventListener('keyup', onKeyUp, true);
    },
  };
}
