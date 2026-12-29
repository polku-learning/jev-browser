// Pure browser & Node rich-text normalization helper. Zero dependencies and zero Node built-ins.

const ZERO_WIDTH_RE = /[\u200B-\u200D\uFEFF]/g;
const TRAILING_EMPTY_LINES_RE = /(?:\n[ \t]*)+$/;

/**
 * Normalize text read from contenteditable editors:
 * - Strip zero-width placeholder characters (\u200B, \u200C, \u200D, \uFEFF)
 * - Normalize non-breaking spaces (\u00A0) to ASCII spaces and CRLF/CR to LF
 * - Trim trailing empty block newlines produced by <p><br></p>
 */
export function normalizeEditableText(text: string | null | undefined): string {
  return (text ?? '')
    .replace(ZERO_WIDTH_RE, '')
    .replace(/\u00A0/g, ' ')
    .replace(/\r\n?/g, '\n')
    .replace(TRAILING_EMPTY_LINES_RE, '');
}
