export const APP_VARIANT = process.env.EXPO_PUBLIC_APP_VARIANT ?? 'production';
export const IS_BETA = APP_VARIANT === 'beta';
export const BETA_DEV = process.env.EXPO_PUBLIC_BETA_DEV?.trim() || null;
