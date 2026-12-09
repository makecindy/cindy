import { useTranslation } from 'react-i18next';

import { SearchInput } from '@/components/ui/search-input';

export interface FileFilterInputProps {
  placeholder?: string;
  value: string;
  onChange: (next: string) => void;
}

export function FileFilterInput({ value, onChange, placeholder }: FileFilterInputProps) {
  const { t } = useTranslation();
  const label = placeholder ?? t('rightSidebar.fileBrowser.filterPlaceholder');
  return (
    <div className="shrink-0 px-3 pt-2">
      <SearchInput
        value={value}
        onChange={onChange}
        placeholder={label}
        aria-label={label}
      />
    </div>
  );
}
