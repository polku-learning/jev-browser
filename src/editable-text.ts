const ZERO_WIDTH_ONLY_RE = /^[\u200B-\u200D\uFEFF]*$/;
const ZERO_WIDTH_PLACEHOLDER_RE = /[\u200B\uFEFF]/g;
const TRAILING_EMPTY_LINES_RE = /(?:\n[ \t]*)+$/;

export function normalizeEditableText(text: string | null | undefined): string {
  const raw = text ?? '';
  if (ZERO_WIDTH_ONLY_RE.test(raw)) return '';
  return raw
    .replace(ZERO_WIDTH_PLACEHOLDER_RE, '')
    .replace(/\u00A0/g, ' ')
    .replace(/\r\n?/g, '\n')
    .replace(TRAILING_EMPTY_LINES_RE, '');
}
