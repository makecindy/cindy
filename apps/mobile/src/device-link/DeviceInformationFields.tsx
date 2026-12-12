import { ListItem, Text } from '@expo/ui';
import { useTranslation } from 'react-i18next';
import { useTheme } from '@/theme';

export function DeviceInformationFields({ fields }: { fields: string[][] }) {
  const { t } = useTranslation();
  const { colors } = useTheme();
  return (
    <>
      {fields.map(([key, value, label]) => (
        <ListItem
          key={key}
          testID={`deviceInformation.field.${key}`}
          trailing={
            <Text textStyle={{ color: colors.textSecondary, textAlign: 'right' }}>
              {value}
            </Text>
          }
        >
          {label ?? t(`devices.management.fields.${key}`)}
        </ListItem>
      ))}
    </>
  );
}
