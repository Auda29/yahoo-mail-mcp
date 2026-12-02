import { isAbsolute, relative, resolve } from 'node:path';
import { ValidationError } from '../errors.js';

const entities = new Map(Object.entries({
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ',
  auml: 'ä', ouml: 'ö', uuml: 'ü', Auml: 'Ä', Ouml: 'Ö', Uuml: 'Ü', szlig: 'ß',
  ndash: '–', mdash: '—', lsquo: '‘', rsquo: '’', ldquo: '“', rdquo: '”',
  euro: '€', copy: '©', reg: '®', hellip: '…', bull: '•',
}));
const ignoredTags = new Set(['script', 'style', 'head']);
const lineBreakTags = new Set(['p', 'br', 'div', 'li', 'ul', 'ol', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'tr', 'blockquote', 'hr']);

export function htmlToPlainText(html: string): string {
  const parts: string[] = [];
  let index = 0;
  let head = false;
  const markup = /<!--[\s\S]*?(?:-->|$)|<![^>]*>|<(\/?)([a-z][\w:-]*)(?=[\s/>])(?:[^<>"']|"[^"]*"|'[^']*')*>/gi;

  for (let match = markup.exec(html); match; match = markup.exec(html)) {
    if (!head) parts.push(html.slice(index, match.index));
    index = markup.lastIndex;
    const tag = match[2]?.toLowerCase();
    if (!tag) continue;

    if (tag === 'head') {
      head = !match[1];
    } else if (ignoredTags.has(tag) && !match[1]) {
      // Raw text elements can contain strings that look like tags.
      const closingTag = new RegExp('</' + tag + '\\s*>', 'gi');
      closingTag.lastIndex = index;
      const closing = closingTag.exec(html);
      index = closing ? closingTag.lastIndex : html.length;
      markup.lastIndex = index;
    } else if (!head && lineBreakTags.has(tag)) {
      parts.push('\n');
    } else if (!head && match[1] && (tag === 'td' || tag === 'th')) {
      parts.push(' ');
    }
  }
  if (!head) parts.push(html.slice(index));

  return parts.join('')
    .replace(/&(#x[\da-f]+|#\d+|[a-z][\da-z]+);/gi, (original, entity: string) => {
      if (!entity.startsWith('#')) return entities.get(entity) ?? entities.get(entity.toLowerCase()) ?? original;

      const hexadecimal = entity[1].toLowerCase() === 'x';
      const point = Number.parseInt(entity.slice(hexadecimal ? 2 : 1), hexadecimal ? 16 : 10);
      if (point === 0 || point > 0x10ffff || (point >= 0xd800 && point <= 0xdfff)) return '�';
      return String.fromCodePoint(point);
    })
    .replace(/\r\n?/g, '\n')
    .replace(/[^\S\n]+/g, ' ')
    .replace(/ *\n */g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

export function truncateText(text: string, maxChars: number): { text: string; truncated: boolean; originalLength: number } {
  const originalLength = text.length;
  if (originalLength <= maxChars) return { text, truncated: false, originalLength };

  // Keep the UTF-16 limit without returning half of a supplementary character.
  const truncated = text.slice(0, Math.max(0, maxChars)).replace(/[\uD800-\uDBFF]$/, '');
  return { text: truncated, truncated: true, originalLength };
}

export function normalizeSubject(subject: string): string {
  return subject.trim().replace(/^(?:(?:re|fwd|fw|aw|wg)\s*:\s*)+/i, '').trim();
}

export function sanitizeFilename(name: string): string {
  const basename = name.split(/[\\/]/).at(-1) ?? '';
  const safe = basename
    .replace(/[\x00-\x1f\x7f<>:"|?*]/g, '_')
    .replace(/\.{2,}/g, '.')
    .trim()
    .replace(/[ .]+$/g, '');
  if (!safe || /^(?:con|prn|aux|nul|conin\$|conout\$|(?:com|lpt)[1-9¹²³]) *(?:\.|$)/i.test(safe)) {
    return 'attachment.bin';
  }
  return safe;
}

export function resolveSafeOutputPath(baseDir: string, filename: string): string {
  // Reject both separator styles so the same input is safe on Windows and POSIX.
  const base = resolve(baseDir);
  const output = resolve(base, filename);
  const remainder = relative(base, output);
  if (!filename || /[\\/\0:]/.test(filename) || !remainder || remainder.startsWith('..') || isAbsolute(remainder)) {
    throw new ValidationError('The attachment filename must resolve to a file inside the output directory.');
  }
  return output;
}
