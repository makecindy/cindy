import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';
import nativeFallbackPrompt from '../codex-native-fallback-prompt.md?raw';
import { readCodexContextWindowInfo } from '../codex-context-window.js';

import {
  extractBundledCodexModelCatalog,
  prepareCodexAccountReadCatalog,
  prepareCodexCustomContextCatalog,
  prepareCodexGuestModelCatalog,
  prepareCodexNativeIsolationCatalog,
  patchCodexModelMaxContextWindow,
  readNativeCodexCatalog,
  prepareCodexNativeRequestCatalog,
  supportsCodexNativeRequestTier,
  nativeCodexFallbackModel,
} from '../codex-custom-context-catalog.js';

const tempRoots: string[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(tempRoots.splice(0).map((root) => fs.rm(root, { recursive: true, force: true })));
});

async function createFixtureBinary(
  catalog: unknown,
  lineEnding: '\n' | '\r\n' = '\n',
): Promise<{ root: string; binaryPath: string }> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-codex-catalog-'));
  tempRoots.push(root);
  const binaryPath = path.join(root, process.platform === 'win32' ? 'codex.exe' : 'codex');
  const invalidCandidate = Buffer.from('{\n  "models": [invalid]}', 'utf8');
  const bundled = Buffer.from(JSON.stringify(catalog, null, 2).replace(/\n/g, lineEnding), 'utf8');
  await fs.writeFile(binaryPath, Buffer.concat([
    Buffer.alloc(61, 0x41),
    invalidCandidate,
    Buffer.alloc(47, 0x42),
    bundled,
    Buffer.alloc(37, 0x43),
  ]));
  return { root, binaryPath };
}

it('requires the selected native catalog to advertise the exact request tier', async () => {
  const bundled = {
    models: [
      { slug: 'shared-model', service_tiers: [{ id: 'priority' }] },
      { slug: 'legacy-model', additional_speed_tiers: ['fast'] },
    ],
  };
  const { root, binaryPath } = await createFixtureBinary(bundled);
  const route = { codexHome: root, binaryPath, model: 'shared-model', tier: 'priority' as const };
  expect(await supportsCodexNativeRequestTier(route)).toBe(true);
  expect(await supportsCodexNativeRequestTier({ ...route, tier: 'ultrafast' })).toBe(false);
  expect(await supportsCodexNativeRequestTier({ ...route, model: 'legacy-model' })).toBe(false);

  const configured = { models: [{ slug: 'shared-model', service_tiers: [{ id: 'ultrafast' }] }] };
  const sourcePath = path.join(root, 'route.json');
  await fs.writeFile(sourcePath, JSON.stringify(configured));
  await fs.writeFile(path.join(root, 'config.toml'), 'model_catalog_json = "route.json"');
  const pinned = await prepareCodexNativeRequestCatalog(root, []);
  if (pinned.kind !== 'pinned') throw new Error('Expected a pinned Codex catalog');
  const pinnedCatalogPath = pinned.catalogPath;
  expect(pinned.extraArgs).toEqual(['-c', 'model_catalog_json=' + JSON.stringify(pinnedCatalogPath)]);
  expect(await supportsCodexNativeRequestTier({ ...route, pinnedCatalogPath })).toBe(false);
  expect(await supportsCodexNativeRequestTier({ ...route, pinnedCatalogPath, tier: 'ultrafast' })).toBe(true);

  await fs.writeFile(path.join(root, 'models_cache.json'), JSON.stringify(configured));
  expect(await supportsCodexNativeRequestTier(route)).toBe(false);
  expect(await supportsCodexNativeRequestTier({ ...route, tier: 'ultrafast' })).toBe(false);
  await fs.writeFile(sourcePath, JSON.stringify(bundled));
  const replacement = await prepareCodexNativeRequestCatalog(root, ['-c', 'model_catalog_json=' + JSON.stringify(sourcePath)]);
  if (replacement.kind !== 'pinned') throw new Error('Expected a pinned replacement');
  const replacementPath = replacement.catalogPath;
  expect(replacementPath).not.toBe(pinnedCatalogPath);
  expect(await supportsCodexNativeRequestTier({ ...route, pinnedCatalogPath })).toBe(false);
  expect(await supportsCodexNativeRequestTier({ ...route, pinnedCatalogPath: replacementPath })).toBe(true);
  await fs.writeFile(pinnedCatalogPath, JSON.stringify(bundled));
  expect(await supportsCodexNativeRequestTier({ ...route, pinnedCatalogPath })).toBe(false);
});

it('distinguishes a missing catalog setting from failed catalog preparation', async () => {
  const { root } = await createFixtureBinary({ models: [{ slug: 'custom-model' }] });
  await expect(prepareCodexNativeRequestCatalog(root, [])).resolves.toEqual({ kind: 'default' });
  await expect(prepareCodexNativeRequestCatalog(root, ['-c', 'model_catalog_json="relative.json"']))
    .resolves.toEqual({ kind: 'unconfirmed' });
  const config = path.join(root, 'config.toml');
  for (const content of ['model_catalog_json=[', 'model_catalog_json=123', 'model_catalog_json="missing.json"']) {
    await fs.writeFile(config, content);
    await expect(prepareCodexNativeRequestCatalog(root, [])).resolves.toEqual({ kind: 'unconfirmed' });
  }
  await fs.writeFile(config, 'model_catalog_json="custom.json"');
  await fs.writeFile(path.join(root, 'custom.json'), JSON.stringify({ models: [{ slug: 'custom-model' }] }));
  const targetDirectory = path.join(root, 'cindy-runtime', 'model-catalogs');
  await fs.mkdir(path.dirname(targetDirectory), { recursive: true });
  await fs.writeFile(targetDirectory, 'fixture: cannot make snapshot directory');
  await expect(prepareCodexNativeRequestCatalog(root, [])).resolves.toEqual({ kind: 'unconfirmed' });
  await fs.writeFile(config, '# default on next start');
  await expect(prepareCodexNativeRequestCatalog(root, [])).resolves.toEqual({ kind: 'default' });
});

describe('Codex custom context model catalog', () => {
  it('advertises Code Mode support on fallback descriptors', () => {
    expect(nativeCodexFallbackModel('glm-5.3')).toMatchObject({ tool_mode: 'code_mode_only' });
  });

  it.each(['\n', '\r\n'] as const)('declares freeform apply_patch only for normal custom-context fallback descriptors (%j)', async lineEnding => {
    const known = { slug: 'known-model', base_instructions: 'Use the declared native tools.',
      apply_patch_tool_type: 'freeform', context_window: 272_000 };
    const { root, binaryPath } = await createFixtureBinary({ models: [known] }, lineEnding);
    await fs.appendFile(binaryPath, nativeFallbackPrompt.replace(/\r?\n/g, lineEnding));
    const options = { binaryPath, codexHome: root, modelId: 'unknown-model', contextWindow: 272_000 };
    const first = await prepareCodexCustomContextCatalog(options);
    const second = await prepareCodexCustomContextCatalog(options);
    expect(second.catalogPath).toBe(first.catalogPath);
    const custom = JSON.parse(await fs.readFile(first.catalogPath, 'utf8'));
    expect(custom.models[0]).toEqual(known);
    expect(custom.models[1].apply_patch_tool_type).toBe('freeform');
    const restrictedCustom = await prepareCodexCustomContextCatalog({ ...options, allowFallbackApplyPatch: false });
    const restrictedEntry = JSON.parse(await fs.readFile(restrictedCustom.catalogPath, 'utf8')).models[1];
    expect(restrictedEntry).not.toHaveProperty('apply_patch_tool_type');
    const guest = await prepareCodexGuestModelCatalog({ binaryPath, codexHome: root, modelIds: ['unknown-model'] });
    const generated = JSON.parse(await fs.readFile(guest.catalogPath, 'utf8')).models[0];
    expect(custom.models[1].base_instructions).toBe(generated.base_instructions);
    expect(generated).not.toHaveProperty('apply_patch_tool_type');
    expect(generated).toMatchObject({ shell_type: 'unified_exec', tool_mode: 'code_mode_only', experimental_supported_tools: [] });
    expect(generated.base_instructions).toContain('Follow the current tool declarations');
    expect(generated.base_instructions).toContain('only when declared there');
    expect(generated.base_instructions).toContain('shell command `apply_patch`');
    expect(generated.base_instructions).not.toContain('Use the `apply_patch` tool to edit files (NEVER');
  });

  it.each([
    [70, 190_400, 190_400],
    [90, 244_800, 244_800],
    [91, 247_520, 244_800],
    [95, 258_400, 244_800],
    [null, 244_800, 244_800],
  ] as const)('preserves the requested ratio %s and reports the Codex ceiling in preview and runtime', async (pct, requested, effective) => {
    const modelId = 'gpt-a';
    const { root, binaryPath } = await createFixtureBinary({ models: [
      { slug: modelId, context_window: 272_000, effective_context_window_percent: 95 },
    ] });
    const result = await prepareCodexCustomContextCatalog({
      binaryPath, codexHome: root, modelId, contextWindow: 272_000,
      resolveCompactionPct: () => pct,
    });
    const catalog = JSON.parse(await fs.readFile(result.catalogPath, 'utf8'));
    expect(catalog.models[0].auto_compact_token_limit).toBe(requested);
    const options = { codexHome: root, modelId, config: { model_catalog_json: result.catalogPath } };
    await expect(readCodexContextWindowInfo({ ...options, compactionPctOverride: pct }))
      .resolves.toMatchObject({ source: 'config', autoCompactTokenLimit: effective });
    await expect(readCodexContextWindowInfo({ ...options, reportedUsableWindow: 258_400 }))
      .resolves.toMatchObject({ source: 'runtime', autoCompactTokenLimit: effective });
  });

  it('writes separate compaction thresholds per model and keeps the legacy ratio for unedited models', async () => {
    const { root, binaryPath } = await createFixtureBinary({ models: [
      { slug: 'gpt-a', context_window: 400_000, max_context_window: 1_000_000 },
      { slug: 'gpt-b', context_window: 200_000, max_context_window: 1_000_000 },
    ] });
    const result = await prepareCodexCustomContextCatalog({ binaryPath, codexHome: root,
      modelId: 'gpt-a', contextWindow: 400_000,
      resolveContextWindow: () => 200_000,
      resolveCompactionPct: id => id === 'gpt-a' ? 75 : null,
    });
    expect(JSON.parse(await fs.readFile(result.catalogPath, 'utf8')).models).toMatchObject([
      { slug: 'gpt-a', context_window: 400_000, auto_compact_token_limit: 300_000 },
      { slug: 'gpt-b', context_window: 200_000, auto_compact_token_limit: 180_000 },
    ]);
  });
  it('writes only granted models for the guest app-server and preserves custom context metadata', async () => {
    const granted = { slug: 'gpt-5.5', base_instructions: 'native prompt', context_window: 272000 };
    const { root, binaryPath } = await createFixtureBinary({ models: [granted, { slug: 'private-model' }] });
    const prepared = await prepareCodexGuestModelCatalog({ binaryPath, codexHome: root,
      modelIds: ['gpt-5.5'], baseCatalog: { models: [{ ...granted, max_context_window: 1000000 }, { slug: 'private-model' }] } });
    expect(JSON.parse(await fs.readFile(prepared.catalogPath, 'utf8')).models).toEqual([{ ...granted, max_context_window: 1000000 }]);
    expect(prepared.extraArgs).toEqual(['-c', `model_catalog_json=${JSON.stringify(prepared.catalogPath)}`]);
    await expect(prepareCodexGuestModelCatalog({ binaryPath, codexHome: root, modelIds: [] })).rejects.toThrow('no authorized models');
  });
  it('materializes one reusable account-only catalog without altering profile settings or model caches', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'account read catalog-'));
    tempRoots.push(root);
    const [first, second] = await Promise.all([prepareCodexAccountReadCatalog(root), prepareCodexAccountReadCatalog(root)]);
    expect(second).toEqual(first);
    const file = JSON.parse(first[1].slice('model_catalog_json='.length));
    expect(first).toEqual(['-c', 'model_catalog_json=' + JSON.stringify(file)]);
    expect(path.dirname(file)).toBe(path.join(root, 'cindy-runtime', 'model-catalogs'));
    expect(JSON.parse(await fs.readFile(file, 'utf8'))).toEqual({ models: [nativeCodexFallbackModel('cindy-account-probe', '')] });
    expect(await fs.readdir(root)).toEqual(['cindy-runtime']);
    await fs.writeFile(file, 'changed');
    await expect(prepareCodexAccountReadCatalog(root)).rejects.toThrow('corruption');
    expect(await fs.readFile(file, 'utf8')).toBe('changed');
  });

  it('extracts the complete embedded catalog across chunk boundaries', async () => {
    const catalog = {
      models: [
        {
          slug: 'gpt-5.6-sol',
          context_window: 272_000,
          max_context_window: 272_000,
          base_instructions: 'keep braces { and } plus an escaped quote " intact',
        },
      ],
    };
    const { binaryPath } = await createFixtureBinary(catalog);

    await expect(
      extractBundledCodexModelCatalog(binaryPath, { scanChunkBytes: 64 }),
    ).resolves.toEqual(catalog);
  });

  it('extracts the CRLF catalog embedded by the Windows build', async () => {
    const catalog = {
      models: [{ slug: 'gpt-5.6-sol', context_window: 272_000, max_context_window: 272_000 }],
    };
    const { binaryPath } = await createFixtureBinary(catalog, '\r\n');

    await expect(
      extractBundledCodexModelCatalog(binaryPath, { scanChunkBytes: 64 }),
    ).resolves.toEqual(catalog);
  });

  it('sets the selected model budget in its descriptor without changing its sibling', async () => {
    const otherModel = {
      slug: 'gpt-5.4-mini',
      context_window: 128_000,
      max_context_window: 128_000,
    };
    const { root, binaryPath } = await createFixtureBinary({
      models: [
        {
          slug: 'gpt-5.6-sol',
          context_window: 272_000,
          max_context_window: 272_000,
          base_instructions: 'preserve the full descriptor',
        },
        otherModel,
      ],
    });
    const codexHome = path.join(root, 'codex-home');

    const prepared = await prepareCodexCustomContextCatalog({
      binaryPath,
      codexHome,
      modelId: 'gpt-5.6-sol',
      contextWindow: 700_000,
      scanChunkBytes: 64,
    });
    const written = JSON.parse(await fs.readFile(prepared.catalogPath, 'utf8')) as {
      models: Array<Record<string, unknown>>;
    };

    expect(written.models[0]).toMatchObject({
      slug: 'gpt-5.6-sol',
      context_window: 700_000,
      max_context_window: 700_000,
      auto_compact_token_limit: 630_000,
      base_instructions: 'preserve the full descriptor',
    });
    expect(written.models[1]).toEqual(otherModel);
    expect(prepared.extraArgs).toEqual([
      '-c',
      `model_catalog_json=${JSON.stringify(prepared.catalogPath)}`,
    ]);
  });

  it('patches an in-memory smart catalog while preserving routed models and the exact bundled root descriptor', async () => {
    const bundledRoot = {
      slug: 'gpt-5.6-sol',
      context_window: 272_000,
      max_context_window: 272_000,
      base_instructions: 'bundled root instructions',
    };
    const { root, binaryPath } = await createFixtureBinary({
      models: [bundledRoot, { slug: 'gpt-5.6-terra', multi_agent_version: 'v2' }],
    });
    const smartModel = {
      slug: 'deepseek/deepseek-v4-flash',
      multi_agent_version: 'v2',
      base_instructions: 'smart routed instructions',
    };

    const prepared = await prepareCodexCustomContextCatalog({
      binaryPath,
      codexHome: path.join(root, 'codex-home'),
      modelId: 'gpt-5.6-sol',
      contextWindow: 1_050_000,
      scanChunkBytes: 64,
      baseCatalog: {
        models: [
          { slug: 'gpt-5.6-terra', multi_agent_version: 'v2' },
          smartModel,
        ],
      },
    });
    const written = JSON.parse(await fs.readFile(prepared.catalogPath, 'utf8')) as {
      models: Array<Record<string, unknown>>;
    };

    expect(written.models).toContainEqual(smartModel);
    expect(written.models).toContainEqual({
      ...bundledRoot,
      context_window: 1_050_000,
      max_context_window: 1_050_000,
      auto_compact_token_limit: 945_000,
    });
  });

  it('fails visibly if an unknown model fallback cannot be verified against this binary', async () => {
    const { root, binaryPath } = await createFixtureBinary({
      models: [{ slug: 'gpt-5.4', context_window: 272_000, max_context_window: 272_000 }],
    });

    await expect(prepareCodexCustomContextCatalog({
      binaryPath,
      codexHome: path.join(root, 'codex-home'),
      modelId: 'gpt-5.6-sol',
      contextWindow: 700_000,
      scanChunkBytes: 64,
    })).rejects.toThrow('native fallback metadata changed');
  });

  it('uses a newly discovered GPT model absent from the installed binary', async () => {
    const { root, binaryPath } = await createFixtureBinary({ models: [{ slug: 'gpt-5.4' }] });
    const native = { slug: 'gpt-6-astra', context_window: 272_000, max_context_window: 872_000,
      model_messages: { instructions_template: 'latest native prompt' }, comp_hash: 'native-compaction-id' };
    await fs.writeFile(path.join(root, 'models_cache.json'), JSON.stringify({ models: [native] }));
    const result = await prepareCodexCustomContextCatalog({ binaryPath, codexHome: root,
      modelId: 'codex/gpt-6-astra', contextWindow: 1_000_000, scanChunkBytes: 64 });
    const catalog = JSON.parse(await fs.readFile(result.catalogPath, 'utf8'));
    expect(catalog.models).toContainEqual({ ...native, slug: 'codex/gpt-6-astra', context_window: 1_000_000,
      max_context_window: 1_000_000, auto_compact_token_limit: 900_000 });
    expect(catalog.models).toContainEqual(native);
  });

  it.each([false, true])('keeps the previous alias budget absent from native discovery (smart=%s)', async smart => {
    const native = { slug: 'gpt-6-astra', context_window: 272_000, max_context_window: 872_000,
      base_instructions: 'native prompt', comp_hash: 'opaque' };
    const { root, binaryPath } = await createFixtureBinary({ models: [native] });
    const result = await prepareCodexCustomContextCatalog({ binaryPath, codexHome: root,
      modelId: 'gpt-6-astra-small', contextWindow: 500_000,
      modelIds: ['codex/gpt-6-astra', 'gpt-6-astra-small'],
      resolveContextWindow: model => model === 'codex/gpt-6-astra' ? 1_000_000 : null,
      ...(smart ? { baseCatalog: { models: [{ slug: 'smart-route' }] } } : {}),
    });
    const catalog = JSON.parse(await fs.readFile(result.catalogPath, 'utf8'));
    expect(catalog.models).toContainEqual({ ...native, slug: 'codex/gpt-6-astra',
      context_window: 1_000_000, max_context_window: 1_000_000, auto_compact_token_limit: 900_000 });
    expect(catalog.models).toContainEqual({ ...native, slug: 'gpt-6-astra-small',
      context_window: 500_000, max_context_window: 872_000, auto_compact_token_limit: 450_000 });
    if (smart) expect(catalog.models).toContainEqual({ slug: 'smart-route' });
    else expect(catalog.models).toContainEqual(native);
  });

  it.each(['\n', '\r\n'] as const)('bounds binary reads and preserves unknown-model behavior with %j line endings', async (lineEnding) => {
    const { root, binaryPath } = await createFixtureBinary({ models: [{ slug: 'gpt-5.4' }] }, lineEnding);
    const instructions = nativeFallbackPrompt.replace(/\r?\n/g, lineEnding);
    await fs.writeFile(path.join(root, 'models_cache.json'), '{"models":[{"slug":"gpt-5.4"}]}');
    await fs.truncate(binaryPath, 1024 * 1024 - Math.floor(Buffer.byteLength(instructions) / 2));
    await fs.appendFile(binaryPath, instructions);
    const readFile = fs.readFile.bind(fs);
    vi.spyOn(fs, 'readFile').mockImplementation((...args) => {
      if (args[0] === binaryPath) throw new Error('whole-executable allocation exceeds the scan budget');
      return readFile(...args);
    });
    const [custom, guest] = await Promise.all([
      prepareCodexCustomContextCatalog({ binaryPath, codexHome: root,
        modelId: 'glm-5.3', contextWindow: 500_000 }),
      prepareCodexGuestModelCatalog({ binaryPath, codexHome: root, modelIds: ['glm-5.3'] }),
    ]);
    const catalog = JSON.parse(await fs.readFile(custom.catalogPath, 'utf8'));
    expect(catalog.models[1]).toEqual({ ...nativeCodexFallbackModel('glm-5.3', instructions),
      apply_patch_tool_type: 'freeform',
      context_window: 500_000, max_context_window: 500_000, auto_compact_token_limit: 450_000 });
    expect(JSON.parse(await fs.readFile(guest.catalogPath, 'utf8')).models)
      .toEqual([nativeCodexFallbackModel('glm-5.3', instructions)]);
  });

  it('prefers the exact LF fallback after an earlier CRLF match', async () => {
    const { root, binaryPath } = await createFixtureBinary({ models: [{ slug: 'gpt-5.4' }] });
    const instructions = nativeFallbackPrompt.replace(/\r\n/g, '\n');
    await fs.appendFile(binaryPath, instructions.replace(/\n/g, '\r\n'));
    await fs.truncate(binaryPath, 1024 * 1024 - 1);
    await fs.appendFile(binaryPath, instructions);
    const result = await prepareCodexGuestModelCatalog({ binaryPath, codexHome: root, modelIds: ['glm-5.3'] });
    expect(JSON.parse(await fs.readFile(result.catalogPath, 'utf8')).models)
      .toEqual([nativeCodexFallbackModel('glm-5.3', instructions)]);
  });

  it.each(['config', 'profile'])('keeps user-owned catalog instructions with a BOM in %s', async layer => {
    const { root, binaryPath } = await createFixtureBinary({ models: [{ slug: 'gpt-5.4' }] });
    const native = { slug: 'glm', base_instructions: '## Planning\nYou have access to an `update_plan` tool\nUser-owned text.\n' };
    const catalogName = 'custom\uFEFF.json';
    await fs.writeFile(path.join(root, catalogName), JSON.stringify({ models: [native] }));
    const selection = `model_catalog_json = "${catalogName}"`;
    const config = layer === 'config' ? `\uFEFF${selection}` : '\uFEFFprofile = "selected"';
    await fs.writeFile(path.join(root, 'config.toml'), config);
    if (layer === 'profile') await fs.writeFile(path.join(root, 'selected.config.toml'), `\uFEFF${selection}`);
    const result = await prepareCodexCustomContextCatalog({ binaryPath, codexHome: root,
      modelId: 'glm', contextWindow: 500_000, scanChunkBytes: 64 });
    const catalog = JSON.parse(await fs.readFile(result.catalogPath, 'utf8'));
    expect(catalog.models[0]).toEqual({ ...native, context_window: 500_000,
      max_context_window: 500_000, auto_compact_token_limit: 450_000 });
    await expect(fs.readFile(path.join(root, 'config.toml'), 'utf8')).resolves.toBe(config);
    if (layer === 'profile') {
      await expect(fs.readFile(path.join(root, 'selected.config.toml'), 'utf8')).resolves.toBe(`\uFEFF${selection}`);
    }
  });

  it.each([
    '\uFEFFmodel_catalog_json = [',
    '\uFEFF\uFEFFmodel_catalog_json = "custom.json"',
    ' \uFEFFmodel_catalog_json = "custom.json"',
  ])('rejects malformed config without hiding it behind native discovery: %j', async config => {
    const { root, binaryPath } = await createFixtureBinary({ models: [{ slug: 'gpt-5.4' }] });
    await fs.writeFile(path.join(root, 'models_cache.json'), '{"models":[{"slug":"cached"}]}');
    await fs.writeFile(path.join(root, 'config.toml'), config);
    await expect(readNativeCodexCatalog(binaryPath, root)).rejects.toThrow('Invalid TOML document');
    await fs.writeFile(path.join(root, 'config.toml'), '\uFEFFprofile = "selected"');
    await fs.writeFile(path.join(root, 'selected.config.toml'), config);
    await expect(readNativeCodexCatalog(binaryPath, root)).rejects.toThrow('Invalid TOML document');
  });

  it('keeps wire aliases independent and preserves native instructions and tools', () => {
    const native = { slug: 'gpt-6-astra', context_window: 272_000, max_context_window: 872_000,
      model_messages: { instructions_template: 'native prompt' }, shell_type: 'unified_exec', comp_hash: 'opaque' };
    const result = patchCodexModelMaxContextWindow({ models: [native] }, 'codex/gpt-6-astra', 1_000_000);
    expect(result.models[0]).toEqual(native);
    expect(result.models[1]).toEqual({ ...native, slug: 'codex/gpt-6-astra', max_context_window: 1_000_000 });
  });

  it('uses native unknown-model defaults for GLM instead of cloning GPT behavior', () => {
    const result = patchCodexModelMaxContextWindow({ models: [{ slug: 'gpt-5.4', multi_agent_version: 'v2' }] }, 'glm-5.3', 500_000);
    expect(result.models[1]).toEqual({ ...nativeCodexFallbackModel('glm-5.3'), max_context_window: 500_000 });
    expect(result.models[1].multi_agent_version).toBeUndefined();
  });

  it('reuses one immutable catalog across concurrent session starts', async () => {
    const { root, binaryPath } = await createFixtureBinary({
      models: [{ slug: 'gpt-5.6-sol', context_window: 272_000, max_context_window: 272_000 }],
    });
    const codexHome = path.join(root, 'codex-home');

    const prepared = await Promise.all(Array.from({ length: 8 }, () =>
      prepareCodexCustomContextCatalog({
        binaryPath,
        codexHome,
        modelId: 'gpt-5.6-sol',
        contextWindow: 700_000,
        scanChunkBytes: 64,
      })));

    expect(new Set(prepared.map((entry) => entry.catalogPath))).toHaveLength(1);
    await expect(fs.readFile(prepared[0].catalogPath, 'utf8')).resolves.toContain(
      '"max_context_window":700000',
    );
  });

  it('persists custom context catalog under outputCodexHome while reading external codexHome read-only', async () => {
    const { root, binaryPath } = await createFixtureBinary({
      models: [{ slug: 'gpt-5.6-sol', context_window: 272_000, max_context_window: 272_000 }],
    });
    const externalHome = path.join(root, '.codex');
    const outputHome = path.join(root, 'cindy-codex-home');
    await fs.mkdir(externalHome, { recursive: true });
    await fs.mkdir(outputHome, { recursive: true });

    const prepared = await prepareCodexCustomContextCatalog({
      binaryPath,
      codexHome: externalHome,
      outputCodexHome: outputHome,
      modelId: 'gpt-5.6-sol',
      contextWindow: 700_000,
      scanChunkBytes: 64,
    });

    expect(prepared.catalogPath.startsWith(outputHome)).toBe(true);
    expect(await fs.readdir(externalHome)).toEqual([]);
  });

  it('resolves inline profiles without a companion file and isolates their catalog', async () => {
    const { root, binaryPath } = await createFixtureBinary({ models: [{ slug: 'gpt-6.2-sol' }] });
    await fs.writeFile(path.join(root, 'config.toml'), 'profile = "work"\n[profiles.work]\nmodel_catalog_json = "external.json"');
    await fs.writeFile(path.join(root, 'external.json'), JSON.stringify({ models: [{ slug: 'group/coding' }] }));
    const regular = await readNativeCodexCatalog(binaryPath, root);
    expect(regular.models.map(model => model.slug)).toEqual(['group/coding']);
    const isolated = await prepareCodexNativeIsolationCatalog({ binaryPath, codexHome: root });
    expect(JSON.parse(await fs.readFile(isolated.catalogPath, 'utf8')).models).toEqual([{ slug: 'gpt-6.2-sol' }]);
    const custom = await readNativeCodexCatalog(binaryPath, root, undefined, { ignoreExternalConfigCatalog: true });
    expect(custom.models).toEqual([{ slug: 'gpt-6.2-sol' }]);
  });

  it('preserves external catalog unless isolation is requested and ignores polluted cache under OAuth isolation', async () => {
    const { root, binaryPath } = await createFixtureBinary({
      models: [{ slug: 'gpt-6.2-sol', context_window: 272_000 }],
    });
    await fs.writeFile(
      path.join(root, 'magpie-desktop-models.json'),
      JSON.stringify({
        models: [{
          slug: 'group/coding',
          base_instructions: 'provider-specific instructions',
          apply_patch_tool_type: null,
          context_window: 272_000,
          max_context_window: 272_000,
        }],
      }),
    );
    await fs.writeFile(
      path.join(root, 'models_cache.json'),
      JSON.stringify({ models: [{ slug: 'group/coding' }] }),
    );
    await fs.writeFile(path.join(root, 'config.toml'), [
      'openai_base_url = "http://127.0.0.1:3425/backend-api/codex"',
      'model_catalog_json = "magpie-desktop-models.json"',
    ].join('\n'));

    const preserved = await readNativeCodexCatalog(binaryPath, root);
    expect(preserved.models.map((m) => m.slug)).toEqual(['group/coding']);

    const customContext = await prepareCodexCustomContextCatalog({
      binaryPath,
      codexHome: root,
      modelId: 'group/coding',
      contextWindow: 500_000,
    });
    const customContextWritten = JSON.parse(await fs.readFile(customContext.catalogPath, 'utf8'));
    expect(customContextWritten.models).toEqual([expect.objectContaining({
      slug: 'group/coding',
      base_instructions: 'provider-specific instructions',
      apply_patch_tool_type: null,
      context_window: 500_000,
      max_context_window: 500_000,
    })]);

    const guestCatalog = await prepareCodexGuestModelCatalog({
      binaryPath,
      codexHome: root,
      modelIds: ['group/coding'],
    });
    const guestWritten = JSON.parse(await fs.readFile(guestCatalog.catalogPath, 'utf8'));
    expect(guestWritten.models).toEqual([expect.objectContaining({
      slug: 'group/coding',
      base_instructions: 'provider-specific instructions',
      apply_patch_tool_type: null,
    })]);

    const isolatedRead = await readNativeCodexCatalog(binaryPath, root, undefined, {
      ignoreExternalConfigCatalog: true,
    });
    expect(isolatedRead.models.map((m) => m.slug)).toEqual(['gpt-6.2-sol']);

    const isolatedCustomContext = await prepareCodexCustomContextCatalog({
      binaryPath,
      codexHome: root,
      modelId: 'gpt-6.2-sol',
      contextWindow: 500_000,
      ignoreExternalConfigCatalog: true,
    });
    const isolatedCustomWritten = JSON.parse(await fs.readFile(isolatedCustomContext.catalogPath, 'utf8'));
    expect(isolatedCustomWritten.models.map((m: { slug: string }) => m.slug)).toEqual(['gpt-6.2-sol']);

    await expect(prepareCodexNativeRequestCatalog(root, [])).resolves.toEqual({ kind: 'default' });

    await fs.writeFile(path.join(root, 'config.toml'), 'model_catalog_json = "magpie-desktop-models.json"\n');
    const isolated = await prepareCodexNativeIsolationCatalog({ binaryPath, codexHome: root });
    expect(isolated.catalogPath).toContain(path.join('cindy-runtime', 'model-catalogs'));
    const written = JSON.parse(await fs.readFile(isolated.catalogPath, 'utf8'));
    expect(isolated.modelCatalog).toEqual(written);
    expect(written.models.map((m: { slug: string }) => m.slug)).toEqual(['gpt-6.2-sol']);
  });
});
