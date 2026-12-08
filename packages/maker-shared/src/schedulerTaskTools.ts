export const SCHEDULER_TASK_ACTION_TOOL_NAMES: readonly string[] = [
  'schedule_create',
  'schedule_delete',
  'schedule_pause',
  'schedule_resume',
  'schedule_restart',
  'schedule_run_now',
  'schedule_set_pre_run_hook',
  'schedule_update',
  'schedule_webhook_release',
  'schedule_webhook_restore',
];

export const SCHEDULER_UNPROTECTED_TOOL_NAMES: readonly string[] = [
  'schedule_get',
  'schedule_list',
  'schedule_list_event_sources',
  'schedule_list_models',
  'schedule_list_runs',
  'schedule_notify_current_run',
  'schedule_silence_current_run',
  'schedule_webhook_list',
];
