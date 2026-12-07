import { parseFragment, type DefaultTreeAdapterTypes } from 'parse5';
import { truncateUtf8, utf8ByteLength } from '$lib/domain/utf8';
import type { MailAiInput } from '$lib/domain/mail/ai';

const MAX_HTML_BYTES = 128 * 1024;
const nonTextElements = new Set(['script', 'style', 'template', 'noscript', 'svg', 'math', 'head']);
const blockElements = new Set([
  'article', 'aside', 'blockquote', 'div', 'dl', 'dt', 'dd', 'footer', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6',
  'header', 'li', 'main', 'ol', 'p', 'section', 'table', 'tr', 'ul'
]);

function htmlParagraphs(text: string) {
  return text.replace(/[^\S\n]*\n[^\S\n]*/gu, '\n').replace(/\n{3,}/gu, '\n\n').trim();
}

/** parse5 never executes scripts or fetches remote images/styles. */
export function aiHtmlText(html: string, preserveParagraphs = false): string {
  const text: string[] = [];
  const paragraphs: string[] = [];
  const endPre = Symbol('end preformatted text');
  let preformatted = false;
  // Iterative traversal also handles deeply nested, untrusted HTML in V8.
  const stack: Array<DefaultTreeAdapterTypes.Node | null | typeof endPre> = [
    parseFragment(truncateUtf8(html.slice(0, MAX_HTML_BYTES), MAX_HTML_BYTES))
  ];
  while (stack.length) {
    const node = stack.pop();
    if (node === endPre) {
      paragraphs.push(text.join(''));
      text.length = 0;
      preformatted = false;
      continue;
    }
    if (!node) { text.push(preserveParagraphs ? '\n' : ' '); continue; }
    if ('tagName' in node) {
      if (nonTextElements.has(node.tagName) || (preserveParagraphs && node.attrs.some(({ name }) => name === 'hidden'))) continue;
      if (preserveParagraphs) {
        if (node.tagName === 'br' || node.tagName === 'hr') text.push('\n');
        if (!preformatted && node.tagName === 'pre') {
          paragraphs.push(htmlParagraphs(text.join('')));
          text.length = 0;
          preformatted = true;
          stack.push(endPre);
        } else if (!preformatted && blockElements.has(node.tagName)) {
          text.push('\n');
          stack.push(null);
        }
        if (!preformatted && (node.tagName === 'td' || node.tagName === 'th')) text.push(' ');
      }
    }
    if (node.nodeName === '#text' && 'value' in node) {
      text.push(preserveParagraphs && !preformatted ? node.value.replace(/\s+/gu, ' ') : node.value);
    }
    if ('childNodes' in node) {
      if (!preserveParagraphs) stack.push(null);
      for (let index = node.childNodes.length - 1; index >= 0; index--) stack.push(node.childNodes[index]);
    }
  }
  const joined = text.join('');
  return preserveParagraphs
    ? [...paragraphs, htmlParagraphs(joined)].filter(Boolean).join('\n\n')
    : joined.replace(/\s+/gu, ' ').trim();
}

export function prepareMailAiTranslationBody(textBody: string, htmlBody: string) {
  const plain = textBody.trim();
  return {
    body: plain || aiHtmlText(htmlBody, true),
    truncated: !plain && utf8ByteLength(htmlBody.slice(0, MAX_HTML_BYTES + 1)) > MAX_HTML_BYTES
  };
}

export function prepareMailAiInput(
  subject: string, sender: string, textBody: string, htmlBody: string,
  language: MailAiInput['language'], maxInputChars: number
): MailAiInput {
  const body = textBody.trim() || aiHtmlText(htmlBody);
  return {
    subject: subject.slice(0, 512), sender: sender.slice(0, 320),
    body: body.slice(0, maxInputChars), language,
    truncated: body.length > maxInputChars || (!textBody.trim() && utf8ByteLength(htmlBody.slice(0, MAX_HTML_BYTES + 1)) > MAX_HTML_BYTES)
  };
}

export async function mailAiFingerprint(input: MailAiInput, model: string, baseUrl: string, version: number) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(JSON.stringify({ input, model, baseUrl, version })));
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');
}
