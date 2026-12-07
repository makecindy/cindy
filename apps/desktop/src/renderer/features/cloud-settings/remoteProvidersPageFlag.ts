/**
 * Whether another device's providers show through this computer's providers page. Development
 * builds only while that page can only read; other builds keep the previous page.
 */
export function remoteProvidersPageEnabled(): boolean {
  return import.meta.env?.DEV === true;
}
