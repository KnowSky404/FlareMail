import type { MailTechnicalHeader } from './types';

export interface MailUnsubscribe {
  url: string;
  oneClick: boolean;
}

export const ONE_CLICK_UNSUBSCRIBE = 'List-Unsubscribe=One-Click';

/** Select one unambiguous HTTPS destination from a List-Unsubscribe field. */
export function getUnsubscribeUrl(headers: MailTechnicalHeader[]): string | null {
  const fields = headers.filter(({ name }) => name === 'list-unsubscribe');
  if (fields.length !== 1) return null;
  const entries = fields[0].value.split(/,(?=[ \t]*<)/u).map((entry) => entry.trim());
  const urls: string[] = [];
  for (const entry of entries) {
    const uri = /^<([^<>\s\p{Cc}]+)>$/u.exec(entry)?.[1];
    if (!uri) return null;
    if (!/^https:/iu.test(uri)) continue;
    if (!/^https:\/\/[^/\\]/iu.test(uri) || /[\\#]/u.test(uri)) return null;
    const url = URL.parse(uri);
    if (!url || url.href.length > 2048 || url.username || url.password || url.port) return null;
    // Reject IP literals and local or single-label hosts. This is a link policy,
    // not a claim that the hostname's DNS records are public.
    if (!/^(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z][a-z0-9-]*$/iu.test(url.hostname) ||
        /\.(?:localhost|local|internal|home\.arpa)$/iu.test(url.hostname)) return null;
    urls.push(url.href);
  }
  return urls.length === 1 ? urls[0] : null;
}
