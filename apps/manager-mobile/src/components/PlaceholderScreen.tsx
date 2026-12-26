import type { ReactNode } from 'react';
import { ScrollView, StyleSheet, Text, View } from 'react-native';
import { ServerStatus } from '../features/server-status/ServerStatus';
import { useT } from '../i18n';
import { useColors } from './theme';
import { useLayout } from './useLayout';

export function PlaceholderScreen({ children }: { children?: ReactNode }) {
  const { t } = useT();
  const colors = useColors();
  const tablet = useLayout() === 'tablet';
  return (
    <ScrollView
      style={{ backgroundColor: colors.background }}
      contentContainerStyle={[styles.page, tablet && styles.tabletPage]}
    >
      <View style={[styles.content, tablet && styles.tabletContent]}>
        <ServerStatus />
        <Text style={[styles.text, { color: colors.muted }]}>{t('shell:comingSoon')}</Text>
        {children}
      </View>
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  page: { flexGrow: 1, padding: 16 },
  tabletPage: { padding: 32, alignItems: 'center' },
  content: { gap: 16 },
  tabletContent: { width: '100%', maxWidth: 640 },
  text: { fontSize: 16, textAlign: 'center' },
});
