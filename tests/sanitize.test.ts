import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { ValidationError } from '../src/errors.js';
import { htmlToPlainText, normalizeSubject, resolveSafeOutputPath, sanitizeFilename, truncateText } from '../src/mail/sanitize.js';

describe('htmlToPlainText', () => {
  it('handles email block elements, entities, and German text', () => {
    const html = '<head><title>Ignored</title></head><h1>Grüße &amp; mehr</h1><p>Hallo &quot;Jörg&quot;!<br>Äpfel&nbsp; &ouml;l</p>'
      + '<div>5 &lt; 6 &gt; 4 &#39; &#223; &#x1F600;</div>';
    expect(htmlToPlainText(html)).toBe("Grüße & mehr\n\nHallo \"Jörg\"!\nÄpfel öl\n\n5 < 6 > 4 ' ß 😀");
  });

  it('ignores comments and script/style blocks even when attributes and raw text contain brackets', () => {
    expect(htmlToPlainText('<HEAD><style>p{content:"</head>"}</style><title>no</title></HEAD>'
      + '<p data-value=">">Visible<script>const tag = "<p>";</script> text</p><!-- <p>no</p> -->'
      + '<STYLE media="screen">.no { display:none }</STYLE><div>More</div>')).toBe('Visible text\n\nMore');
    expect(htmlToPlainText('Start<script>unclosed()')).toBe('Start');
  });

  it('keeps table cells and list items readable and handles invalid numeric entities', () => {
    expect(htmlToPlainText('<tr><td>A</td><td>B</td></tr><ul><li>C</li><li>D</li></ul>')).toBe('A B\n\nC\n\nD');
    expect(htmlToPlainText('&amp;lt; &#0; &#xD800; &#1114112; &unknown;')).toBe('&lt; � � � &unknown;');
    expect(htmlToPlainText(' \t \r\n\r\n\r\n ')).toBe('');
  });
});

describe('truncateText', () => {
  it('reports whether the limit shortened the original and keeps surrogate pairs intact', () => {
    expect(truncateText('Hallo', 3)).toEqual({ text: 'Hal', truncated: true, originalLength: 5 });
    expect(truncateText('Hallo', 5)).toEqual({ text: 'Hallo', truncated: false, originalLength: 5 });
    expect(truncateText('A😀B', 2)).toEqual({ text: 'A', truncated: true, originalLength: 4 });
    expect(truncateText('', 0)).toEqual({ text: '', truncated: false, originalLength: 0 });
  });
});

describe('normalizeSubject', () => {
  it.each([
    ['  Re: AW: wg: Fwd: FW: Grüße  ', 'Grüße'],
    ['aW : RE:  Hallo', 'Hallo'],
    ['  Original: Re: Grüße  ', 'Original: Re: Grüße'],
    ['Re: Fwd: ', ''],
  ])('normalizes %s', (value, expected) => {
    expect(normalizeSubject(value)).toBe(expected);
  });
});

describe('attachment paths', () => {
  it.each([
    ['../../client\\Rechnung.pdf', 'Rechnung.pdf'],
    ['A:\u0000B<>:"|?*.txt', 'A__B_______.txt'],
    ['..', 'attachment.bin'],
    ['', 'attachment.bin'],
    ['folder/', 'attachment.bin'],
    ['CON.txt', 'attachment.bin'],
    ['com1 .pdf', 'attachment.bin'],
    ['lpt²', 'attachment.bin'],
    [' NUL ', 'attachment.bin'],
    ['LPT10.txt', 'LPT10.txt'],
    [' Bericht ... ', 'Bericht'],
    ['grüße.txt', 'grüße.txt'],
  ])('sanitizes %s', (value, expected) => {
    expect(sanitizeFilename(value)).toBe(expected);
  });

  it.each(['../escape.txt', '..\\escape.txt', '..', '.', '', '/tmp/escape', 'C:\\escape', '\\\\server\\share', 'file.txt:ads', 'file\0.txt'])(
    'rejects unsafe output filename %j', (filename) => {
      expect(() => resolveSafeOutputPath('downloads', filename)).toThrow(ValidationError);
    },
  );

  it('returns an absolute path for a safe filename', () => {
    expect(resolveSafeOutputPath('downloads', 'Bericht.txt')).toBe(resolve('downloads', 'Bericht.txt'));
  });
});
