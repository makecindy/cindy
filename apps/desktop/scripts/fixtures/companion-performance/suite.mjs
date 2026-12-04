import composer from '../companion-composer/ui-page.mjs';
import transcript from '../transcript-scroll/ui-page.mjs';

export default {
  name: 'companion-performance',
  entry: './fixture.tsx',
  viewport: { width: 1000, height: 700 },
  stubs: {
    ...composer.stubs,
    ...transcript.stubs,
    // The fixture has no authenticated owner or provider discovery.
    'src/renderer/contexts/AuthContext': `
      const auth = { user: null, deviceId: null, loading: false, isAuthenticated: false };
      export const useAuth = () => auth;
      export const useOptionalAuthUser = () => null;
      export const useOptionalAuthDeviceId = () => null;
      export const useOptionalDataOwnerGeneration = () => 0;
      export const AuthProvider = ({ children }) => children;`,
  },
};
