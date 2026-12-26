import { useColorScheme } from 'react-native';
import { colorsFor } from './colors';

export const useColors = () => colorsFor(useColorScheme());
