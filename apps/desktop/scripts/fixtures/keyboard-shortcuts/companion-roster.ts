const profiles = ['Atlas', 'Fern'].map(name => ({
  id: name.toLowerCase(), name, status: 'active',
  sessions: [{ id: `chat-${name}`, role: 'canonical', status: 'active' }],
}));
export const useBotProfiles = () => profiles;
