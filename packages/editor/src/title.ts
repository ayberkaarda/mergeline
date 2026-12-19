/** Title shown for documents that have not been named yet. */
export const UNTITLED = 'Untitled';

/** Longest title kept; longer input is cut. */
export const MAX_TITLE_LENGTH = 200;

/**
 * Normalizes a user-entered document title: collapses whitespace, caps the length and falls back
 * to {@link UNTITLED} when nothing meaningful is left.
 */
export function normalizeTitle(input: string): string {
  const title = input.replace(/\s+/g, ' ').trim().slice(0, MAX_TITLE_LENGTH).trim();
  return title.length > 0 ? title : UNTITLED;
}
