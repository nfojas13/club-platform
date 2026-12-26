import Ionicons from '@expo/vector-icons/Ionicons';
import { Tabs } from 'expo-router';
import type { ComponentProps } from 'react';
import { useLayout } from '../../src/components/useLayout';
import { useT } from '../../src/i18n';
import { TABS } from '../../src/tabs';

/** Phones get a bottom tab bar, tablets a side rail (docs/architecture/09). */
export default function TabsLayout() {
  const { t } = useT();
  const tablet = useLayout() === 'tablet';
  return (
    <Tabs
      screenOptions={{
        tabBarPosition: tablet ? 'left' : 'bottom',
        tabBarVariant: tablet ? 'material' : 'uikit',
        tabBarLabelPosition: 'below-icon',
      }}
    >
      {TABS.map(({ key, route, icon }) => (
        <Tabs.Screen
          key={key}
          name={route}
          options={{
            title: t(`tabs:${key}`),
            tabBarIcon: ({ color, size }) => (
              <Ionicons
                name={icon}
                color={color as ComponentProps<typeof Ionicons>['color']}
                size={size}
              />
            ),
          }}
        />
      ))}
    </Tabs>
  );
}
