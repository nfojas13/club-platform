import { resolveLanguage } from '@club/ui-shared';
import { StyleSheet, Text, View } from 'react-native';
import { useColors } from '../../components/theme';
import { useT } from '../../i18n';
import { dateSamples } from './dateSamples';

/** Development builds only: to check date formatting on real devices (README.md). */
export function DateCheck() {
  const { i18n } = useT();
  const colors = useColors();
  return (
    <View>
      {dateSamples(resolveLanguage(i18n.language)).map(({ timeZone, text }) => (
        <Text key={timeZone} style={[styles.row, { color: colors.muted }]}>
          {`${timeZone}: ${text}`}
        </Text>
      ))}
    </View>
  );
}

const styles = StyleSheet.create({ row: { fontSize: 14, paddingVertical: 4 } });
