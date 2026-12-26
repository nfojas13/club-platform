import { PlaceholderScreen } from '../../src/components/PlaceholderScreen';
import { DateCheck } from '../../src/features/diagnostics/DateCheck';

export default function MoreScreen() {
  return <PlaceholderScreen>{__DEV__ ? <DateCheck /> : null}</PlaceholderScreen>;
}
