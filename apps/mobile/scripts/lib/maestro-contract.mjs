import { loadAll } from 'js-yaml';

function required(step) {
  return step && typeof step === 'object' && !step.optional && !step.when;
}

function copySelector(selector, expected) {
  const text = typeof selector === 'string' ? selector : required(selector) && selector.text;
  return text === expected || text === "^" + expected + "$";
}

export function parseMaestroFlow(file, source) {
  const documents = loadAll(source);
  const [config, commands] = documents;
  if (documents.length !== 2 || config?.appId !== '${APP_ID}' || !Array.isArray(commands) || !commands.length) {
    throw new Error(`Invalid Maestro flow: ${file}`);
  }
  const copyLabel = file === 'message_selection.yaml' ? 'Copy'
    : file === 'message_selection_ios_zh.yaml' ? '拷贝' : null;
  if (copyLabel && !commands.some((step, index) => {
    const wait = commands[index + 1];
    const tap = commands[index + 2];
    return required(step) && required(step.longPressOn) && step.longPressOn.id === 'message.markdownBody'
      && required(wait) && required(wait.extendedWaitUntil) && copySelector(wait.extendedWaitUntil.visible, copyLabel)
      && required(tap) && copySelector(tap.tapOn, copyLabel);
  })) throw new Error('Expected mandatory markdown long press, Copy wait and Copy tap');
  return commands;
}

export function checkIncludes(file, commands, manifest) {
  for (const step of commands) {
    const flow = step.runFlow;
    const target = typeof flow === 'string' ? flow : flow?.file;
    if (target && !manifest.includes(target)) throw new Error(`Undeclared Maestro include: ${file} -> ${target}`);
    for (const nested of [flow?.commands, step.repeat?.commands]) {
      if (nested) checkIncludes(file, nested, manifest);
    }
  }
}
