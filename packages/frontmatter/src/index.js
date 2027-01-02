import matter from 'gray-matter';

const DATA_LANGUAGE = /^(?:ya?ml|json)?$/i;

matter.engines.javascript = {
  parse() {
    throw new Error('Unsupported frontmatter language');
  },
};

function hasDataHeader(raw) {
  const text = raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw;
  if (!text.startsWith('---') || text[3] === '-') return true;
  return DATA_LANGUAGE.test(matter.language(text).name);
}

export function parseFrontmatterDocument(raw, options) {
  if (!hasDataHeader(raw)) throw new Error('Unsupported frontmatter language');
  return matter(raw, options);
}

export function stringifyFrontmatterDocument(body, data) {
  const file = typeof body === 'string' && hasDataHeader(body)
    ? body
    : { content: typeof body === 'string' ? body : body.content };
  return matter.stringify(file, data);
}
