export const MAX_RELEASES = 20;

export async function fetchReleases(fetchPage = fetch) {
  const headers = { Accept: 'application/vnd.github+json' };
  const token = process.env.GITHUB_TOKEN || process.env.GH_TOKEN;
  if (token) headers.Authorization = 'Bearer ' + token;
  const releases = [];
  for (let page = 1; releases.length < MAX_RELEASES; page++) {
    const url = 'https://api.github.com/repos/makecindy/cindy/releases?per_page=100&page=' + page;
    const response = await fetchPage(url, { headers, signal: AbortSignal.timeout(20_000) });
    if (!response.ok) throw Error('GitHub Releases returned ' + response.status);
    const batch = await response.json();
    for (const { draft, prerelease, tag_name, published_at, body, html_url } of batch) {
      if (!draft && !prerelease) releases.push({ tag_name, published_at, body, html_url });
    }
    if (batch.length < 100) break;
  }
  return releases.slice(0, MAX_RELEASES);
}
