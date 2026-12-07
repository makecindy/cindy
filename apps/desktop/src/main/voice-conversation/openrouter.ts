export function openRouterSpeechBaseUrl(value: string): string | undefined {
  try {
    const url = new URL(value);
    if (
      url.origin === 'https://openrouter.ai' &&
      !url.username &&
      !url.password &&
      !url.search &&
      !url.hash &&
      ['/api', '/api/v1'].includes(url.pathname.replace(/\/+$/, ''))
    )
      return `${url.origin}/api/v1`;
  } catch {
  }
  return undefined;
}

export function openRouterSpeechRequiresMp3(baseUrl: string, modelId: string): boolean {
  return modelId.startsWith('minimax/speech-') && Boolean(openRouterSpeechBaseUrl(baseUrl));
}
