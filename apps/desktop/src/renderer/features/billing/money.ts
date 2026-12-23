import { BILLING_CURRENCY } from '../../../shared/billingCurrency';

export { BILLING_CURRENCY };

const DECIMAL_PATTERN = /^([+-]?)(\d+)(?:\.(\d+))?$/;

function billingCurrencyFormatOptions(currency: string): Intl.NumberFormatOptions {
  const normalizedCurrency = currency.toUpperCase();
  return {
    style: 'currency',
    currency: normalizedCurrency,
    ...(normalizedCurrency === 'USD' ? { currencyDisplay: 'narrowSymbol' } : {}),
  };
}

function roundToMinorUnits(amount: string, digits: number): bigint | null {
  const matched = DECIMAL_PATTERN.exec(amount.trim());
  if (!matched) return null;

  const [, sign, whole, fraction = ''] = matched;
  const scale = 10n ** BigInt(digits);
  const keptFraction = fraction.slice(0, digits).padEnd(digits, '0');
  let minor = BigInt(whole) * scale + BigInt(keptFraction || '0');
  if ((fraction[digits] ?? '0') >= '5') minor += 1n;
  return sign === '-' && minor !== 0n ? -minor : minor;
}

function formatMinorUnits(
  minor: bigint,
  formatter: Intl.NumberFormat,
  digits: number,
): string {
  const scale = 10n ** BigInt(digits);
  const negative = minor < 0n;
  const magnitude = negative ? -minor : minor;
  const whole = magnitude / scale;
  const fraction = magnitude % scale;
  const formattedWhole = negative ? (whole === 0n ? -0 : -whole) : whole;
  const resolved = formatter.resolvedOptions();
  const localizedFraction =
    digits === 0
      ? ''
      : new Intl.NumberFormat(resolved.locale, {
          numberingSystem: resolved.numberingSystem,
          useGrouping: false,
          minimumIntegerDigits: digits,
          maximumFractionDigits: 0,
        }).format(fraction);

  return formatter
    .formatToParts(formattedWhole)
    .map((part) => (part.type === 'fraction' ? localizedFraction : part.value))
    .join('');
}

export function formatBillingAmount(amount: string, currency: string, locale?: string): string {
  try {
    const fmt = new Intl.NumberFormat(locale, billingCurrencyFormatOptions(currency));
    const digits = fmt.resolvedOptions().maximumFractionDigits ?? 2;
    const minor = roundToMinorUnits(amount, digits);
    return minor === null
      ? `${amount} ${currency.toUpperCase()}`
      : formatMinorUnits(minor, fmt, digits);
  } catch {
    return `${amount} ${currency.toUpperCase()}`;
  }
}

export function formatOutstandingDebt(
  balance: { available: string; debtCredits?: string } | null | undefined,
  locale: string,
): string | null {
  if (!balance || /[1-9]/.test(balance.available)) return null;
  const value = balance.debtCredits;
  if (!value || !/[1-9]/.test(value)) return null;
  if (value.startsWith('0.00')) return `-(<${formatBillingAmount('0.01', BILLING_CURRENCY, locale)})`;
  return formatBillingAmount(`-${value}`, BILLING_CURRENCY, locale);
}

export function formatBillingMinorAmount(
  minor: number,
  currency: string,
  locale?: string,
): string {
  try {
    if (!Number.isSafeInteger(minor)) return `${minor} ${currency.toUpperCase()}`;
    const fmt = new Intl.NumberFormat(locale, billingCurrencyFormatOptions(currency));
    const digits = fmt.resolvedOptions().maximumFractionDigits ?? 2;
    return formatMinorUnits(BigInt(minor), fmt, digits);
  } catch {
    return `${minor} ${currency.toUpperCase()}`;
  }
}
