export const AGENT_KIND = ['claude-code', 'codex', 'pi'] as const;
export const SCHEDULE_AGENT_KIND = [...AGENT_KIND, 'acp'] as const;
export const EFFORT = ['minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent'] as const;
export const SCHEDULE_STATUS = ['active', 'paused', 'expired'] as const;
export const EXECUTION_MODE = ['agent', 'script'] as const;
export const SCHEDULE_LIFECYCLE = ['oneshot', 'resident'] as const;
export { SCRIPT_CAPABILITIES as SCRIPT_CAPABILITY } from '@cindy/maker-scheduler';
