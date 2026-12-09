import path from 'node:path';

export function runtimeDependencyPlugin(resolvePackage, paths = path) {
  return {
    name: 'runtime-dependencies',
    setup(builder) {
      builder.onResolve({ filter: /^[^./]/ }, args => {
        if (paths.isAbsolute(args.path)) return;
        return resolvePackage(args);
      });
    },
  };
}
