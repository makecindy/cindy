export function lifoCleanup(t) {
  const steps = [];
  t.after(async () => {
    let failure;
    while (steps.length > 0) {
      const step = steps.pop();
      try {
        await step();
      } catch (error) {
        failure ??= error;
      }
    }
    if (failure) throw failure;
  });
  return new Proxy(t, {
    get(target, property) {
      if (property === 'after') return (step) => { steps.push(step); };
      const value = Reflect.get(target, property, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}
