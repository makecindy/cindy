export function isSidebarTabWindow(): boolean {
  try {
    return new URLSearchParams(window.location.search).get('sidebarTabWindow') === '1';
  } catch {
    return false;
  }
}
