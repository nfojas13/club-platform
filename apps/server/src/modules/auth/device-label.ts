import { NAME_FORBIDDEN_CHARACTERS } from '@club/contracts';
import { isStorableName } from '../../common/names.js';

/**
 * A device name is a description, not an identity, and the contract accepts more than the database
 * stores (double spaces, invisible characters). It is cleaned, never a reason to refuse a sign-in.
 * Undefined when nothing storable is left.
 */
export function cleanDeviceLabel(label: string | undefined): string | undefined {
  if (label === undefined) return undefined;
  const cleaned = label
    // Every character a name may not hold, and lone surrogates.
    .replace(new RegExp(NAME_FORBIDDEN_CHARACTERS.source, 'gu'), '')
    .replace(/\p{Cs}/gu, '')
    .replace(/\s+/gu, ' ')
    .trim();
  return isStorableName(cleaned) ? cleaned : undefined;
}
