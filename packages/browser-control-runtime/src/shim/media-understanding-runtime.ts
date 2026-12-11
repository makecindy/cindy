export type DescribeImageFn = (filePath: string, prompt?: string) => Promise<string>;

let describeImpl: DescribeImageFn | null = null;

export function setDescribeImageFile(fn: DescribeImageFn | null): void {
  describeImpl = fn;
}

export async function describeImageFile(filePath: string, prompt?: string): Promise<string> {
  if (describeImpl) return describeImpl(filePath, prompt);
  return '[image description not configured]';
}
