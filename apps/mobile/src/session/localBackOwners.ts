let owners = 0;

export function acquireLocalBack(): () => void {
  owners += 1;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    owners -= 1;
  };
}

export function localBackOwned(): boolean {
  return owners > 0;
}
