import { Redirect } from 'expo-router';

/** An unknown deep link opens the first tab. Without this file the router shows its English screen. */
export default function NotFound() {
  return <Redirect href="/" />;
}
