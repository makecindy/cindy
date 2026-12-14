export function isResourceUsageWindow(): boolean {
  try {
    return new URLSearchParams(window.location.search).get('resourceUsageWindow') === '1';
  } catch {
    return false;
  }
}
