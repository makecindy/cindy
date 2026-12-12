export function observeProgrammaticScroll(
  root: HTMLElement,
  onChange: () => void,
  isIgnored?: () => boolean,
): () => void {
  const originalOwn = Object.getOwnPropertyDescriptor(root, 'scrollTop');
  let owner: object | null = root;
  let descriptor: PropertyDescriptor | undefined;
  while (owner && !descriptor) {
    descriptor = Object.getOwnPropertyDescriptor(owner, 'scrollTop');
    owner = Object.getPrototypeOf(owner);
  }
  if (originalOwn?.configurable === false || !descriptor?.get || !descriptor.set) return () => {};
  const read = descriptor.get;
  const write = descriptor.set;
  let active = true;
  let queued = false;
  const setter = function (this: HTMLElement, value: number) {
    if (!active || this !== root || queued || isIgnored?.()) {
      write.call(this, value);
      return;
    }
    const before = read.call(this);
    write.call(this, value);
    if (read.call(this) === before) return;
    queued = true;
    queueMicrotask(() => {
      queued = false;
      if (active) onChange();
    });
  };
  Object.defineProperty(root, 'scrollTop', {
    configurable: true,
    enumerable: descriptor.enumerable,
    get: read,
    set: setter,
  });
  return () => {
    active = false;
    if (Object.getOwnPropertyDescriptor(root, 'scrollTop')?.set !== setter) return;
    if (originalOwn) Object.defineProperty(root, 'scrollTop', originalOwn);
    else delete (root as unknown as { scrollTop?: number }).scrollTop;
  };
}
