// @vitest-environment node
/// <reference types="node" />
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const css = readFileSync(path.join(import.meta.dirname, '../src/styles.css'), 'utf8');

function tokens(selector: string): Record<string, string> {
  const block = new RegExp(`^${selector} \\{([^}]*)\\}`, 'm').exec(css)?.[1] ?? '';
  return Object.fromEntries(
    [...block.matchAll(/--([\w-]+): (#[0-9a-f]{6});/g)].map((m) => [m[1]!, m[2]!]),
  );
}

/** WCAG 2.x relative luminance and contrast ratio. */
function ratio(first: string, second: string): number {
  const luminance = (hex: string) => {
    const [r, g, b] = [1, 3, 5].map((at) => {
      const c = parseInt(hex.slice(at, at + 2), 16) / 255;
      return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
    });
    return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
  };
  const [light, dark] = [luminance(first), luminance(second)].sort((a, b) => b - a);
  return (light! + 0.05) / (dark! + 0.05);
}

describe.each([':root', '\\.dark'])('colour contrast of %s', (selector) => {
  const colour = tokens(selector);

  it.each([
    ['foreground', 'background', 4.5],
    ['foreground', 'muted', 4.5],
    ['muted-foreground', 'background', 4.5],
    ['primary-foreground', 'primary', 4.5],
    ['warning-foreground', 'warning', 4.5],
    // Borders of controls and the focus outline.
    ['input', 'background', 3],
    ['ring', 'background', 3],
  ])('%s on %s is at least %s:1', (text, surface, minimum) => {
    expect(ratio(colour[text]!, colour[surface]!)).toBeGreaterThanOrEqual(minimum);
  });
});

it('masks the staff unlock code field, which is a text input', () => {
  expect(css).toMatch(/input\[data-masked\]\s*\{[^}]*-webkit-text-security:\s*disc/);
});
