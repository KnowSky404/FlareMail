import { getUnsubscribeUrl, ONE_CLICK_UNSUBSCRIBE } from '$lib/domain/mail/unsubscribe';

// Stored in headers_json but never accepted from MIME or exposed as a technical header.
export const VERIFIED_UNSUBSCRIBE_HEADER = 'x-flaremail-verified-list-unsubscribe';

type MimeHeader = { key: string; value: string };

function signedHeaders(signature: string): Map<string, string> {
  return new Map(signature.split(';').flatMap((tag) => {
    const match = /^\s*([a-z]+)\s*=\s*(.*?)\s*$/u.exec(tag);
    return match ? [[match[1], match[2]] as const] : [];
  }));
}

/** Use only the first authentication result prepended by the Cloudflare receiving MX. */
export function verifiedUnsubscribeUrl(headers: MimeHeader[]): string | null {
  const post = headers.filter(({ key }) => key.trim() === 'list-unsubscribe-post');
  if (post.length !== 1 || post[0].key !== 'list-unsubscribe-post' || post[0].value.trim() !== ONE_CLICK_UNSUBSCRIBE) return null;
  const auth = headers.find(({ key }) => key === 'authentication-results')?.value;
  if (!auth) return null;
  // Accept the unambiguous subset of RFC 8601 emitted by the receiving MX.
  // Reject nested comments and quoted properties containing separators.
  const result = auth.replace(/\([^();"\\]*\)/gu, ' ').replace(/"([A-Za-z0-9+./=_@:-]+)"/gu, '$1');
  if (/[()"\\]/u.test(result)) return null;
  const [service, ...checks] = result.split(';').map((part) => part.trim());
  if (service.toLowerCase() !== 'mx.cloudflare.net') return null;

  const list = headers.filter(({ key }) => key.trim() === 'list-unsubscribe');
  if (list.length !== 1 || list[0].key !== 'list-unsubscribe') return null;
  const url = getUnsubscribeUrl([{ name: list[0].key, value: list[0].value }]);
  if (!url) return null;

  const signatures = headers.filter(({ key }) => key === 'dkim-signature').map(({ value }) => signedHeaders(value));
  const dkim = checks.filter((check) => /^dkim\s*=/iu.test(check));
  for (const check of dkim) {
    if (!/^dkim\s*=\s*pass(?:\s|$)/iu.test(check)) continue;
    const prefix = /(?:^|\s)header\.b\s*=\s*([A-Za-z0-9+/]{8,})(?=\s|$)/u.exec(check)?.[1];
    const candidates = prefix
      ? signatures.filter((tags) => tags.get('b')?.replace(/[ \t]+/gu, '').startsWith(prefix))
      : signatures.length === 1 && dkim.length === 1 ? signatures : [];
    if (candidates.length !== 1) continue;
    const names = candidates[0].get('h')?.toLowerCase().split(':').map((name) => name.trim());
    if (names?.includes('list-unsubscribe') && names.includes('list-unsubscribe-post')) return url;
  }
  return null;
}
