export const AGENT_APP_UPDATE_TOOL_NAME = 'cindy.app.update';
export const AGENT_APP_AUTO_UPDATE_TOOL_NAME = 'cindy.app.auto_update';

export const AGENT_APP_UPDATE_HOST_CONFIRMATION = 'app_update';

export const OWNER_ONLY_HOST_CONFIRMATION_TOOL_NAMES: ReadonlySet<string> = new Set([
  AGENT_APP_UPDATE_TOOL_NAME,
  AGENT_APP_AUTO_UPDATE_TOOL_NAME,
]);
