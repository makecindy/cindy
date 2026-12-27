import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const ts = createRequire(import.meta.url)('typescript');
const src = new URL('../src/', import.meta.url);
const revision = 'v3.16.0';
const output = new URL(`../author/${revision}/`, import.meta.url);
const publicUrl = `https://raw.githubusercontent.com/makecindy/cindy/main/packages/plugin-protocol/author/${revision}/`;
const publishedDeclaration = fileURLToPath(new URL('../author/v3.1.0/ghost.d.ts', import.meta.url));
const program = ts.createProgram([
  ...['manifest.ts', 'recommendations.ts'].map(file => fileURLToPath(new URL(file, src))),
  publishedDeclaration,
], {
  module: ts.ModuleKind.Node16,
  strict: true,
  target: ts.ScriptTarget.ES2022,
  types: [],
});
const checker = program.getTypeChecker();
const publishedModule = checker.getSymbolAtLocation(program.getSourceFile(publishedDeclaration));
const publishedTypes = new Map(checker.getExportsOfModule(publishedModule)
  .map(symbol => [symbol.name, checker.getDeclaredTypeOfSymbol(symbol)]));
const source = file => program.getSourceFile(fileURLToPath(new URL(file, src)));
const exported = (file, name) => checker.getExportsOfModule(checker.getSymbolAtLocation(source(file)))
  .find(symbol => symbol.name === name);
const declared = (file, name) => checker.getDeclaredTypeOfSymbol(exported(file, name));
const declaration = (file, name) => {
  for (const statement of source(file).statements) {
    if (!ts.isVariableStatement(statement)) continue;
    const found = statement.declarationList.declarations.find(node => node.name.getText() === name);
    if (found) return found;
  }
  throw new Error(`Missing source declaration ${file}:${name}`);
};
const number = (file, name) => {
  const type = checker.getTypeAtLocation(declaration(file, name).name);
  if (!type.isNumberLiteral()) throw new Error(`${name} must have a literal numeric type`);
  return type.value;
};
const regexp = (file, name) => {
  const literal = declaration(file, name).initializer.text;
  return literal.slice(1, literal.lastIndexOf('/'));
};

const definitions = new Map();
function reference(name, type) {
  if (!definitions.has(name)) {
    definitions.set(name, undefined);
    definitions.set(name, shape(type, false, publishedTypes.get(name)));
  }
  return { ref: name };
}

function shape(type, useName = true, publishedType) {
  const flags = type.flags;
  if (flags & (ts.TypeFlags.Unknown | ts.TypeFlags.Any)) return { type: 'unknown' };
  if (flags & ts.TypeFlags.Never) return { type: 'never' };
  if (flags & ts.TypeFlags.Null) return { value: null };
  if (flags & ts.TypeFlags.BooleanLiteral) return { value: type.intrinsicName === 'true' };
  if (type.isLiteral()) return { value: type.value };
  if (flags & ts.TypeFlags.String) return { type: 'string' };
  if (flags & ts.TypeFlags.Number) return { type: 'number' };
  if (flags & ts.TypeFlags.Boolean) return { type: 'boolean' };
  if (type.isUnion()) {
    const variants = type.types.filter(member => !(member.flags & ts.TypeFlags.Undefined)).map(member => shape(member, true, publishedType));
    return variants.length === 1 ? variants[0] : { variants };
  }
  if (checker.isArrayType(type)) return {
    items: shape(checker.getTypeArguments(type)[0], true,
      publishedType && checker.isArrayType(publishedType) ? checker.getTypeArguments(publishedType)[0] : undefined),
  };
  if (type.isIntersection() || flags & ts.TypeFlags.Object) {
    const name = (type.aliasSymbol ?? type.symbol)?.name;
    if (useName && name?.startsWith('Ghost')) return reference(name, type);
    return {
      fields: Object.fromEntries(checker.getPropertiesOfType(type).map(property => {
        const publishedProperty = publishedType && checker.getPropertyOfType(publishedType, property.name);
        const propertyType = checker.getTypeOfSymbol(property);
        const previousType = publishedProperty && checker.getNonNullableType(checker.getTypeOfSymbol(publishedProperty));
        return [property.name, {
          shape: shape(propertyType, true, previousType),
          optional: (property.flags & ts.SymbolFlags.Optional) !== 0,
          description: (ts.displayPartsToString(property.getDocumentationComment(checker))
            || (publishedProperty ? ts.displayPartsToString(publishedProperty.getDocumentationComment(checker)) : '')).replaceAll('\r\n', '\n'),
        }];
      })),
      index: type.getStringIndexType() ? shape(type.getStringIndexType()) : undefined,
    };
  }
  throw new Error(`Unsupported public manifest type: ${checker.typeToString(type)}`);
}

const manifest = shape(declared('manifest.ts', 'GhostManifest'), false, publishedTypes.get('GhostManifest'));
const authorField = (fieldShape, optional = true, description = '') => ({ shape: fieldShape, optional, description });
manifest.fields.schemaVersion = authorField({ value: number('manifest.ts', 'GHOST_MANIFEST_SCHEMA_VERSION') }, false);
manifest.fields.minCindyVersion.optional = false;
manifest.fields.minCindyVersion.description = 'Minimum Cindy version, in SemVer format. Required for new v3 packages.';
manifest.fields.kind.optional = true;
manifest.fields.slots = authorField({ type: 'never' });
manifest.fields.subscribe.shape = reference('GhostSubscribeNeeds', declared('manifest.ts', 'GhostSubscribeNeeds'));
const subscription = definitions.get('GhostSubscribeNeeds');
subscription.fields.topics.shape = { items: { type: 'string' } };
subscription.fields.hooks.shape = { items: { type: 'string' } };
subscription.index = { type: 'unknown' };
manifest.fields.githubRelease.shape = { type: 'string' };
manifest.fields.mcpApps.shape = reference('GhostMcpApps', declared('toolUi.ts', 'GhostMcpApps'));
definitions.get('GhostUiResource').fields.browserFeatures.description = 'Local Desktop execution features enabled for this resource.';
manifest.fields.recommendations.shape = { items: reference('GhostRecommendation', declared('recommendations.ts', 'GhostRecommendation')) };
const cindy = definitions.get('GhostCindyNeeds');
for (const field of Object.values(cindy.fields)) {
  if (field.shape.items) field.shape = { items: { type: 'string' } };
}
cindy.index = { type: 'unknown' };
definitions.get('GhostNetworkNeeds').fields.hosts.optional = true;
definitions.get('GhostSecretDecl').fields.inject.description = '注入位置声明(必填:没有注入位置的凭证无处可用)。\n'
  + `同一凭证要进多个请求头时写成 1–${number('manifest.ts', 'GHOST_SECRET_INJECT_MAX')} 项的数组,每项按自己的 hosts 注入,请求头名不得重复;`
  + 'oidc-token / gh-cli 只能写单个对象。旧版 Cindy 不认数组写法。';
definitions.get('GhostSetupGroup').fields.anyOf.shape.items = {
  variants: [
    { template: '`secret:${string}` | `connection:${string}`', pattern: '^(?:secret|connection):.+$' },
    { fields: { kv: authorField({ type: 'string' }, false), label: authorField({ type: 'string' }, false) } },
  ],
};

function declarationType(node, depth) {
  if (node.ref) return node.ref;
  if (node.template) return node.template;
  if ('value' in node) return JSON.stringify(node.value);
  if (node.type) return node.type;
  if (node.variants) return node.variants.map(variant => declarationType(variant, depth)).join(' | ');
  if (node.items) return `Array<${declarationType(node.items, depth)}>`;
  const lines = [];
  const pad = '  '.repeat(depth + 1);
  for (const [name, field] of Object.entries(node.fields)) {
    const key = /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(name) ? name : JSON.stringify(name);
    if (field.description) {
      const comment = field.description.replaceAll('*/', '* /').split('\n')
        .map(line => line.trimEnd()).map(line => line ? ` ${line}` : '').join(`\n${pad} *`);
      lines.push(`${pad}/**${comment} */`);
    }
    lines.push(`${pad}${key}${field.optional ? '?' : ''}: ${declarationType(field.shape, depth + 1)};`);
  }
  if (node.index) lines.push(`${pad}[key: string]: ${declarationType(node.index, depth + 1)};`);
  return `{\n${lines.join('\n')}\n${'  '.repeat(depth)}}`;
}

function jsonSchema(node) {
  if (node.ref) return { $ref: `#/definitions/${node.ref}` };
  if (node.template) return { type: 'string', pattern: node.pattern };
  if ('value' in node) return { const: node.value };
  if (node.type === 'unknown') return {};
  if (node.type === 'never') return false;
  if (node.type) return { type: node.type };
  if (node.variants) return { anyOf: node.variants.map(jsonSchema) };
  if (node.items) return { type: 'array', items: jsonSchema(node.items) };
  const required = Object.entries(node.fields).filter(([, field]) => !field.optional).map(([name]) => name);
  return {
    type: 'object',
    ...(required.length ? { required } : {}),
    ...(Object.keys(node.fields).length ? { properties: Object.fromEntries(Object.entries(node.fields)
      .map(([name, field]) => {
        const schema = jsonSchema(field.shape);
        if (!field.description || schema === false) return [name, schema];
        return [name, '$ref' in schema ? { description: field.description, allOf: [schema] } : { description: field.description, ...schema }];
      })) } : {}),
    ...(node.index ? { additionalProperties: jsonSchema(node.index) } : {}),
  };
}

const schema = {
  $schema: 'http://json-schema.org/draft-07/schema#',
  $id: `${publicUrl}ghost.schema.json`,
  title: 'Cindy ghost.json (v3)',
  ...jsonSchema(manifest),
  definitions: Object.fromEntries([...definitions].map(([name, value]) => [name, jsonSchema(value)])),
};

const nonblank = maxLength => ({ type: 'string', pattern: '\\S', maxLength });
const windowsName = regexp('manifest.ts', 'WINDOWS_RESERVED_NAME_RE').slice(1, -1)
  .replace(/[a-z]/g, value => `[${value}${value.toUpperCase()}]`);
const segment = regexp('internal/ghostPath.ts', 'GHOST_PATH_SEGMENT_RE').slice(1, -1);
const path = { type: 'string', maxLength: 256, pattern: `^${segment}(?:/${segment})*$`, not: { pattern: `(?:^|/)${windowsName}(?:/|$)` } };
const filename = extension => ({ ...path, allOf: [{ pattern: `\\.(?:${extension})$` }] });
Object.assign(schema.definitions.GhostUiResource.properties.assetRoot, path, {
  allOf: [{ not: { pattern: '\\.(?:/|$)' } }],
});
const maxSummary = number('manifest.ts', 'GHOST_MANIFEST_SUMMARY_MAX_CHARS');
const semverPart = '(?:0|[1-9][0-9]*)';
const prereleasePart = `(?:${semverPart}|[0-9]*[a-zA-Z-][0-9a-zA-Z-]*)`;
Object.assign(schema.properties, {
  id: { type: 'string', pattern: regexp('manifest.ts', 'GHOST_ID_RE'), not: { pattern: `^${windowsName}$` } },
  name: nonblank(64),
  author: nonblank(64),
  version: nonblank(32),
  minCindyVersion: { type: 'string', maxLength: 32, pattern: `^${semverPart}\\.${semverPart}\\.${semverPart}(?:-${prereleasePart}(?:\\.${prereleasePart})*)?(?:\\+[0-9A-Za-z-]+(?:\\.[0-9A-Za-z-]+)*)?$` },
  description: nonblank(maxSummary),
  whenToUse: nonblank(maxSummary),
  entry: path,
  settingsHtml: path,
  settingsHeight: { type: 'number', minimum: 160, maximum: 800 },
  icon: filename('[pP][nN][gG]|[jJ][pP][eE]?[gG]|[wW][eE][bB][pP]|[gG][iI][fF]'),
  command: { type: 'string', minLength: 1, maxLength: 32, pattern: '^[^\\s/]+$' },
});
Object.assign(schema.properties.tools, { minItems: 1, maxItems: number('internal/toolsLimit.ts', 'GHOST_TOOLS_MAX') });
Object.assign(schema.properties.subscribe, { minProperties: 1 });
schema.definitions.GhostUiResource.properties.browserFeatures.uniqueItems = true;
for (const dimension of ['width', 'height']) {
  Object.assign(schema.definitions.GhostComposerPet.properties[dimension], { type: 'integer', minimum: 24, maximum: 96 });
}
const pet = schema.definitions.GhostComposerPet.properties;
Object.assign(pet.overhang, { type: 'integer', minimum: 0, maximum: 24 });
Object.assign(pet.hitArea, { minItems: 3, maxItems: 24 });
for (const axis of ['x', 'y']) Object.assign(pet.hitArea.items.properties[axis], { type: 'integer', minimum: 0, maximum: 96 });
Object.assign(pet.menu, { minItems: 1, maxItems: 8 });
Object.assign(pet.menu.items.properties.title, nonblank(48), { not: { pattern: '[\r\n]' } });
Object.assign(pet.menu.items.properties.id, { pattern: '^[a-z][a-z0-9_-]{0,63}$', not: { enum: ['constructor', 'prototype', '__proto__'] } });
const eventNames = { minItems: 1, uniqueItems: true, items: { type: 'string', pattern: regexp('manifest.ts', 'GHOST_SLOT_NAME_RE') } };
Object.assign(schema.definitions.GhostSubscribeNeeds.properties.topics, eventNames);
Object.assign(schema.definitions.GhostSubscribeNeeds.properties.hooks, eventNames);
for (const field of Object.values(schema.definitions.GhostCindyNeeds.properties)) {
  if (field.type === 'array') Object.assign(field, eventNames);
}
for (const name of ['GhostPanelDecl', 'GhostMainViewDecl', 'GhostTaskViewDecl']) {
  Object.assign(schema.definitions[name].properties.html, path);
}
Object.assign(schema.definitions.GhostMainViewDecl.properties.navIcon, filename('[sS][vV][gG]'));
schema.properties.imEntranceMetadata.additionalProperties = false;
Object.assign(schema.properties.imEntranceMetadata.properties.name, nonblank(80), {
  pattern: '^(?=.*\\S)[^\\u0000-\\u001f\\u007f]+$',
});
schema.definitions.GhostHarnessDecl.properties.byokModelRelay.additionalProperties = false;
const locales = schema.definitions.GhostManifestLocales;
locales.additionalProperties = false;
for (const [field, suffix] of [['locales', '[jJ][sS][oO][nN]'], ['readme', '[mM][dD]']]) {
  const props = Object.fromEntries(Object.keys(locales.properties).map(key => [key, filename(suffix)]));
  schema.properties[field].allOf.push({ properties: props });
}
const tool = schema.definitions.GhostToolDecl.properties;
Object.assign(tool.name, { pattern: '^[a-z][a-z0-9_-]{0,63}$' });
Object.assign(tool.description, nonblank(1024));
Object.assign(schema.definitions.GhostFileOpenerDecl.properties.extensions, {
  minItems: 1, uniqueItems: true, maxItems: number('pluginFileOpener.ts', 'GHOST_FILE_OPENER_MAX_EXTENSIONS'),
  items: { type: 'string', pattern: regexp('pluginFileOpener.ts', 'GHOST_FILE_OPENER_EXTENSION_RE') },
});
const has = field => ({ required: [field] });
const network = schema.definitions.GhostNetworkNeeds;
Object.assign(network.properties.hosts, { maxItems: number('manifest.ts', 'GHOST_NETWORK_MAX_HOSTS') });
Object.assign(network.properties.connections, { minItems: 1, maxItems: number('manifest.ts', 'GHOST_NETWORK_MAX_CONNECTION_DECLS') });
const injectList = schema.definitions.GhostSecretDecl.properties.inject.anyOf.find(variant => variant.type === 'array');
Object.assign(injectList, { minItems: 1, maxItems: number('manifest.ts', 'GHOST_SECRET_INJECT_MAX') });
network.anyOf = [
  has('connections'),
  { ...has('hosts'), properties: { hosts: { minItems: 1 } } },
];
const setupGroups = schema.definitions.GhostSetupDecl.properties.requires;
setupGroups.maxItems = number('manifest.ts', 'GHOST_SETUP_MAX_GROUPS');
const setupItems = schema.definitions.GhostSetupGroup.properties.anyOf;
Object.assign(setupItems, { minItems: 1, maxItems: number('manifest.ts', 'GHOST_SETUP_MAX_ITEMS_PER_GROUP') });
const kv = setupItems.items.anyOf[1].properties;
Object.assign(kv.kv, { pattern: regexp('manifest.ts', 'GHOST_SETUP_KV_KEY_RE'), not: { enum: ['__proto__', 'constructor', 'prototype'] } });
Object.assign(kv.label, nonblank(64));
const whenPresentRequire = (field, needed) => ({ if: has(field), then: has(needed) });
const sourceStrings = name => {
  const initializer = declaration('manifest.ts', name).initializer;
  return (ts.isAsExpression(initializer) ? initializer.expression : initializer).elements.map(node => node.text);
};
schema.definitions.GhostSubscribeNeeds.allOf = [{
  if: has('defaultOn'),
  then: { ...has('hooks'), properties: { hooks: { items: { enum: sourceStrings('GHOST_RUNTIME_DEFAULT_ON_HOOKS') } } } },
}];
schema.definitions.GhostHostUiContribution.allOf = [{
  if: { required: ['composerAction'], properties: { composerAction: { const: 'append-text' } } },
  then: {
    properties: { position: { const: 'composer.header' }, kind: { const: 'button' }, remoteSessions: { const: false },
      appendText: { type: 'string', minLength: 1, maxLength: 4096 } },
    not: { anyOf: ['view', 'tool', 'arguments', 'presentation', 'concurrency', 'messageAccess', 'match', 'trigger', 'accept', 'options', 'iconOnly'].map(name => ({ required: [name] })) },
    if: { required: ['dynamicItems'], properties: { dynamicItems: { const: true } } },
    then: { not: { required: ['appendText'] } },
    else: { required: ['appendText'] },
  },
  else: { not: { required: ['appendText'] } },
}];
schema.allOf = [
  whenPresentRequire('command', 'tools'),
  whenPresentRequire('settingsHeight', 'settingsHtml'),
  whenPresentRequire('githubRelease', 'settingsHtml'),
  whenPresentRequire('fileOpener', 'node'),
  whenPresentRequire('liveScreen', 'node'),
  { if: has('imEntranceMetadata'), then: { ...has('imEntrance'), properties: { imEntrance: { const: true } } } },
  {
    if: {
      ...has('subscribe'),
      properties: { subscribe: { ...has('hooks'), properties: { hooks: { contains: { enum: sourceStrings('GHOST_SUBSCRIBE_HOOKS') } } } } },
    },
    then: { ...has('launch'), properties: { launch: { const: 'resident' } } },
  },
];

const generated = {
  'ghost.d.ts': [
    '// Generated from the Cindy v3 author manifest contract. Copy this file into your project.',
    `export type GhostManifest = ${declarationType(manifest, 0)};`,
    ...[...definitions].map(([name, value]) => `export type ${name} = ${declarationType(value, 0)};`),
  ].join('\n\n') + '\n',
  'ghost.schema.json': JSON.stringify(schema, null, 2) + '\n',
};

const write = process.argv.includes('--write');
if (write) mkdirSync(output, { recursive: true });
for (const [file, content] of Object.entries(generated)) {
  const destination = new URL(file, output);
  if (write) writeFileSync(destination, content);
  else if (readFileSync(destination, 'utf8').replaceAll('\r\n', '\n') !== content) {
    throw new Error(`Published author manifest contract differs from source: ${file}. Publish a new author revision for changes.`);
  }
}
