import type { MailTechnicalHeader } from '$lib/domain/mail';
import { getUnsubscribeUrl, type MailUnsubscribe } from '$lib/domain/mail/unsubscribe';
import { VERIFIED_UNSUBSCRIBE_HEADER } from './unsubscribe';

function parseTechnicalHeaders(value: string): MailTechnicalHeader[] {
  try {
    const parsed: unknown = JSON.parse(value);
    if (!Array.isArray(parsed)) return [];
    return parsed.flatMap((entry) => {
      if (!entry || typeof entry !== 'object') return [];
      const { name, value } = entry as Record<string, unknown>;
      return typeof name === 'string' && typeof value === 'string'
        ? [{ name: name.slice(0, 64), value: value.slice(0, 2048) }]
        : [];
    }).slice(0, 65);
  } catch {
    return [];
  }
}

export function readInboundHeaders(value: string, appOrigin: string): {
  headers: MailTechnicalHeader[];
  unsubscribe: MailUnsubscribe | null;
} {
  const stored = parseTechnicalHeaders(value);
  const proof = stored.find(({ name }) => name === VERIFIED_UNSUBSCRIBE_HEADER);
  const headers = stored.filter(({ name }) => name !== VERIFIED_UNSUBSCRIBE_HEADER).slice(0, 64);
  const url = getUnsubscribeUrl(headers);
  const unsubscribe = url && new URL(url).origin !== appOrigin
    ? { url, oneClick: proof?.value === url }
    : null;
  return { headers, unsubscribe };
}
