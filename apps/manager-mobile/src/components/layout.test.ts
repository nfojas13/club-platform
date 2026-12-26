import { describe, expect, it } from 'vitest';
import { colorsFor } from './colors';
import { layoutFor } from './layout';

describe('layout', () => {
  it.each([
    [390, 844, 'phone'],
    [844, 390, 'phone'],
    [800, 1280, 'tablet'],
    [1280, 800, 'tablet'],
    [400, 800, 'phone'],
    [600, 960, 'tablet'],
  ])('%i x %i is a %s', (width, height, layout) => {
    expect(layoutFor(width, height)).toBe(layout);
  });
});

function luminance(hex: string) {
  const [r = 0, g = 0, b = 0] = [1, 3, 5].map((at) => {
    const value = parseInt(hex.slice(at, at + 2), 16) / 255;
    return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function contrast(one: string, two: string) {
  const [low = 0, high = 0] = [luminance(one), luminance(two)].sort((a, b) => a - b);
  return (high + 0.05) / (low + 0.05);
}

describe('colours', () => {
  it('follows the device scheme, light when it says nothing', () => {
    expect(colorsFor('dark')).not.toEqual(colorsFor('light'));
    expect(colorsFor(null)).toEqual(colorsFor('light'));
  });

  it.each(['light', 'dark'])('%s text is readable on both backgrounds', (scheme) => {
    const colors = colorsFor(scheme);
    for (const text of [colors.text, colors.muted, colors.accent, colors.warning]) {
      expect(contrast(text, colors.background)).toBeGreaterThanOrEqual(4.5);
      expect(contrast(text, colors.surface)).toBeGreaterThanOrEqual(4.5);
    }
  });
});
