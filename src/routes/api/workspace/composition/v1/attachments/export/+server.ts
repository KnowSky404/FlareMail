import type { RequestHandler } from './$types';
import { ApiError, readJsonBytes, withApiHandler } from '$lib/server/http/api';
import { invalid } from '$lib/server/workspace/composition-fields';
import { exportDraftFile } from '$lib/server/workspace/draft-file-export';
import { fileScope } from '$lib/server/workspace/draft-files';

export const POST: RequestHandler = withApiHandler(async event => {
  const h = event.request.headers;
  if (event.request.method!=='POST' || event.url.search || ['content-encoding','range','if-range','if-match','if-none-match',
    'if-modified-since','if-unmodified-since','x-attachment-revision','x-attachment-sha256','x-inbox-revision','x-search-proof',
    'x-flaremail-sha256','x-trash-revision','x-draft-request-sha256','x-composition-operation-id',
    'x-composition-request-sha256'].some(k => h.has(k))) invalid();
  const { env,a } = await fileScope(event);
  if (!/^application\/json(?:\s*;\s*charset=utf-8)?$/iu.test(h.get('content-type')??'')) {
    throw new ApiError(415,'UNSUPPORTED_MEDIA_TYPE','请求正文必须使用 UTF-8 JSON。');
  }
  const bytes = await readJsonBytes(event,{ maxBytes: 16*1024 });
  if (h.has('content-length') && Number(h.get('content-length'))!==bytes.length) invalid();
  return exportDraftFile(env,a,bytes);
});
