export {
  CC_MGR_BUNDLE_VERSION,
  PROTOCOL_VERSION,
  METHODS,
  NOTIFICATIONS,
  SERVER_METHODS,
  isRpcMessage,
  isRpcRequest,
  isRpcResponse,
  isRpcNotification,
  makeRpcError,
} from './protocol.js';

export type {
  RpcId,
  RpcError,
  RpcErrorCode,
  RpcRequest,
  RpcResponse,
  RpcNotification,
  RpcMessage,
  MethodName,
  NotificationName,
  ServerMethodName,
  HelloParams,
  HelloResult,
  QueryStartParams,
  QueryToolGuard,
  QueryStartResult,
  QuerySendParams,
  QuerySetModelParams,
  QuerySetPermissionModeParams,
  QueryApplyFlagSettingsParams,
  QueryGetContextUsageParams,
  QueryInterruptParams,
  QueryStopTaskParams,
  QueryCloseParams,
  SessionAttachParams,
  SessionAttachResult,
  SessionListParams,
  SessionListEntry,
  SessionListResult,
  SessionKillParams,
  ApprovalRequestParams,
  ApprovalRequestResult,
  OAuthRefreshParams,
  OAuthRefreshResult,
  SubagentModelAccessParams,
  SubagentModelAccessResult,
  QueryEventNotification,
  SessionClosedNotification,
  ClientReplacedNotification,
  McpServerStdioConfig,
  McpServerSseConfig,
  McpServerHttpConfig,
} from './protocol.js';

export { NDJSONDecoder, encodeMessage } from './codec.js';
export type { NDJSONDecoderOptions } from './codec.js';

export { RpcClient, RpcClientError } from './client.js';
export type { RpcClientOptions, RpcRequestOptions, NotificationSubscriber, ServerRequestHandler } from './client.js';

export { createRemoteQuery } from './remote-query.js';
export type {
  RemoteQuery,
  RemoteQueryOptions,
  CreateRemoteQueryOptions,
} from './remote-query.js';

export { ManagerServer } from './server.js';
export type { ManagerServerOptions, ManagerLogger, MethodHandler, ClientCtx } from './server.js';
