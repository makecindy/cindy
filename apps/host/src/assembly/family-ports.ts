export interface HostFamilySources {}
export interface HostFamilyPorts extends HostFamilySources {}

type PortReaders = {
  readonly [K in keyof HostFamilyPorts]?: (
    (HostFamilySources[K] extends HostFamilyPorts[K] ? 'eager' | 'lazy' : never)
    | ((sources: HostFamilySources) => HostFamilyPorts[K])
  );
};

export interface FamilyPortRegistration {
  readonly family: string;
  readonly ports?: PortReaders;
}

export function assembleFamilyPorts<Core extends object>(
  core: Core, sources: HostFamilySources, families: readonly FamilyPortRegistration[],
): Core & HostFamilyPorts {
  const readers = new Map<keyof HostFamilyPorts, NonNullable<PortReaders[keyof PortReaders]>>();
  for (const { family, ports } of families) {
    if (!ports) continue;
    for (const key of Object.keys(ports) as (keyof PortReaders)[]) {
      if (Object.hasOwn(core, key) || readers.has(key)) throw new Error(`Host assembly port ${key} is wired twice (again in ${family})`);
      readers.set(key, ports[key]!);
    }
  }
  for (const key of [...readers.keys()].sort()) {
    const read = readers.get(key)!;
    const property = read === 'lazy' ? { get: () => sources[key] }
      : { writable: true, value: read === 'eager' ? sources[key] : read(sources) };
    Object.defineProperty(core, key, { ...property, enumerable: true, configurable: true });
  }
  return core as Core & HostFamilyPorts;
}
