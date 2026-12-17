export async function connectStartupTools(tunnel: { url: string; token: string }, mcpName = 'cindy_exec'): Promise<void> {
  for (const [id, method] of [[1, 'initialize'], [2, 'tools/list']] as const) {
    const response = await fetch(`${tunnel.url}/mcp/${mcpName}`, {
      method: 'POST',
      headers: { authorization: `Bearer ${tunnel.token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id, method, params: {} }),
    });
    await response.arrayBuffer();
    if (response.status !== 200) throw new Error(`${mcpName} ${method} failed with ${response.status}`);
  }
}
