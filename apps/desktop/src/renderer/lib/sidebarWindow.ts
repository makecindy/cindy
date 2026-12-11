export function isSidebarWindow(): boolean {
  try {
    return new URLSearchParams(window.location.search).get('sidebarWindow') === '1';
  } catch {
    return false;
  }
}
