export const actions: readonly ['peek', 'chin', 'pat', 'scarf', 'bump', 'snow', 'friends', 'nap'];

export function mountTarara(container: HTMLElement): {
  receive(event: Record<string, unknown>): void;
  visibility(hidden: boolean): void;
  dispose(): void;
};
