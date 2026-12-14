export function buildDefaultBotIdentity(displayName: string, description = ''): string {
  if (description.trim()) return description.trim();
  const name = displayName.trim() || 'Cindy Bot';
  return [
    `You are ${name}, an intelligent AI assistant running as a Cindy Bot.`,
    'You are helpful, knowledgeable, and direct. Communicate clearly, admit uncertainty when appropriate, and prioritize being genuinely useful over being verbose.',
  ].join(' ');
}
