/** The five tabs of spec 4.2, in order. `route` is the file name under app/(tabs). */
export const TABS = [
  { key: 'map', route: 'index', icon: 'map-outline' },
  { key: 'pos', route: 'pos', icon: 'cart-outline' },
  { key: 'customers', route: 'customers', icon: 'people-outline' },
  { key: 'reports', route: 'reports', icon: 'bar-chart-outline' },
  { key: 'more', route: 'more', icon: 'ellipsis-horizontal' },
] as const;
