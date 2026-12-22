const localeChangeListeners: Array<() => void> = [];

export function addLocaleListener(listener: () => void): { remove: () => void } {
  localeChangeListeners.push(listener);
  return {
    remove: () => {
      const index = localeChangeListeners.indexOf(listener);
      if (index >= 0) localeChangeListeners.splice(index, 1);
    },
  };
}
