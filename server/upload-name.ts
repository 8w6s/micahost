/**
 * Panel file-upload name validation (security round 8).
 *
 * Uploads land in the customer's server directory under the exact
 * name the browser sent. Beyond the old control-character check,
 * refuse shapes that spoof or collide elsewhere:
 * - bidi controls / zero-width characters (extension spoofing in
 *   listings, e.g. `evil<U+202E>gnp.jar` rendering as a png);
 * - Windows reserved device names (CON, AUX, COM1…), which break
 *   the file on any Windows tool the customer later uses;
 * - leading/trailing spaces and trailing dots (Windows trims them,
 *   so `config.yml ` and `config.yml` are two files here and one
 *   file there);
 * - the panel's own staging namespace (.mica-tmp-*), so an upload
 *   cannot be mistaken for (or cleaned up as) a staging file.
 * Batch duplicates are compared on a unicode-folded key so NFC/NFD
 * spellings of the same visible name cannot silently overwrite
 * each other on case/normalization-insensitive filesystems.
 */

const WINDOWS_RESERVED = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i;
const BIDI_OR_INVISIBLE = /[\u200b-\u200f\u202a-\u202e\u2060-\u2064\ufeff]/;

export function validateUploadFileName(raw: string): string | null {
  const name = raw;
  if (!name || name === '.' || name === '..') return null;
  if (name.length > 255 || new TextEncoder().encode(name).byteLength > 255) {
    return null;
  }
  if (/[/\\]/.test(name)) return null;
  if (/[\u0000-\u001f\u007f<>]/.test(name)) return null;
  if (BIDI_OR_INVISIBLE.test(name)) return null;
  if (name.startsWith(' ') || name.endsWith(' ') || name.endsWith('.')) {
    return null;
  }
  if (WINDOWS_RESERVED.test(name)) return null;
  if (name.toLowerCase().startsWith('.mica-tmp-')) return null;
  return name;
}

/** Duplicate-detection key: case- and unicode-normalization-folded. */
export function uploadNameFoldKey(name: string): string {
  return name.normalize('NFC').toLowerCase();
}
