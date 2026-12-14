import { fileURLToPath } from 'node:url';

export const WEB_SHIM_DEFINE = {
  'import.meta.env.VITE_ENDPOINT_MANIFEST_BASE_URL': 'undefined',
  'import.meta.env.VITE_ENDPOINT_MANIFEST_PEER_BASE_URL': 'undefined',
};

export async function buildWebShim(entry) {
  const { build } = await import('esbuild');
  const result = await build({
    entryPoints: [entry],
    bundle: true,
    write: false,
    platform: 'browser',
    format: 'iife',
    target: 'es2022',
    nodePaths: [fileURLToPath(new URL('../node_modules', import.meta.url))],
    logLevel: 'silent',
    define: WEB_SHIM_DEFINE,
  });
  return result.outputFiles[0].text;
}
