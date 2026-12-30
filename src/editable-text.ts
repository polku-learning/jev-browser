const ZERO_WIDTH_ONLY_RE = /^[\u200B-\u200D\uFEFF]*$/;
const TRAILING_EMPTY_LINES_RE = /(?:\n[ \t]*)+$/;

export function normalizeEditableText(text: string | null | undefined): string {
  const raw = text ?? '';
  if (ZERO_WIDTH_ONLY_RE.test(raw)) return '';
  const normalized = raw
    .replace(/\u00A0/g, ' ')
    .replace(/\r\n?/g, '\n')
    .replace(TRAILING_EMPTY_LINES_RE, '');
  return ZERO_WIDTH_ONLY_RE.test(normalized) ? '' : normalized;
}
