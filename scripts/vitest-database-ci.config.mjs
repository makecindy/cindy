import desktopConfig from '../apps/desktop/vitest.config.ts';
import manifest from './test-workspaces.config.mjs';

const db = manifest.workspaces.find(workspace => workspace.name === 'desktop').tiers.db;
export default {
  ...desktopConfig,
  test: {
    ...desktopConfig.test,
    projects: [{
      extends: true,
      test: { name: 'db-related', include: db.include, exclude: db.exclude },
    }],
  },
};
