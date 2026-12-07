const unavailable = (name: string) => async (): Promise<never> => {
  throw new Error(`expo-file-system/legacy.${name} is not available in unit tests; mock it with vi.mock`);
};

export const documentDirectory: string | null = null;
export const cacheDirectory: string | null = null;
export const EncodingType = { UTF8: 'utf8', Base64: 'base64' } as const;
export const FileSystemUploadType = { BINARY_CONTENT: 0, MULTIPART: 1 } as const;
export const FileSystemSessionType = { BACKGROUND: 0, FOREGROUND: 1 } as const;
export const copyAsync = unavailable('copyAsync');
export const deleteAsync = unavailable('deleteAsync');
export const downloadAsync = unavailable('downloadAsync');
export const getInfoAsync = unavailable('getInfoAsync');
export const makeDirectoryAsync = unavailable('makeDirectoryAsync');
export const moveAsync = unavailable('moveAsync');
export const readAsStringAsync = unavailable('readAsStringAsync');
export const readDirectoryAsync = unavailable('readDirectoryAsync');
export const writeAsStringAsync = unavailable('writeAsStringAsync');
export const createDownloadResumable = unavailable('createDownloadResumable');
export const createUploadTask = unavailable('createUploadTask');
