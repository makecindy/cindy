import { getPluginHostUi, getPluginToolUi, parseGhostUi, pluginHasToolUi, pluginToolVisible, pluginUiDomains, pluginUiPermissionsExpand } from '../toolUi.js';
import { hostUiApprovalSubjects, isHostUiPosition, isInlineComposerAction, isDynamicComposerContribution, type GhostHostUi, type GhostHostUiContribution } from '../hostUi.js';
import {
  GHOST_HARNESS_GUEST_WORKSPACE_ARG,
  GHOST_HARNESS_REMOTE_WORKSPACE_ARG,
  parseGhostHarnessAvailability,
} from '../pluginHarnesses.js';
import { ghostFileOpenerMatches, ghostFileOpenerWithinCap } from '../pluginFileOpener.js';
import { describe, expect, it } from 'vitest';
import {
  GHOST_MANUAL_DESCRIPTION_MAX_CHARS,
  GHOST_MANUAL_ENTRY_FILE,
  GHOST_MANUAL_MAX_ITEMS,
  GHOST_MANUAL_MD_MAX_BYTES,
  GHOST_MANIFEST_SUMMARY_MAX_CHARS,
  GHOST_MANIFEST_SCHEMA_VERSION,
  GHOST_MAIN_VIEW_ICONS,
  GHOST_NETWORK_MAX_SECRETS,
  GHOST_SECRET_INJECT_MAX,
  GHOST_SUBSCRIBE_TOPICS,
  GHOST_OAUTH_SCOPES_MAX,
  GHOST_TOOLS_MAX,
  LEGACY_GHOST_SLOTS,
  compareCindyVersions,
  ghostManifestUsesOidcToken,
  ghostSecretExplicitInjectHosts,
  ghostSecretInjectHosts,
  ghostSecretInjections,
  ghostSecretInjectionScope,
  isSafeGhostRelativePath,
  isValidCindyVersion,
  isValidGhostId,
  isVersionlessCindyVersion,
  mergeGhostSubscribeResultFilters,
  supportsCindyVersion,
  validateGhostManifest,
  validateStoredGhostManifest,
  getGhostGithubReleaseRepository,
} from '../manifest.js';

const validManifest = {
  schemaVersion: 2,
  id: 'acme-helper',
  name: 'Acme Helper',
  version: '1.0.0',
  kind: 'chip',
  entry: 'index.js',
  slots: ['tool'],
  tools: [{ name: 'help', description: 'Help with Acme tasks' }],
} as const;

it.each([2, 3])('validates Node environment inheritance in schema v%s', schemaVersion => {
  const base = { ...validManifest, schemaVersion, minCindyVersion: '0.1.0',
    slots: schemaVersion === 2 ? ['tool', 'node'] : undefined };
  const node = { entry: 'node/worker.cjs', protocol: 'json-rpc-stdio' };
  for (const inheritEnv of [undefined, false, true]) {
    const declaration = { ...node, ...(inheritEnv !== undefined ? { inheritEnv } : {}) };
    expect(validateGhostManifest({ ...base, node: declaration })).toMatchObject({
      ok: true, manifest: { node: declaration },
    });
  }
  for (const inheritEnv of ['true', 1, null, {}]) {
    expect(validateGhostManifest({ ...base, node: { ...node, inheritEnv } }).ok).toBe(false);
  }
});

it.each([2, 3])('preserves preferred navigation icons and ignores malformed hints in schema v%s', schemaVersion => {
  const base = {
    schemaVersion, minCindyVersion: '0.1.61', id: 'icon-hint', name: 'Icon hint',
    version: '1.0.0', entry: 'index.js',
    ...(schemaVersion === 2 ? { slots: ['main-view'] } : {}),
  };
  for (const preferredIcon of ['podcast', 'future-icon', undefined, 42, null, {}]) {
    const mainView = { html: 'view.html', icon: 'globe', preferredIcon };
    const result = validateGhostManifest({ ...base, mainView });
    expect(result).toMatchObject({ ok: true, manifest: { mainView: { html: 'view.html', icon: 'globe' } } });
    if (!result.ok) throw new Error(result.reason);
    if (typeof preferredIcon === 'string') {
      expect(result.manifest.mainView?.preferredIcon).toBe(preferredIcon);
    } else {
      expect(result.manifest.mainView).not.toHaveProperty('preferredIcon');
    }
  }
});

describe('Ghost manifest contract', () => {
  it('validates new release declarations without breaking existing manifests', () => {
    const base = { ...validManifest, settingsHtml: 'settings.html' };
    expect(validateGhostManifest({ ...base, githubRelease: 'Example/Plugin' }))
      .toMatchObject({ ok: true, manifest: { githubRelease: 'Example/Plugin' } });
    expect(validateGhostManifest({ ...base, githubRelease: 'example/..' })).toMatchObject({ ok: false });
    expect(validateGhostManifest({ ...validManifest, githubRelease: 'example/plugin' })).toMatchObject({ ok: false });
    const historical = { rollback: true };
    expect(validateStoredGhostManifest({ ...base, githubRelease: historical }))
      .toMatchObject({ ok: true, manifest: { githubRelease: historical } });
    expect(getGhostGithubReleaseRepository({ ...base, githubRelease: historical })).toBeUndefined();
  });

  it('validates exact network origins without accepting paths, credentials or wildcard origins', () => {
    for (const target of ['http://127.0.0.1:8080', 'https://api.example.com:8443', 'ws://localhost:9001', 'wss://stream.example.com', 'http://[::1]:8080']) {
      const result = validateGhostManifest({ ...validManifest, slots: ['tool', 'network'], network: { hosts: [target] } });
      expect(result, target).toMatchObject({ ok: true, manifest: { network: { hosts: [target] } } });
    }
    for (const target of ['http://localhost:8080/path', 'https://user:pw@example.com', 'ws://*.example.com', 'http://localhost:8080?key=x', 'file://host']) {
      expect(validateGhostManifest({ ...validManifest, slots: ['tool', 'network'], network: { hosts: [target] } }).ok, target).toBe(false);
    }
  });

  it.each([{}, [], ['rerank', 'rerank'], [42]])('ignores malformed historical model APIs %j only when stored', models => {
    const raw = { ...validManifest, slots: ['tool', 'cindy'], cindy: { image: ['generate'], models } };
    expect(validateGhostManifest(raw).ok).toBe(false);
    expect(validateStoredGhostManifest({ ...raw, cindy: { models } }).ok).toBe(true);
    const stored = validateStoredGhostManifest(raw);
    expect(stored).toMatchObject({ ok: true, manifest: { cindy: { image: ['generate'] } } });
    if (stored.ok) expect(stored.manifest.cindy?.models).toEqual(models);
  });
  describe('fileOpener', () => {
    const node = { entry: 'worker.js', protocol: 'json-rpc-stdio' };
    const v3 = (extra: Record<string, unknown>) => ({ ...validManifest, schemaVersion: 3, minCindyVersion: '0.1.145', slots: undefined, node, ...extra });

    it('keeps a valid declaration and unknown subfields', () => {
      const fileOpener = { extensions: ['.docx', '.xlsx', '.tar.gz'], label: 'future' };
      expect(validateGhostManifest(v3({ fileOpener }))).toMatchObject({ ok: true, manifest: { fileOpener } });
    });

    it.each([
      ['not an object', { fileOpener: ['.docx'] }],
      ['no extensions', { fileOpener: { extensions: [] } }],
      ['uppercase extension', { fileOpener: { extensions: ['.DOCX'] } }],
      ['missing dot', { fileOpener: { extensions: ['docx'] } }],
      ['duplicate extension', { fileOpener: { extensions: ['.docx', '.docx'] } }],
      ['too many extensions', { fileOpener: { extensions: Array.from({ length: 33 }, (_, i) => `.x${i}`) } }],
      ['no node', { node: undefined, fileOpener: { extensions: ['.docx'] } }],
    ])('rejects %s for a new package but drops it from a stored release', (_label, extra) => {
      expect(validateGhostManifest(v3(extra)).ok).toBe(false);
      const stored = validateStoredGhostManifest(v3(extra));
      expect(stored.ok).toBe(true);
      if (stored.ok) expect(stored.manifest.fileOpener).toBeUndefined();
    });

    it('matches by file name suffix and caps a package to the reviewed extensions', () => {
      const decl = { extensions: ['.docx', '.xlsx'] };
      expect(ghostFileOpenerMatches(decl, 'C:\\报告\\Q3.DOCX')).toBe(true);
      expect(ghostFileOpenerMatches(decl, '/home/a/notes.doc')).toBe(false);
      expect(ghostFileOpenerMatches(decl, '/home/a/.docx')).toBe(false);
      expect(ghostFileOpenerWithinCap({ extensions: ['.docx'] }, decl)).toBe(true);
      expect(ghostFileOpenerWithinCap({ extensions: ['.docx', '.pdf'] }, decl)).toBe(false);
      expect(ghostFileOpenerWithinCap(decl, undefined)).toBe(false);
      expect(ghostFileOpenerWithinCap(undefined, undefined)).toBe(true);
    });
  });

  describe('harnesses', () => {
    const node = { entry: 'worker.js', protocol: 'json-rpc-stdio', entries: ['engine.js'] };
    const harness = { id: 'dsh', name: 'DeepSeek Harness', protocol: 'acp', entry: 'engine.js' };
    const v3 = (extra: Record<string, unknown>) => ({ ...validManifest, schemaVersion: 3, minCindyVersion: '0.1.61', slots: undefined, node, ...extra });

    it('keeps a valid declaration, its locales, unknown protocols and extension fields', () => {
      const declared = [
        { ...harness, description: 'Local agent', icon: 'dsh.png', locales: { 'zh-CN': { name: '深度求索' } } },
        { id: 'future', name: 'Future', protocol: 'acp/2', entry: 'engine.js' },
      ];
      expect(validateGhostManifest(v3({ harnesses: declared }))).toMatchObject({ ok: true, manifest: { harnesses: declared } });
    });

    it('parses static hostModelRouting on manifest harnesses, skips unknown protocols, and rejects malformed shapes', () => {
      const valid = validateGhostManifest(v3({
        harnesses: [
          { ...harness, id: 'grok', hostModelRouting: { protocols: ['openai-responses', 'future-proto-v9'], providers: ['xai'] } },
          { ...harness, id: 'future-only', hostModelRouting: { protocols: ['future-proto-v9'] } },
          { ...harness, id: 'hybrid', standaloneProvider: true, hostModelRouting: { protocols: ['openai-responses', 'google-generative-ai'] } },
        ],
      }));
      expect(valid.ok).toBe(true);
      if (valid.ok) {
        expect(valid.manifest.harnesses?.[0]?.hostModelRouting).toEqual({
          protocols: ['openai-responses'],
          providers: ['xai'],
        });
        expect(valid.manifest.harnesses?.[1]).not.toHaveProperty('hostModelRouting');
        expect(valid.manifest.harnesses?.[2]).toMatchObject({
          standaloneProvider: true,
          hostModelRouting: { protocols: ['openai-responses', 'google-generative-ai'] },
        });
      }
      expect(validateGhostManifest(v3({
        harnesses: [{ ...harness, id: 'bad-empty', hostModelRouting: { protocols: [] } }],
      })).ok).toBe(false);
      expect(validateGhostManifest(v3({
        harnesses: [{ ...harness, id: 'bad-slug', hostModelRouting: { protocols: ['openai-responses'], providers: ['Bad Slug!'] } }],
      })).ok).toBe(false);
    });

    it('separates a valid BYOK relay declaration from a historical malformed extension', () => {
      const good = { ...harness, byokModelRelay: { protocol: 'anthropic-messages' } };
      expect(validateGhostManifest(v3({ harnesses: [good] }))).toMatchObject({ ok: true, manifest: { harnesses: [good] } });
      const old = v3({ harnesses: [{ ...harness, byokModelRelay: { protocol: 'openai-responses' } }] });
      expect(validateGhostManifest(old).ok).toBe(false);
      const stored = validateStoredGhostManifest(old);
      expect(stored.ok && stored.manifest.harnesses).toEqual([harness]);
    });

    it.each([
      ['not an array', { harnesses: harness }],
      ['empty', { harnesses: [] }],
      ['more than four', { harnesses: ['a', 'b', 'c', 'd', 'e'].map(id => ({ ...harness, id })) }],
      ['bad id', { harnesses: [{ ...harness, id: 'DSH' }] }],
      ['duplicate id', { harnesses: [harness, harness] }],
      ['empty name', { harnesses: [{ ...harness, name: ' ' }] }],
      ['long name', { harnesses: [{ ...harness, name: 'x'.repeat(65) }] }],
      ['long description', { harnesses: [{ ...harness, description: 'x'.repeat(201) }] }],
      ['missing protocol', { harnesses: [{ ...harness, protocol: undefined }] }],
      ['main entry', { harnesses: [{ ...harness, entry: 'worker.js' }] }],
      ['undeclared entry', { harnesses: [{ ...harness, entry: 'other.js' }] }],
      ['bad locale text', { harnesses: [{ ...harness, locales: { 'zh-CN': { name: '' } } }] }],
      ['no node', { node: undefined, harnesses: [harness] }],
    ])('rejects %s for a new package but drops it from a stored release', (_label, extra) => {
      expect(validateGhostManifest(v3(extra)).ok).toBe(false);
      const stored = validateStoredGhostManifest(v3(extra));
      expect(stored.ok).toBe(true);
      if (stored.ok) expect(stored.manifest.harnesses).toBeUndefined();
    });

    it('does not map a v2 manifest', () => {
      const v2 = validateGhostManifest({ ...validManifest, slots: ['tool', 'node'], node, harnesses: [harness] });
      expect(v2.ok).toBe(true);
      if (v2.ok) expect(v2.manifest.harnesses).toBeUndefined();
    });

    it('keeps guestWorkspace availability only alongside available and remoteWorkspace, and locks CLI flag literals', () => {
      expect(GHOST_HARNESS_REMOTE_WORKSPACE_ARG).toBe('--cindy-remote-workspace');
      expect(GHOST_HARNESS_GUEST_WORKSPACE_ARG).toBe('--cindy-guest-workspace');
      const parsed = parseGhostHarnessAvailability({
        harnesses: [
          { id: 'both', available: true, remoteWorkspace: true, guestWorkspace: true, hostToolsOnly: true },
          { id: 'remote-only', available: true, remoteWorkspace: true, guestWorkspace: 'yes', hostToolsOnly: 'yes' },
          { id: 'guest-without-remote', available: true, guestWorkspace: true, hostToolsOnly: true },
          { id: 'offline', available: false, remoteWorkspace: true, guestWorkspace: true, hostToolsOnly: true },
        ],
      }, ['both', 'remote-only', 'guest-without-remote', 'offline']);
      expect(parsed).toEqual({
        ok: true,
        harnesses: [
          { id: 'both', available: true, remoteWorkspace: true, guestWorkspace: true, hostToolsOnly: true },
          { id: 'remote-only', available: true, remoteWorkspace: true },
          { id: 'guest-without-remote', available: true },
          { id: 'offline', available: false },
        ],
      });
    });

    it('normalizes per-model speeds and stays compatible with engines that never declare them', () => {
      const read = (speeds?: unknown) => parseGhostHarnessAvailability({
        harnesses: [{ id: 'engine', available: true, models: [{ id: 'model', name: 'Model', ...(speeds === undefined ? {} : { speeds }) }] }],
      }, ['engine']);
      const speedsOf = (speeds?: unknown) => {
        const parsed = read(speeds);
        return parsed.ok ? parsed.harnesses[0]?.models?.[0]?.speeds : parsed.reason;
      };
      expect(speedsOf()).toBeUndefined();
      expect(speedsOf(['ultrafast', 'standard', 'fast', 'fast'])).toEqual(['standard', 'fast', 'ultrafast']);
      expect(speedsOf(['ultrafast', 'standard'])).toEqual(['standard', 'ultrafast']);
      expect(speedsOf(['standard'])).toEqual(['standard']);
      expect(speedsOf(['standard', 'future-speed'])).toEqual(['standard']);
      expect(speedsOf(['future-speed'])).toBeUndefined();
      expect(speedsOf(['fast', 'future-speed'])).toEqual(['fast']);
      for (const malformed of ['fast', [1], [''], Array.from({ length: 17 }, () => 'fast')]) {
        expect(read(malformed)).toMatchObject({ ok: false, reason: expect.stringContaining('speeds') });
      }
    });

    it('parses hostModelRouting when available, skips unknown protocols, and rejects malformed shapes', () => {
      const parsed = parseGhostHarnessAvailability({
        harnesses: [
          {
            id: 'grok',
            available: true,
            remoteWorkspace: true,
            guestWorkspace: true,
            hostModelRouting: { protocols: ['openai-responses', 'google-generative-ai', 'future-proto-v9'], providers: ['byok', 'xai'] },
          },
          {
            id: 'offline',
            available: false,
            hostModelRouting: { protocols: ['openai-responses'] },
          },
          {
            id: 'future-only',
            available: true,
            hostModelRouting: { protocols: ['future-proto-v9'] },
          },
        ],
      }, ['grok', 'offline', 'future-only']);
      expect(parsed).toEqual({
        ok: true,
        harnesses: [
          {
            id: 'grok',
            available: true,
            remoteWorkspace: true,
            guestWorkspace: true,
            hostModelRouting: { protocols: ['openai-responses', 'google-generative-ai'], providers: ['byok', 'xai'] },
          },
          { id: 'offline', available: false },
          { id: 'future-only', available: true },
        ],
      });
      expect(parseGhostHarnessAvailability({
        harnesses: [{ id: 'grok', available: true, hostModelRouting: { protocols: [] } }],
      }, ['grok']).ok).toBe(false);
      expect(parseGhostHarnessAvailability({
        harnesses: [{ id: 'grok', available: true, hostModelRouting: { protocols: ['openai-responses'], providers: ['Bad Slug!'] } }],
      }, ['grok']).ok).toBe(false);
      for (const providers of [[], ['byok-00000000-0000-4000-8000-000000000001']]) {
        expect(parseGhostHarnessAvailability({
          harnesses: [{ id: 'grok', available: true, hostModelRouting: { protocols: ['anthropic-messages'], providers } }],
        }, ['grok']).ok).toBe(false);
      }
    });
  });

  it('validates static task prompt declarations while preserving older installed plugin behavior', () => {
    const base = { ...validManifest, schemaVersion: 3, minCindyVersion: '0.1.61', slots: undefined };
    expect(validateGhostManifest({ ...base, systemPrompt: [{ id: 'style', order: 0, text: 'Static', scope: 'selected-task' }] })).toMatchObject({ ok: true });
    const historical = { ...base, systemPrompt: { vendorExtension: 'previously unknown' } };
    expect(validateGhostManifest(historical).ok).toBe(false);
    expect(validateStoredGhostManifest(historical)).toMatchObject({ ok: true, manifest: { tools: base.tools } });
    const stored = validateStoredGhostManifest(historical);
    if (stored.ok) expect(stored.manifest.systemPrompt).toBeUndefined();
  });
  it('accepts on-demand runtime controls without making message hooks non-resident', () => {
    const base = { ...validManifest, schemaVersion: 3, minCindyVersion: '0.1.61', slots: undefined };
    const hooks = ['will-start-turn', 'will-model-request', 'will-compose-context', 'will-search-memory'];
    const result = validateGhostManifest({ ...base, subscribe: { hooks } });
    expect(result).toMatchObject({ ok: true, manifest: { subscribe: { hooks } } });
    expect(validateGhostManifest({ ...base, subscribe: { hooks: ['will-user-message'] } }).ok).toBe(false);
  });

  it('accepts defaultOn only with optimisation-only runtime controls and keeps it in the manifest', () => {
    const base = { ...validManifest, schemaVersion: 3, minCindyVersion: '0.1.61', slots: undefined };
    const hooks = ['will-model-request', 'did-tool-result'];
    expect(validateGhostManifest({ ...base, subscribe: { hooks, defaultOn: true } }))
      .toMatchObject({ ok: true, manifest: { subscribe: { hooks, defaultOn: true } } });
    for (const subscribe of [
      { hooks, defaultOn: false }, { hooks, defaultOn: 'true' }, { defaultOn: true },
      { hooks: ['will-model-request', 'will-start-turn'], defaultOn: true },
    ]) expect(validateGhostManifest({ ...base, subscribe }).ok).toBe(false);
    expect(validateGhostManifest({ ...base, subscribe: { hooks } })).toMatchObject({ ok: true, manifest: { subscribe: { hooks } } });
    for (const subscribe of [
      { hooks, defaultOn: false }, { hooks, defaultOn: 'true' },
      { hooks: ['will-model-request', 'will-start-turn'], defaultOn: true },
    ]) {
      const stored = validateStoredGhostManifest({ ...base, subscribe });
      expect(stored.ok).toBe(true);
      if (stored.ok) expect(stored.manifest.subscribe?.defaultOn).toBeUndefined();
    }
    const legacy = { ...base, subscribe: { defaultOn: false } };
    const stored = validateStoredGhostManifest(legacy);
    expect(stored.ok).toBe(true);
    if (stored.ok) expect(stored.manifest.subscribe).toBeUndefined();
    expect(validateStoredGhostManifest({ ...base, subscribe: {} }).ok).toBe(false);
    expect(validateGhostManifest(legacy).ok).toBe(false);
  });

  it('accepts subscribe.resultFilter only for did-tool-result with valid bounds and drops invalid historical values', () => {
    const base = { ...validManifest, schemaVersion: 3, minCindyVersion: '0.1.61', slots: undefined };
    const hooks = ['will-model-request', 'did-tool-result'];
    expect(validateGhostManifest({ ...base, subscribe: { hooks, resultFilter: { minChars: 4097, maxChars: 524288 } } }))
      .toMatchObject({ ok: true, manifest: { subscribe: { hooks, resultFilter: { minChars: 4097, maxChars: 524288 } } } });
    expect(validateGhostManifest({ ...base, subscribe: { hooks: ['did-tool-result'], resultFilter: { minChars: 0 } } }))
      .toMatchObject({ ok: true, manifest: { subscribe: { hooks: ['did-tool-result'], resultFilter: { minChars: 0 } } } });
    for (const subscribe of [
      { hooks: ['will-model-request'], resultFilter: { minChars: 900 } },
      { hooks, resultFilter: {} },
      { hooks, resultFilter: { minChars: -1 } },
      { hooks, resultFilter: { maxChars: 1.5 } },
      { hooks, resultFilter: { minChars: 5000, maxChars: 4096 } },
      { hooks, resultFilter: { minChars: 900, extra: true } },
    ]) {
      expect(validateGhostManifest({ ...base, subscribe }).ok).toBe(false);
      const stored = validateStoredGhostManifest({ ...base, subscribe });
      expect(stored.ok).toBe(true);
      if (stored.ok) expect(stored.manifest.subscribe?.resultFilter).toBeUndefined();
    }
    const legacy = { ...base, subscribe: { resultFilter: { minChars: -1 } } };
    expect(validateGhostManifest(legacy).ok).toBe(false);
    const storedLegacy = validateStoredGhostManifest(legacy);
    expect(storedLegacy.ok).toBe(true);
    if (storedLegacy.ok) expect(storedLegacy.manifest.subscribe).toBeUndefined();
    expect(mergeGhostSubscribeResultFilters([])).toBeUndefined();
    expect(mergeGhostSubscribeResultFilters([{ minChars: 4097, maxChars: 524288 }]))
      .toEqual({ minChars: 4097, maxChars: 524288 });
    expect(mergeGhostSubscribeResultFilters([{ minChars: 4097, maxChars: 524288 }, { minChars: 900 }]))
      .toEqual({ minChars: 900 });
    expect(mergeGhostSubscribeResultFilters([{ minChars: 4097 }, { maxChars: 524288 }])).toBeUndefined();
    expect(mergeGhostSubscribeResultFilters([{ minChars: 4097, maxChars: 524288 }, undefined])).toBeUndefined();
  });

  it.each([2, 3])('preserves the optional Host task card visibility flag in schema v%s', (schemaVersion) => {
    const base = {
      ...validManifest,
      schemaVersion,
      ...(schemaVersion === 3 ? { minCindyVersion: '0.1.0' } : {}),
      slots: schemaVersion === 2 ? ['agent'] : undefined,
      tools: undefined,
      agent: { tasks: true },
    };
    for (const showTaskPreferences of [undefined, true, false]) {
      const result = validateGhostManifest({ ...base, showTaskPreferences });
      expect(result.ok).toBe(true);
      if (!result.ok) continue;
      expect(result.manifest.showTaskPreferences).toBe(showTaskPreferences);
      expect(Object.hasOwn(result.manifest, 'showTaskPreferences')).toBe(showTaskPreferences !== undefined);
      expect(result.manifest.agent?.tasks).toBe(true);
      expect(validateGhostManifest(result.manifest)).toEqual(result);
    }
    for (const showTaskPreferences of [null, 0, 1, 'false', {}, []]) {
      expect(validateGhostManifest({ ...base, showTaskPreferences })).toMatchObject({
        ok: false,
        reason: 'showTaskPreferences 必须是布尔值',
      });
    }
  });

  it('keeps main-view in the v2 compatibility contract', () => {
    expect(LEGACY_GHOST_SLOTS).toContain('main-view');
    expect(GHOST_MAIN_VIEW_ICONS).toEqual([
      'puzzle',
      'globe',
      'code',
      'folder',
      'database',
      'chart-column',
      'image',
      'message-circle',
      'calendar-days',
    ]);
  });

  it('uses Manifest v3 for new plugins and keeps v2 as input compatibility', () => {
    expect(GHOST_MANIFEST_SCHEMA_VERSION).toBe(3);
    const result = validateGhostManifest({
      schemaVersion: GHOST_MANIFEST_SCHEMA_VERSION,
      minCindyVersion: '0.1.61',
      id: 'direct-helper',
      name: 'Direct Helper',
      version: '1.0.0',
      entry: 'index.js',
      tools: [{ name: 'help', description: 'Help with direct capabilities' }],
      card: {},
      agent: {},
      notify: true,
      futureCapability: { mode: 'example' },
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.manifest).not.toHaveProperty('slots');
    expect(result.manifest.card).toEqual({});
    expect(result.manifest.agent).toEqual({});
    expect(result.manifest.notify).toBe(true);
    expect(result.manifest.futureCapability).toEqual({ mode: 'example' });

    expect(validateGhostManifest({ ...validManifest, schemaVersion: 3 }).ok).toBe(false);
    expect(
      validateGhostManifest({
        ...validManifest,
        schemaVersion: 3,
        minCindyVersion: '0.1.61',
      }).ok,
    ).toBe(false);
    expect(
      validateGhostManifest({
        ...validManifest,
        schemaVersion: 3,
        minCindyVersion: '0.1.61',
        slots: undefined,
        notify: false,
      }).ok,
    ).toBe(false);
    expect(
      validateGhostManifest({
        schemaVersion: 3,
        minCindyVersion: '0.1.60',
        id: 'older-compatible-v3',
        name: 'Older Compatible v3',
        version: '1.0.0',
        entry: 'index.js',
      }).ok,
    ).toBe(true);
  });

  it('validates and normalizes setup at the shared protocol boundary', () => {
    const manifest = {
      schemaVersion: 3,
      minCindyVersion: '0.1.61',
      id: 'setup-helper',
      name: 'Setup Helper',
      version: '1.0.0',
      entry: 'index.js',
      settingsHtml: 'settings.html',
      network: {
        hosts: ['api.example.com'],
        secrets: [
          {
            key: 'api_key',
            label: 'API key',
            inject: { header: 'Authorization', format: 'Bearer {value}' },
          },
        ],
      },
      setup: {
        requires: [
          {
            anyOf: ['secret:api_key', { kv: 'repository', label: 'Repository' }],
          },
        ],
      },
    } as const;

    const result = validateGhostManifest(manifest);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.manifest.setup).toEqual({
      requires: [
        {
          anyOf: [
            { kind: 'secret', key: 'api_key' },
            { kind: 'kv', key: 'repository', label: 'Repository' },
          ],
        },
      ],
    });
    expect(validateGhostManifest({ ...manifest, setup: { requires: 'bad' } }).ok).toBe(false);
    expect(
      validateGhostManifest({
        ...manifest,
        setup: { requires: [{ anyOf: ['secret:missing'] }] },
      }).ok,
    ).toBe(false);
  });

  it('accepts empty and zero-power v2 slots and drops the latter', () => {
    expect(validateGhostManifest({ ...validManifest, slots: [], tools: undefined })).toMatchObject({
      ok: true,
      manifest: { slots: [] },
    });
    expect(
      validateGhostManifest({ ...validManifest, slots: ['tool', 'network'], tools: undefined }),
    ).toMatchObject({ ok: true, manifest: { slots: [] } });
  });

  it('exports the manual authoring limits', () => {
    expect(GHOST_MANUAL_MAX_ITEMS).toBe(8);
    expect(GHOST_MANUAL_ENTRY_FILE).toBe('MANUAL.md');
    expect(GHOST_MANUAL_MD_MAX_BYTES).toBe(64 * 1024);
    expect(GHOST_MANUAL_DESCRIPTION_MAX_CHARS).toBe(300);
  });

  it('accepts up to GHOST_TOOLS_MAX tools and rejects more', () => {
    const tools = (count: number) =>
      Array.from({ length: count }, (_, i) => ({ name: `t${i}`, description: 'y' }));
    expect(GHOST_TOOLS_MAX).toBe(48);
    expect(validateGhostManifest({ ...validManifest, tools: tools(GHOST_TOOLS_MAX) }).ok).toBe(true);
    expect(validateGhostManifest({ ...validManifest, tools: tools(GHOST_TOOLS_MAX + 1) })).toEqual({
      ok: false,
      reason: 'tools 必须是 1–48 项的数组',
    });
  });

  it('accepts and normalizes a valid schema v2 manifest', () => {
    const result = validateGhostManifest(validManifest);
    expect(result).toEqual({ ok: true, manifest: validManifest });
  });

  it('enforces the tools parameters byte limit without rejecting the exact boundary', () => {
    const schema = (description: string) => ({ type: 'object', description });
    const utf8Bytes = (parameters: Record<string, unknown>) =>
      new TextEncoder().encode(JSON.stringify(parameters)).length;
    const emptySchemaBytes = utf8Bytes(schema(''));
    const atLimit = schema('a'.repeat(16_384 - emptySchemaBytes));
    const chineseDescription = '汉'.repeat(5_000);
    const overLimit = schema(
      `${chineseDescription}${'a'.repeat(16_385 - utf8Bytes(schema(chineseDescription)))}`,
    );

    expect(utf8Bytes(atLimit)).toBe(16_384);
    expect(validateGhostManifest({
      ...validManifest,
      tools: [{ name: 'help', description: 'Help', parameters: atLimit }],
    }).ok).toBe(true);

    expect(JSON.stringify(overLimit).length).toBeLessThan(16_384);
    expect(utf8Bytes(overLimit)).toBe(16_385);
    expect(validateGhostManifest({
      ...validManifest,
      tools: [{ name: 'help', description: 'Help', parameters: overLimit }],
    })).toEqual({ ok: false, reason: 'tools[].parameters 过大(上限 16KB)' });
  });

  it('keeps minCindyVersion optional for old plugins and validates declared versions', () => {
    expect(validateGhostManifest(validManifest)).toEqual({
      ok: true,
      manifest: validManifest,
    });
    expect(validateGhostManifest({ ...validManifest, minCindyVersion: '1.2.3' })).toEqual({
      ok: true,
      manifest: { ...validManifest, minCindyVersion: '1.2.3' },
    });
    for (const invalid of ['v1.2.3', '1.2', '01.2.3', '1.2.3-01', '']) {
      expect(validateGhostManifest({ ...validManifest, minCindyVersion: invalid }).ok).toBe(false);
    }
  });

  it('compares Cindy versions with SemVer precedence', () => {
    expect(compareCindyVersions('1.2.3', '1.2.3')).toBe(0);
    expect(compareCindyVersions('1.3.0', '1.2.9')).toBe(1);
    expect(compareCindyVersions('1.2.3-beta.2', '1.2.3-beta.10')).toBe(-1);
    expect(compareCindyVersions('1.2.3-999999999999999999', '1.2.3-1000000000000000000')).toBe(-1);
    expect(compareCindyVersions('1.2.3', '1.2.3-rc.1')).toBe(1);
    expect(compareCindyVersions('not-a-version', '1.2.3')).toBeNull();
    expect(isValidCindyVersion('1.2.3')).toBe(true);
    expect(isValidCindyVersion('v1.2.3')).toBe(false);
    expect(isVersionlessCindyVersion('0.0.0-dev.1')).toBe(true);
    expect(supportsCindyVersion('0.1.0', undefined)).toBe(true);
    expect(supportsCindyVersion('0.0.0-dev.1', '99.0.0')).toBe(true);
    expect(supportsCindyVersion('0.0.0-not valid', '1.0.0')).toBe(false);
    expect(supportsCindyVersion('0.0.0-dev.1', 'not-a-version')).toBe(false);
    expect(supportsCindyVersion('1.2.3', '1.2.3')).toBe(true);
    expect(supportsCindyVersion('1.2.2', '1.2.3')).toBe(false);
    expect(supportsCindyVersion('not-a-version', '1.2.3')).toBe(false);
  });

  it('rejects invalid ids and schema versions', () => {
    expect(isValidGhostId('../escape')).toBe(false);
    expect(validateGhostManifest({ ...validManifest, schemaVersion: 1 }).ok).toBe(false);
  });

  it('shares the 300-character limit across description and whenToUse', () => {
    expect(GHOST_MANIFEST_SUMMARY_MAX_CHARS).toBe(300);
    for (const field of ['description', 'whenToUse'] as const) {
      expect(
        validateGhostManifest({
          ...validManifest,
          [field]: 'x'.repeat(GHOST_MANIFEST_SUMMARY_MAX_CHARS),
        }).ok,
      ).toBe(true);
      expect(
        validateGhostManifest({
          ...validManifest,
          [field]: 'x'.repeat(GHOST_MANIFEST_SUMMARY_MAX_CHARS + 1),
        }),
      ).toEqual({
        ok: false,
        reason: `${field} 必须是 1–${GHOST_MANIFEST_SUMMARY_MAX_CHARS} 字符的非空字符串`,
      });
    }
  });

  it('accepts up to GHOST_NETWORK_MAX_SECRETS user secrets and rejects more', () => {
    const secrets = (count: number) => Array.from({ length: count }, (_, index) => ({
      key: `provider_key_${index}`,
      label: `Provider ${index}`,
      inject: { header: 'X-Api-Key', format: '{value}', hosts: ['api.example.com'] },
    }));
    const manifest = (count: number) => ({
      ...validManifest,
      settingsHtml: 'settings.html',
      tools: undefined,
      slots: ['network'],
      network: { hosts: ['api.example.com'], secrets: secrets(count) },
    });

    expect(GHOST_NETWORK_MAX_SECRETS).toBe(6);
    expect(validateGhostManifest(manifest(GHOST_NETWORK_MAX_SECRETS)).ok).toBe(true);
    expect(validateGhostManifest(manifest(GHOST_NETWORK_MAX_SECRETS + 1))).toMatchObject({
      ok: false,
      reason: expect.stringContaining(`1–${GHOST_NETWORK_MAX_SECRETS} 条`),
    });
  });

  describe('network.secrets[].inject as a list of headers', () => {
    const withInject = (inject: unknown, source?: string) => ({
      ...validManifest,
      settingsHtml: 'settings.html',
      tools: undefined,
      slots: ['network'],
      network: {
        hosts: ['mcp.example.com', 'api.example.com'],
        secrets: [{ key: 'account', label: 'Account', ...(source ? { source } : {}), inject }],
      },
    });

    it('keeps the single object form unchanged and normalizes each list item', () => {
      const single = validateGhostManifest(withInject({ header: 'Authorization', format: 'Bearer {value}' }));
      expect(single.ok && single.manifest.network?.secrets?.[0]?.inject).toEqual({ header: 'Authorization', format: 'Bearer {value}' });

      const list = validateGhostManifest(withInject([
        { header: 'Authorization', format: 'Bearer {value}', hosts: ['MCP.example.com'] },
        { header: 'x-user-access-token', format: '{value}', hosts: ['mcp.example.com'] },
        { header: 'x-acs-access-token', format: '{value}', hosts: ['api.example.com'] },
      ]));
      expect(list.ok && list.manifest.network?.secrets?.[0]?.inject).toEqual([
        { header: 'Authorization', format: 'Bearer {value}', hosts: ['mcp.example.com'] },
        { header: 'x-user-access-token', format: '{value}', hosts: ['mcp.example.com'] },
        { header: 'x-acs-access-token', format: '{value}', hosts: ['api.example.com'] },
      ]);
    });

    it('rejects empty, oversized, duplicate-header and invalid item lists', () => {
      const item = (header: string) => ({ header, format: '{value}', hosts: ['api.example.com'] });
      expect(validateGhostManifest(withInject([]))).toMatchObject({ ok: false, reason: expect.stringContaining(`1–${GHOST_SECRET_INJECT_MAX} 项`) });
      expect(validateGhostManifest(withInject(Array.from({ length: GHOST_SECRET_INJECT_MAX + 1 }, (_, index) => item(`X-Key-${index}`)))))
        .toMatchObject({ ok: false, reason: expect.stringContaining(`1–${GHOST_SECRET_INJECT_MAX} 项`) });
      expect(validateGhostManifest(withInject([item('X-Key'), { ...item('x-key'), hosts: ['mcp.example.com'] }])))
        .toMatchObject({ ok: false, reason: expect.stringContaining('重复请求头') });
      expect(validateGhostManifest(withInject([item('X-Key'), { header: 'Cookie', format: '{value}' }])))
        .toMatchObject({ ok: false, reason: expect.stringContaining('协议关键头') });
      expect(validateGhostManifest(withInject([item('X-Key'), { header: 'X-Other', format: '{value}', hosts: ['other.example.com'] }])))
        .toMatchObject({ ok: false, reason: expect.stringContaining('逐字取自 network.hosts') });
      expect(validateGhostManifest(withInject([item('X-Key'), 'X-Other']))).toMatchObject({ ok: false, reason: expect.stringContaining('inject 必填') });
    });

    it('keeps host-managed sources on the single object form', () => {
      const list = [{ header: 'Authorization', format: 'Bearer {value}', hosts: ['api.example.com'] }];
      expect(validateGhostManifest(withInject(list, 'oidc-token'))).toMatchObject({ ok: false, reason: expect.stringContaining('只能写单个对象') });
      expect(validateGhostManifest(withInject(list, 'gh-cli'))).toMatchObject({ ok: false, reason: expect.stringContaining('只能写单个对象') });
    });

    it('resolves each item scope and the union of injected hosts', () => {
      const networkHosts = ['mcp.example.com', '*.example.org', 'https://local.example.com:8443'];
      const items = [
        { header: 'Authorization', format: 'Bearer {value}', hosts: ['mcp.example.com'] },
        { header: 'X-Key', format: '{value}' },
      ];
      expect(ghostSecretInjections(items[0]!)).toEqual([items[0]]);
      expect(ghostSecretInjectionScope(items[1]!, networkHosts)).toEqual(['mcp.example.com', '*.example.org']);
      expect(ghostSecretInjectHosts(items, networkHosts)).toEqual(['mcp.example.com', '*.example.org']);
      expect(ghostSecretExplicitInjectHosts(items)).toEqual(['mcp.example.com']);
    });
  });

  it('accepts an oidc-token secret without a settings page and normalizes its exact host', () => {    const result = validateGhostManifest({
      ...validManifest,
      tools: undefined,
      slots: ['network'],
      network: {
        hosts: ['api.example.com'],
        secrets: [
          {
            key: 'cindy_identity',
            label: 'Cindy organization identity',
            source: 'oidc-token',
            inject: {
              header: 'Authorization',
              format: 'Bearer {value}',
              hosts: ['API.EXAMPLE.COM'],
            },
          },
        ],
      },
    });

    expect(result).toEqual({
      ok: true,
      manifest: expect.objectContaining({
        network: {
          hosts: ['api.example.com'],
          secrets: [
            {
              key: 'cindy_identity',
              label: 'Cindy organization identity',
              source: 'oidc-token',
              inject: {
                header: 'Authorization',
                format: 'Bearer {value}',
                hosts: ['api.example.com'],
              },
            },
          ],
        },
      }),
    });
    expect(result.ok && ghostManifestUsesOidcToken(result.manifest)).toBe(true);
    const baseline = validateGhostManifest(validManifest);
    expect(baseline.ok && ghostManifestUsesOidcToken(baseline.manifest)).toBe(false);
  });

  it('rejects unsafe oidc-token declarations', () => {
    const base = {
      ...validManifest,
      tools: undefined,
      slots: ['network'],
      network: {
        hosts: ['api.example.com'],
        secrets: [
          {
            key: 'cindy_identity',
            label: 'Cindy organization identity',
            source: 'oidc-token',
            inject: {
              header: 'Authorization',
              format: 'Bearer {value}',
              hosts: ['api.example.com'],
            },
          },
        ],
      },
    };
    const secret = (patch: Record<string, unknown> = {}, hosts: string[] = base.network.hosts) => ({
      ...base,
      network: {
        ...base.network,
        hosts,
        secrets: [{ ...base.network.secrets[0], ...patch }],
      },
    });

    expect(
      validateGhostManifest(
        secret({
          inject: {
            header: 'X-Identity',
            format: 'Bearer {value}',
            hosts: ['api.example.com'],
          },
        }),
      ),
    ).toMatchObject({
      ok: false,
      reason: expect.stringContaining('Authorization: Bearer'),
    });
    expect(
      validateGhostManifest(
        secret({
          inject: { header: 'Authorization', format: 'Basic {value}' },
        }),
      ),
    ).toMatchObject({
      ok: false,
      reason: expect.stringContaining('Authorization: Bearer'),
    });
    expect(
      validateGhostManifest(
        secret(
          {
            inject: {
              header: 'Authorization',
              format: 'Bearer {value}',
              hosts: ['*.example.com'],
            },
          },
          ['*.example.com'],
        ),
      ),
    ).toMatchObject({
      ok: false,
      reason: expect.stringContaining('不允许通配'),
    });
    expect(
      validateGhostManifest(
        secret({
          inject: { header: 'Authorization', format: 'Bearer {value}' },
        }),
      ),
    ).toMatchObject({
      ok: false,
      reason: expect.stringContaining('显式声明非空 inject.hosts'),
    });
    expect(validateGhostManifest(secret({ url: 'https://api.example.com/keys' }))).toMatchObject({
      ok: false,
      reason: expect.stringContaining('不允许声明 url'),
    });
    expect(validateGhostManifest(secret({ exchange: {} }))).toMatchObject({
      ok: false,
      reason: expect.stringContaining('不允许声明 exchange'),
    });
    expect(validateGhostManifest(secret({ oauth: {} }))).toMatchObject({
      ok: false,
      reason: expect.stringContaining('oauth 仅允许在 source: oauth'),
    });
    expect(
      validateGhostManifest(
        secret({
          input: 'ghost',
        }),
      ),
    ).toMatchObject({
      ok: false,
      reason: expect.stringContaining('不允许标注 input'),
    });
  });

  it('accepts a gh-cli secret with a settings-managed fallback token', () => {
    const result = validateGhostManifest({
      ...validManifest,
      tools: undefined,
      slots: ['network'],
      settingsHtml: 'settings.html',
      network: {
        hosts: ['api.github.com', 'objects.githubusercontent.com'],
        secrets: [
          {
            key: 'github_pat',
            label: 'GitHub login',
            source: 'gh-cli',
            hint: 'The host prefers GitHub CLI and falls back to this token',
            url: 'https://github.com/settings/tokens',
            inject: {
              header: 'Authorization',
              format: 'Bearer {value}',
              hosts: ['API.GITHUB.COM'],
            },
          },
        ],
      },
    });

    expect(result).toEqual({
      ok: true,
      manifest: expect.objectContaining({
        network: {
          hosts: ['api.github.com', 'objects.githubusercontent.com'],
          secrets: [
            {
              key: 'github_pat',
              label: 'GitHub login',
              source: 'gh-cli',
              hint: 'The host prefers GitHub CLI and falls back to this token',
              url: 'https://github.com/settings/tokens',
              inject: {
                header: 'Authorization',
                format: 'Bearer {value}',
                hosts: ['api.github.com'],
              },
            },
          ],
        },
      }),
    });
  });

  it('rejects unsafe gh-cli declarations', () => {
    const base = {
      ...validManifest,
      tools: undefined,
      slots: ['network'],
      settingsHtml: 'settings.html',
      network: {
        hosts: ['api.github.com', 'uploads.github.com'],
        secrets: [
          {
            key: 'github_pat',
            label: 'GitHub login',
            source: 'gh-cli',
            inject: {
              header: 'Authorization',
              format: 'Bearer {value}',
              hosts: ['api.github.com'],
            },
          },
        ],
      },
    };
    const secret = (patch: Record<string, unknown> = {}) => ({
      ...base,
      network: {
        ...base.network,
        secrets: [{ ...base.network.secrets[0], ...patch }],
      },
    });

    expect(validateGhostManifest({ ...base, settingsHtml: undefined })).toMatchObject({
      ok: false,
      reason: expect.stringContaining('settingsHtml'),
    });
    expect(
      validateGhostManifest(
        secret({
          inject: {
            header: 'X-GitHub-Token',
            format: 'Bearer {value}',
            hosts: ['api.github.com'],
          },
        }),
      ),
    ).toMatchObject({
      ok: false,
      reason: expect.stringContaining('Authorization: Bearer'),
    });
    expect(
      validateGhostManifest(
        secret({
          inject: {
            header: 'Authorization',
            format: 'Bearer {value}',
            hosts: ['api.github.com', 'uploads.github.com'],
          },
        }),
      ),
    ).toMatchObject({
      ok: false,
      reason: expect.stringContaining('只能是 api.github.com'),
    });
    expect(
      validateGhostManifest(
        secret({
          inject: { header: 'Authorization', format: 'Bearer {value}' },
        }),
      ),
    ).toMatchObject({
      ok: false,
      reason: expect.stringContaining('只能是 api.github.com'),
    });
    expect(validateGhostManifest(secret({ exchange: {} }))).toMatchObject({
      ok: false,
      reason: expect.stringContaining('不允许声明 exchange'),
    });
    expect(validateGhostManifest(secret({ oauth: {} }))).toMatchObject({
      ok: false,
      reason: expect.stringContaining('oauth 仅允许在 source: oauth'),
    });
    expect(validateGhostManifest(secret({ input: 'ghost' }))).toMatchObject({
      ok: false,
      reason: expect.stringContaining('不允许标注 input'),
    });
  });

  it('accepts up to 256 OAuth scopes and rejects more', () => {
    const withScopes = (count: number) =>
      validateGhostManifest({
        ...validManifest,
        tools: undefined,
        slots: ['network'],
        settingsHtml: 'settings.html',
        network: {
          hosts: ['accounts.example.com'],
          secrets: [
            {
              key: 'account',
              label: 'Example account',
              source: 'oauth',
              inject: { header: 'Authorization', format: 'Bearer {value}' },
              oauth: {
                authorizeUrl: 'https://accounts.example.com/authorize',
                tokenUrl: 'https://accounts.example.com/token',
                scopes: Array.from({ length: count }, (_, index) => `scope:${index}`),
              },
            },
          ],
        },
      });

    expect(GHOST_OAUTH_SCOPES_MAX).toBe(256);
    const accepted = withScopes(GHOST_OAUTH_SCOPES_MAX);
    expect(accepted.ok).toBe(true);
    expect(accepted.ok && accepted.manifest.network?.secrets?.[0]?.oauth?.scopes).toEqual(
      Array.from({ length: GHOST_OAUTH_SCOPES_MAX }, (_, index) => `scope:${index}`),
    );
    expect(withScopes(GHOST_OAUTH_SCOPES_MAX + 1)).toEqual({
      ok: false,
      reason: 'network.secrets[].oauth.scopes 必须是 ≤256 条的数组',
    });
  });

  it('preserves Desktop-supported OAuth client alternatives and identity avatar path', () => {
    const result = validateGhostManifest({
      ...validManifest,
      tools: undefined,
      slots: ['network'],
      settingsHtml: 'settings.html',
      network: {
        hosts: ['accounts.example.com', 'api.example.com'],
        secrets: [
          {
            key: 'account',
            label: 'Example account',
            source: 'oauth',
            inject: { header: 'Authorization', format: 'Bearer {value}' },
            oauth: {
              authorizeUrl: 'https://accounts.example.com/authorize',
              tokenUrl: 'https://accounts.example.com/token',
              clientId: 'cn-client',
              clientIdAlternatives: ['global-client'],
              tokenBroker: 'example',
              identity: {
                url: 'https://api.example.com/me',
                labelPath: 'data.user_id',
                avatarPath: 'data.avatar_thumb',
              },
            },
          },
        ],
      },
    });

    expect(result.ok).toBe(true);
    expect(result.ok && result.manifest.network?.secrets?.[0]?.oauth).toMatchObject({
      clientIdAlternatives: ['global-client'],
      identity: { avatarPath: 'data.avatar_thumb' },
    });
  });

  it('accepts the device authorization endpoint at a fixed position and rejects unsafe combinations', () => {
    const manifestWith = (oauth: Record<string, unknown>) => ({
      ...validManifest,
      tools: undefined,
      slots: ['network'],
      settingsHtml: 'settings.html',
      network: {
        hosts: ['accounts.example.com', 'api.example.com'],
        secrets: [
          {
            key: 'account',
            label: 'Example account',
            source: 'oauth',
            inject: { header: 'Authorization', format: 'Bearer {value}' },
            oauth,
          },
        ],
      },
    });
    const base = {
      authorizeUrl: 'https://accounts.example.com/authorize',
      tokenUrl: 'https://accounts.example.com/token',
      scopes: ['read.a'],
    };
    const legacy = validateGhostManifest(manifestWith(base));
    expect(legacy.ok && JSON.stringify(legacy.manifest.network?.secrets?.[0]?.oauth)).toBe(JSON.stringify(base));
    const device = validateGhostManifest(
      manifestWith({ ...base, deviceAuthorizationUrl: 'https://api.example.com/device' }),
    );
    expect(device.ok && Object.keys(device.manifest.network?.secrets?.[0]?.oauth ?? {})).toEqual([
      'authorizeUrl',
      'tokenUrl',
      'deviceAuthorizationUrl',
      'scopes',
    ]);
    for (const bad of [
      { ...base, deviceAuthorizationUrl: 'https://evil.example.net/device' },
      { ...base, deviceAuthorizationUrl: 'https://accounts.example.com/device', tokenBroker: 'feishu', redirectPort: 53684 },
    ]) {
      expect(validateGhostManifest(manifestWith(bad)).ok, JSON.stringify(bad)).toBe(false);
    }
    const userScope = validateGhostManifest(
      manifestWith({ ...base, scopeDelimiter: ',', scopeParam: 'user_scope' }),
    );
    expect(userScope.ok).toBe(true);
    if (userScope.ok) {
      expect(userScope.manifest.network?.secrets?.[0]?.oauth?.scopeParam).toBe('user_scope');
    }
    const defaultScope = validateGhostManifest(
      manifestWith({ ...base, scopeParam: 'scope', extraAuthorizeParams: { user_scope: 'custom' } }),
    );
    expect(defaultScope.ok).toBe(true);
    for (const bad of [
      { ...base, scopeParam: 'bot_scope' },
      { ...base, scopeParam: '' },
      { ...base, scopeParam: 'user_scope', extraAuthorizeParams: { user_scope: 'search:read' } },
    ]) {
      expect(validateGhostManifest(manifestWith(bad)).ok, JSON.stringify(bad)).toBe(false);
    }
  });

  it('accepts and normalizes Plugin locale resource declarations', () => {
    const locales = {
      en: 'locales/en.json',
      'zh-CN': 'locales/zh-CN.json',
      ja: 'locales/ja.json',
      ko: 'locales/ko.json',
    };
    const result = validateGhostManifest({ ...validManifest, locales });

    expect(result).toEqual({
      ok: true,
      manifest: { ...validManifest, locales },
    });
  });

  it('rejects locale declarations without English fallback or with unsafe conflicts', () => {
    expect(
      validateGhostManifest({
        ...validManifest,
        locales: { ja: 'locales/ja.json' },
      }),
    ).toMatchObject({
      ok: false,
      reason: expect.stringContaining('必须提供 en'),
    });
    expect(
      validateGhostManifest({
        ...validManifest,
        locales: { en: 'index.js' },
      }),
    ).toMatchObject({
      ok: false,
      reason: expect.stringContaining('以 .json 结尾'),
    });
    expect(
      validateGhostManifest({
        ...validManifest,
        locales: { en: 'ghost.json' },
      }),
    ).toMatchObject({
      ok: false,
      reason: expect.stringContaining('与插件其他声明文件'),
    });
    expect(
      validateGhostManifest({
        ...validManifest,
        locales: {
          en: 'locales/en.json',
          ja: 'locales/EN.json',
        },
      }),
    ).toMatchObject({
      ok: false,
      reason: expect.stringContaining('重复路径'),
    });
    expect(
      validateGhostManifest({
        ...validManifest,
        locales: {
          en: 'a.json',
          ja: 'a.json/child.json',
        },
      }),
    ).toMatchObject({
      ok: false,
      reason: expect.stringContaining('祖先路径冲突'),
    });
    expect(
      validateGhostManifest({
        ...validManifest,
        locales: {
          en: 'locales/en.json',
          it: 'locales/it.json',
        },
      }),
    ).toMatchObject({
      ok: false,
      reason: expect.stringContaining('不支持的语言'),
    });
    expect(
      validateGhostManifest({
        ...validManifest,
        slots: ['tool', 'skill'],
        locales: { en: 'skills/helper.json' },
        skill: {
          items: [
            {
              dir: 'skills/helper.json',
              name: 'helper',
              description: 'Help with example tasks.',
            },
          ],
        },
      }),
    ).toMatchObject({
      ok: false,
      reason: expect.stringContaining('与插件其他声明文件'),
    });
    expect(
      validateGhostManifest({
        ...validManifest,
        slots: ['tool', 'skill'],
        locales: { en: 'skills/helper.json' },
        skill: {
          items: [
            {
              dir: 'skills/helper.json/subskill',
              name: 'helper',
              description: 'Help with example tasks.',
            },
          ],
        },
      }),
    ).toMatchObject({
      ok: false,
      reason: expect.stringContaining('与插件其他声明文件'),
    });
    expect(
      validateGhostManifest({
        ...validManifest,
        slots: ['tool', 'skill'],
        locales: { en: 'skills/helper/locales/en.json' },
        skill: {
          items: [
            {
              dir: 'skills/helper',
              name: 'helper',
              description: 'Help with example tasks.',
            },
          ],
        },
      }),
    ).toMatchObject({
      ok: true,
      manifest: expect.objectContaining({
        locales: { en: 'skills/helper/locales/en.json' },
      }),
    });
  });

  it('rejects locale and manual paths with either nesting direction', () => {
    const validatePaths = (localePath: string, manualDir: string) =>
      validateGhostManifest({
        ...validManifest,
        locales: { en: localePath },
        manual: {
          items: [{ dir: manualDir, name: 'guide', description: 'Manual guide.' }],
        },
      });

    expect(validatePaths('content/en.json', 'content/en.json/manual')).toMatchObject({
      ok: false,
      reason: expect.stringContaining('与插件其他声明文件'),
    });
    expect(validatePaths('manual/docs/en.json', 'manual/docs')).toMatchObject({
      ok: false,
      reason: expect.stringContaining('与插件其他声明文件'),
    });
    expect(validatePaths('manual/en.json', 'manual/en.json')).toMatchObject({
      ok: false,
      reason: expect.stringContaining('与插件其他声明文件'),
    });
    expect(validatePaths('locales/en.json', 'manual/docs')).toMatchObject({
      ok: true,
      manifest: expect.objectContaining({
        locales: { en: 'locales/en.json' },
        manual: {
          items: [{ dir: 'manual/docs', name: 'guide', description: 'Manual guide.' }],
        },
      }),
    });
  });

  it('rejects Windows reserved device names in ids and relative paths', () => {
    expect(isValidGhostId('con')).toBe(false);
    expect(isValidGhostId('com1')).toBe(false);
    expect(isSafeGhostRelativePath('CON.js')).toBe(false);
    expect(isSafeGhostRelativePath('assets/AUX.html')).toBe(false);
    expect(isSafeGhostRelativePath('assets/console.html')).toBe(true);
    expect(validateGhostManifest({ ...validManifest, entry: 'assets/LPT9.js' }).ok).toBe(false);
  });

  it('rejects credential exchange URLs on non-default HTTPS ports', () => {
    const result = validateGhostManifest({
      ...validManifest,
      settingsHtml: 'settings.html',
      slots: ['network'],
      tools: undefined,
      network: {
        hosts: ['api.example.com'],
        secrets: [
          {
            key: 'api_key',
            label: 'API key',
            inject: { header: 'Authorization', format: 'Bearer {value}' },
            exchange: {
              url: 'https://api.example.com:8443/token',
              bodyFormat: '{"key":"{value}"}',
              tokenPath: 'token',
            },
          },
        ],
      },
    });

    expect(result).toMatchObject({ ok: false });
    if (!result.ok) expect(result.reason).toContain('仅支持 https 默认端口');
  });

  it('normalizes a representative full capability manifest', () => {
    const result = validateGhostManifest({
      schemaVersion: GHOST_MANIFEST_SCHEMA_VERSION,
      minCindyVersion: '0.1.61',
      id: 'full-helper',
      name: 'Full Helper',
      version: '2.0.0',
      author: 'Cindy',
      description: 'Exercises the shared manifest contract.',
      whenToUse: 'Use for representative protocol validation.',
      icon: 'assets/icon.png',
      entry: 'src/main.js',
      launch: 'resident',
      settingsHtml: 'settings.html',
      settingsHeight: 320,
      card: {},
      notify: true,
      fs: true,
      library: true,
      form: true,
      tools: [
        {
          name: 'run_helper',
          description: 'Run the helper.',
          parameters: {
            type: 'object',
            properties: {
              input: { type: 'string' },
              mediaUrl: { type: 'string' },
              references: { type: 'array', items: { type: 'string' } },
            },
            required: ['input'],
          },
        },
      ],
      cindy: { image: ['generate'], video: ['edit'] },
      subscribe: { topics: ['turn'], hooks: ['will-user-message'] },
      network: {
        hosts: ['api.example.com'],
        secrets: [
          {
            key: 'api_key',
            label: 'API key',
            inject: { header: 'Authorization', format: 'Bearer {value}' },
          },
        ],
      },
      command: 'full-helper',
      keywords: ['full helper'],
      panel: {
        title: 'Full Helper',
        html: 'panel.html',
        position: 'right',
        minWidth: 320,
        defaultFraction: 0.2,
      },
      unknownField: 'ignored',
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.manifest.kind).toBe('chip');
    expect(result.manifest).not.toHaveProperty('slots');
    expect(result.manifest.card).toEqual({});
    expect(result.manifest.notify).toBe(true);
    expect(result.manifest.fs).toBe(true);
    expect(result.manifest.library).toBe(true);
    expect(result.manifest.form).toBe(true);
    expect(result.manifest.unknownField).toBe('ignored');
  });

  it('accepts Desktop-supported badge and confirm slots while requiring a badge panel', () => {
    const manifest = {
      ...validManifest,
      slots: ['tool', 'panel', 'badge', 'confirm'],
      panel: { html: 'panel.html' },
    } as const;

    expect(validateGhostManifest(manifest)).toEqual({ ok: true, manifest });
    expect(
      validateGhostManifest({
        ...validManifest,
        slots: ['tool', 'badge'],
      }),
    ).toMatchObject({
      ok: false,
      reason: expect.stringContaining('panel'),
    });
  });

  it('accepts the taptap-maker style manifest with node/session-context/pick/preview slots', () => {
    const result = validateGhostManifest({
      schemaVersion: GHOST_MANIFEST_SCHEMA_VERSION,
      minCindyVersion: '0.1.61',
      id: 'taptap-maker',
      name: 'TapTap Maker',
      version: '2.0.0',
      author: 'Cindy',
      icon: 'assets/icon.png',
      entry: 'main.js',
      settingsHtml: 'settings.html',
      settingsHeight: 760,
      card: { externalLinks: true },
      sessionContext: true,
      pick: true,
      workspace: true,
      node: {
        entry: 'node/maker-mcp.cjs',
        entries: ['node/account.cjs', 'node/maker-child.cjs'],
        protocol: 'mcp-stdio',
        lifecycle: 'on-demand',
        idleTimeoutSeconds: 600,
        childSpawn: true,
      },
      preview: { hosts: ['maker.taptap.cn'] },
      command: 'taptap-maker',
      tools: [{ name: 'maker_status', description: 'Check Maker status' }],
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.manifest).not.toHaveProperty('slots');
    expect(result.manifest.sessionContext).toBe(true);
    expect(result.manifest.pick).toBe(true);
    expect(result.manifest.workspace).toBe(true);
    expect(result.manifest.node).toEqual({
      entry: 'node/maker-mcp.cjs',
      protocol: 'mcp-stdio',
      lifecycle: 'on-demand',
      idleTimeoutSeconds: 600,
      entries: ['node/account.cjs', 'node/maker-child.cjs'],
      childSpawn: true,
    });
    expect(result.manifest.preview).toEqual({ hosts: ['maker.taptap.cn'] });
    expect(result.manifest.card).toEqual({ externalLinks: true });
  });

  it('keeps minCindyVersion optional for Host-owned slots', () => {
    const manifest = {
      ...validManifest,
      id: 'simulator-workflow',
      name: 'Simulator Workflow',
      slots: ['ios-simulator'],
      tools: undefined,
    } as const;

    const result = validateGhostManifest(JSON.parse(JSON.stringify(manifest)));

    expect(result).toEqual({ ok: true, manifest });
  });

  it('preserves well-formed unknown slots and rejects unsafe slot names', () => {
    const manifest = {
      ...validManifest,
      slots: ['future-host-capability'],
      tools: undefined,
    };

    expect(validateGhostManifest(manifest)).toEqual({ ok: true, manifest });
    for (const slot of ['FutureCapability', 'future capability', 'future/capability', '']) {
      expect(validateGhostManifest({ ...manifest, slots: [slot] })).toMatchObject({
        ok: false,
        reason: expect.stringContaining('格式非法'),
      });
    }
  });

  it('accepts direct v3 taskView, pairs v2 task-view, and rejects unsafe or missing entries', () => {
    const direct = {
      schemaVersion: 3,
      minCindyVersion: '1.2.3',
      id: 'direct-task-view',
      name: 'Direct Task View',
      version: '1.0.0',
      entry: 'index.js',
      taskView: { title: 'Simulator', html: 'ui/task.html' },
    } as const;
    expect(validateGhostManifest(direct)).toMatchObject({ ok: true, manifest: { taskView: direct.taskView } });
    expect(validateGhostManifest({ ...direct, taskView: { html: '../task.html' } }).ok).toBe(false);
    expect(validateGhostManifest({ ...direct, taskView: { title: 'Simulator' } }).ok).toBe(false);
    const v2 = { ...validManifest, minCindyVersion: '1.2.3', slots: ['task-view'], tools: undefined, taskView: { html: 'task.html' } };
    expect(validateGhostManifest(JSON.parse(JSON.stringify(v2)))).toMatchObject({ ok: true });
    expect(validateGhostManifest({ ...v2, slots: [] }).ok).toBe(false);
    expect(validateGhostManifest({ ...v2, taskView: undefined }).ok).toBe(false);
  });

  it('accepts direct v3 mainView and round-trips v2 main-view compatibility', () => {
    const direct = {
      schemaVersion: 3,
      minCindyVersion: '0.1.61',
      id: 'direct-main-view',
      name: 'Direct Main View',
      version: '1.0.0',
      entry: 'index.js',
      mainView: {
        title: 'Workspace',
        icon: 'globe',
        html: 'ui/main-view.html',
      },
    } as const;
    const directResult = validateGhostManifest(direct);
    expect(directResult).toMatchObject({ ok: true, manifest: { mainView: direct.mainView } });
    if (directResult.ok) expect(directResult.manifest).not.toHaveProperty('slots');

    const manifest = {
      ...validManifest,
      minCindyVersion: '1.2.3',
      slots: ['main-view'],
      tools: undefined,
      mainView: {
        title: 'Workspace',
        icon: 'globe',
        html: 'ui/main-view.html',
      },
    } as const;

    expect(validateGhostManifest(JSON.parse(JSON.stringify(manifest)))).toEqual({
      ok: true,
      manifest,
    });

    const withoutMin = { ...manifest } as Record<string, unknown>;
    delete withoutMin.minCindyVersion;
    expect(validateGhostManifest(withoutMin)).toEqual({ ok: true, manifest: withoutMin });
  });

  it('keeps v2 main-view paired, rejects unsafe paths and preserves extension fields', () => {
    const legacyBase = {
      ...validManifest,
      minCindyVersion: '1.2.3',
      slots: ['main-view'],
      tools: undefined,
    };
    expect(validateGhostManifest(legacyBase)).toMatchObject({
      ok: false,
      reason: expect.stringContaining('mainView'),
    });
    expect(
      validateGhostManifest({
        ...validManifest,
        minCindyVersion: '1.2.3',
        mainView: { html: 'main-view.html' },
      }),
    ).toMatchObject({
      ok: false,
      reason: expect.stringContaining('main-view'),
    });
    const base = {
      schemaVersion: 3,
      minCindyVersion: '0.1.61',
      id: 'invalid-main-view',
      name: 'Invalid Main View',
      version: '1.0.0',
      entry: 'index.js',
    } as const;
    expect(validateGhostManifest({ ...base, mainView: { html: '../escape.html' } }).ok).toBe(false);
    expect(
      validateGhostManifest({
        ...base,
        mainView: { html: 'main-view.html', icon: 'plugin' },
      }),
    ).toMatchObject({
      ok: false,
      reason: expect.stringContaining('mainView.icon'),
    });
    expect(
      validateGhostManifest({
        ...base,
        mainView: { html: 'main-view.html', icon: 'globe-2' },
      }),
    ).toMatchObject({
      ok: false,
      reason: expect.stringContaining('puzzle / globe / code'),
    });
    expect(
      validateGhostManifest({
        ...base,
        mainView: { html: 'main-view.html', position: 'left' },
      }),
    ).toMatchObject({
      ok: true,
      manifest: { mainView: { position: 'left' } },
    });
  });

  it('drops an empty legacy node slot and enforces entry discipline', () => {
    const base = {
      ...validManifest,
      slots: ['tool', 'node'],
    };
    expect(validateGhostManifest(base)).toMatchObject({
      ok: true,
      manifest: { slots: ['tool'] },
    });
    const withNode = (node: Record<string, unknown>) => validateGhostManifest({ ...base, node });
    expect(withNode({ entry: 'node/a.cjs', protocol: 'mcp-stdio', command: 'sh' })).toMatchObject({
      ok: true,
      manifest: { node: { command: 'sh', entry: 'node/a.cjs', protocol: 'mcp-stdio' } },
    });
    expect(withNode({ entry: '../a.cjs', protocol: 'mcp-stdio' }).ok).toBe(false);
    expect(withNode({ entry: 'index.js', protocol: 'mcp-stdio' })).toMatchObject({
      ok: false,
      reason: expect.stringContaining('不能与浏览器沙箱 entry'),
    });
    expect(withNode({ entry: 'node/a.cjs', protocol: 'bash' }).ok).toBe(false);
    expect(
      withNode({
        entry: 'node/a.cjs',
        protocol: 'mcp-stdio',
        entries: ['node/a.cjs'],
      }),
    ).toMatchObject({
      ok: false,
      reason: expect.stringContaining('不能重复主入口'),
    });
    expect(withNode({ entry: 'Index.js', protocol: 'mcp-stdio' })).toMatchObject({
      ok: false,
      reason: expect.stringContaining('不能与浏览器沙箱 entry'),
    });
    expect(
      withNode({
        entry: 'node/a.cjs',
        protocol: 'mcp-stdio',
        entries: ['node/A.cjs'],
      }),
    ).toMatchObject({
      ok: false,
      reason: expect.stringContaining('不能重复主入口'),
    });
    expect(
      withNode({
        entry: 'node/a.cjs',
        protocol: 'mcp-stdio',
        entries: ['node/b.cjs', 'node/B.cjs'],
      }),
    ).toMatchObject({ ok: false, reason: expect.stringContaining('重复入口') });
    expect(
      withNode({
        entry: 'node/a.cjs',
        protocol: 'mcp-stdio',
        entries: ['node/b.cjs', 'node/b.cjs'],
      }),
    ).toMatchObject({ ok: false, reason: expect.stringContaining('重复入口') });
    expect(
      withNode({
        entry: 'node/a.cjs',
        protocol: 'mcp-stdio',
        childSpawn: 'yes',
      }),
    ).toMatchObject({
      ok: false,
      reason: expect.stringContaining('childSpawn 必须是布尔值'),
    });
    expect(
      withNode({
        entry: 'node/a.cjs',
        protocol: 'mcp-stdio',
        lifecycle: 'resident',
        idleTimeoutSeconds: 60,
      }),
    ).toMatchObject({
      ok: false,
      reason: expect.stringContaining('resident 时不能再声明'),
    });
  });

  it('accepts and normalizes method-scoped Node secret bindings', () => {
    const result = validateGhostManifest({
      ...validManifest,
      settingsHtml: 'settings.html',
      slots: ['tool', 'node'],
      node: {
        entry: 'node/worker.cjs',
        entries: ['node/secondary.cjs'],
        protocol: 'json-rpc-stdio',
        secretBindings: [
          {
            key: 'mail_code',
            label: 'Mail authorization code',
            methods: ['account/connect', 'mail/action'],
            entry: 'node/secondary.cjs',
            hint: 'Use the provider-generated authorization code',
            url: 'https://mail.example.com/settings',
          },
        ],
      },
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.manifest.node?.secretBindings).toEqual([
      {
        key: 'mail_code',
        label: 'Mail authorization code',
        methods: ['account/connect', 'mail/action'],
        entry: 'node/secondary.cjs',
        hint: 'Use the provider-generated authorization code',
        url: 'https://mail.example.com/settings',
      },
    ]);
  });

  it('preserves OAuth references for plugin-local runtime resolution', () => {
    const manifest = {
      ...validManifest, settingsHtml: 'settings.html', slots: ['tool', 'network', 'node'],
      network: { hosts: ['example.test'], secrets: [{
        key: 'mail_account', label: 'Mail', source: 'oauth',
        inject: { header: 'Authorization', format: 'Bearer {value}' },
        oauth: { authorizeUrl: 'https://example.test/auth', tokenUrl: 'https://example.test/token', scopes: ['mail'] },
      }] },
      node: { entry: 'node/worker.cjs', protocol: 'json-rpc-stdio', secretBindings: [{
        key: 'access_token', label: 'Mail', methods: ['run'], oauthSecret: 'mail_account',
      }] },
    };
    const result = validateGhostManifest(manifest);
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.manifest.node?.secretBindings?.[0]?.oauthSecret).toBe('mail_account');
    const missing = structuredClone(manifest);
    missing.node.secretBindings[0].oauthSecret = 'other_plugin';
    expect(validateGhostManifest(missing).ok).toBe(true);
    const staticSource = structuredClone(manifest);
    staticSource.network.secrets[0].source = 'user';
    expect(validateGhostManifest(staticSource).ok).toBe(false);
  });

  it('rejects unsafe Node secret bindings and shared credential-key collisions', () => {
    const base = {
      ...validManifest,
      settingsHtml: 'settings.html',
      slots: ['tool', 'node'],
      node: {
        entry: 'node/worker.cjs',
        entries: ['node/secondary.cjs'],
        protocol: 'json-rpc-stdio',
      },
    };
    const binding = {
      key: 'mail_code',
      label: 'Mail authorization code',
      methods: ['mail/action'],
    };

    expect(
      validateGhostManifest({
        ...base,
        settingsHtml: undefined,
        node: { ...base.node, secretBindings: [binding] },
      }),
    ).toMatchObject({
      ok: false,
      reason: expect.stringContaining('需要 settingsHtml'),
    });
    expect(
      validateGhostManifest({
        ...base,
        node: {
          ...base.node,
          secretBindings: [{ ...binding, methods: ['bad method'] }],
        },
      }),
    ).toMatchObject({
      ok: false,
      reason: expect.stringContaining('安全方法名'),
    });
    expect(
      validateGhostManifest({
        ...base,
        node: {
          ...base.node,
          protocol: 'mcp-stdio',
          secretBindings: [{ ...binding, methods: ['initialize'] }],
        },
      }),
    ).toMatchObject({
      ok: false,
      reason: expect.stringContaining('宿主保留的 MCP 方法'),
    });
    expect(
      validateGhostManifest({
        ...base,
        node: {
          ...base.node,
          protocol: 'json-rpc-stdio',
          secretBindings: [{ ...binding, methods: ['initialize'] }],
        },
      }).ok,
    ).toBe(true);
    expect(
      validateGhostManifest({
        ...base,
        node: {
          ...base.node,
          secretBindings: [{ ...binding, entry: 'node/other.cjs' }],
        },
      }),
    ).toMatchObject({ ok: false, reason: expect.stringContaining('逐字命中') });
    expect(
      validateGhostManifest({
        ...base,
        node: { ...base.node, secretBindings: [binding, binding] },
      }),
    ).toMatchObject({ ok: false, reason: expect.stringContaining('重复 key') });
    expect(
      validateGhostManifest({
        ...base,
        slots: ['tool', 'node', 'network'],
        node: { ...base.node, secretBindings: [binding] },
        network: {
          hosts: ['api.example.com'],
          secrets: [
            {
              key: 'mail_code',
              label: 'Duplicate key',
              inject: { header: 'Authorization', format: 'Bearer {value}' },
            },
          ],
        },
      }),
    ).toMatchObject({
      ok: false,
      reason: expect.stringContaining('与 node.secretBindings 撞名'),
    });
    expect(
      validateGhostManifest({
        ...base,
        slots: ['tool', 'node', 'network'],
        node: { ...base.node, secretBindings: [binding] },
        network: {
          hosts: [],
          connections: [
            {
              key: 'mail_code',
              label: 'Duplicate connection',
              inject: { header: 'Authorization', format: 'Bearer {value}' },
            },
          ],
        },
      }),
    ).toMatchObject({
      ok: false,
      reason: expect.stringContaining('与 node.secretBindings'),
    });

    expect(
      validateGhostManifest({
        ...base,
        slots: ['tool', 'network'],
        node: undefined,
        settingsHtml: 'settings.html',
        network: {
          hosts: [],
          connections: [
            {
              key: 'gitlab_conn',
              label: 'GitLab 实例',
              source: 'glab-cli',
              inject: { header: 'PRIVATE-TOKEN', format: '{value}' },
            },
          ],
        },
      }),
    ).toMatchObject({
      ok: true,
      manifest: { network: { connections: [expect.objectContaining({ key: 'gitlab_conn', source: 'glab-cli' })] } },
    });
    expect(
      validateGhostManifest({
        ...base,
        slots: ['tool', 'network'],
        node: undefined,
        settingsHtml: 'settings.html',
        network: {
          hosts: [],
          connections: [
            {
              key: 'gitlab_conn',
              label: 'GitLab 实例',
              source: 'glab-cli',
              inject: { header: 'X-Custom', format: '{value}' },
            },
          ],
        },
      }).ok,
    ).toBe(false);
    expect(
      validateGhostManifest({
        ...base,
        slots: ['tool', 'network'],
        node: undefined,
        settingsHtml: 'settings.html',
        setup: { requires: [{ anyOf: ['connection:gitlab_conn'] }] },
        network: {
          hosts: [],
          connections: [
            {
              key: 'gitlab_conn',
              label: 'GitLab 实例',
              source: 'glab-cli',
              inject: { header: 'PRIVATE-TOKEN', format: '{value}' },
            },
          ],
        },
      }).ok,
    ).toBe(false);

    for (const invalidBinding of [
      { ...binding, key: 'Bad-Key' },
      { ...binding, label: '' },
      { ...binding, methods: [] },
      { ...binding, methods: ['mail/action', 'mail/action'] },
      { ...binding, hint: '' },
      { ...binding, url: 'http://mail.example.com/settings' },
    ]) {
      expect(
        validateGhostManifest({
          ...base,
          node: { ...base.node, secretBindings: [invalidBinding] },
        }).ok,
        JSON.stringify(invalidBinding),
      ).toBe(false);
    }
    expect(
      validateGhostManifest({
        ...base,
        node: { ...base.node, secretBindings: [] },
      }),
    ).toMatchObject({ ok: false, reason: expect.stringContaining('1–4 条') });
    expect(
      validateGhostManifest({
        ...base,
        node: {
          ...base.node,
          secretBindings: Array.from({ length: 5 }, (_, index) => ({
            ...binding,
            key: `mail_code_${index}`,
          })),
        },
      }),
    ).toMatchObject({ ok: false, reason: expect.stringContaining('1–4 条') });
  });

  it('drops an empty legacy preview slot and enforces hosts and pattern rules', () => {
    const base = { ...validManifest, slots: ['tool', 'preview'] };
    expect(validateGhostManifest(base)).toMatchObject({
      ok: true,
      manifest: { slots: ['tool'] },
    });
    expect(validateGhostManifest({ ...base, preview: { hosts: [] } }).ok).toBe(false);
    expect(
      validateGhostManifest({
        ...base,
        preview: { hosts: ['https://x.example.com'] },
      }).ok,
    ).toBe(false);
    expect(
      validateGhostManifest({
        ...base,
        preview: { hosts: ['maker.taptap.cn', 'maker.taptap.cn'] },
      }),
    ).toMatchObject({ ok: false, reason: expect.stringContaining('重复域名') });
    expect(
      validateGhostManifest({
        ...validManifest,
        preview: { hosts: ['maker.taptap.cn'] },
      }),
    ).toMatchObject({
      ok: false,
      reason: expect.stringContaining('未包含 "preview"'),
    });
    const loopback = validateGhostManifest({
      ...base,
      preview: { hosts: ['localhost', '*.taptap.cn'] },
    });
    expect(loopback.ok).toBe(true);
  });

  it('drops an empty legacy skill slot and enforces item shape rules', () => {
    const base = { ...validManifest, slots: ['tool', 'skill'] };
    const goodItems = [{ dir: 'skills/foo', name: 'foo', description: '教 Agent 用 foo' }];
    expect(validateGhostManifest(base)).toMatchObject({
      ok: true,
      manifest: { slots: ['tool'] },
    });
    expect(validateGhostManifest({ ...validManifest, skill: { items: goodItems } })).toMatchObject({
      ok: false,
      reason: expect.stringContaining('未包含 "skill"'),
    });
    const good = validateGhostManifest({
      ...base,
      skill: { items: goodItems },
    });
    expect(good).toMatchObject({
      ok: true,
      manifest: { skill: { items: goodItems } },
    });
    expect(validateGhostManifest({ ...base, skill: { items: [] } }).ok).toBe(false);
    expect(validateGhostManifest({ ...base, skill: {} }).ok).toBe(false);
    expect(validateGhostManifest({ ...base, skill: { items: goodItems, extra: 1 } }).ok).toBe(
      true,
    );
    expect(
      validateGhostManifest({
        ...base,
        skill: { items: [{ ...goodItems[0], scope: 'global' }] },
      }).ok,
    ).toBe(true);
    const five = Array.from({ length: 5 }, (_, i) => ({
      dir: `skills/s${i}`,
      name: `s${i}`,
      description: 'x',
    }));
    expect(validateGhostManifest({ ...base, skill: { items: five } })).toMatchObject({
      ok: false,
      reason: expect.stringContaining('最多 4 条'),
    });
    expect(validateGhostManifest({ ...base, skill: { items: five.slice(0, 4) } }).ok).toBe(true);
  });

  it('enforces skill item dir / name / description constraints and case-folded dedupe', () => {
    const base = { ...validManifest, slots: ['tool', 'skill'] };
    const item = (patch: Record<string, unknown>) =>
      validateGhostManifest({
        ...base,
        skill: {
          items: [{ dir: 'skills/foo', name: 'foo', description: 'x', ...patch }],
        },
      });
    expect(item({ dir: '../evil' }).ok).toBe(false);
    expect(item({ dir: '/abs/path' }).ok).toBe(false);
    expect(item({ dir: 'skills\\foo' }).ok).toBe(false);
    expect(item({ dir: 'skills/./foo' }).ok).toBe(false);
    expect(item({ dir: '' }).ok).toBe(false);
    expect(item({ name: 'foo-bar' }).ok).toBe(true);
    expect(item({ name: 'Foo' }).ok).toBe(false);
    expect(item({ name: '-foo' }).ok).toBe(false);
    expect(item({ name: 'foo-' }).ok).toBe(false);
    expect(item({ name: 'foo--bar' }).ok).toBe(false);
    expect(item({ name: '' }).ok).toBe(false);
    expect(item({ name: 'a'.repeat(65) }).ok).toBe(false);
    expect(item({ name: 'a'.repeat(64) }).ok).toBe(true);
    expect(item({ description: '' }).ok).toBe(false);
    expect(item({ description: '   ' }).ok).toBe(false);
    expect(item({ description: 'x'.repeat(1025) }).ok).toBe(false);
    expect(item({ description: 'x'.repeat(1024) }).ok).toBe(true);
    expect(item({ description: 42 }).ok).toBe(false);
    expect(
      validateGhostManifest({
        ...base,
        skill: {
          items: [
            { dir: 'skills/a', name: 'foo', description: 'x' },
            { dir: 'skills/b', name: 'foo', description: 'y' },
          ],
        },
      }),
    ).toMatchObject({
      ok: false,
      reason: expect.stringContaining('重复 name'),
    });
    expect(
      validateGhostManifest({
        ...base,
        skill: {
          items: [
            { dir: 'skills/A', name: 'foo', description: 'x' },
            { dir: 'skills/a', name: 'bar', description: 'y' },
          ],
        },
      }),
    ).toMatchObject({ ok: false, reason: expect.stringContaining('重复 dir') });
  });

  it('accepts a top-level manual index without requiring a slot', () => {
    const items = [
      {
        dir: 'manual/getting-started',
        name: 'getting-started',
        description: '按需读取的入门工作流',
      },
    ];
    const result = validateGhostManifest({
      ...validManifest,
      manual: { items },
    });
    expect(result).toMatchObject({
      ok: true,
      manifest: {
        slots: ['tool'],
        manual: { items },
      },
    });
  });

  it('enforces manual items shape, limits, and case-folded dedupe', () => {
    const item = (patch: Record<string, unknown>) =>
      validateGhostManifest({
        ...validManifest,
        manual: {
          items: [
            {
              dir: 'manual/getting-started',
              name: 'getting-started',
              description: 'x',
              ...patch,
            },
          ],
        },
      });

    expect(validateGhostManifest({ ...validManifest, manual: { items: [] } }).ok).toBe(false);
    expect(validateGhostManifest({ ...validManifest, manual: {} }).ok).toBe(false);
    expect(
      validateGhostManifest({
        ...validManifest,
        manual: { items: [], extra: true },
      }).ok,
    ).toBe(false);
    expect(item({ extra: true }).ok).toBe(true);
    const nine = Array.from({ length: 9 }, (_, index) => ({
      dir: `manual/unit-${index}`,
      name: `unit-${index}`,
      description: 'x',
    }));
    expect(validateGhostManifest({ ...validManifest, manual: { items: nine } })).toMatchObject({
      ok: false,
      reason: expect.stringContaining('最多 8 条'),
    });

    expect(item({ dir: '../manual' }).ok).toBe(false);
    expect(item({ dir: 'manual\\guide' }).ok).toBe(false);
    expect(item({ name: 'GettingStarted' }).ok).toBe(false);
    expect(item({ name: 'getting--started' }).ok).toBe(false);
    expect(item({ name: 'a'.repeat(65) }).ok).toBe(false);
    expect(item({ name: 'a'.repeat(64) }).ok).toBe(true);
    expect(item({ description: '' }).ok).toBe(false);
    expect(item({ description: ' '.repeat(3) }).ok).toBe(false);
    expect(item({ description: 'x'.repeat(301) }).ok).toBe(false);
    expect(item({ description: 'x'.repeat(300) }).ok).toBe(true);

    expect(
      validateGhostManifest({
        ...validManifest,
        manual: {
          items: [
            { dir: 'manual/a', name: 'guide', description: 'x' },
            { dir: 'manual/b', name: 'guide', description: 'y' },
          ],
        },
      }),
    ).toMatchObject({
      ok: false,
      reason: expect.stringContaining('重复 name'),
    });
    expect(
      validateGhostManifest({
        ...validManifest,
        manual: {
          items: [
            { dir: 'manual/A', name: 'guide-a', description: 'x' },
            { dir: 'manual/a', name: 'guide-b', description: 'y' },
          ],
        },
      }),
    ).toMatchObject({ ok: false, reason: expect.stringContaining('重复 dir') });
  });

  it('intentionally allows nested manual item directories with distinct logical names', () => {
    const items = [
      { dir: 'manual', name: 'overview', description: 'Overview.' },
      {
        dir: 'manual/advanced',
        name: 'advanced',
        description: 'Advanced topics.',
      },
    ];

    expect(validateGhostManifest({ ...validManifest, manual: { items } })).toMatchObject({
      ok: true,
      manifest: expect.objectContaining({ manual: { items } }),
    });
  });

  it('rejects manual directories that contain or descend from declared file paths', () => {
    const withManual = (manifest: Record<string, unknown>, dir: string) =>
      validateGhostManifest({
        ...manifest,
        manual: {
          items: [{ dir, name: 'guide', description: 'Manual guide.' }],
        },
      });
    const declaredFileCases: Array<{
      label: string;
      manifest: Record<string, unknown>;
      dir: string;
    }> = [
      {
        label: 'ghost.json',
        manifest: { ...validManifest },
        dir: 'ghost.json',
      },
      {
        label: 'entry',
        manifest: { ...validManifest, entry: 'manual/entry/main.js' },
        dir: 'manual/entry',
      },
      {
        label: 'icon',
        manifest: { ...validManifest, icon: 'manual/icon/icon.png' },
        dir: 'manual/icon',
      },
      {
        label: 'settingsHtml',
        manifest: {
          ...validManifest,
          settingsHtml: 'manual/settings/settings.html',
        },
        dir: 'manual/settings',
      },
      {
        label: 'panel.html',
        manifest: {
          ...validManifest,
          slots: ['tool', 'panel'],
          panel: { html: 'manual/panel/panel.html', position: 'tab' },
        },
        dir: 'manual/panel',
      },
      {
        label: 'node.entry',
        manifest: {
          ...validManifest,
          slots: ['tool', 'node'],
          node: { entry: 'manual/node/main.cjs', protocol: 'mcp-stdio' },
        },
        dir: 'manual/node',
      },
      {
        label: 'node.entries',
        manifest: {
          ...validManifest,
          slots: ['tool', 'node'],
          node: {
            entry: 'node/main.cjs',
            entries: ['manual/node-extra/child.cjs'],
            protocol: 'mcp-stdio',
          },
        },
        dir: 'manual/node-extra',
      },
    ];

    for (const { label, manifest, dir } of declaredFileCases) {
      expect(withManual(manifest, dir), label).toMatchObject({
        ok: false,
        reason: expect.stringContaining('与插件声明文件路径'),
      });
    }

    expect(
      withManual({ ...validManifest, entry: 'assets/main.js' }, 'assets/main.js/manual'),
    ).toMatchObject({
      ok: false,
      reason: expect.stringContaining('与插件声明文件路径'),
    });
    expect(
      withManual({ ...validManifest, entry: 'Manual/Case/main.js' }, 'manual/case'),
    ).toMatchObject({
      ok: false,
      reason: expect.stringContaining('与插件声明文件路径'),
    });
    expect(withManual({ ...validManifest, entry: 'src/main.js' }, 'manual/guide')).toMatchObject({
      ok: true,
      manifest: expect.objectContaining({
        manual: {
          items: [
            {
              dir: 'manual/guide',
              name: 'guide',
              description: 'Manual guide.',
            },
          ],
        },
      }),
    });
  });

  it('validates card and agent capability details', () => {
    expect(
      validateGhostManifest({
        ...validManifest,
        slots: ['tool', 'card'],
        card: { externalLinks: 'yes' },
      }).ok,
    ).toBe(false);
    expect(
      validateGhostManifest({
        ...validManifest,
        card: { externalLinks: true },
      }),
    ).toMatchObject({
      ok: false,
      reason: expect.stringContaining('未包含 "card"'),
    });
    const normalizedCard = validateGhostManifest({
      ...validManifest,
      slots: ['tool', 'card'],
      card: { externalLinks: false },
    });
    expect(normalizedCard.ok).toBe(true);
    if (normalizedCard.ok) expect(normalizedCard.manifest).not.toHaveProperty('card');

    expect(
      validateGhostManifest({
        ...validManifest,
        slots: ['tool', 'agent'],
        agent: { background: false },
      }),
    ).toMatchObject({
      ok: false,
      reason: expect.stringContaining('background: true'),
    });
    const backgroundAgent = validateGhostManifest({
      ...validManifest,
      slots: ['tool', 'agent'],
      agent: { background: true },
    });
    expect(backgroundAgent.ok).toBe(true);
    if (backgroundAgent.ok) expect(backgroundAgent.manifest.agent).toEqual({ background: true });

    for (const [capability, expected] of [
      ['errand', { errand: true }],
      ['schedule', { schedule: true }],
    ] as const) {
      const result = validateGhostManifest({
        ...validManifest,
        slots: ['tool', 'agent'],
        agent: { [capability]: true },
      });
      expect(result.ok, capability).toBe(true);
      if (result.ok) expect(result.manifest.agent).toEqual(expected);
    }
  });

  it("panel.position 'tab' 合法;tab 时停靠专属字段(minWidth/defaultFraction)明确拒绝", () => {
    const withPanel = (panel: Record<string, unknown>) => ({
      ...validManifest,
      slots: ['tool', 'panel'],
      panel: { html: 'panel.html', ...panel },
    });

    const tab = validateGhostManifest(withPanel({ position: 'tab' }));
    expect(tab.ok).toBe(true);
    if (tab.ok) expect(tab.manifest.panel?.position).toBe('tab');

    for (const extra of [{ minWidth: 240 }, { defaultFraction: 0.2 }]) {
      const rejected = validateGhostManifest(withPanel({ position: 'tab', ...extra }));
      expect(rejected.ok, JSON.stringify(extra)).toBe(false);
      if (!rejected.ok) expect(rejected.reason).toContain('仅停靠形态');
    }

    for (const side of ['left', 'right', 'top', 'bottom'] as const) {
      const ok = validateGhostManifest(withPanel({ position: side }));
      expect(ok.ok, side).toBe(true);
      if (ok.ok) expect(ok.manifest.panel?.position).toBe(side);
    }
    expect(validateGhostManifest(withPanel({ position: 'center' })).ok).toBe(false);
  });

  it('mainView.open / side / multiple 与 Desktop 校验一致:合法保留,野值与错配拒', () => {
    const withView = (mainView: Record<string, unknown>) =>
      validateGhostManifest({
        schemaVersion: 3,
        minCindyVersion: '0.1.61',
        id: 'view-helper',
        name: 'View Helper',
        version: '1.0.0',
        entry: 'main.js',
        mainView: { html: 'main-view.html', ...mainView },
      });
    const ok = withView({ open: 'sidebar', side: 'bottom', multiple: true });
    expect(ok.ok).toBe(true);
    if (ok.ok) {
      expect(ok.manifest.mainView).toMatchObject({ open: 'sidebar', side: 'bottom', multiple: true });
    }
    expect(withView({ open: 'popup' }).ok).toBe(false);
    expect(withView({ open: 'page', side: 'left' }).ok).toBe(false);
    expect(withView({ open: 'sidebar', side: 'middle' }).ok).toBe(false);
    expect(withView({ multiple: false }).ok).toBe(false);
  });
});

describe('cindy 详单:media/text/embed/search 类目与 oneshotModel 校验', () => {
  const base = {
    schemaVersion: 2,
    id: 'cindy-full',
    name: 'Cindy Full',
    version: '1.0.0',
    entry: 'main.js',
    slots: ['cindy'],
  };

  it('接受 media/text/embed 类目并保留', () => {
    const r = validateGhostManifest({
      ...base,
      cindy: { media: ['deposit'], text: ['oneshot'], embed: ['text'], models: ['decisions', 'rerank'] },
    });
    expect(r.ok, r.ok ? '' : String(r.reason)).toBe(true);
    if (!r.ok) return;
    expect(r.manifest.cindy).toEqual({
      media: ['deposit'],
      text: ['oneshot'],
      embed: ['text'],
      models: ['decisions', 'rerank'],
    });
  });

  it('保留当前类目尚未实现的动作，不替换或映射到其它类目', () => {
    expect(validateGhostManifest({ ...base, cindy: { text: ['text'] } })).toMatchObject({ ok: true, manifest: { cindy: { text: ['text'] } } });
    expect(validateGhostManifest({ ...base, cindy: { embed: ['oneshot'] } })).toMatchObject({ ok: true, manifest: { cindy: { embed: ['oneshot'] } } });
  });

  it('接受 search.web 并要求真实工具声明', () => {
    const manifest = {
      ...base,
      slots: ['cindy', 'tool'],
      tools: [{ name: 'search_web', description: 'Search the public web' }],
      cindy: { search: ['web'] },
    };
    const accepted = validateGhostManifest(manifest);
    expect(accepted.ok, accepted.ok ? '' : String(accepted.reason)).toBe(true);
    if (accepted.ok) expect(accepted.manifest.cindy).toEqual({ search: ['web'] });

    expect(validateGhostManifest({ ...base, cindy: { search: ['web'] } }).ok).toBe(false);
    expect(validateGhostManifest({ ...manifest, cindy: { search: ['deep'] } }).ok).toBe(true);
    expect(validateGhostManifest({ ...manifest, cindy: { search: [] } }).ok).toBe(false);
    expect(validateGhostManifest({ ...manifest, cindy: { search: ['web', 'web'] } }).ok).toBe(
      false,
    );
  });

  it('oneshotModel:合法声明落字段;形态非法 / 缺 text.oneshot 单挂 → 拒', () => {
    const ok = validateGhostManifest({
      ...base,
      cindy: { text: ['oneshot'], oneshotModel: 'codex/gpt-5.5' },
    });
    expect(ok.ok, ok.ok ? '' : String(ok.reason)).toBe(true);
    if (ok.ok)
      expect(ok.manifest.cindy).toEqual({
        text: ['oneshot'],
        oneshotModel: 'codex/gpt-5.5',
      });

    for (const bad of [
      { text: ['oneshot'], oneshotModel: '' },
      { text: ['oneshot'], oneshotModel: '   ' },
      { text: ['oneshot'], oneshotModel: 42 },
      { text: ['oneshot'], oneshotModel: 'x'.repeat(129) },
      { oneshotModel: 'codex/gpt-5.5' },
      { image: ['generate'], oneshotModel: 'gpt-5.5' },
    ]) {
      const rejected = validateGhostManifest({ ...base, cindy: bad });
      expect(rejected.ok, JSON.stringify(bad)).toBe(false);
    }
  });
});

describe('agent.hiddenTasks declaration', () => {
  const v3 = { schemaVersion: 3, minCindyVersion: '0.1.0', id: 'bg-tasks', name: 'Background', version: '1.0.0', entry: 'main.js' };
  it('accepts it only together with agent.tasks', () => {
    const ok = validateGhostManifest({ ...v3, agent: { tasks: true, hiddenTasks: true } });
    expect(ok.ok && ok.manifest.agent).toEqual({ tasks: true, hiddenTasks: true });
    expect(validateGhostManifest({ ...v3, agent: { hiddenTasks: true } }).ok).toBe(false);
    expect(validateGhostManifest({ ...v3, agent: { tasks: true, hiddenTasks: 'yes' } }).ok).toBe(false);
    const visible = validateGhostManifest({ ...v3, agent: { tasks: true, hiddenTasks: false } });
    expect(visible.ok && visible.manifest.agent).toEqual({ tasks: true });
  });
});

it('validates standalone agent.modelPreferences', () => {
  const base = { schemaVersion: 3, minCindyVersion: '0.1.0', id: 'prefs-test', name: 'Prefs', version: '1.0.0', entry: 'main.js' };
  const approved = validateGhostManifest({ ...base, agent: { modelPreferences: true } });
  expect(approved.ok && approved.manifest.agent).toEqual({ modelPreferences: true });
  expect(validateGhostManifest({ ...base, agent: { modelPreferences: 'yes' } }).ok).toBe(false);
  expect(validateGhostManifest({ ...base, agent: { modelPreferences: false } }).ok).toBe(false);
});

describe('agent source checks declaration', () => {
  const base = { schemaVersion: 3, minCindyVersion: '0.1.0', id: 'checks-test', name: 'Checks', version: '1.0.0', entry: 'main.js' };

  it('preserves an enabled capability and declared source names', () => {
    for (const agent of [{ checks: true }, { checks: true, checkSources: ['mail'] }]) {
      const result = validateGhostManifest({ ...base, agent });
      expect(result.ok && result.manifest.agent).toEqual(agent);
    }
  });

  it.each([
    { checks: 'yes' },
    { checkSources: ['mail'] },
    { checks: true, checkSources: [] },
    { checks: true, checkSources: ['mail', 'mail'] },
    { checks: true, checkSources: ['bad/source'] },
    { checks: true, checkSources: Array.from({ length: 17 }, (_, i) => `source-${i}`) },
  ])('rejects an invalid declaration %j', (agent) => {
    expect(validateGhostManifest({ ...base, agent }).ok).toBe(false);
  });
});

it('validates independent target access without dropping the tasks dependency', () => {
  const base = { schemaVersion: 3, minCindyVersion: '0.1.0', id: 'target-test', name: 'Targets', version: '1.0.0', entry: 'main.js' };
  const approved = validateGhostManifest({ ...base, agent: { tasks: true, targets: true } });
  expect(approved.ok && approved.manifest.agent).toEqual({ tasks: true, targets: true });
  expect(validateGhostManifest({ ...base, agent: { targets: true } }).ok).toBe(false);
  expect(validateGhostManifest({ ...base, agent: { tasks: true, targets: 'yes' } }).ok).toBe(false);
  const disabled = validateGhostManifest({ ...base, agent: { tasks: true, targets: false } });
  expect(disabled.ok && disabled.manifest.agent).toEqual({ tasks: true });
});

it('validates read-only observe access without a tasks dependency', () => {
  const base = { schemaVersion: 3, minCindyVersion: '0.1.0', id: 'observe-test', name: 'Observe', version: '1.0.0', entry: 'main.js' };
  const approved = validateGhostManifest({ ...base, agent: { observe: true } });
  expect(approved.ok && approved.manifest.agent).toEqual({ observe: true });
  expect(validateGhostManifest({ ...base, agent: { observe: 'yes' } }).ok).toBe(false);
  expect(validateGhostManifest({ ...base, agent: { observe: false } }).ok).toBe(false);
});

it('validates companion viewing without a tasks dependency', () => {
  const base = { schemaVersion: 3, minCindyVersion: '0.1.0', id: 'companions-test', name: 'Companions', version: '1.0.0', entry: 'main.js' };
  const approved = validateGhostManifest({ ...base, agent: { companions: true } });
  expect(approved.ok && approved.manifest.agent).toEqual({ companions: true });
  expect(validateGhostManifest({ ...base, agent: { companions: 1 } }).ok).toBe(false);
  expect(validateGhostManifest({ ...base, agent: { companions: false } }).ok).toBe(false);
});

describe('package release notes', () => {
  const base = { schemaVersion: 3, minCindyVersion: '0.1.0', id: 'notes-test', name: 'Notes test', version: '1.0.0', entry: 'main.js' };
  it('keeps old packages without notes installable', () => {
    const result = validateGhostManifest(base);
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.manifest).not.toHaveProperty('releaseNotes');
  });
  it('retains the complete package text without turning it into manifest summary', () => {
    const releaseNotes = 'First change\nSecond change\n' + 'More changes '.repeat(500);
    const result = validateGhostManifest({ ...base, releaseNotes });
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.manifest.releaseNotes).toBe(releaseNotes);
  });
  it('rejects a non-text package releaseNotes', () => {
    expect(validateGhostManifest({ ...base, releaseNotes: { version: '1' } }).ok).toBe(false);
  });
});

describe('interactive page declarations', () => {
  const base = { ...validManifest, schemaVersion: 3, slots: undefined, minCindyVersion: '0.1.0',
    network: { hosts: ['api.example.com'] },
    mcpApps: { ui: { resources: [{
            uri: "ui://planner",
            file: 'ui/planner.html',
            csp: { connectDomains: ['https://api.example.com'] }
        }], tools: { help: { resourceUri: "ui://planner", visibility: ['model', 'app'] } } } } };
  it('recognizes the optional composer snapshot subscription on a v3 manifest', () => {
    const subscribe = { topics: ['turn', 'composer-state'] };
    const host = { capabilities: ['draft', 'context'] };
    expect(GHOST_SUBSCRIBE_TOPICS).toContain('composer-state');
    expect(validateGhostManifest({ ...base, subscribe, mcpApps: { ...base.mcpApps, host } }))
      .toMatchObject({ ok: true, manifest: { subscribe, mcpApps: { host } } });
  });

  it('validates a page asset directory without hiding other approval changes', () => {
    const page = base.mcpApps.ui.resources[0];
    const manifest = (assetRoot: string, connectDomains = page.csp.connectDomains) => ({
      ...base, mcpApps: { ui: { ...base.mcpApps.ui, resources: [{ ...page, assetRoot, csp: { connectDomains } }] } },
    });
    expect(validateGhostManifest(manifest('ui')).ok).toBe(true);
    for (const invalid of ['.', '/ui', '../ui', 'other', 'ui/planner.html', '.private']) {
      expect(validateGhostManifest(manifest(invalid)).ok).toBe(false);
      expect(getPluginToolUi(manifest(invalid))?.resources[0]).toEqual(page);
    }
    expect(pluginUiPermissionsExpand(base, manifest('ui'))).toBe(false);
    expect(pluginUiPermissionsExpand(manifest('ui', []), manifest('ui'))).toBe(true);
    expect(getPluginToolUi(base)?.resources[0]).toEqual(page);
  });
  it('accepts per-page browser features without granting network or tool access', () => {
    const ui = base.mcpApps.ui, page = ui.resources[0];
    const bundled = (features: unknown) => ({ ...base, mcpApps: { ui: { ...ui, resources: [{ ...page, browserFeatures: features }] } } });
    for (const features of [[], ['worker'], ['wasm'], ['worker', 'wasm']]) {
      expect(validateGhostManifest(bundled(features)).ok).toBe(true);
      expect(pluginUiPermissionsExpand(base, bundled(features))).toBe(false);
    }
    for (const features of ['worker', ['all'], ['worker', 'worker'], null]) {
      expect(validateGhostManifest(bundled(features)).ok).toBe(false);
      expect(getPluginToolUi(bundled(features))?.resources[0]).toEqual(page);
    }
    const updated = bundled(['worker']);
    expect(pluginUiPermissionsExpand({ ...base, mcpApps: { ui: { ...ui, resources: [{ ...page, csp: {} }] } } }, updated)).toBe(true);
    expect(pluginUiPermissionsExpand({ ...base, mcpApps: { ui: { ...ui, tools: {} } } }, updated)).toBe(true);
  });
  it('preserves stored pages and requires approval when reopening a local-only page to remote viewers', () => {
    const ui = base.mcpApps.ui, page = ui.resources[0];
    const manifest = (localOnly: unknown) => ({ ...base, mcpApps: { ui: {
      ...ui, resources: [{ ...page, localOnly }],
    } } });
    for (const localOnly of [true, false]) {
      expect(validateGhostManifest(manifest(localOnly))).toMatchObject({
        ok: true, manifest: { mcpApps: { ui: { resources: [{ localOnly }] } } },
      });
    }
    for (const invalid of ['true', null, 1]) {
      expect(validateGhostManifest(manifest(invalid))).toMatchObject({
        ok: false, reason: expect.stringContaining('mcpApps.ui.resources[0].localOnly'),
      });
      expect(getPluginToolUi(manifest(invalid))?.resources[0]).toEqual(page);
    }
    const local = manifest(true);
    expect(pluginUiPermissionsExpand(base, local)).toBe(false);
    expect(pluginUiPermissionsExpand(local, local)).toBe(false);
    expect(pluginUiPermissionsExpand(local, base)).toBe(true);
    expect(pluginUiPermissionsExpand(local, manifest(false))).toBe(true);
  });
  it.each([
    { hosts: ['http://127.0.0.1:48731', 'ws://127.0.0.1:48731'], connectDomains: ['ws://127.0.0.1:48731'], resourceDomains: ['http://127.0.0.1:48731'], allowed: true },
    { hosts: ['https://api.example.com:8443'], connectDomains: ['https://api.example.com:8443'], allowed: true },
    { hosts: ['wss://stream.example.com'], connectDomains: ['wss://stream.example.com', 'wss://stream.example.com:443', 'wss://STREAM.example.com/'], allowed: true },
    { hosts: ['http://[::1]:8080'], connectDomains: ['http://[::1]:8080'], allowed: true },
    { hosts: ['api.example.com'], connectDomains: ['https://api.example.com'], allowed: true },
    { hosts: ['*.example.com'], connectDomains: ['https://a.example.com'], allowed: true },
    { hosts: ['api.example.com'], connectDomains: ['wss://api.example.com:9999'], allowed: true },
    { hosts: ['ws://127.0.0.1:48731'], connectDomains: ['ws://127.0.0.1:48732'], allowed: false },
    { hosts: ['ws://127.0.0.1:48731'], connectDomains: ['http://127.0.0.1:48731'], allowed: false },
    { hosts: ['ws://127.0.0.1:48731'], connectDomains: ['ws://127.0.0.1:*'], allowed: false },
    { hosts: ['ws://127.0.0.1:48731'], connectDomains: ['ws://localhost:48731'], allowed: false },
    { hosts: ['http://[::1]:8080'], connectDomains: ['http://[::1]:8081'], allowed: false },
    { hosts: ['wss://stream.example.com'], connectDomains: ['wss://stream.example.com:*'], allowed: false },
    { hosts: ['https://api.example.com'], connectDomains: ['https://*.example.com'], allowed: false },
  ])('matches CSP origins against network.hosts (%j)', ({ hosts, connectDomains, resourceDomains, allowed }) => {
    const resource = { ...base.mcpApps.ui.resources[0], csp: { connectDomains, resourceDomains } };
    const raw = { ...base, network: { hosts }, mcpApps: { ui: { ...base.mcpApps.ui, resources: [resource] } } };
    const result = validateGhostManifest(raw);
    expect(result.ok).toBe(allowed);
    if (result.ok) expect(getPluginToolUi(result.manifest)?.resources).toEqual([resource]);
    else expect(result.reason).toContain('页面域名必须在 network.hosts 内');
  });
  it.each(['240', NaN, Infinity, -Infinity, {}, null])('rejects an invalid initialHeight %s only for a new package', initialHeight => {
    const resource = base.mcpApps.ui.resources[0];
    const other = { uri: 'ui://other', file: 'ui/other.html', initialHeight: 180 };
    const raw = { ...base, mcpApps: { ui: { ...base.mcpApps.ui, resources: [{ ...resource, initialHeight }, other] } } };
    expect(validateGhostManifest(raw)).toMatchObject({ ok: false, reason: expect.stringContaining('resources[0].initialHeight') });
    const stored = validateStoredGhostManifest(raw);
    if (!stored.ok) throw new Error(stored.reason);
    expect(getPluginToolUi(stored.manifest)).toEqual({ ...base.mcpApps.ui, resources: [resource, other] });
    expect(stored.manifest.mcpApps).toEqual(raw.mcpApps);
    expect(raw.mcpApps.ui.resources[0].initialHeight).toEqual(initialHeight);
  });
  it('preserves the optional Host fullscreen button preference without changing tools', () => {
    const resources = [{ ...base.mcpApps.ui.resources[0], hostFullscreenButton: false }];
    const result = validateGhostManifest({ ...base, mcpApps: { ui: { ...base.mcpApps.ui, resources } } });
    expect(result).toMatchObject({ ok: true, manifest: { mcpApps: { ui: { resources } }, tools: base.tools } });
    expect(validateGhostManifest({ ...base, mcpApps: { ui: { ...base.mcpApps.ui,
      resources: [{ ...resources[0], hostFullscreenButton: 'false' }] } } }).ok).toBe(false);
  });
  it('preserves top-level pages while leaving the original tool declaration unchanged', () => {
    const original = validateGhostManifest({ ...base, mcpApps: undefined });
    const result = validateGhostManifest(base);
    expect(result.ok).toBe(true);
    if (!result.ok || !original.ok) throw new Error('invalid fixture');
    expect(result.manifest.mcpApps).toEqual(base.mcpApps);
    expect(result.manifest.tools).toEqual(original.manifest.tools);
    expect(validateGhostManifest({ ...base, mcpApps: { ui: { resources: [], tools: { help: { visibility: ['app'] } } } } }).ok).toBe(true);
  });
  it('accepts a resource-only named view without changing existing tool declarations', () => {
    const mcpApps = { ui: { resources: base.mcpApps.ui.resources, tools: {} }, host: {
      views: [{ id: 'workspace', title: 'Workspace', resourceUri: 'ui://planner', scope: 'global' }],
      contributions: [{ id: 'open', title: 'Open workspace', position: 'composer.toolbar', view: 'workspace' }],
    } };
    expect(validateGhostManifest({ ...base, mcpApps })).toMatchObject({ ok: true, manifest: { mcpApps } });
  });
  it('validates task-only document readiness without changing approval subjects', () => {
    const page = { id: 'page', title: 'Page', resourceUri: 'ui://planner', scope: 'task' as const };
    const view = { ...page, readyWhen: 'document-load' as const };
    const manifestWith = (declaration: unknown) => ({ ...base,
      mcpApps: { ...base.mcpApps, host: { views: [declaration] } } });
    expect(validateGhostManifest(manifestWith(view))).toMatchObject({
      ok: true, manifest: { mcpApps: { host: { views: [view] } } },
    });
    expect(hostUiApprovalSubjects({ views: [view] })).toEqual(hostUiApprovalSubjects({ views: [page] }));
    expect(validateGhostManifest(manifestWith({ ...view, scope: 'global' })).ok).toBe(false);
    const legacy = manifestWith({ ...page, readyWhen: 'vendor-value' });
    expect(validateGhostManifest(legacy).ok).toBe(false);
    expect(validateStoredGhostManifest(legacy)).toMatchObject({ ok: true });
    expect(hostUiApprovalSubjects(getPluginHostUi(legacy)!)).toEqual(hostUiApprovalSubjects({ views: [page] }));
  });
  it('includes a declared message menu action in explicit host approval', () => {
    const host = { contributions: [{ id: 'help-menu', title: 'Help', position: 'message.menu', tool: 'help' }] };
    expect(validateGhostManifest({ ...base, mcpApps: { ...base.mcpApps, host } }).ok).toBe(true);
    expect(hostUiApprovalSubjects(host)).toContainEqual(expect.objectContaining({ key: 'contribution:help-menu' }));
  });
  it('accepts message.selection contributions with role matching, views and tools', () => {
    const host = { views: [{ id: 'task-board', title: 'Task', resourceUri: 'ui://planner', scope: 'task' }],
      contributions: [
        { id: 'selection-view', title: 'Inspect', position: 'message.selection', view: 'task-board', match: { roles: ['assistant'] } },
        { id: 'selection-tool', title: 'Annotate', position: 'message.selection', tool: 'help', arguments: { scope: 'fixed' } },
      ] } satisfies GhostHostUi;
    expect(isHostUiPosition('message.selection')).toBe(true);
    const raw = { ...base, mcpApps: { ...base.mcpApps, host } };
    expect(validateGhostManifest(raw)).toMatchObject({ ok: true, manifest: { mcpApps: { host } } });
    expect(hostUiApprovalSubjects(host).find(subject => subject.key === 'contribution:selection-view')?.detail)
      .toContain('"position":"message.selection"');
    expect(hostUiApprovalSubjects(host).map(subject => subject.key))
      .toEqual(expect.arrayContaining(['contribution:selection-view', 'contribution:selection-tool']));
    for (const contribution of [
      { id: 'bad-status', title: 'Bad', position: 'message.selection', kind: 'status' },
      { id: 'bad-select', title: 'Bad', position: 'message.selection', kind: 'select', tool: 'help', options: [{ label: 'One', value: 'one' }] },
      { id: 'bad-view', title: 'Bad', position: 'message.selection', view: 'missing' },
      { id: 'bad-popover', title: 'Bad', position: 'message.selection', view: 'task-board', presentation: 'popover' },
      { id: 'bad-role', title: 'Bad', position: 'message.selection', tool: 'help', match: { roles: ['system'] } },
    ]) {
      expect(validateGhostManifest({ ...base, mcpApps: { ...base.mcpApps,
        host: { views: host.views, contributions: [contribution] } } }).ok).toBe(false);
    }
    const invalidStored = { ...base, mcpApps: { ...base.mcpApps, host: {
      contributions: [{ id: 'old', title: 'Old toolbar', position: 'composer.toolbar', tool: 'help' },
        { id: 'selection', title: 'Invalid selection', position: 'message.selection', kind: 'select', tool: 'help',
          options: [{ label: 'One', value: 'one' }] }],
    } } };
    const stored = validateStoredGhostManifest(invalidStored);
    expect(stored.ok).toBe(true);
    expect(getPluginHostUi(stored.ok ? stored.manifest : {} as never)?.contributions).toEqual([
      { id: 'old', title: 'Old toolbar', position: 'composer.toolbar', tool: 'help' },
    ]);
  });
  it('keeps all eight legacy subjects unchanged when old packages contain previously unknown provider metadata', () => {
    const positions = ['composer.toolbar', 'session.header', 'statusbar', 'message.actions', 'message.menu', 'turn.footer', 'message.body', 'tool.body'];
    const host = { views: [{ id: 'page', title: 'Page', resourceUri: 'ui://planner' }],
      contributions: positions.map((position, index) => ({ id: `old-${index}`, title: 'Old entry', position, view: 'page' })) };
    const historical = { ...host, contributions: host.contributions.map(entry => ({ ...entry,
      trigger: '@' as const, accept: { extensions: ['.pdf'] } })) };
    expect(validateStoredGhostManifest({ ...base, mcpApps: { ...base.mcpApps, host: historical } })).toMatchObject({ ok: true,
      manifest: { mcpApps: { host: { contributions: historical.contributions } } } });
    expect(hostUiApprovalSubjects(historical)).toEqual(hostUiApprovalSubjects(host));
  });
  it.each([
    { settings: { vendor: true } },
    { settings: [{ id: 'invalid', title: 'Invalid', type: 'boolean', default: 'yes' }] },
    { contributions: [{ id: 'new', title: 'New', position: 'sidebar.navigation', kind: 'status' }] },
    { contributions: [{ id: 'new', title: 'New', position: 'session.menu', kind: 'select', tool: 'help', options: [{ label: 'One', value: 'one' }] }] },
    { contributions: [{ id: 'new', title: 'New', position: 'settings.section', tool: 'help' }] },
    { contributions: [{ id: 'new', title: 'New', position: 'composer.completion', tool: 'help' }] },
    { contributions: [{ id: 'new', title: 'New', position: 'composer.attachment', tool: 'help' }] },
    { contributions: [{ id: 'new', title: 'New', position: 'sidebar.section', tool: 'help' }] },
    { contributions: [{ id: 'new', title: 'New', position: 'window.titlebar', kind: 'status' }] },
    { contributions: [{ id: 'new', title: 'New', position: 'workdir.menu', kind: 'status' }] },
  ])('keeps legacy host authority when stored extensions are invalid: %j', extension => {
    const legacy = { contributions: [{ id: 'old', title: 'Old toolbar', position: 'composer.toolbar', tool: 'help' }],
      commands: [{ id: 'command', title: 'Old command', tool: 'help', shortcut: 'Mod+Shift+H' }] };
    const host = { ...legacy, ...extension, contributions: [...legacy.contributions, ...(extension.contributions ?? [])] };
    const raw = { ...base, mcpApps: { ...base.mcpApps, host } };
    expect(validateGhostManifest(raw).ok).toBe(false);
    const stored = validateStoredGhostManifest(raw);
    if (!stored.ok) throw new Error(stored.reason);
    const projected = getPluginHostUi(stored.manifest);
    expect(projected).toMatchObject(legacy);
    expect(hostUiApprovalSubjects(projected!)).toEqual(hostUiApprovalSubjects(legacy));
  });
  it.each(['composer.header', 'sidebar.navigation', 'session.menu', 'settings.section', 'composer.completion', 'window.titlebar', 'workdir.menu'])(
    'approves the understood %s placement without changing an existing entry token', position => {
      const old = { id: 'legacy', title: 'Open', position: 'composer.toolbar', tool: 'help' };
      const entry = { id: 'extension', title: 'Extension', position,
        ...(position === 'settings.section' ? { view: 'settings' } : { tool: 'help' }),
        ...(position === 'composer.completion' ? { trigger: '@' as const } : {}) };
      const host = { views: [{ id: 'settings', title: 'Settings', resourceUri: 'ui://planner' }], contributions: [old, entry] };
      expect(validateGhostManifest({ ...base, mcpApps: { ...base.mcpApps, host } }).ok).toBe(true);
      expect(hostUiApprovalSubjects(host).find(subject => subject.key === 'contribution:extension')).toBeDefined();
      expect(hostUiApprovalSubjects(host).find(subject => subject.key === 'contribution:legacy')).toEqual({
        key: 'contribution:legacy', detail: '{"position":"composer.toolbar","kind":"button","tool":"help"}',
      });
    },
  );
  it('validates registered settings and approves their schema independently of translated labels/defaults', () => {
    const field = { id: 'enabled', title: 'Enabled', type: 'boolean' as const, default: false };
    const host = { settings: [field] };
    const validate = (settings: unknown) => validateGhostManifest({ ...base, mcpApps: { ...base.mcpApps, host: { settings } } });
    expect(validate([field]).ok).toBe(true);
    expect(hostUiApprovalSubjects(host)).toContainEqual(expect.objectContaining({ key: 'setting:enabled' }));
    expect(hostUiApprovalSubjects(host)).toEqual(hostUiApprovalSubjects({ settings: [{ ...field, title: 'Changed', default: true }] }));
    for (const settings of [[{ ...field, default: 'false' }], [field, field], [{ ...field, id: '__proto__' }],
      [{ id: 'count', title: 'Count', type: 'number', default: 10, min: 20 }]]) expect(validate(settings).ok).toBe(false);
  });
  it('rejects a completion view, missing trigger and a task-scoped settings page', () => {
    for (const host of [
      { contributions: [{ id: 'complete', title: 'Complete', position: 'composer.completion', tool: 'help' }] },
      { views: [{ id: 'page', title: 'Page', resourceUri: 'ui://planner' }],
        contributions: [{ id: 'complete', title: 'Complete', position: 'composer.completion', view: 'page', trigger: '@' }] },
      { views: [{ id: 'page', title: 'Page', resourceUri: 'ui://planner', scope: 'task' }],
        contributions: [{ id: 'settings', title: 'Settings', position: 'settings.section', view: 'page' }] },
    ]) expect(validateGhostManifest({ ...base, mcpApps: { ...base.mcpApps, host } }).ok).toBe(false);
  });
  it('limits message access to local assistant action tools and separates it from icon styling', () => {
    const item = { id: 'explain', title: 'Explain', position: 'message.actions', tool: 'help' };
    const parse = (fields: Record<string, unknown>) => validateGhostManifest({ ...base, mcpApps: { ...base.mcpApps,
      host: { contributions: [{ ...item, ...fields }] } } });
    const old = hostUiApprovalSubjects({ contributions: [item] });
    for (const tools of [{}, { help: { visibility: ['model'] } }]) {
      const mcpApps = { ui: { ...base.mcpApps.ui, tools },
        host: { contributions: [{ ...item, messageAccess: 'read' }] } };
      expect(validateGhostManifest({ ...base, mcpApps }).ok).toBe(false);
      expect(validateGhostManifest({ ...base, mcpApps: { ...mcpApps, host: { contributions: [item] } } }).ok).toBe(true);
    }
    expect(hostUiApprovalSubjects({ contributions: [{ ...item, icon: 'languages', iconOnly: true }] })).toEqual(old);
    for (const messageAccess of ['read', 'append', 'transform'] as const) {
      expect(parse({ messageAccess, icon: 'languages', iconOnly: true }).ok).toBe(true);
      expect(hostUiApprovalSubjects({ contributions: [{ ...item, messageAccess }] }))
        .toContainEqual(expect.objectContaining({ key: 'messageAccess:' + messageAccess }));
    }
    for (const fields of [{ messageAccess: 'all' }, { messageAccess: 'read', position: 'composer.toolbar' },
      { messageAccess: 'read', match: { roles: ['user'] } }, { messageAccess: 'append', remoteSessions: true },
      { messageAccess: 'read', kind: 'select', options: [{ label: 'A', value: 'a' }] }, { iconOnly: true }])
      expect(parse(fields).ok).toBe(false);
  });
  it('approves attachment matching and a sidebar view as distinct contributions', () => {
    const host = { views: [{ id: 'section', title: 'Section', resourceUri: 'ui://planner' }], contributions: [
      { id: 'files', title: 'Parse files', position: 'composer.attachment', tool: 'help', accept: { extensions: ['.pdf'], mimeTypes: ['image/*'] } },
      { id: 'section', title: 'Section', position: 'sidebar.section', view: 'section' },
    ] };
    expect(validateGhostManifest({ ...base, mcpApps: { ...base.mcpApps, host } }).ok).toBe(true);
    expect(hostUiApprovalSubjects(host).map(subject => subject.key)).toContain('contribution:files');
    expect(hostUiApprovalSubjects(host).find(subject => subject.key === 'contribution:files')?.detail).toContain('image/*');
    expect(hostUiApprovalSubjects(host).map(subject => subject.key)).toContain('contribution:section');
  });
  it('validates appearance resource declarations and grants only known fields', () => {
    const host = { capabilities: ['appearance', 'app-icon'], appearance: { fields: ['bodyFont', 'appIcon', 'future-field'],
      resources: [{ id: 'font', kind: 'font' as const, path: 'assets/font.woff2' }] } };
    expect(validateGhostManifest({ ...base, mcpApps: { ...base.mcpApps, host } }).ok).toBe(true);
    expect(hostUiApprovalSubjects(host).map(subject => subject.key)).toEqual([
      'capability:appearance', 'appearance:bodyFont', 'appearance-resource:font',
    ]);
    for (const path of ['../font.woff2', '/font.woff2', 'assets/../../font.woff2']) {
      expect(validateGhostManifest({ ...base, mcpApps: { ...base.mcpApps,
        host: { ...host, appearance: { ...host.appearance, resources: [{ id: 'font', kind: 'font', path }] } },
      } }).ok).toBe(false);
    }
  });
  it('requires renewed approval to present a view in an entry popover', () => {
    const entry = { id: 'open', title: 'Open', position: 'composer.toolbar', view: 'board' };
    const host = { views: [{ id: 'board', title: 'Board', resourceUri: 'ui://planner' }], contributions: [entry] };
    const popup = { ...host, contributions: [{ ...entry, presentation: 'popover' as const }] };
    expect(validateGhostManifest({ ...base, mcpApps: { ...base.mcpApps, host: popup } }).ok).toBe(true);
    expect(hostUiApprovalSubjects(popup)).not.toEqual(hostUiApprovalSubjects(host));
    const trailing = { ...popup, contributions: [
      { ...popup.contributions[0], position: 'statusbar.trailing' },
      { id: 'status', title: 'Ready', position: 'statusbar.trailing', kind: 'status' as const },
    ] };
    const raw = { ...base, mcpApps: { ...base.mcpApps, host: trailing } };
    expect(validateGhostManifest(raw)).toMatchObject({ ok: true, manifest: { mcpApps: { host: trailing } } });
    expect(hostUiApprovalSubjects(trailing)).toContainEqual(expect.objectContaining({ key: 'contribution:status' }));
    for (const position of ['message.menu', 'message.body', 'tool.body'])
      expect(validateGhostManifest({ ...base, mcpApps: { ...base.mcpApps,
        host: { ...popup, contributions: [{ ...popup.contributions[0], position }] },
      } }).ok).toBe(false);
  });
  it('recognizes inline composer buttons without changing existing approval subjects', () => {
    const views = [{ id: 'board', title: 'Board', resourceUri: 'ui://planner', scope: 'task' as const }];
    const previous = { id: 'open', title: 'Open', position: 'composer.toolbar', view: 'board', presentation: 'popover' as const };
    const inline: GhostHostUiContribution = { ...previous, composerAction: 'inline' };
    const host = { views, contributions: [inline] };
    expect(validateGhostManifest({ ...base, mcpApps: { ...base.mcpApps, host } }).ok).toBe(true);
    expect(hostUiApprovalSubjects(host)).toEqual(hostUiApprovalSubjects({ views, contributions: [previous] }));
    const hidden = { ...host, contributions: [{ ...inline, visible: false }] };
    expect(validateGhostManifest({ ...base, mcpApps: { ...base.mcpApps, host: hidden } }).ok).toBe(true);
    expect(hostUiApprovalSubjects(hidden)).toEqual(hostUiApprovalSubjects(host));
    for (const concurrency of ['queue', 'replace'] as const) {
      const scheduled = { ...host, contributions: [{ ...inline, concurrency }] };
      expect(validateGhostManifest({ ...base, mcpApps: { ...base.mcpApps, host: scheduled } }).ok).toBe(true);
      expect(hostUiApprovalSubjects(scheduled)).toEqual(hostUiApprovalSubjects(host));
    }
    expect(validateGhostManifest({ ...base, mcpApps: { ...base.mcpApps,
      host: { ...host, contributions: [{ ...inline, concurrency: true }] },
    } }).ok).toBe(false);
    for (const visible of ['false', 0, null]) {
      expect(validateGhostManifest({ ...base, mcpApps: { ...base.mcpApps,
        host: { ...host, contributions: [{ ...inline, visible }] },
      } }).ok).toBe(false);
    }
    expect(isInlineComposerAction(inline, views)).toBe(true);
    expect(isInlineComposerAction(previous, views)).toBe(false);
    expect(isInlineComposerAction({ ...inline, position: 'composer.header' }, views)).toBe(true);
    expect(isInlineComposerAction({ ...inline, position: 'statusbar' }, views)).toBe(false);
    expect(isInlineComposerAction(inline, [{ ...views[0], scope: 'global' }])).toBe(false);
    const collection: GhostHostUiContribution = { ...inline, position: 'composer.header', dynamicItems: true, visible: false };
    expect(validateGhostManifest({ ...base, mcpApps: { ...base.mcpApps,
      host: { views, contributions: [collection] },
    } }).ok).toBe(true);
    expect(isDynamicComposerContribution(collection)).toBe(true);
    expect(isDynamicComposerContribution({ ...collection, position: 'statusbar' })).toBe(false);
    expect(isDynamicComposerContribution({ ...collection, kind: 'status' })).toBe(false);
  });
  it.each([
    { kind: 'status' },
    { kind: 'select', tool: 'help', options: [{ label: 'Help', value: 'help' }] },
  ])('rejects a non-action message menu declaration: %j', declaration => {
    const host = { contributions: [{ id: 'help-menu', title: 'Help', position: 'message.menu', ...declaration }] };
    expect(validateGhostManifest({ ...base, mcpApps: { ...base.mcpApps, host } }).ok).toBe(false);
  });
  it.each([
    { views: [{ id: 'workspace', title: 'Workspace', resourceUri: 'ui://missing', scope: 'global' }] },
    { views: [{ id: '../escape', title: 'Workspace', resourceUri: 'ui://planner', scope: 'global' }] },
    { contributions: [{ id: 'open', title: 'Open', position: 'composer.toolbar', view: 'missing' }] },
    { contributions: [{ id: 'open', title: 'Open', position: 'message.body', tool: 'help' }] },
    { contributions: [{ id: 'one', title: 'One', position: 'composer.toolbar', tool: 'missing' }] },
    { capabilities: ['context', 'context'] },
  ])('rejects invalid host UI authority: %j', host => {
    expect(validateGhostManifest({ ...base, mcpApps: { ...base.mcpApps, host } }).ok).toBe(false);
  });
  it('lets every declared tool carry UI up to the shared tools limit', () => {
    const names = Array.from({ length: GHOST_TOOLS_MAX }, (_, i) => `t${i}`);
    const tools = names.map((name) => ({ name, description: 'y' }));
    expect(validateGhostManifest({
      ...base,
      tools,
      mcpApps: { ui: { resources: [], tools: Object.fromEntries(names.map((name) => [name, { visibility: ['app'] }])) } },
    }).ok).toBe(true);

    const over = [...names, 'extra'];
    const ui = (keys: string[]) => ({ resources: [], tools: Object.fromEntries(keys.map((name) => [name, { visibility: ['app'] }])) });
    const overTools = over.map((name) => ({ name }));
    expect(parseGhostUi(ui(names), overTools, [], isSafeGhostRelativePath)).not.toBeNull();
    expect(parseGhostUi(ui(over), overTools, [], isSafeGhostRelativePath)).toBeNull();
  });
  it.each([
    { resources: [{
            uri: "ui://planner",
            file: '../outside.html'
        }], tools: base.mcpApps.ui.tools },
    { resources: base.mcpApps.ui.resources, tools: { missing: { resourceUri: "ui://planner" } } },
    { resources: base.mcpApps.ui.resources, tools: { help: { resourceUri: "ui://unknown" } } },
    { resources: [{
            uri: "ui://planner",
            file: 'ui/planner.html',
            csp: { resourceDomains: ['https://outside.example'] }
        }], tools: base.mcpApps.ui.tools },
    { resources: base.mcpApps.ui.resources, tools: { help: { visibility: ['admin'] } } },
    { resources: [{
            uri: "ui://planner",
            file: 'ui/planner.html',
            csp: { connectDomains: null }
        }], tools: base.mcpApps.ui.tools },
    { resources: [{
            uri: "ui://planner",
            file: 'ui/planner.html',
            csp: { connectDomains: ['https://api.example.com; unsafe-inline'] }
        }], tools: base.mcpApps.ui.tools },
  ])('rejects invalid page authority: %j', ui => {
    expect(validateGhostManifest({ ...base, mcpApps: { ui } }).ok).toBe(false);
  });
  it('preserves future extensions and standard resource metadata without granting them', () => {
    const resource = { ...base.mcpApps.ui.resources[0], domain: 'app.example.com', permissions: { camera: {} } };
    const mcpApps = { future: { enabled: true }, ui: { ...base.mcpApps.ui, resources: [resource] } };
    const result = validateGhostManifest({ ...base, mcpApps });
    expect(result).toMatchObject({ ok: true, manifest: { mcpApps } });
    expect(validateGhostManifest({ ...base, mcpApps: { future: { enabled: true } } })).toMatchObject({ ok: true });
  });
  it.each([
    { uri: 'https://planner' }, { uri: 'ui://' }, { domain: false },
    { permissions: { camera: true } }, { permissions: { camera: { allow: true } } },
  ])('rejects malformed resource metadata: %j', patch => {
    const resources = [{ ...base.mcpApps.ui.resources[0], ...patch }];
    expect(validateGhostManifest({ ...base, mcpApps: { ui: { ...base.mcpApps.ui, resources } } }).ok).toBe(false);
  });
  it('rejects duplicate resource URIs even when their files differ', () => {
    const resources = [base.mcpApps.ui.resources[0], { ...base.mcpApps.ui.resources[0], file: 'other.html' }];
    expect(validateGhostManifest({ ...base, mcpApps: { ui: { ...base.mcpApps.ui, resources } } }).ok).toBe(false);
  });
  it('does not silently add page capabilities to schema v2', () => {
    expect(validateGhostManifest({ ...base, schemaVersion: 2 }).ok).toBe(false);
  });
});

it.each(['../page.html', '/page.html', 'ui/../page.html', 'ui\\page.html', 'con.html'])(
  'does not grant any page authority for historical path %s', file => {
    const manifest = { schemaVersion: 3, tools: [{ name: 'help' }], network: { hosts: ['api.example.com'] },
      mcpApps: { ui: { resources: [{ uri: 'ui://help', file, csp: { connectDomains: ['https://api.example.com'] } }],
        tools: { help: { resourceUri: 'ui://help', visibility: ['app'] } } } } };
    expect(getPluginToolUi(manifest)).toBeUndefined();
    expect(pluginHasToolUi(manifest)).toBe(false);
    expect(pluginToolVisible(manifest, 'help', 'model')).toBe(true);
    expect(pluginToolVisible(manifest, 'help', 'app')).toBe(false);
    expect(pluginUiDomains(manifest)).toEqual([]);
    expect(pluginUiPermissionsExpand({}, manifest)).toBe(false);
    const valid = { ...manifest, mcpApps: { ui: { ...manifest.mcpApps.ui, resources: [{ uri: 'ui://help', file: 'page.html' }] } } };
    expect(pluginUiPermissionsExpand(manifest, valid)).toBe(true);
  },
);

it('keeps a liveScreen declaration as a granted capability only in v3', () => {
  const base = {
    schemaVersion: GHOST_MANIFEST_SCHEMA_VERSION,
    minCindyVersion: '0.1.116',
    id: 'sim',
    name: 'Simulator',
    version: '1.0.0',
    entry: 'main.js',
    node: { entry: 'node/worker.cjs', protocol: 'json-rpc-stdio' },
  };
  const declared = validateGhostManifest({ ...base, liveScreen: true });
  expect(declared.ok && declared.manifest.liveScreen).toBe(true);
  const absent = validateGhostManifest(base);
  expect(absent.ok && absent.manifest).not.toHaveProperty('liveScreen');
  const { node: _node, ...withoutNode } = base;
  expect(validateGhostManifest({ ...withoutNode, liveScreen: true }).ok).toBe(false);
  const taskView = { html: 'task.html', remote: true };
  const remote = validateGhostManifest({ ...base, liveScreen: true, taskView });
  expect(remote.ok && remote.manifest.taskView).toEqual(taskView);
  expect(validateGhostManifest({ ...base, taskView }).ok).toBe(false);
  expect(
    validateGhostManifest({ ...base, liveScreen: true, taskView: { ...taskView, remote: 1 } }).ok,
  ).toBe(false);
});

describe('tool approval declaration', () => {
  it.each(['auto', 'each-call'] as const)('retains %s through protocol normalization', (approval) => {
    const raw = { ...validManifest, tools: [{ name: 'run', description: 'Run', approval }] };
    const result = validateGhostManifest(raw);
    expect(result).toMatchObject({ ok: true, manifest: { tools: raw.tools } });
    if (result.ok) expect(validateGhostManifest(result.manifest)).toEqual(result);
  });
  it('rejects an unknown approval policy', () => {
    expect(validateGhostManifest({ ...validManifest, tools: [{ name: 'run', description: 'Run', approval: 'bypass' }] }))
      .toMatchObject({ ok: false });
  });
});

it('retains tool startup opt-in while ignoring unknown values for installed packages', () => {
  const tools = [
    { name: 'find', description: 'Find an item', exposure: 'startup' },
    { name: 'open', description: 'Open an item' },
    { name: 'list', description: 'List items', exposure: { legacy: true } },
  ];
  for (const validate of [validateGhostManifest, validateStoredGhostManifest]) {
    expect(validate({ ...validManifest, schemaVersion: 3, minCindyVersion: '0.1.61', slots: undefined, tools })).toMatchObject({
      ok: true,
      manifest: { tools: [tools[0], tools[1], { name: 'list', description: 'List items' }] },
    });
  }
});

describe('readme declarations', () => {
  it('keeps a valid readme map and rejects paths that collide with other declared files', () => {
    const readme = { en: 'README.md', 'zh-CN': 'README.zh-CN.md' };
    expect(validateGhostManifest({ ...validManifest, readme })).toMatchObject({
      ok: true,
      manifest: { readme },
    });
    expect(
      validateGhostManifest({
        ...validManifest,
        manual: { items: [{ dir: 'docs', name: 'docs', description: 'Docs' }] },
        readme: { en: 'docs/README.md' },
      }),
    ).toMatchObject({ ok: false, reason: expect.stringContaining('readme.en') });
  });
});

it('accepts a bounded global composer pet and preserves other views in legacy manifests', () => {
  const view = { id: 'pet', title: 'Buddy', resourceUri: 'ui://pet' };
  const pet = { view: 'pet', width: 48, height: 64 };
  const manifest = (composerPet: unknown, scope = 'global') => ({
    schemaVersion: 3, minCindyVersion: '0.1.180', id: 'test-pet', name: 'Buddy', version: '1.0.0', kind: 'chip', entry: 'main.js',
    mcpApps: { host: { views: [{ ...view, scope }], composerPet }, ui: { resources: [{ uri: view.resourceUri, file: 'pet.html' }], tools: {} } },
  });
  expect(validateGhostManifest(manifest(pet)).ok).toBe(true);
  const menu = [{ id: 'hide', title: 'Hide' }];
  const hitArea = [{ x: 0, y: 0 }, { x: 48, y: 10 }, { x: 24, y: 48 }];
  expect(validateGhostManifest(manifest({ ...pet, overhang: 16, hitArea, menu })).ok).toBe(true);
  for (const patch of [{ overhang: 25 }, { height: 24, overhang: 13 }, { hitArea: [] }, { hitArea, overhang: 17 },
    { hitArea: [...hitArea, { x: -1, y: 5 }] }, { menu: [...menu, ...menu] }, { menu: [{ id: 'hide', title: ' ' }] }]) {
    expect(validateGhostManifest(manifest({ ...pet, ...patch })).ok).toBe(false);
  }
  expect(validateGhostManifest(manifest(pet, 'task')).ok).toBe(false);
  for (const patch of [{ width: 97 }, { height: 0 }, { width: 32.5 }, { view: 'unknown' }, { script: 'no' }]) {
    const invalid = manifest({ ...pet, ...patch });
    expect(validateGhostManifest(invalid).ok).toBe(false);
    expect(getPluginHostUi(invalid)?.composerPet).toBeUndefined();
    expect(getPluginHostUi(invalid)?.views?.[0].id).toBe('pet');
  }
});
