export function jsonValuesEqual(left: unknown, right: unknown): boolean {
  if (Object.is(left, right)) return true;
  if (typeof left !== typeof right || left === null || right === null || typeof left !== 'object') return false;
  if (Array.isArray(left) || Array.isArray(right)) {
    if (!Array.isArray(left) || !Array.isArray(right) || left.length !== right.length) return false;
    for (let i = 0; i < left.length; i += 1) {
      if (!jsonValuesEqual(left[i], right[i])) return false;
    }
    return true;
  }
  const leftObj = left as Record<string, unknown>;
  const rightObj = right as Record<string, unknown>;
  let leftCount = 0;
  for (const key of Object.keys(leftObj)) {
    const lv = leftObj[key];
    if (lv === undefined) continue;
    leftCount += 1;
    if (!jsonValuesEqual(lv, rightObj[key])) return false;
  }
  let rightCount = 0;
  for (const key of Object.keys(rightObj)) {
    if (rightObj[key] !== undefined) rightCount += 1;
  }
  return leftCount === rightCount;
}
