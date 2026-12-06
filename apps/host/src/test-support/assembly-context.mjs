import { createHostAssemblyContext } from '../assembly/context.ts';

/**
 * The Host assembly context for tests that build production bindings. Pass the main.ts sources the
 * test exercises; the profile default points at a path that does not exist, so a family that writes
 * through an unset profile fails instead of writing into the working directory.
 */
export function testAssemblyContext(sources = {}) {
  return createHostAssemblyContext({
    profileDir: '/nonexistent/cindy-host-test-profile',
    runtime: { owner: null },
    eventHub: { publish() {} },
    assertWritable: () => {},
    ...sources,
  });
}
