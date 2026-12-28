import promptText from './system-prompt-append.md?raw';

export const SYSTEM_PROMPT_APPEND = promptText.trim();

export const ORCA_DISCOVERY_PROMPT =
  'When instructions mention cindy_orca tools that are not directly declared (such as start_team, create_worker, create_workers, send_to_worker, list_workers, get_workspace_info, or steer_queued_message), call cindy_orca list_tools({}) once to get common collaboration schemas and the full tool index (or list_tools({names:[...]}) for other tools), avoid redundant category/name lookups, then call cindy_orca call_tool({name, args}); call directly declared cindy_orca tools directly.';
