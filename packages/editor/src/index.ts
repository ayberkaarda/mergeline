/** Title shown for documents that have not been named yet. */
export const UNTITLED = 'Untitled';

/**
 * Normalizes a user-entered document title: collapses whitespace and falls back to
 * {@link UNTITLED} when nothing meaningful is left.
 */
export function normalizeTitle(input: string): string {
  const title = input.replace(/\s+/g, ' ').trim();
  return title.length > 0 ? title : UNTITLED;
}
