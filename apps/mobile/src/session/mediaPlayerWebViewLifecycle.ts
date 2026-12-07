export function createMediaPlayerWebViewLifecycle() {
  let loading = true;
  let reloadOnActive = false;
  let visible = true;

  return {
    onLoadStart() {
      loading = true;
    },
    onLoadEnd() {
      loading = false;
    },
    onBackground() {
      reloadOnActive ||= loading;
    },
    consumeReloadOnActive() {
      if (!reloadOnActive) return false;
      reloadOnActive = false;
      loading = true;
      return true;
    },
    onVisibilityChange(next: boolean) {
      const becameHidden = visible && !next;
      visible = next;
      return becameHidden;
    },
  };
}
