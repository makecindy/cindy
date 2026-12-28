import { z } from 'zod';

const docsHosts = ['docs.github.com', 'developer.mozilla.org', 'docs.python.org', 'react.dev', 'nodejs.org', 'git-scm.com'];
function allowsBrowserReadUrl(url: string): boolean {
  if (!/^https:\/\/[a-z0-9.-]+\/[A-Za-z0-9._/-]*$/.test(url)) return false;
  const authority = url.split('/')[2];
  return docsHosts.includes(authority) && new URL(url).href === url;
}

const browserRead = z.strictObject({
  url: z.string().max(2048),
  offset: z.number().int().min(0).max(1_000_000).optional(),
  maxChars: z.number().int().min(1).max(12_000).optional(),
});
const id = z.string().regex(/^[a-zA-Z0-9_-]{1,128}$/);
const keyword = z.string().trim().min(1).max(256);
const paging = {
  page_size: z.number().int().min(1).max(50).optional(),
  page_token: z.string().min(1).max(1024).optional(),
};
const doc = z.union([id, z.string().regex(/^https:\/\/[a-z0-9-]{1,63}\.(?:feishu\.cn|larksuite\.com)\/(?:wiki|docx)\/[a-zA-Z0-9_-]{1,128}$/)]);
const operations = {
  docx_read: z.strictObject({ document_id: id }),
  docx_read_outline: z.strictObject({ url_or_document_id: doc }),
  docx_search_blocks: z.strictObject({
    url_or_document_id: doc, keyword, max_results: z.number().int().min(1).max(50).optional(),
  }),
  wiki_list_spaces: z.strictObject({ query: keyword.optional(), ...paging }),
  wiki_read: z.strictObject({ node_id: id, space_id: id.optional() }),
  wiki_list_children: z.strictObject({ space_id: id, node_id: id }),
  sheet_list_sheets: z.strictObject({ spreadsheet: id }),
  sheet_read_range: z.strictObject({
    spreadsheet: id, sheet: keyword.optional(), range: z.string().regex(/^[A-Z]{1,3}[1-9]\d{0,6}(?::[A-Z]{1,3}[1-9]\d{0,6})?$/),
  }),
  bitable_list_tables: z.strictObject({ app_token: id }),
  bitable_list_fields: z.strictObject({ app_token: id, table_id: id }),
  bitable_list_records: z.strictObject({ app_token: id, table_id: id, ...paging }),
};

export const businessOperations: string[] = [
  'browser_status', 'browser_read', ...Object.keys(operations).flatMap(name => [name, 'xd_' + name]),
];

export const businessDescription = 'browser_status uses {}. browser_read takes url (HTTPS documentation pages on ' +
  docsHosts.join(', ') + ', without query or fragment), offset?, maxChars?. Feishu accepts docx_read(document_id), ' +
  'docx_read_outline(url_or_document_id), docx_search_blocks(url_or_document_id,keyword), wiki_read(node_id), ' +
  'wiki_list_spaces(query?), wiki_list_children(space_id,node_id), sheet_list_sheets(spreadsheet), ' +
  'sheet_read_range(spreadsheet,sheet?,range in A1 notation), bitable_list_tables(app_token), ' +
  'bitable_list_fields or bitable_list_records(app_token,table_id). Use bare IDs, no media. Use xd_ for the enabled legacy plugin only.';

export function parseBusinessQuery(
  operation: string, args: Record<string, unknown>, onBrowserUrlRejected?: () => void,
): { serverName: string; toolName: string; toolParams: Record<string, unknown> } | undefined {
  if (!args || typeof args !== 'object' || Array.isArray(args)
    || ![null, Object.prototype].includes(Object.getPrototypeOf(args))) return;
  if (operation === 'browser_status' || operation === 'browser_read') {
    const read = operation === 'browser_read';
    const parsed = (read ? browserRead : z.strictObject({})).safeParse(args);
    if (!parsed.success) return;
    const { url } = parsed.data;
    if (typeof url === 'string' && !allowsBrowserReadUrl(url)) {
      onBrowserUrlRejected?.();
      return;
    }
    return { serverName: 'cindy_browser', toolName: 'call_tool',
      toolParams: { name: 'browser', args: { action: read ? 'read' : 'status', ...parsed.data } } };
  }
  const legacy = operation.startsWith('xd_');
  const name = legacy ? operation.slice(3) : operation;
  if (!Object.hasOwn(operations, name)) return;
  const parsed = operations[name as keyof typeof operations].safeParse(args);
  if (!parsed.success) return;
  const input = name === 'docx_read' || name === 'wiki_read' ? { ...parsed.data, max_images: 0 } : parsed.data;
  return { serverName: 'cindy', toolName: 'ghost_call', toolParams: {
    ghost_id: legacy ? 'xd-feishu' : 'feishu', namespace: legacy ? 'xd' : null,
    tool: 'call_tool', args: { name, args: input },
  } };
}
