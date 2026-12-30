/** Built Worker scheduled entrypoint, isolated local Workerd/D1 and intercepted read-only provider metadata.
 * Run after a fresh local-target build; see docs/verification/domain-health-d1-lease.md. */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { createHash } from 'node:crypto';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { resolve } from 'node:path';
import { readFile, realpath, readdir } from 'node:fs/promises';

const root = fileURLToPath(new URL('../..', import.meta.url));
const bundle = resolve(root, 'worker/.cloudflare/output/v1/workers/default/bundle');
assert.equal(process.argv.length, 2, 'fixed local fixture only');
const local = JSON.parse(await readFile(resolve(root, 'cloudflare.local.json'), 'utf8'));
assert.equal(local.vars.APP_ENV, 'development');
const plugin = createRequire(await realpath(resolve(root, 'node_modules/@cloudflare/vite-plugin/dist/index.mjs')));
const { Miniflare, convertV4MiniflareOptions } = await import(pathToFileURL(plugin.resolve('miniflare')));
const git = (...args) => {
  const r = spawnSync('git', ['-C', root, ...args], { encoding: 'utf8' });
  assert.equal(r.status, 0, 'use a fresh build of an exact committed source');
  return r.stdout.trim();
};
git('diff', '--quiet', 'HEAD', '--', 'src', 'worker', 'migrations', 'routing-migrations', 'schema.sql', 'bun.lock', 'package.json', 'cloudflare.config.ts', 'cloudflare.local.json', 'vite.config.ts', 'scripts/cloudflare.ts', 'scripts/cloudflare-target.ts');
const modules = ['index.js', ...(await readdir(resolve(bundle, 'assets'), { recursive: true })).filter(path => path.endsWith('.js')).map(path => 'assets/' + path).sort()];
const digest = createHash('sha256');
for (const path of modules) {
  const bytes = await readFile(resolve(bundle, path));
  digest.update(path + '\0' + bytes.length + '\0').update(bytes);
}
console.log('SOURCE', git('rev-parse', 'HEAD'), 'tree=' + git('rev-parse', 'HEAD^{tree}'), 'bundle-js-sha256=' + digest.digest('hex'));

const owner = 'health-synthetic-owner';
const workerName = 'health-synthetic-worker';
const primary = { id: 'primary-domain', name: 'primary.test', zone: 'a'.repeat(32), policy: 'reject' };
const preview = { id: 'preview-domain', name: 'preview.test', zone: 'b'.repeat(32), policy: 'collect' };
const excluded = { id: 'preview-unowned', name: 'excluded.test', zone: 'c'.repeat(32), policy: 'collect' };
const cfToken = 'health-synthetic-invalid-cf-token';
const resendToken = 'health-synthetic-invalid-resend-token';
const calls = [];
let unexpectedEgress = 0;
let pauseZone;
let failPreviewZone = false;
const cfResponse = result => Response.json({ success: true, result });
const config = convertV4MiniflareOptions({
  host: '127.0.0.1', port: 0, unsafeTriggerHandlers: true, telemetry: { enabled: false },
  compatibilityDate: local.compatibilityDate, compatibilityFlags: local.compatibilityFlags,
  modules: modules.map(path => ({ type: 'ESModule', path: resolve(bundle, path) })), modulesRoot: bundle,
  name: 'flaremail', serviceBindings: { ASSETS: () => new Response(null, { status: 404 }) },
  bindings: {
    APP_ENV: 'production', AUTH_MODE: 'local', ALLOW_FAKE_SERVICES: 'false',
    AUTO_REPLY_ENABLED: 'false', INBOUND_NOTIFICATION_ENABLED: 'false', TELEGRAM_ENABLED: 'false',
    REAL_V2_ENABLED: 'false', REAL_V2_WEBHOOK_ENABLED: 'false',
    CLOUDFLARE_EMAIL_ROUTING_READ_TOKEN: cfToken, RESEND_API_KEY: resendToken,
    INBOUND_ROUTING_SCOPE: { environment: 'production', workerName, readOnly: true },
    // The production scheduler observes this PRE even while inbound is paused.
    PRE_INBOUND_SETTINGS: { recipient: null, enabled: false }
  },
  d1Databases: { DB: 'health-primary-only', PRE_INBOUND_DB: 'health-pre-only', INBOUND_ROUTING_DB: 'health-routing-only' },
  r2Buckets: { BUCKET: 'health-primary-only', PRE_INBOUND_BUCKET: 'health-pre-only' },
  kvNamespaces: { OAUTH_KV: 'health-synthetic-only' },
  outboundService: async request => {
    const url = new URL(request.url);
    if (request.method === 'GET' && url.origin === 'https://api.cloudflare.com' && request.headers.get('authorization') === 'Bearer ' + cfToken) {
      for (const domain of [primary, preview]) {
        const prefix = '/client/v4/zones/' + domain.zone;
        if (url.pathname === prefix && !url.search) {
          calls.push(domain.id + ':zone');
          if (domain === preview && pauseZone) {
            const pending = pauseZone;
            pauseZone = undefined;
            pending.entered();
            await pending.hold;
          }
          if (domain === preview && failPreviewZone) return new Response(null, { status: 503 });
          return cfResponse({ id: domain.zone, name: domain.name, account: { id: 'synthetic-account' } });
        }
        if (url.pathname === prefix + '/email/routing/rules/catch_all' && !url.search) {
          calls.push(domain.id + ':catch-all');
          return cfResponse({ enabled: true, actions: [{ type: 'worker', value: [workerName] }] });
        }
        if (domain === primary && url.pathname === prefix + '/email/routing/rules' && url.searchParams.get('page') === '1') {
          calls.push(domain.id + ':rules');
          return cfResponse([]);
        }
      }
    }
    if (request.method === 'GET' && url.origin === 'https://api.resend.com' && url.pathname === '/domains' && request.headers.get('authorization') === 'Bearer ' + resendToken) {
      calls.push('primary:resend-domain');
      return Response.json({ data: [{ id: 'resend-domain-synthetic', name: primary.name, status: 'verified', capabilities: { sending: 'enabled' } }], has_more: false });
    }
    unexpectedEgress++;
    return new Response(null, { status: 503 });
  }
});
assert.equal(config.workers.length, 1);
assert.equal(config.workers[0].dev.outboundService.type, 'fetcher');
assert.equal(typeof config.workers[0].dev.outboundService.handler, 'function');
const mf = new Miniflare(config);
const migrationParser = 'import json,sqlite3,sys\nfor p in sys.argv[1:]:\n s="";a=[]\n for l in open(p,encoding="utf-8"):\n  s+=l\n  if sqlite3.complete_statement(s):\n   a.append(s.strip());s=""\n if s.strip() and any(x.strip() and not x.lstrip().startswith("--") for x in s.splitlines()): raise ValueError("unfinished SQL")\n print(json.dumps(a))';
const migrations = (await readdir(resolve(root, 'migrations'))).filter(f => /^\d+.*\.sql$/u.test(f)).sort();
const first = (db, sql, ...args) => db.prepare(sql).bind(...args).first();
const run = (db, sql, ...args) => db.prepare(sql).bind(...args).run();
async function apply(db, paths) {
  const output = spawnSync('python3', ['-c', migrationParser, ...paths], { encoding: 'utf8', maxBuffer: 8 * 1024 * 1024 });
  assert.equal(output.status, 0);
  for (const line of output.stdout.trim().split('\n')) {
    const statements = JSON.parse(line);
    if (statements.length) await db.batch(statements.map(sql => db.prepare(sql)));
  }
}
async function migrate(db, start, end) {
  await apply(db, migrations.filter(f => Number(f.slice(0, 4)) > start && Number(f.slice(0, 4)) <= end).map(f => resolve(root, 'migrations', f)));
  assert.equal((await first(db, "SELECT schema_version FROM workspace_schema_metadata WHERE schema_name='flaremail'")).schema_version, end);
}
async function seed(db, domain) {
  await run(db, "INSERT INTO workspace_users(id,name,role) VALUES(?,'Synthetic owner','owner')", owner);
  await run(db, 'INSERT INTO workspace_owner(singleton,user_id) VALUES(1,?)', owner);
  await addDomain(db, domain);
}
async function addDomain(db, domain) {
  await run(db, `INSERT INTO mail_domains(id,owner_user_id,domain_name,cloudflare_zone_id,cloudflare_account_id,worker_name,unknown_recipient_policy)
    VALUES(?,?,?,?,'synthetic-account',?,?)`, domain.id, owner, domain.name, domain.zone, workerName, domain.policy);
}
const row = (db, d) => first(db, `SELECT cloudflare_check_token,cloudflare_check_expires_at,cloudflare_checked_at,
    cloudflare_next_check_at,catch_all_checked_at,last_error_code,cloudflare_error_code,
    resend_check_token,resend_check_expires_at,resend_checked_at,resend_status,resend_sending_status,resend_next_check_at
    FROM mail_domains WHERE id=?`, d.id);
const clock = async db => (await first(db, 'SELECT generation FROM workspace_send_clock WHERE singleton=1')).generation;
const resetDue = (db, d) => run(db, `UPDATE mail_domains SET cloudflare_next_check_at=NULL, resend_next_check_at=NULL WHERE id=?`, d.id);
function count(label) { return calls.filter(value => value === label).length; }
async function until(predicate, label, timeout = 5000) {
  const end = Date.now() + timeout;
  do {
    if (await predicate()) return;
    await new Promise(r => setTimeout(r, 25));
  } while (Date.now() < end);
  throw Error('Timed out: ' + label);
}
async function tick(endpoint) {
  const url = new URL('/cdn-cgi/local/scheduled', endpoint);
  url.searchParams.set('cron', '* * * * *');
  url.searchParams.set('time', String(Date.now()));
  url.searchParams.set('format', 'json');
  const response = await fetch(url, { redirect: 'error' });
  assert.equal(response.status, 200);
  await response.arrayBuffer();
}
function pauseNextPreviewRead() {
  let release, entered;
  const hold = new Promise(resolve => { release = resolve; });
  const reached = new Promise(resolve => { entered = resolve; });
  pauseZone = { hold, entered };
  return { reached, release };
}
function promiseTimeout(promise, label, ms = 3000) {
  let timer;
  return Promise.race([promise, new Promise((_, reject) => { timer = setTimeout(() => reject(Error(label)), ms); })]).finally(() => clearTimeout(timer));
}

try {
  const endpoint = await mf.ready;
  assert.equal(endpoint.hostname, '127.0.0.1');
  const prodDb = await mf.getD1Database('DB'), preDb = await mf.getD1Database('PRE_INBOUND_DB'), registry = await mf.getD1Database('INBOUND_ROUTING_DB');
  const routingFiles = (await readdir(resolve(root, 'routing-migrations'))).filter(f => f.endsWith('.sql')).sort();
  await apply(registry, routingFiles.map(f => resolve(root, 'routing-migrations', f)));
  await run(registry, "INSERT INTO inbound_routing_ownership(kind,route_key,environment) VALUES('catch_all',?,'preview')", preview.name);
  await migrate(prodDb, 0, 43);
  await migrate(preDb, 0, 43);
  await seed(prodDb, primary);
  await seed(preDb, preview);
  await addDomain(preDb, excluded);
  const assertPrimary = async () => {
    const value = await row(prodDb, primary);
    assert.equal(value.cloudflare_check_token, null);
    assert.equal(value.cloudflare_check_expires_at, null);
    assert(value.cloudflare_checked_at);
    assert.equal(value.resend_check_token, null);
    assert.equal(value.resend_check_expires_at, null);
    assert(value.resend_checked_at);
    assert.equal(value.resend_status, 'verified');
    assert.equal(value.resend_sending_status, 'enabled');
  };
  const assertPreview = async () => {
    const value = await row(preDb, preview);
    assert.equal(value.cloudflare_check_token, null);
    assert.equal(value.cloudflare_check_expires_at, null);
    assert(value.catch_all_checked_at);
    assert.equal(value.last_error_code, 'preview_catch_all_cron_verified');
    assert.equal(value.cloudflare_checked_at, null); // narrow PRE observation, not full domain health
    assert.equal(value.resend_checked_at, null);
    assert.equal(value.resend_check_token, null);
    assert.equal((await row(preDb, excluded)).catch_all_checked_at, null);
  };
  async function successTick(label, clockedProd, clockedPre) {
    const pStart = count(primary.id + ':zone'), vStart = count(preview.id + ':zone'), rStart = count('primary:resend-domain');
    const beforeProdClock = clockedProd ? await clock(prodDb) : null;
    const beforePreClock = clockedPre ? await clock(preDb) : null;
    await tick(endpoint);
    try {
      await until(async () => count(primary.id + ':zone') === pStart + 1 && count(preview.id + ':zone') === vStart + 1 && count('primary:resend-domain') === rStart + 1 &&
        (await row(prodDb, primary)).cloudflare_check_token === null && (await row(prodDb, primary)).resend_check_token === null && (await row(preDb, preview)).cloudflare_check_token === null, label);
    } catch (error) {
      const p = await row(prodDb, primary), v = await row(preDb, preview);
      console.error('LEASE FAILURE', label, { primaryCloudflareBusy: p.cloudflare_check_token !== null, primaryResendBusy: p.resend_check_token !== null, previewBusy: v.cloudflare_check_token !== null, primaryZoneCalls: count(primary.id + ':zone') - pStart, previewZoneCalls: count(preview.id + ':zone') - vStart, resendCalls: count('primary:resend-domain') - rStart });
      throw error;
    }
    await assertPrimary(); await assertPreview();
    if (clockedProd) assert.equal(await clock(prodDb), beforeProdClock + 4); // two providers, claim + finalize
    if (clockedPre) assert.equal(await clock(preDb), beforePreClock + 2); // only Cloudflare claim + finalize
    console.log('PASS', label);
  }
  await successTick('primary43 / PRE43 legacy schedule', false, false);
  await migrate(preDb, 43, 51);
  await resetDue(prodDb, primary); await resetDue(preDb, preview);
  // Reproduce the D1 response difference before running the actual entrypoint.
  const before = await clock(preDb);
  const diagnostic = await run(preDb, 'UPDATE mail_domains SET updated_at=? WHERE id=? AND owner_user_id=?', new Date().toISOString(), preview.id, owner);
  assert.equal(diagnostic.meta.changes, 2);
  assert.equal(await clock(preDb), before + 1);
  console.log('D1 schema51: one direct domain update, meta.changes=2, clock delta=1');
  await successTick('primary43 / PRE51 migrated shared schedule', false, true);
  await migrate(prodDb, 43, 56); await migrate(preDb, 51, 56);
  await resetDue(prodDb, primary); await resetDue(preDb, preview);
  await successTick('primary56 / PRE56 both provider leases', true, true);

  // Same PRE row: an overlapping scheduled check must not acquire an active claim.
  await resetDue(preDb, preview);
  const startCalls = count(preview.id + ':zone');
  const concurrent = pauseNextPreviewRead();
  let pending = tick(endpoint);
  try {
    await promiseTimeout(concurrent.reached, 'first PRE provider read not reached');
    const active = await row(preDb, preview);
    assert(active.cloudflare_check_token);
    assert(active.cloudflare_check_expires_at);
    const overlap = tick(endpoint);
    await promiseTimeout(overlap, 'busy scheduled invocation failed to return');
    assert.equal((await row(preDb, preview)).cloudflare_check_token, active.cloudflare_check_token);
    assert.equal(count(preview.id + ':zone'), startCalls + 1);
  } finally { concurrent.release(); await pending; }
  await until(async () => (await row(preDb, preview)).cloudflare_check_token === null, 'overlap cleanup');
  await assertPreview();
  console.log('PASS competing scheduled check retains active lease and makes one provider read');

  // Supersede the observed claim while its real provider metadata response is pending.
  // A stale completion must not clear the newer owner's token or observation.
  await resetDue(preDb, preview);
  const stale = pauseNextPreviewRead();
  pending = tick(endpoint);
  const keepExpires = new Date(Date.now() + 120_000).toISOString();
  try {
    await promiseTimeout(stale.reached, 'stale PRE provider read not reached');
    assert((await row(preDb, preview)).cloudflare_check_token);
    await run(preDb, `UPDATE mail_domains SET cloudflare_check_token='newer-synthetic-lease', cloudflare_check_expires_at=?,
      last_error_code='cloudflare_permission_denied' WHERE id=?`, keepExpires, preview.id);
  } finally { stale.release(); await pending; }
  // A returned scheduled response may precede waitUntil; allow the bounded local read/finalize to settle.
  await new Promise(resolve => setTimeout(resolve, 200));
  const newer = await row(preDb, preview);
  assert.equal(newer.cloudflare_check_token, 'newer-synthetic-lease');
  assert.equal(newer.cloudflare_check_expires_at, keepExpires);
  assert.equal(newer.last_error_code, 'cloudflare_permission_denied');
  console.log('PASS stale result cannot finalize superseding lease');

  // Expired claims are replaceable; a provider failure also releases the claim via the normal CAS.
  await run(preDb, "UPDATE mail_domains SET cloudflare_check_expires_at='2000-01-01T00:00:00.000Z' WHERE id=?", preview.id);
  failPreviewZone = true;
  const previousFailureCalls = count(preview.id + ':zone');
  await tick(endpoint);
  await until(async () => count(preview.id + ':zone') === previousFailureCalls + 1 && (await row(preDb, preview)).cloudflare_check_token === null, 'expired claim failure cleanup');
  assert.match((await row(preDb, preview)).last_error_code, /^preview_catch_all:1:cloudflare_upstream_failed$/u);
  failPreviewZone = false;
  await resetDue(preDb, preview);
  await tick(endpoint);
  await until(async () => (await row(preDb, preview)).last_error_code === 'preview_catch_all_cron_verified', 'recovery cleanup');
  await assertPreview();
  assert.equal(unexpectedEgress, 0);
  assert.equal((await first(registry, 'SELECT count(*) AS n FROM inbound_routing_ownership')).n, 1);
  console.log('PASS expired claim, failure cleanup, recovery, no non-fixture egress or routing mutation');
} finally {
  await mf.dispose();
}
