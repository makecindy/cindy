/**
 * 候选摊平与试算已移进 `@cindy/model-providers`：界面也要用同一套逻辑做“试算”，
 * 不能让它引 main 代码。这里保留转发，供 main 侧调用点使用。
 */
export {
  candidatesFromProviders,
  capabilitiesForTask,
  planTask,
  type CandidateOptions,
  type ProviderDirectoryEntry,
  type ProviderModelEntry,
  type PlanTaskInput,
} from '@cindy/model-providers';
