import { useTranslation } from 'react-i18next';
import { useBrandLogo } from '@/hooks/useBrandLogo';

interface BrandLoadingMarkProps {
  width?: number;
}

export function BrandLoadingMark({ width = 120 }: BrandLoadingMarkProps) {
  const { t } = useTranslation();
  const logo = useBrandLogo();
  const loadingLabel = t('chat.sessionLoading', '正在加载任务');
  const maskStyle = {
    maskImage: `url("${logo}")`,
    maskRepeat: 'no-repeat',
    maskSize: 'contain',
    maskPosition: 'center',
    WebkitMaskImage: `url("${logo}")`,
    WebkitMaskRepeat: 'no-repeat',
    WebkitMaskSize: 'contain',
    WebkitMaskPosition: 'center',
  } as const;
  return (
    <span
      className="brand-loading-mark relative inline-block"
      style={{ width, aspectRatio: '2048 / 699' }}
      role="status"
      aria-live="polite"
      aria-label={loadingLabel}
    >
      <img
        src={logo}
        alt=""
        className="pointer-events-none absolute inset-0 h-full w-full select-none"
        draggable={false}
      />
      <span
        className="brand-loading-mark-sheen pointer-events-none absolute inset-0 overflow-hidden"
        style={maskStyle}
        aria-hidden
      />
    </span>
  );
}
