import { INVISIBLE, isStorableName } from '../../common/names.js';

/**
 * A device name is a description, not an identity, and the contract accepts more than the database
 * stores (double spaces, zero-width characters). It is cleaned, never a reason to refuse a sign-in.
 * Undefined when nothing storable is left.
 */
export function cleanDeviceLabel(label: string | undefined): string | undefined {
  if (label === undefined) return undefined;
  const cleaned = label
    .replace(new RegExp(INVISIBLE.source, 'gu'), '')
    // Controls and bidirectional controls (refused at the boundary) and lone surrogates.
    .replace(/[\p{Cc}\p{Cs}\u200e\u200f\u202a-\u202e\u2066-\u2069]/gu, '')
    .replace(/\s+/gu, ' ')
    .trim();
  return isStorableName(cleaned) ? cleaned : undefined;
}
