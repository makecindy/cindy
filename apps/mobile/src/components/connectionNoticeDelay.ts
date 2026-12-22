export const CONNECTION_NOTICE_DELAY_MS = 3_000;

export function scheduleConnectionNotice(reveal: () => void): () => void {
  const timer = setTimeout(reveal, CONNECTION_NOTICE_DELAY_MS);
  return () => clearTimeout(timer);
}

export function updateConnectionNoticeVisibility(
  active: boolean,
  visible: boolean,
  setVisible: (visible: boolean) => void,
  immediate = false,
): (() => void) | undefined {
  if (active && immediate) {
    setVisible(true);
    return;
  }
  if (active) return visible ? undefined : scheduleConnectionNotice(() => setVisible(true));
  setVisible(false);
}
