import { useWindowDimensions } from 'react-native';
import { layoutFor } from './layout';

export function useLayout() {
  const { width, height } = useWindowDimensions();
  return layoutFor(width, height);
}
