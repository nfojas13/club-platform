import { useQuery } from '@tanstack/react-query';
import { Pressable, StyleSheet, Text, View } from 'react-native';
import { useT } from '../../i18n';
import { useColors } from '../../components/theme';
import { api } from '../../platform/api';
import { checkServer, STATE_MESSAGE } from './checkServer';

const REFRESH_MS = 15_000;

export function ServerStatus() {
  const { t } = useT();
  const colors = useColors();
  const { data, refetch } = useQuery({
    queryKey: ['serverStatus'],
    queryFn: ({ signal }) => checkServer(api, signal),
    // The API client already retries. Paused while the app is in the background (app/_layout.tsx).
    retry: false,
    refetchInterval: REFRESH_MS,
    // The server may be on the local network of a club without internet.
    networkMode: 'always',
  });
  const state = data ?? 'checking';

  return (
    <View style={[styles.box, { backgroundColor: colors.surface, borderColor: colors.border }]}>
      <Text
        accessibilityLiveRegion="polite"
        style={[styles.text, { color: state === 'working' ? colors.text : colors.warning }]}
      >
        {t(STATE_MESSAGE[state])}
      </Text>
      {state === 'notReady' || state === 'unreachable' ? (
        <Pressable
          accessibilityRole="button"
          onPress={() => void refetch()}
          style={[styles.button, { borderColor: colors.accent }]}
        >
          <Text style={[styles.text, { color: colors.accent }]}>{t('common:retry')}</Text>
        </Pressable>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  box: { borderWidth: 1, borderRadius: 8, padding: 16, gap: 12 },
  text: { fontSize: 16, textAlign: 'center' },
  // At least 48dp, the Android touch target (iOS asks for 44).
  button: {
    minHeight: 48,
    minWidth: 48,
    paddingHorizontal: 16,
    borderWidth: 1,
    borderRadius: 8,
    alignItems: 'center',
    justifyContent: 'center',
  },
});
