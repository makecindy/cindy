const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const expoTransformer = require('@expo/metro-config/babel-transformer');

const LUCIDE_REWRITE_CACHE_SALT = 'cindy-lucide-subpath-v2';
let cachedLucideExportInfo = null;

function loadLucideExportInfo() {
  if (cachedLucideExportInfo) return cachedLucideExportInfo;
  const barrelPath = require.resolve('lucide-react-native/dist/esm/lucide-react-native.js', {
    paths: [__dirname, path.resolve(__dirname, '../..')],
  });
  const source = fs.readFileSync(barrelPath, 'utf8');
  const map = new Map();
  const exportRe = /export\s*\{([^}]+)\}\s*from\s*['"](\.\/[^'"]+)['"]/g;
  for (const match of source.matchAll(exportRe)) {
    const target = `lucide-react-native/dist/esm/${match[2].slice(2)}`;
    for (const part of match[1].split(',')) {
      const aliasMatch = /default\s+as\s+([A-Za-z0-9_$]+)/.exec(part);
      if (aliasMatch) {
        map.set(aliasMatch[1], target);
      }
    }
  }
  if (map.size === 0) {
    throw new Error(`Failed to parse lucide-react-native barrel exports from ${barrelPath}`);
  }
  const barrelHash = crypto.createHash('sha256').update(source).digest('hex').slice(0, 16);
  cachedLucideExportInfo = { map, barrelHash };
  return cachedLucideExportInfo;
}

function loadLucideExportMap() {
  return loadLucideExportInfo().map;
}

function readSpecifierName(node) {
  if (node.type === 'Identifier') return node.name;
  if (node.type === 'StringLiteral') return node.value;
  return null;
}

function createLucideBarrelRewritePlugin(exportMap = loadLucideExportMap()) {
  return function lucideBarrelRewritePlugin({ types: t }) {
    return {
      visitor: {
        ImportDeclaration(importPath) {
          const { node } = importPath;
          if (node.source.value !== 'lucide-react-native') return;
          if (node.importKind === 'type') return;
          const rewritten = [];
          const kept = [];
          for (const spec of node.specifiers) {
            const importedName =
              spec.type === 'ImportSpecifier' && spec.importKind !== 'type'
                ? readSpecifierName(spec.imported)
                : null;
            if (importedName) {
              const target = exportMap.get(importedName);
              if (target) {
                rewritten.push(
                  t.importDeclaration(
                    [t.importDefaultSpecifier(t.identifier(spec.local.name))],
                    t.stringLiteral(target),
                  ),
                );
                continue;
              }
            }
            kept.push(spec);
          }
          if (rewritten.length === 0) return;
          if (kept.length > 0) {
            rewritten.push(t.importDeclaration(kept, t.stringLiteral('lucide-react-native')));
          }
          importPath.replaceWithMultiple(rewritten);
        },
        ExportNamedDeclaration(exportPath) {
          const { node } = exportPath;
          if (!node.source || node.source.value !== 'lucide-react-native') return;
          if (node.exportKind === 'type') return;
          const rewritten = [];
          const kept = [];
          for (const spec of node.specifiers) {
            const localName =
              spec.type === 'ExportSpecifier' && spec.exportKind !== 'type'
                ? readSpecifierName(spec.local)
                : null;
            if (localName) {
              const target = exportMap.get(localName);
              if (target) {
                rewritten.push(
                  t.exportNamedDeclaration(
                    null,
                    [t.exportSpecifier(t.identifier('default'), spec.exported)],
                    t.stringLiteral(target),
                  ),
                );
                continue;
              }
            }
            kept.push(spec);
          }
          if (rewritten.length === 0) return;
          if (kept.length > 0) {
            rewritten.push(
              t.exportNamedDeclaration(null, kept, t.stringLiteral('lucide-react-native')),
            );
          }
          exportPath.replaceWithMultiple(rewritten);
        },
      },
    };
  };
}

const lucideRewritePlugin = createLucideBarrelRewritePlugin();

module.exports = {
  ...expoTransformer,
  getCacheKey(options) {
    const base = typeof expoTransformer.getCacheKey === 'function'
      ? expoTransformer.getCacheKey(options)
      : '';
    const { barrelHash } = loadLucideExportInfo();
    return `${base}:${LUCIDE_REWRITE_CACHE_SALT}:${barrelHash}`;
  },
  transform(input) {
    const previousNodeEnv = process.env.NODE_ENV;
    const previousBabelEnv = process.env.BABEL_ENV;
    const mode = input.options.dev ? 'development' : 'production';
    process.env.NODE_ENV = mode;
    process.env.BABEL_ENV = mode;
    const nextInput =
      typeof input.src === 'string' && input.src.includes('lucide-react-native')
        ? { ...input, plugins: [lucideRewritePlugin, ...(input.plugins ?? [])] }
        : input;
    try {
      return expoTransformer.transform(nextInput);
    } finally {
      if (previousNodeEnv === undefined) delete process.env.NODE_ENV;
      else process.env.NODE_ENV = previousNodeEnv;
      if (previousBabelEnv === undefined) delete process.env.BABEL_ENV;
      else process.env.BABEL_ENV = previousBabelEnv;
    }
  },
  loadLucideExportMap,
  createLucideBarrelRewritePlugin,
};
