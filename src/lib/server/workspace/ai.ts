import { fromInboundMessageId, isInboundMessageId } from '$lib/domain/mail';
import { MAIL_AI_VERSION, type MailAiAnalysis, type MailAiInput, type MailAiTranslation, type MailAiTranslationLanguage } from '$lib/domain/mail/ai';
import type { CloudflareEnv } from '$lib/server/cloudflare';
import { readBodyObject } from '$lib/server/body';
import { findBodyObject } from '$lib/server/db/body';
import { applyMailAiCategory, claimMailAi, consumeMailAiQuota, finishMailAi, readMailAi, type MailAiKey } from '$lib/server/db/mail-ai';
import { resolveWorkspaceMailAiRouting } from '$lib/server/ai/settings';
import type { MailAiConfig } from '$lib/server/ai/config';
import { mailAiFingerprint, prepareMailAiInput, prepareMailAiTranslationBody } from '$lib/server/ai/input';
import { createMailAiProvider, validateMailAiAnalysis, type MailAiProvider, type MailAiTranslationProvider } from '$lib/server/ai/provider';
import { categorySenderAddress, classifyInboxCategory } from '$lib/domain/mail/categories';
import { isSupportedLocale, type Locale } from '$lib/i18n/locale';
import { ApiError } from '$lib/server/http/api';
import { readWorkspaceMessage } from './reader';
import type { WorkspaceContext } from './shared';

type MailAiRouting = Awaited<ReturnType<typeof resolveWorkspaceMailAiRouting>>;
type ConfiguredRouting = Extract<MailAiRouting, { status: 'configured' }>;

function requireSameAiRouting(latest: MailAiRouting, routing: ConfiguredRouting) {
  if (latest.status !== 'configured' || latest.revision !== routing.revision ||
    (!routing.revision && JSON.stringify(latest.legacyConfig) !== JSON.stringify(routing.legacyConfig))) {
    throw aiSettingsChanged();
  }
}

function aiSettingsChanged() {
  return new ApiError(409, 'AI_SETTINGS_CHANGED', 'AI settings changed. Please retry.');
}

async function readEligibleMessage(env: CloudflareEnv, session: WorkspaceContext, id: string) {
  const message = await readWorkspaceMessage(env, session, id);
  if (!message) throw new ApiError(404, 'MESSAGE_NOT_FOUND', 'Message not found.');
  if (message.folder !== 'inbox' || message.quarantinedAt) throw new ApiError(409, 'AI_MESSAGE_UNSUPPORTED', 'AI is unavailable for this message.');
  const blocked = await env.DB.prepare('SELECT 1 FROM blocked_senders WHERE owner_user_id = ? AND email = ?')
    .bind(session.userId, categorySenderAddress(message.fromEmail)).first();
  if (blocked) throw new ApiError(409, 'AI_MESSAGE_UNSUPPORTED', 'AI is unavailable for blocked messages.');
  return message;
}

async function loadMessageContent(env: CloudflareEnv, session: WorkspaceContext, id: string) {
  const message = await readEligibleMessage(env, session, id);
  const key: MailAiKey = { owner: session.userId, kind: isInboundMessageId(id) ? 'inbound' : 'workspace', id: isInboundMessageId(id) ? fromInboundMessageId(id) : id };
  const row = key.kind === 'inbound'
    ? await env.DB.prepare('SELECT text_body, html_body, body_object_id FROM email_messages WHERE owner_user_id = ? AND id = ?').bind(key.owner, key.id).first<{ text_body: string; html_body: string; body_object_id: string | null }>()
    : await env.DB.prepare('SELECT COALESCE(NULLIF(text_body, \'\'), body) AS text_body, html_body, body_object_id FROM workspace_messages WHERE user_id = ? AND id = ?').bind(key.owner, key.id).first<{ text_body: string; html_body: string; body_object_id: string | null }>();
  if (!row) throw new ApiError(404, 'MESSAGE_NOT_FOUND', 'Message not found.');
  let text = row.text_body ?? '';
  let html = row.html_body ?? '';
  let bodyFingerprint: string | null = null;
  if (row.body_object_id) {
    const object = await findBodyObject(env.DB, row.body_object_id, key.owner, key.kind === 'inbound' ? 'email_message' : 'workspace_message', key.id);
    if (!object || !env.BUCKET) throw new ApiError(503, 'AI_BODY_UNAVAILABLE', 'Email body is unavailable.');
    try {
      const body = await readBodyObject(env.BUCKET, object.r2_key, object.size_bytes, object.sha256);
      text = body.textBody; html = body.htmlBody;
      bodyFingerprint = object.sha256;
    } catch { throw new ApiError(409, 'AI_BODY_UNAVAILABLE', 'Email body integrity check failed.'); }
  }
  return { key, message, text, html, canonicalBody: bodyFingerprint ?? JSON.stringify([text, html]) };
}

type MessageContent = Awaited<ReturnType<typeof loadMessageContent>>;

function projectInput(
  content: MessageContent, language: MailAiInput['language'], candidates: Omit<MailAiConfig, 'apiKey'>[]
) {
  const { message, text, html, canonicalBody } = content;
  const maxChars = Math.max(...candidates.map((candidate) => candidate.maxInputChars));
  const prepared = prepareMailAiInput(message.subject, message.fromEmail, text, html, language, maxChars);
  const hashes = new Map<boolean, Promise<string>>();
  return async (candidate: Omit<MailAiConfig, 'apiKey'>) => {
    const input = { ...prepared, body: prepared.body.slice(0, candidate.maxInputChars),
      truncated: prepared.truncated || prepared.body.length > candidate.maxInputChars };
    // Include the full canonical body in the cache identity, including the omitted tail.
    let contentHash = hashes.get(input.truncated);
    if (!contentHash) {
      contentHash = mailAiFingerprint({ ...input, body: canonicalBody }, '', '', MAIL_AI_VERSION);
      hashes.set(input.truncated, contentHash);
    }
    const hash = await contentHash;
    const fingerprint = await mailAiFingerprint({ ...input, body: JSON.stringify([input.body, hash]) },
      candidate.model, `${candidate.baseUrl}#${candidate.apiFormat}`, MAIL_AI_VERSION);
    return { input, fingerprint, contentHash: hash, candidate };
  };
}

export async function workspaceMailAi(
  env: CloudflareEnv, session: WorkspaceContext, id: string,
  options: {
    language?: Locale;
    analyze?: boolean;
    regenerate?: boolean;
    timeoutMs?: number;
    beforeAnalyze?: () => Promise<boolean>;
    /** Recheck guarded background authorization immediately before a rotating provider call. */
    checkAnalyzeAuthorization?: () => Promise<boolean>;
  },
  provider?: MailAiProvider
) {
  if (session.storage !== 'd1') throw new ApiError(503, 'WORKSPACE_UNAVAILABLE', 'Workspace storage unavailable.');
  if (options.language !== undefined && !isSupportedLocale(options.language)) throw new ApiError(400, 'AI_INVALID_LANGUAGE', 'Unsupported interface language.');
  if (options.timeoutMs !== undefined && (!Number.isSafeInteger(options.timeoutMs) || options.timeoutMs < 1)) throw new ApiError(400, 'AI_INVALID_REQUEST', 'Invalid analysis time budget.');
  const deadline = options.timeoutMs === undefined ? null : Date.now() + options.timeoutMs;
  const state = await resolveWorkspaceMailAiRouting(env, session.userId);
  const language = state.summaryLanguage === 'auto' ? state.backgroundLanguage : state.summaryLanguage;
  if (state.status !== 'configured') {
    await readEligibleMessage(env, session, id);
    return { status: state.status, analysis: null, language };
  }
  const routing = state;
  const content = await loadMessageContent(env, session, id);
  const { key } = content;
  const candidates = routing.candidates;
  const project = projectInput(content, language, candidates);

  async function requireCurrentConfiguration() {
    const latest = await resolveWorkspaceMailAiRouting(env, session.userId);
    const latestLanguage = latest.summaryLanguage === 'auto' ? latest.backgroundLanguage : latest.summaryLanguage;
    requireSameAiRouting(latest, routing);
    if (latestLanguage !== language) throw aiSettingsChanged();
  }

  async function applyCategory(analysis: MailAiAnalysis) {
    if (options.analyze && !options.beforeAnalyze && routing.automaticClassification && routing.classificationConsent) {
      const applied = await applyMailAiCategory(env.DB, key, analysis, routing.classificationConsent);
      return applied === null ? classifyInboxCategory(content.message.fromEmail, content.message.subject) : applied;
    }
  }

  const cached = await readMailAi(env.DB, key);
  let matched: Awaited<ReturnType<typeof project>> | undefined;
  if (cached?.result_json) {
    for (const candidate of candidates) {
      if (candidate.model !== cached.model) continue;
      const projected = await project(candidate);
      if (projected.fingerprint === cached.fingerprint) {
        matched = projected;
        break;
      }
    }
    if (matched && !options.regenerate) {
      let analysis: MailAiAnalysis;
      try { analysis = validateMailAiAnalysis(JSON.parse(cached.result_json), matched.input); }
      catch { throw new ApiError(409, 'AI_CACHE_INVALID', 'Saved analysis is invalid. Regenerate it.'); }
      return { status: 'ready', analysis, language, truncated: matched.input.truncated, updatedAt: cached.result_updated_at,
        appliedCategory: await applyCategory(analysis), refreshing: cached.status === 'processing' && cached.lease_until > Date.now() };
    }
  }
  if (!options.analyze) return { status: cached?.status === 'processing' && cached.lease_until > Date.now() ? 'processing' : 'empty', analysis: null, language };

  // Claim with the current cache identity if valid. Rotation can pick a different
  // provider for regeneration without erasing the last result during a failed attempt.
  const initial = matched ?? await project(candidates[0]);
  if (!initial.input.body.trim()) throw new ApiError(422, 'AI_BODY_EMPTY', 'This message has no readable text.');
  const token = await claimMailAi(env.DB, key, initial.fingerprint, initial.candidate.model, Boolean(options.regenerate));
  if (!token) throw new ApiError(429, 'AI_BUSY', 'Analysis is busy or cooling down. Retry in a minute.');
  const authorizationError = () => new ApiError(409, 'AI_AUTHORIZATION_CHANGED', 'AI authorization changed.');
  function remainingBudget() {
    if (deadline === null) return Infinity;
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw new ApiError(503, 'AI_TIMEOUT', 'AI analysis timed out.', undefined, { reason: 'before_provider_request' });
    return remaining;
  }
  try {
    if (!await consumeMailAiQuota(env.DB, key.owner)) throw new ApiError(429, 'AI_QUOTA_EXCEEDED', 'AI analysis hourly limit reached.');
    let index = 0;
    if (routing.reserveTurn) {
      await requireCurrentConfiguration();
      if (options.beforeAnalyze && !await options.beforeAnalyze()) throw authorizationError();
      remainingBudget();
      index = await routing.reserveTurn();
    }
    const selected = initial.candidate === candidates[index] ? initial : await project(candidates[index]);
    const config = { ...await routing.resolveConfig(index) };
    await requireCurrentConfiguration();
    // For production background dispatchers, this is the last await before the external request.
    const authorize = routing.reserveTurn ? options.checkAnalyzeAuthorization : options.beforeAnalyze;
    if (authorize && !await authorize()) throw authorizationError();
    config.timeoutMs = Math.min(config.timeoutMs, remainingBudget());
    const analysis = validateMailAiAnalysis(
      await (provider ?? createMailAiProvider(config, fetch, { retryRateLimit: !options.beforeAnalyze })).analyze(selected.input), selected.input);
    // Recheck visibility and content after the external request, before returning or saving.
    const current = await loadMessageContent(env, session, id);
    if ((await projectInput(current, language, [selected.candidate])(selected.candidate)).contentHash !== selected.contentHash) {
      throw new ApiError(409, 'AI_CONTENT_CHANGED', 'The message changed. Please retry.');
    }
    await requireCurrentConfiguration();
    const updatedAt = Date.now();
    const completed = await finishMailAi(env.DB, key, token, JSON.stringify(analysis), updatedAt, {
      fingerprint: selected.fingerprint, model: config.model, revision: routing.legacyConfig ? undefined : routing.revision ?? undefined
    });
    if (!completed.meta.changes) throw new ApiError(409, 'AI_CLAIM_LOST', 'Analysis expired. Please retry.');
    return { status: 'ready', analysis, language, truncated: selected.input.truncated, updatedAt, appliedCategory: await applyCategory(analysis) };
  } catch (error) {
    await finishMailAi(env.DB, key, token, null);
    throw error;
  }
}

export async function translateWorkspaceMail(
  env: CloudflareEnv, session: WorkspaceContext, id: string, language: MailAiTranslationLanguage,
  provider?: MailAiTranslationProvider
): Promise<MailAiTranslation> {
  if (session.storage !== 'd1') throw new ApiError(503, 'WORKSPACE_UNAVAILABLE', 'Workspace storage unavailable.');
  const routing = await resolveWorkspaceMailAiRouting(env, session.userId);
  if (routing.status !== 'configured') {
    await readEligibleMessage(env, session, id);
    throw new ApiError(409, routing.status === 'disabled' ? 'AI_DISABLED' : 'AI_UNCONFIGURED', 'Mail AI is unavailable.');
  }

  const content = await loadMessageContent(env, session, id);
  const source = prepareMailAiTranslationBody(content.text, content.html);
  if (!source.body.trim()) throw new ApiError(422, 'AI_BODY_EMPTY', 'This message has no readable text.');
  if (!await consumeMailAiQuota(env.DB, session.userId)) throw new ApiError(429, 'AI_QUOTA_EXCEEDED', 'Mail AI hourly limit reached.');

  const index = routing.reserveTurn ? await routing.reserveTurn() : 0;
  const config = await routing.resolveConfig(index);
  const body = source.body.slice(0, config.maxInputChars).replace(/[\uD800-\uDBFF]$/u, '');
  await readEligibleMessage(env, session, id);
  requireSameAiRouting(await resolveWorkspaceMailAiRouting(env, session.userId), routing);
  const translation = await (provider ?? createMailAiProvider(config)).translate({ body, language });

  const current = await loadMessageContent(env, session, id);
  if (current.canonicalBody !== content.canonicalBody) {
    throw new ApiError(409, 'AI_CONTENT_CHANGED', 'The message changed. Please retry.');
  }
  requireSameAiRouting(await resolveWorkspaceMailAiRouting(env, session.userId), routing);
  return { ...translation, truncated: source.truncated || source.body.length > body.length };
}
