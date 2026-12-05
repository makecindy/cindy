/** Selection happens in trusted Main. Closing the picker sends no request. */
export async function runNativeSkillPicker(ports: {
  check(): void;
  pick(): Promise<{ canceled: boolean; filePaths: string[] }>;
  inspect(filePath: string): Promise<unknown>;
}) {
  ports.check();
  const { canceled, filePaths } = await ports.pick();
  if (canceled || !filePaths[0]) return { success: true, canceled: true };
  ports.check();
  return ports.inspect(filePaths[0]);
}
