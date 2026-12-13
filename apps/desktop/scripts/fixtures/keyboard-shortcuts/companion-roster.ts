const profiles = ['Atlas', 'Fern'].map(name => ({
  id: name.toLowerCase(), name, status: 'active',
  sessions: [{ id: `chat-${name}`, role: 'canonical', status: 'active' }],
}));
export const getBotProfiles = () => profiles;
export const useBotProfiles = getBotProfiles;
