import { Pressable, ScrollView, View } from "react-native";
import { useTranslation } from "react-i18next";
import { pluginMarketCategories, type PluginMarketCategory } from "@cindy/maker-shared/plugin-market-categories";
import { Text } from "@/components/AppText";
import { lineHeight, radius, spacing, typeScale, useTheme } from "@/theme";

export function PluginMarketCategoryTags({ value, onChange }: {
  value: PluginMarketCategory;
  onChange(category: PluginMarketCategory): void;
}) {
  const { t } = useTranslation();
  const { colors } = useTheme();
  return (
    <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={{ gap: spacing.xs }}>
      {pluginMarketCategories.map(category => {
        const selected = value === category;
        return (
          <Pressable key={category} accessibilityRole="radio" accessibilityState={{ selected }}
            testID={`plugins.market.category.${category}`} onPress={() => onChange(category)}
            style={{ minHeight: 48, justifyContent: "center" }}>
            <View style={{ paddingHorizontal: spacing.md, paddingVertical: spacing.xs, borderRadius: radius.pill,
              backgroundColor: selected ? colors.cta : colors.surfaceChip }}>
              <Text style={{ color: selected ? colors.ctaText : colors.textSecondary,
                fontSize: typeScale.footnote, lineHeight: lineHeight.bodySmall }}>
                {t("plugins.market.categories." + category)}
              </Text>
            </View>
          </Pressable>
        );
      })}
    </ScrollView>
  );
}
