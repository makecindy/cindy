import { createContext, useContext, type ReactNode } from 'react';

type Api = Window['electronAPI'];

export interface SettingsTargetApi {
  hookControl: Api['hookControl'];
  telegramBot: Pick<
    Api['telegramBot'],
    'getBehavior' | 'setBehavior' | 'getPersona' | 'setPersona' | 'listGroups' | 'setGroupActivation'
  >;
  imDefaultSettingsGet: Api['maker']['imDefaultSettingsGet'];
  showOpenDirectoryDialog: Api['showOpenDirectoryDialog'];
}

export interface SettingsTarget {
  deviceId: string | null;
  api: SettingsTargetApi;
}

const localApi: SettingsTargetApi = {
  get hookControl() {
    return window.electronAPI.hookControl;
  },
  get telegramBot() {
    return window.electronAPI.telegramBot;
  },
  imDefaultSettingsGet: (channel) => window.electronAPI.maker.imDefaultSettingsGet(channel),
  showOpenDirectoryDialog: () => window.electronAPI.showOpenDirectoryDialog(),
};
const LOCAL_TARGET: SettingsTarget = { deviceId: null, api: localApi };

const SettingsTargetContext = createContext<SettingsTarget>(LOCAL_TARGET);

export function SettingsTargetProvider({
  target,
  children,
}: {
  target: SettingsTarget;
  children: ReactNode;
}) {
  return <SettingsTargetContext.Provider value={target}>{children}</SettingsTargetContext.Provider>;
}

export function useSettingsTarget(): SettingsTarget {
  return useContext(SettingsTargetContext);
}
