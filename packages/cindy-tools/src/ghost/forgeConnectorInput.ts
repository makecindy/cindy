import { z } from 'zod';
import { GHOST_OAUTH_SCOPES_MAX, GHOST_TOOLS_MAX } from '@cindy/plugin-protocol';

export const CINDY_FORGE_SCAFFOLD_TEMPLATES = [
  'plain', 'agent-action', 'node-json-rpc', 'node-mcp', 'connector',
] as const;

const evidence = z.strictObject({
  kind: z.enum(['declaration', 'documentation', 'metadata']),
  reference: z.string().trim().min(1).max(512).describe('Public URL or author file and section; never quote credentials or raw configuration.'),
});
const url = z.string().min(1).max(2048);

/** Only public connector metadata. Optional fields let the Host report exactly what evidence is missing. */
export const forgeConnectorInputSchema = z.strictObject({
  kind: z.enum(['mcp', 'cli']),
  evidence: evidence.optional(),
  endpoint: url.optional().describe('MCP Streamable HTTP URL, or the declared HTTPS resource for CLI OAuth.'),
  bundle: z.strictObject({
    path: z.string().max(512).optional().describe('Path of an authored self-contained .cjs CLI adapter, relative to the task workdir.'),
    sha256: z.string().regex(/^[0-9a-f]{64}$/).optional(),
  }).optional(),
  tools: z.array(z.strictObject({
    name: z.string().regex(/^[a-z][a-z0-9_-]{0,63}$/),
    target: z.string().regex(/^[A-Za-z0-9_./:-]{1,128}$/).optional().describe('Exact source tool or RPC method, if different from name.'),
    description: z.string().trim().min(1).max(500),
    inputSchema: z.record(z.string(), z.json()),
  })).max(GHOST_TOOLS_MAX).optional(),
  auth: z.discriminatedUnion('kind', [
    z.strictObject({ kind: z.literal('none'), evidence: evidence.optional() }),
    z.strictObject({
      kind: z.literal('api-key'),
      evidence: evidence.optional(),
      header: z.string().regex(/^[A-Za-z0-9-]{1,64}$/).optional(),
      scheme: z.enum(['raw', 'bearer']).optional(),
    }),
    z.strictObject({
      kind: z.literal('oauth'),
      evidence: evidence.optional(),
      authorizeUrl: url.optional(),
      tokenUrl: url.optional(),
      clientId: z.string().min(1).max(200).regex(/^\S+$/).optional().describe('Public PKCE client ID. Never pass a client secret.'),
      scopes: z.array(z.string().min(1).max(200).regex(/^\S+$/)).max(GHOST_OAUTH_SCOPES_MAX).optional(),
      resource: url.max(200).optional(),
      redirectPort: z.number().int().min(1024).max(65535).optional(),
      scopeDelimiter: z.literal(',').optional(),
    }),
  ]).optional(),
});

export type CindyForgeConnectorInput = z.infer<typeof forgeConnectorInputSchema>;
