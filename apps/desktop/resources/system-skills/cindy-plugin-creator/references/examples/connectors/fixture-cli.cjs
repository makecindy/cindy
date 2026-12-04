const readline = require('node:readline');

// An author's bundled adapter translates declared RPC methods to CLI actions.
// This synthetic action does not start a process or contact a service.
readline.createInterface({ input: process.stdin }).on('line', (line) => {
  const request = JSON.parse(line);
  const { id, method, params } = request;
  const response = method !== 'catalog/status'
    ? { error: { code: -32601, message: 'Unknown catalog operation' } }
    : request.cindy?.secrets?.api_key
      ? { result: { catalog: params.catalog, state: 'available' } }
      : { error: { code: -32001, message: 'Catalog credentials are missing' } };
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, ...response }) + '\n');
});
