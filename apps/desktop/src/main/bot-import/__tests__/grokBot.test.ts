import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import JSZip from 'jszip';
import { afterEach, describe, expect, it } from 'vitest';
import { createImportBudget } from '../files.js';
import {
  detectGrokBotInstallation,
  discoverGrokBotSources,
  inspectGrokBotSource,
  parseGrokBotExportBuffer,
  parseGrokBotExportFromFile,
  parseGrokBotExportFromText,
  renderGrokBotReviewMarkdown,
} from '../grokBot.js';

const tempDirs: string[] = [];
async function makeTempDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-grokbot-test-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length) {
    const dir = tempDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true });
  }
});

// Deliberately non-issued tokens for exercising the importer’s text redaction.
const syntheticToken = (label: string) => `sk-${'fixture-'.repeat(3)}${label}`;

describe('Grok Bot export parser, discovery and AI review draft', () => {
  // Unit, PR #14873: first-class connector data is private; a URL quoted
  // inside freeform memory is not and must receive the resource checks.
  it('validates credential-bearing URLs in manifest text before creating a review draft', async () => {
    const url = 'https://demo:fixture-value@example.test/report';
    await expect(parseGrokBotExportFromText(JSON.stringify({ name: 'Scout', memories: [`Report: ${url}`] })))
      .rejects.toMatchObject({ code: 'SOURCE_EXPORT_CONTAINS_SECRETS' });
    await expect(parseGrokBotExportFromText(JSON.stringify({
      name: 'Scout', instructions: 'Use reports.',
      connectors: [{ name: 'Reports', url, notes: `Saved notes: ${url}` }],
    }))).rejects.toMatchObject({ code: 'SOURCE_EXPORT_CONTAINS_SECRETS' });
  });

  // Unit, PR #14873: the attachment entry point validates the complete keys
  // and URL semantics before copying original bytes. Query-only tests cannot
  // detect path authorization, and simple keys cannot detect properties aliases.
  it('validates full properties keys and webhook capabilities before retaining skill files', async () => {
    const zip = new JSZip();
    zip.file('openbot-import.json', JSON.stringify({ agents: [{ name: 'Scout', skills: ['report'] }] }));
    zip.file('report/SKILL.md', '# Report');
    const parse = async () => parseGrokBotExportBuffer('export.zip', await zip.generateAsync({ type: 'nodebuffer' }));
    for (const config of ['service.api_key=fixture-value', 'service.api_\\u006bey fixture-value',
      'service.api_\\\n  key : fixture-value']) {
      zip.file('report/config.properties', config);
      await expect(parse()).rejects.toMatchObject({ code: 'SOURCE_EXPORT_CONTAINS_SECRETS' });
    }
    zip.file('report/config.properties', 'service.api_key=<placeholder>\nservice.maxTokens=2048');
    zip.file('report/link.json', JSON.stringify({ webhook_url: 'https://hooks.slack.com/services/fixture-path' }));
    await expect(parse()).rejects.toMatchObject({ code: 'SOURCE_EXPORT_CONTAINS_SECRETS' });
    zip.file('report/link.json', JSON.stringify({ url: 'https://example.test/webhooks/overview' }));
    expect((await parse())[0]?.skills[0]?.files).toHaveLength(3);
  });
  // Unit, PR #14873: inspectGrokBotSource must preserve valid JSON text,
  // preview every record and give each imported Skill its own target directory.
  // The existing small export only exercises distinct names and repaired JSON.
  it('keeps literal punctuation, all review entries and distinct skill destinations', async () => {
    const instructions = 'Use “Research” and keep ,] and ,} in examples.';
    const { sources } = await parseGrokBotExportFromText(JSON.stringify({
      name: 'Scout',
      instructions,
      memories: Array.from({ length: 201 }, (_, i) => `Memory ${i}`),
      user_facts: ['Prefers concise reports'],
      skills: [{ name: 'release-check', enabled: false }, { name: 'release check' }, { name: 'release-check-2' }],
      routines: Array.from({ length: 65 }, (_, i) => ({ name: `Routine ${i}` })),
    }));
    const snapshot = await inspectGrokBotSource(sources[0]!);
    expect(snapshot.items.find(item => item.view.category === 'personality')?.text).toBe(instructions);
    expect(snapshot.grokBotReview?.memories).toHaveLength(202);
    expect(snapshot.grokBotReview?.memories.at(-1)?.content).toBe('Prefers concise reports');
    expect(snapshot.grokBotReview?.routines).toHaveLength(65);
    const skills = snapshot.items.filter(item => item.view.category === 'skills');
    expect(new Set(skills.map(item => item.view.id)).size).toBe(3);
    expect(new Set(skills.map(item => item.sourceAlias)).size).toBe(3);
    // Still selected for migration, but Host writes the Skill to the disabled directory.
    expect(skills[0]?.view).toMatchObject({ selected: true, enabled: false });
    expect(skills[0]?.files?.[0]?.name).toBe('SKILL.md');
  });

  // Unit, PR #14873: a regular ZIP in a small shared read budget must fail
  // without consuming the budget for other sources. Manifest checks alone
  // cannot protect Skill configuration which is stored in separate entries.
  // A deeply nested scalar still belongs to the outer credential field.
  it('rejects opaque credential fields in skill attachments and refunds rejected reads', async () => {
    const zip = new JSZip();
    zip.file('openbot-import.json', JSON.stringify({ agents: [{ name: 'Scout', skills: ['report'] }] }));
    zip.file('report/SKILL.md', '# Report');
    zip.file('report/config.json', JSON.stringify({ token: 'opaque-fixture-value' }));
    const bytes = await zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' });
    await expect(parseGrokBotExportBuffer('export.zip', bytes)).rejects.toMatchObject({ code: 'SOURCE_EXPORT_CONTAINS_SECRETS' });

    zip.remove('report/config.json');
    zip.file('report/config.yaml', 'metadata: &credential\n  entries:\n    - value: fixture-value\napi_key: *credential\n');
    await expect(parseGrokBotExportBuffer('export.zip', await zip.generateAsync({ type: 'nodebuffer' })))
      .rejects.toMatchObject({ code: 'SOURCE_EXPORT_CONTAINS_SECRETS' });
    zip.remove('report/config.yaml');
    zip.file('report/config.toml', 'api_key.value = "fixture-value"\n');
    await expect(parseGrokBotExportBuffer('export.zip', await zip.generateAsync({ type: 'nodebuffer' })))
      .rejects.toMatchObject({ code: 'SOURCE_EXPORT_CONTAINS_SECRETS' });
    zip.remove('report/config.toml');
    // The shared field walk also validates authentication embedded in URL values.
    zip.file('report/config.json', JSON.stringify({ url: 'https://example.test/mcp?api_key=fixture-value' }));
    await expect(parseGrokBotExportBuffer('export.zip', await zip.generateAsync({ type: 'nodebuffer' })))
      .rejects.toMatchObject({ code: 'SOURCE_EXPORT_CONTAINS_SECRETS' });
    zip.file('report/config.json', JSON.stringify({ api_key: { entries: ['placeholder'] }, maxTokens: 2048, url: 'https://example.test/docs?q=guide' }));
    const safe = await parseGrokBotExportBuffer('export.zip', await zip.generateAsync({ type: 'nodebuffer' }));
    expect(safe[0]?.skills[0]?.files.some(file => file.name === 'config.json')).toBe(true);

    const budget = createImportBudget(350);
    await expect(parseGrokBotExportBuffer('export.zip', bytes, budget)).rejects.toMatchObject({ code: 'SOURCE_SNAPSHOT_TOO_LARGE' });
    const next = await parseGrokBotExportFromText(JSON.stringify({ name: 'Next', instructions: 'Review '.repeat(39) }), budget);
    expect(next.sources).toHaveLength(1);
  });

  // Unit, PR #14873: the parser must reject repeated members before applying
  // the credential policy, even if the later spelling uses a JSON escape.
  it('rejects duplicate JSON members in skill config and export manifests', async () => {
    const zip = new JSZip();
    zip.file('openbot-import.json', JSON.stringify({ agents: [{ name: 'Scout', skills: ['report'] }] }));
    zip.file('report/SKILL.md', '# Report');
    zip.file('report/config.json', String.raw`{"settings":[{"api_key":"fixture-value","api_\u006bey":"[redacted]"}]}`);
    await expect(parseGrokBotExportBuffer('export.zip', await zip.generateAsync({ type: 'nodebuffer' })))
      .rejects.toMatchObject({ code: 'SOURCE_EXPORT_INVALID' });
    await expect(parseGrokBotExportFromText('{"name":"Scout","instructions":"Review","api_key":"fixture-value","api_key":"[redacted]"}'))
      .rejects.toMatchObject({ code: 'SOURCE_EXPORT_INVALID' });
    const config = '{"settings":[{"name":"one"},{"name":"two"}]}';
    zip.file('report/config.json', config);
    const [bot] = await parseGrokBotExportBuffer('export.zip', await zip.generateAsync({ type: 'nodebuffer' }));
    expect(bot?.skills[0]?.files.find(file => file.name === 'config.json')?.bytes.toString('utf8')).toBe(config);
  });

  // Unit, PR #14873: detection precedes credential validation. A legitimate
  // attachment keeps its encoding, while a declared config that cannot be
  // decoded must not be copied as if it were an opaque image.
  it.each(['utf8', 'utf16le', 'utf16be'] as const)('validates a %s skill config before preserving its original encoding', async encoding => {
    const encode = (text: string) => encoding === 'utf8' ? Buffer.from(text)
      : encoding === 'utf16le' ? Buffer.from('\uFEFF' + text, 'utf16le')
        : Buffer.from('\uFEFF' + text, 'utf16le').swap16();
    const zip = new JSZip();
    zip.file('openbot-import.json', JSON.stringify({ agents: [{ name: 'Scout', skills: ['report'] }] }));
    zip.file('report/SKILL.md', '# Report');
    zip.file('report/config.ini', encode('api_key=fixture-value\n'));
    const parse = async () => parseGrokBotExportBuffer('export.zip', await zip.generateAsync({ type: 'nodebuffer' }));
    await expect(parse()).rejects.toMatchObject({ code: 'SOURCE_EXPORT_CONTAINS_SECRETS' });

    const safeBytes = encode('api_key=<placeholder>\n');
    zip.file('report/config.ini', safeBytes);
    zip.file('report/notes.txt', encode(`Note: ${syntheticToken('attachment')}`));
    const [bot] = await parse();
    expect(bot?.skills[0]?.files.find(file => file.name === 'config.ini')?.bytes).toEqual(safeBytes);
    expect(bot?.skills[0]?.files.find(file => file.name === 'notes.txt')?.bytes).toEqual(encode('Note: [redacted]'));
  });

  it('rejects an undecodable text config but preserves opaque binary skill assets', async () => {
    const zip = new JSZip();
    zip.file('openbot-import.json', JSON.stringify({ agents: [{ name: 'Scout', skills: ['report'] }] }));
    zip.file('report/SKILL.md', '# Report');
    const binary = Buffer.from([0xff, 0xfd, 0x00]);
    zip.file('report/config.ini', binary);
    const parse = async () => parseGrokBotExportBuffer('export.zip', await zip.generateAsync({ type: 'nodebuffer' }));
    await expect(parse()).rejects.toMatchObject({ code: 'SOURCE_EXPORT_INVALID' });
    zip.remove('report/config.ini');
    zip.file('report/asset.bin', binary);
    const [bot] = await parse();
    expect(bot?.skills[0]?.files.find(file => file.name === 'asset.bin')?.bytes).toEqual(binary);
  });

  it('parses fenced JSON with smart quotes and keeps memories/automations unselected by default for AI review', async () => {
    // Production entry: parseGrokBotExportFromText + inspectGrokBotSource + renderGrokBotReviewMarkdown.
    const memoryToken = syntheticToken('memory');
    const reply = [
      'Here is your export:',
      '```json',
      '{',
      '  “format”: “cindy-grok-bot-export”,',
      '  “version”: 1,',
      '  “bots”: [',
      '    {',
      '      “name”: “Research Scout”,',
      '      “title”: “Market analyst”,',
      '      “instructions”: “Summarize weekly competitor launches concisely.”,',
      '      “memories”: [',
      '        { “content”: “Track Acme and Globex pricing changes.”, “topic”: “competitors”, “depends_on_grok_bot”: false },',
      `        “Check cloud folder /workspace/reports every Friday. Token leak ${memoryToken}”,`,
      '      ],',
      '      “user_facts”: [“User prefers Chinese summaries.”],',
      '      “skills”: [',
      '        { “name”: “brief-writer”, “description”: “Write weekly briefs”, “instructions”: “Always cite URLs.” },',
      '      ],',
      '      “routines”: [',
      '        {',
      '          “name”: “Monday digest”,',
      '          “instruction”: “Compile competitor launches”,',
      '          “scheduleCron”: “0 9 * * 1”,',
      '          “timezone”: “Asia/Shanghai”,',
      '          “context_notes”: “Previously used Grok Bot Gmail + Slack connectors”,',
      '          “dependencies”: [“gmail”, “slack”],',
      '          “delivery”: “DM the user in buddy chat”,',
      '        },',
      '        {',
      '          “name”: “PR watcher”,',
      '          “instruction”: “Review newly opened PRs”,',
      '          “trigger”: “github”,',
      '        },',
      '      ],',
      '      “apps”: [',
      '        { “name”: “Linear”, “url”: “https://mcp.linear.app/sse”, “notes”: “Track issues” },',
      '        { “name”: “Gmail”, “notes”: “Read inbox” },',
      '      ],',
      '    },',
      '  ],',
      '}',
      '```',
    ].join('\n');

    const { sources } = await parseGrokBotExportFromText(reply);
    expect(sources).toHaveLength(1);
    expect(sources[0]).toMatchObject({ kind: 'grok-bot', name: 'Research Scout' });

    const snapshot = await inspectGrokBotSource(sources[0]!, { TZ: 'Asia/Shanghai' });
    const byCategory = (cat: string) => snapshot.items.filter(item => item.view.category === cat);

    expect(byCategory('personality')).toHaveLength(1);
    expect(byCategory('personality')[0]?.view.selected).toBe(true);
    expect(byCategory('skills')).toHaveLength(1);
    expect(byCategory('skills')[0]?.view.selected).toBe(true);

    // Memories, automations, and remote MCP connections default to unselected so AI reviews context first.
    expect(byCategory('memory')).toHaveLength(3);
    expect(byCategory('memory').every(item => item.view.selected === false)).toBe(true);
    expect(byCategory('automations')).toHaveLength(2);
    expect(byCategory('automations').every(item => item.view.selected === false && item.view.enabled === false)).toBe(true);
    expect(byCategory('automations')[0]?.automation?.input?.triggers).toEqual([
      { id: 'time', kind: 'cron', expression: '0 9 * * 1', timezone: 'Asia/Shanghai' },
    ]);
    expect(byCategory('automations')[1]?.view.issues).toContain('AUTOMATION_TRIGGER_NEEDS_ADAPTER');
    expect(byCategory('connections')).toHaveLength(1);
    expect(byCategory('connections')[0]?.view.selected).toBe(false);

    // Inline secret-shaped tokens are redacted from both items and review draft.
    const serialized = JSON.stringify(snapshot);
    expect(serialized).not.toContain(memoryToken);
    expect(serialized).toContain('[redacted]');

    const saved = new Set(snapshot.items.filter(item => item.view.selected).map(item => item.view.id));
    const review = renderGrokBotReviewMarkdown(snapshot.grokBotReview!, saved, { personality: 1, skills: 1, memories: 0, automations: 0 });
    expect(review).toBeDefined();
    expect(review!.pendingMemories).toBe(3);
    expect(review!.pendingAutomations).toBe(2);
    expect(review!.pendingApps).toBe(2);
    expect(review!.markdown).toContain('Previously used Grok Bot Gmail + Slack connectors');
    expect(review!.markdown).toContain('DM the user in buddy chat');
    expect(review!.markdown).toContain('0 9 * * 1 (Asia/Shanghai)');
    expect(review!.markdown).toContain('PR watcher');
    expect(review!.markdown).toContain('Gmail');
  });

  it('reads an OpenBot-compatible ZIP archive with wrapped root folder, skill directory, avatar and schedule shapes', async () => {
    const dir = await makeTempDir();
    const zipPath = path.join(dir, 'openbot-export-2026-12-02.zip');
    const zip = new JSZip();
    const manifest = {
      format: 'openbot-agent-import',
      version: 1,
      source: { app: 'grok-bot', exportedAt: '2026-12-02T10:00:00Z' },
      agents: [
        {
          key: 'ops',
          name: 'Ops Bot',
          title: 'Release helper',
          description: 'General export description that is deliberately longer than the actual operating instructions. '.repeat(3),
          avatar: 'agents/ops/avatar.png',
          skills: ['agents/ops/skills/release-check'],
          connectors: [{ name: 'Legacy reports', url: 'https://example.test/reports', transport: 'sse' }],
          routines: [
            { name: 'Weekday standup', instruction: 'Summarize blockers', active: true, timezone: 'UTC', schedule: { kind: 'weekdays', time: '09:30' } },
          ],
          memories: ['Releases go out on Thursdays.'],
          files: 'agents/ops/files',
        },
      ],
    };
    const tinyPng = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
      'base64',
    );
    zip.file('wrapped/openbot-import.json', JSON.stringify(manifest));
    zip.file('wrapped/agents/ops/avatar.png', tinyPng);
    const skillText = '---\nname: release-check\ndescription: Check releases\n---\nVerify changelog. 核对发布记录。';
    zip.file('wrapped/agents/ops/skills/release-check/SKILL.md', Buffer.from('\uFEFF' + skillText, 'utf16le').swap16());
    zip.file('wrapped/agents/ops/skills/release-check/notes.md', 'Checklist');
    zip.file('wrapped/agents/ops/skills/release-check/check.py', '#!/usr/bin/env python3\n', { unixPermissions: 0o100755 });
    zip.file('wrapped/agents/ops/files/INSTRUCTIONS.md', Buffer.from('\uFEFFFull release helper instructions verbatim from file.', 'utf16le').swap16());
    zip.file('wrapped/agents/ops/files/runbook.md', '# Runbook');
    await fs.writeFile(zipPath, await zip.generateAsync({ type: 'nodebuffer', platform: 'UNIX' }));

    const { sources } = await parseGrokBotExportFromFile(zipPath);
    expect(sources).toHaveLength(1);
    const snapshot = await inspectGrokBotSource(sources[0]!);
    expect(snapshot.avatarImageBase64).toBe(tinyPng.toString('base64'));
    expect(snapshot.items.find(item => item.view.category === 'personality')?.text).toContain('Full release helper instructions verbatim from file.');
    const skill = snapshot.items.find(item => item.view.category === 'skills');
    expect(skill?.files?.map(file => [file.name, file.executable])).toEqual(expect.arrayContaining([
      ['SKILL.md', false], ['notes.md', false], ['check.py', true],
    ]));
    expect(skill?.files?.find(file => file.name === 'SKILL.md')?.bytes).toEqual(Buffer.from(skillText, 'utf8'));
    expect(snapshot.items.find(item => item.view.category === 'connections')?.mcp?.transport).toBe('sse');
    const routine = snapshot.items.find(item => item.view.category === 'automations');
    expect(routine?.automation?.input?.triggers).toEqual([{ id: 'time', kind: 'cron', expression: '30 9 * * 1-5', timezone: 'UTC' }]);
    expect(snapshot.grokBotReview?.workspaceFiles).toEqual(['runbook.md']);

    // A policy-excluded dependency must not make this Skill look publishable.
    zip.file('wrapped/agents/ops/skills/release-check/assets/table.json.gz', 'placeholder archive resource');
    await fs.writeFile(zipPath, await zip.generateAsync({ type: 'nodebuffer', platform: 'UNIX' }));
    const incomplete = (await inspectGrokBotSource(sources[0]!)).items.find(item => item.view.category === 'skills');
    expect(incomplete).toMatchObject({
      view: { selected: false, issues: ['SKILL_ATTACHMENT_UNSUPPORTED'] }, filesComplete: false, captureIssue: 'IMPORT_ITEM_FAILED',
    });
  });

  // Unit, PR #14873: tool auth files are not skill assets. The public ZIP
  // entry point must reject them even when no credential key is parsed.
  it.each(['.npmrc', '.pypirc', '_netrc', '.git-credentials', '.docker/config.json'])(
    'rejects tool authorization file %s before importing skill attachments',
    async filename => {
      const zip = new JSZip();
      zip.file('openbot-import.json', JSON.stringify({ agents: [{ name: 'Ops', skills: ['report'] }] }));
      zip.file('report/SKILL.md', '# Report');
      zip.file(`report/${filename}`, 'fixture-only');
      await expect(parseGrokBotExportBuffer('export.zip', await zip.generateAsync({ type: 'nodebuffer' })))
        .rejects.toMatchObject({ code: 'SOURCE_EXPORT_CONTAINS_SECRETS' });
    },
  );

  it('blocks exports containing secret keys, .env files, or ZIP path traversal', async () => {
    await expect(parseGrokBotExportFromText(JSON.stringify({
      format: 'cindy-grok-bot-export',
      version: 1,
      bots: [{ name: 'Leaky', instructions: 'Hi', api_key: 'live-secret-value-12345' }],
    }))).rejects.toMatchObject({ code: 'SOURCE_EXPORT_CONTAINS_SECRETS' });

    const dir = await makeTempDir();
    const secretZipPath = path.join(dir, 'secret.zip');
    const secretZip = new JSZip();
    secretZip.file('openbot-import.json', JSON.stringify({ format: 'openbot-agent-import', agents: [{ name: 'Ops', description: 'Hi' }] }));
    secretZip.file('agents/ops/files/.env', 'TOKEN=abc');
    await fs.writeFile(secretZipPath, await secretZip.generateAsync({ type: 'nodebuffer' }));
    await expect(parseGrokBotExportFromFile(secretZipPath)).rejects.toMatchObject({ code: 'SOURCE_EXPORT_CONTAINS_SECRETS' });

    const traversalZipPath = path.join(dir, 'escape.zip');
    const traversalZip = new JSZip();
    traversalZip.file('openbot-import.json', JSON.stringify({
      format: 'openbot-agent-import',
      agents: [{ name: 'Ops', description: 'Hi', skills: ['../outside-skill'] }],
    }));
    await fs.writeFile(traversalZipPath, await traversalZip.generateAsync({ type: 'nodebuffer' }));
    await expect(parseGrokBotExportFromFile(traversalZipPath)).rejects.toMatchObject({ code: 'SOURCE_LINK_OUTSIDE_FOLDER' });
  });

  it('auto-discovers valid exports in Downloads while ignoring .part files, symlinks and broken files', async () => {
    const home = await makeTempDir();
    const downloads = path.join(home, 'Downloads');
    await fs.mkdir(downloads);
    const valid = JSON.stringify({ format: 'grok-bot-export', version: 1, bots: [{ name: 'Scout', instructions: 'Watch news.' }] });
    await fs.writeFile(path.join(downloads, 'cindy-grok-bot-export-scout.json'), valid);
    await fs.writeFile(path.join(downloads, '.cindy-grok-bot-export-wip.json.part'), valid);
    await fs.writeFile(path.join(downloads, 'grok-bot-export-corrupt.json'), 'not valid json');
    await fs.symlink(path.join(downloads, 'cindy-grok-bot-export-scout.json'), path.join(downloads, 'grok-bot-export-link.json'));

    const discovered = await discoverGrokBotSources(home);
    expect(discovered).toHaveLength(1);
    expect(discovered[0]).toMatchObject({ kind: 'grok-bot', name: 'Scout' });

    // Local installation probe checks presence without reading secrets.
    await fs.mkdir(path.join(home, '.grokbot'));
    expect((await detectGrokBotInstallation(home, {}, 'linux')).installed).toBe(true);
  });
});
