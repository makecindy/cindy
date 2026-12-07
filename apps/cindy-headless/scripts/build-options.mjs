export const headlessBuildOptions = {
  outExtension: { '.js': '.cjs' },
  bundle: true,
  platform: 'node',
  format: 'cjs',
  target: 'node22',
  sourcemap: true,
  loader: { '.md': 'text' },
  define: { 'import.meta.url': '__headlessModuleUrl' },
  banner: { js: 'const __headlessModuleUrl = require("node:url").pathToFileURL(__filename).href;' },
};
