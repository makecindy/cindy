let translate: (key: string, fallback: string) => string = (_key, fallback) => fallback;

export function configureUiText(next: (key: string, fallback: string) => string): void {
  translate = next;
}

export function uiText(key: string, fallback: string): string {
  return translate(key, fallback);
}
