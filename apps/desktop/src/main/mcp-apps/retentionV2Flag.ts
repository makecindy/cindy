const retentionV2 = process.env.CINDY_ENABLE_MCP_APP_RETENTION_V2;

export const mcpAppRetentionV2Enabled = retentionV2 === undefined || retentionV2 === '1';
