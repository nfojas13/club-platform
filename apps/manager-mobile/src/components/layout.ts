export type Layout = 'phone' | 'tablet';

/**
 * By the shorter side of the window (Android's sw600dp), so a phone on its side stays a phone and a
 * narrow split-screen window on a tablet gets the phone layout.
 */
export const layoutFor = (width: number, height: number): Layout =>
  Math.min(width, height) >= 600 ? 'tablet' : 'phone';
