import { truncateUtf8 } from '$lib/domain/utf8';
import { readBodyObject } from '$lib/server/body';
import type { CloudflareEnv } from '$lib/server/cloudflare';
import { findBodyObject, type BodyEntityType } from '$lib/server/db/body';
import { ApiError } from '$lib/server/http/api';
import { sanitizeHtml } from '$lib/server/mail/html-sanitize';

interface BodySource {
  ownerId: string;
  entityType: BodyEntityType;
  entityId: string;
  pointer?: string | null;
  text: string;
  html: string;
}

const maxBodyObjectBytes = 512 * 1024;
const maxHtmlBytes = 64 * 1024;
const maxTextBytes = 24 * 1024;

/** Read plain text or safely extract it from HTML without fetching mail resources. */
export async function readBoundedWorkspaceMailText(
  env: CloudflareEnv,
  source: BodySource,
  signal?: AbortSignal
): Promise<{ body: string; truncated: boolean }> {
  signal?.throwIfAborted();
  let { text, html } = source;
  let partial = false;
  if (source.pointer) {
    const object = await findBodyObject(env.DB, source.pointer, source.ownerId, source.entityType, source.entityId);
    if (!object) throw new ApiError(503, 'BODY_OBJECT_NOT_FOUND', 'Mail body temporarily unavailable.');
    if (object.size_bytes <= maxBodyObjectBytes) {
      const canonical = await readBodyObject(env.BUCKET, object.r2_key, object.size_bytes, object.sha256);
      text = canonical.textBody;
      html = canonical.htmlBody;
    } else {
      partial = true;
    }
  }
  signal?.throwIfAborted();
  if (!text.trim() && html) {
    const input = truncateUtf8(html, maxHtmlBytes);
    partial ||= input !== html;
    text = sanitizeHtml(input).text;
  }
  const body = truncateUtf8(text, maxTextBytes);
  return { body, truncated: partial || body !== text };
}
