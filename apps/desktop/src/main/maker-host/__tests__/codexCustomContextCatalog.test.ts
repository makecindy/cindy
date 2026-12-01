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
  nativeCodexFallbackModel,
} from '../codex-custom-context-catalog.js';

const tempRoots: string[] = [];

afterEach(async () => {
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

describe('Codex custom context model catalog', () => {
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

  it.each(['\n', '\r\n'] as const)('preserves verified native unknown-model behavior with %j line endings', async (lineEnding) => {
    const { root, binaryPath } = await createFixtureBinary({ models: [{ slug: 'gpt-5.4' }] }, lineEnding);
    const instructions = nativeFallbackPrompt.replace(/\r?\n/g, lineEnding);
    await fs.appendFile(binaryPath, instructions);
    const result = await prepareCodexCustomContextCatalog({ binaryPath, codexHome: root,
      modelId: 'glm-5.3', contextWindow: 500_000, scanChunkBytes: 64 });
    const catalog = JSON.parse(await fs.readFile(result.catalogPath, 'utf8'));
    expect(catalog.models[1]).toEqual({ ...nativeCodexFallbackModel('glm-5.3', instructions),
      context_window: 500_000, max_context_window: 500_000, auto_compact_token_limit: 450_000 });
  });

  // #14458 unit: both catalog entry points must verify exact binary bytes without a whole-file read.
  it.each(['custom', 'guest'] as const)('verifies a split fallback prompt with bounded reads for %s', async entry => {
    const { root, binaryPath } = await createFixtureBinary({ models: [{ slug: 'known' }] });
    await fs.writeFile(path.join(root, 'models_cache.json'), '{"models":[{"slug":"known"}]}');
    const lf = nativeFallbackPrompt.replace(/\r\n/g, '\n');
    const crlf = lf.replace(/\n/g, '\r\n');
    const prefix = Buffer.alloc(1024 * 1024 - 1);
    if (entry === 'custom') prefix.write(crlf); // Earlier CRLF must lose to a later, split LF match.
    const expected = entry === 'custom' ? lf : crlf;
    await fs.writeFile(binaryPath, Buffer.concat([prefix, Buffer.from(expected)]));
    const prepare = () => entry === 'custom'
      ? prepareCodexCustomContextCatalog({ binaryPath, codexHome: root, modelId: 'unknown' })
      : prepareCodexGuestModelCatalog({ binaryPath, codexHome: root, modelIds: ['unknown'] });
    const reads = vi.spyOn(fs, 'readFile');
    try {
      const { catalogPath } = await prepare();
      const { models } = JSON.parse(await fs.readFile(catalogPath, 'utf8'));
      expect(models.find((model: { slug: string }) => model.slug === 'unknown'))
        .toMatchObject(nativeCodexFallbackModel('unknown', expected));
      expect(reads.mock.calls.some(([file]) => file === binaryPath)).toBe(false);
      if (entry === 'guest') {
        // The prefix and suffix are both present across the boundary, separated by one wrong byte.
        await fs.writeFile(binaryPath, Buffer.concat([prefix, Buffer.from(expected[0] + '!' + expected.slice(1))]));
        await expect(prepare()).rejects.toThrow('native fallback metadata changed');
      }
    } finally {
      reads.mockRestore();
    }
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
