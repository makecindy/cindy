import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';
import nativeFallbackPrompt from '../codex-native-fallback-prompt.md?raw';

import {
  extractBundledCodexModelCatalog,
  prepareCodexCustomContextCatalog,
  prepareCodexGuestModelCatalog,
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

// The native Responses request requires service_tiers, even when old
// picker metadata or another installed catalog advertises Fast.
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

// #14827: invalid or unwritable launches must never look like a default catalog.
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
  // Unit #12727: both persisted launch catalogs previously required a patch tool
  // absent from native unknown-model metadata. Check the generated contract,
  // stable content-addressed output, and untouched known-model capabilities.
  it.each(['\n', '\r\n'] as const)('adapts only generated fallback editing guidance (%j)', async lineEnding => {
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
    const guest = await prepareCodexGuestModelCatalog({ binaryPath, codexHome: root, modelIds: ['unknown-model'] });
    const generated = JSON.parse(await fs.readFile(guest.catalogPath, 'utf8')).models[0];
    expect(custom.models[1].base_instructions).toBe(generated.base_instructions);
    expect(generated).not.toHaveProperty('apply_patch_tool_type');
    expect(generated).toMatchObject({ shell_type: 'unified_exec', experimental_supported_tools: [] });
    expect(generated.base_instructions).toContain('Follow the current tool declarations');
    expect(generated.base_instructions).toContain('only when declared there');
    expect(generated.base_instructions).toContain('shell command `apply_patch`');
    expect(generated.base_instructions).not.toContain('Use the `apply_patch` tool to edit files (NEVER');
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
  // Unit: a guest's native Codex children used the unfiltered binary catalog.
  // One granted model must keep native metadata while the ungranted sibling
  // disappears from the actual model_catalog_json passed to app-server.
  it('writes only granted models for the guest app-server and preserves custom context metadata', async () => {
    const granted = { slug: 'gpt-5.5', base_instructions: 'native prompt', context_window: 272000 };
    const { root, binaryPath } = await createFixtureBinary({ models: [granted, { slug: 'private-model' }] });
    const prepared = await prepareCodexGuestModelCatalog({ binaryPath, codexHome: root,
      modelIds: ['gpt-5.5'], baseCatalog: { models: [{ ...granted, max_context_window: 1000000 }, { slug: 'private-model' }] } });
    expect(JSON.parse(await fs.readFile(prepared.catalogPath, 'utf8')).models).toEqual([{ ...granted, max_context_window: 1000000 }]);
    expect(prepared.extraArgs).toEqual(['-c', `model_catalog_json=${JSON.stringify(prepared.catalogPath)}`]);
    await expect(prepareCodexGuestModelCatalog({ binaryPath, codexHome: root, modelIds: [] })).rejects.toThrow('no authorized models');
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

  // Unit: cold resume previously omitted an old wire alias absent from native
  // discovery, hiding its larger saved budget. Exercise the persisted spawn catalog,
  // including the smart Subagent base, while leaving the native sibling untouched.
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

  // #14458 unit: real custom/guest catalog preparation must preserve exact native
  // metadata with a prompt crossing the scan boundary, without reading the whole
  // executable into memory. Previous tiny fixtures never exercised that budget.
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
      context_window: 500_000, max_context_window: 500_000, auto_compact_token_limit: 450_000 });
    expect(JSON.parse(await fs.readFile(guest.catalogPath, 'utf8')).models)
      .toEqual([nativeCodexFallbackModel('glm-5.3', instructions)]);
  });

  // #14458 unit: the old whole-file search preferred LF even when CRLF appeared
  // first. Streaming must preserve that observable catalog content across chunks.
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

  // #11025 unit: configured catalog selection must survive a BOM in either TOML
  // layer without rewriting config or stripping a valid BOM inside a string.
  // Previous catalog tests only supplied BOM-less files.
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

  // #11025 unit: only one BOM at offset zero is tolerated. A malformed explicit
  // catalog config must still fail, never fall back to cached/bundled models.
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
});
