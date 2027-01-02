const MAC_NAMES = new Set([
  'HOME', 'USER', 'LOGNAME', 'SHELL', 'PATH', 'TMPDIR', 'LANG', 'TZ', 'ZDOTDIR', 'SSH_AUTH_SOCK',
  'COMMAND_MODE', 'SECURITYSESSIONID', 'DEVELOPER_DIR', 'JAVA_HOME', 'MCP_TIMEOUT', 'API_TIMEOUT_MS',
  'HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY', 'CINDY_MANAGED_HANDOVER',
  'SSL_CERT_FILE', 'SSL_CERT_DIR', 'REQUESTS_CA_BUNDLE', 'CURL_CA_BUNDLE', 'GIT_SSL_CAINFO',
]);
const MAC_PREFIXES = [
  'LC_', 'XPC_', '__CF', 'XDG_', 'GIT_', 'GH_', 'GITHUB_', 'GITLAB_', 'GLAB_', 'ANDROID_', 'HOMEBREW_', 'npm_config_',
  'CARGO_', 'RUSTUP_', 'NVM_', 'VOLTA_', 'AWS_', 'AZURE_', 'GOOGLE_', 'GEMINI_', 'ANTHROPIC_', 'CLAUDE_', 'CODEX_',
  'OPENAI_', 'PI_', 'OLLAMA_', 'OPENCODE_', 'OPENCLI_', 'OPENCLAW_', 'HERMES_',
];
const INHERITED_BLOCKLIST = /^(?:CINDY_HOST_|XDT_USER_DATA_DIR|NODE_OPTIONS|NODE_PATH|ELECTRON_RUN_AS_NODE)/i;

export function managedHostEnvironment(platform: NodeJS.Platform, source: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  return Object.fromEntries(Object.entries(source).filter(([name]) => platform === 'darwin'
    ? MAC_NAMES.has(name.toUpperCase()) || MAC_PREFIXES.some(prefix => name.startsWith(prefix))
    : !INHERITED_BLOCKLIST.test(name)));
}
