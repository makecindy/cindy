import * as Linking from 'expo-linking';

import { BRAND_IDENTITY } from '@cindy/maker-shared/brand-identity';

export function desktopEntryScheme(): string {
  try {
    const match = /^([a-zA-Z][\w+.-]*):/.exec(Linking.createURL('/'));
    return match?.[1] || BRAND_IDENTITY.primaryScheme;
  } catch {
    return BRAND_IDENTITY.primaryScheme;
  }
}
