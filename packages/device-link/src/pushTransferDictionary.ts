const FRAGMENTS: readonly string[] = [
  '"source":"pi"', '"source":"codex"', '"agentKind":"codex"', '"agentKind":"pi"',
  '"remoteContentTruncated":true', '"mobileToolResultProjected":true', '\\n[remote content truncated]',
  '"outputOmitted":true', '"inputSummary":"', '"processMedia":[',
  '{"sessionId":"","patch":{"title":"","status":"archived"}}',
  '{"sessionId":"","activity":{"status":"idle","isRunning":false,"updatedAt":,"unread":false,"title":"","lastMessagePreview":""}}',
  '{"sessionId":"","status":"idle"}', '{"sessionId":"","status":"running"}', '{"sessionId":""}',
  '{"type":"done","data":{"type":"result","subtype":"success","is_error":false,"duration_ms":,"num_turns":,"result":"","stop_reason":"end_turn","total_cost_usd":,"usage":{"input_tokens":,"output_tokens":,"cache_read_input_tokens":,"cache_creation_input_tokens":},"modelUsage":{},"requestUsage":{},"usageSegments":[],"usageSegmentsComplete":true},"source":"claude-code"}',
  '{"type":"status","data":{"status":"Done","tokenUsage":,"contextTokens":,"contextWindow":,"outputTokens":,"durationMs":,"tokenSpeed":,"generationReliable":false,"generationActive":false,"requestUsage":{"epoch":,"models":[{"model":"claude-","inputTokens":,"outputTokens":,"cacheReadTokens":,"cacheCreateTokens":}]},"isRunning":false},"source":"claude-code"}',
  '{"type":"usage","data":{"inputTokens":,"outputTokens":,"cacheReadTokens":,"cacheCreationTokens":,"contextTokens":,"contextWindow":}}',
  '{"sessionId":"","message":{"id":"","rowid":,"clientId":"","sessionId":"","role":"tool_result","content":"","toolUseId":"toolu_","agentMeta":{"uuid":"","sdkSessionId":"","model":"claude-","requestId":"req_"},"agentKind":"cc","createdAt":"2026-"}}',
  '"role":"user"', '"role":"thinking"', '"role":"tool_use","content":{"toolName":"","input":{}}', '"role":"assistant"',
  '{"type":"tool_result_full","data":{"toolUseId":"toolu_","fullText":""}}',
  '{"type":"tool_result","data":{"summary":"","toolUseIds":["toolu_"]}}',
  '{"type":"tool_result","data":{"toolUseId":"toolu_","content":"","isError":false},"source":"claude-code"}',
  '"toolName":"TodoWrite","input":{"todos":[{"content":"","status":"pending","activeForm":""}]}',
  '"toolName":"Write","input":{"file_path":"","content":""}',
  '"toolName":"Edit","input":{"file_path":"","old_string":"","new_string":"","replace_all":false}',
  '"toolName":"Grep","input":{"pattern":"","path":"","output_mode":"content","-n":true}',
  '"toolName":"Read","input":{"file_path":""}',
  '{"type":"tool_use","data":{"toolUseId":"toolu_","toolName":"Bash","input":{"command":"","description":""}},"source":"claude-code"}',
  '{"type":"status","data":{"status":"Generating...","isRunning":true},"source":"claude-code"}',
  '{"type":"thinking","data":{"stage":"start","blockId":"thinking-","startedAt":}',
  '{"type":"thinking","data":{"stage":"final","blockId":"thinking-","text":"","durationMs":}',
  '{"type":"thinking","data":{"stage":"delta","blockId":"thinking-","text":""},"source":"claude-code"',
  '{"type":"text","data":{"text":"","isFinal":true},"source":"claude-code"',
  '{"sessionId":"","events":[{"sessionId":"","event":{"type":"text","data":{"text":"","isFinal":false},"source":"claude-code","agentMeta":{"uuid":"","sdkSessionId":"","model":"claude-","requestId":"req_"},"turnOrigin":{"kind":"user"},"turnAttemptToken":},"persistId":""}]}',
];

export const PUSH_TRANSFER_DICTIONARY_V1: string = FRAGMENTS.join('');

if (!/^[\x20-\x7e]*$/.test(PUSH_TRANSFER_DICTIONARY_V1)) {
  throw new Error('PUSH_TRANSFER_DICTIONARY_V1 must be printable ASCII');
}
