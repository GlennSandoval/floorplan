import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

const html = fs.readFileSync(new URL('../skills/floorplan/assets/viewer.html', import.meta.url), 'utf8');
const source = html.slice(html.indexOf('const flowScope ='), html.indexOf('// Served by serve.mjs:'));
const flow = (id, title = id) => ({ id, title, description: '', steps: [{ ref: 'n:a', note: '' }, { ref: 'n:b', note: '' }] });
const copy = (x) => JSON.parse(JSON.stringify(x));
const settle = () => new Promise((resolve) => setImmediate(resolve));

function viewer({ server = [], pending = [], deleted = [], hidden = [], built = [], routes = [], failure, pausePost, root = '/checkout/shop', mapDir = `${root}/floorplan`, metaRoot = root, href = 'file:///shop/index.html', saved = new Map(), served = true, legacyServer = false, quotaFailOn, form = false, confirm = true, remoteState, maskFlow = (f) => f } = {}) {
  const scope = served ? (legacyServer ? (metaRoot ? `root:${metaRoot}` : 'session:test') : `dir:${mapDir}`) : metaRoot ? `root:${metaRoot}` : `page:${href.split('#')[0]}`;
  const key = (kind) => `${kind}:${scope}`;
  if (!saved.has(key('flows'))) saved.set(key('flows'), copy(pending));
  if (!saved.has(key('deleted-flows'))) saved.set(key('deleted-flows'), copy(deleted));
  if (!saved.has(key('hidden-flows'))) saved.set(key('hidden-flows'), copy(hidden));
  const remote = remoteState || { flows: copy(server), revision: 0 };
  remote.deleted ||= {};
  let fail = failure, failAfterCommit = false, retry, releasePost;
  const memory = new Map();
  const calls = [], renders = { menu: 0, panel: 0 }, toasts = [], activeForm = form ? { value: 'unfinished request' } : null;
  const context = {
    G: { project: { name: 'shop' }, meta: { root: metaRoot }, flows: copy(built) }, routes: copy(routes), files: new Map(), Q: { exists: (ref) => ref !== 'missing' },
    state: { flow: null }, stopFlow() {}, window: { FLOORPLAN_SERVER: served ? (legacyServer ? { token: 'test' } : { token: 'test', root, mapDir }) : null, confirm: () => confirm },
    fm: { querySelector: () => activeForm }, location: { href },
    store: {
      get: (k, fallback) => copy(memory.has(k) ? memory.get(k) : saved.get(k) ?? fallback),
      set: (k, value) => {
        if (quotaFailOn && k === quotaFailOn) { memory.set(k, copy(value)); return false; }
        memory.delete(k);
        saved.set(k, copy(value));
        return true;
      },
    },
    renderFlowMenu: () => renders.menu++, renderPanel: () => renders.panel++, toast: (msg) => toasts.push(msg), queueMicrotask,
    setTimeout: (fn) => { retry = fn; return 1; }, clearTimeout: () => { retry = null; },
    fetch: async (_url, options) => {
      const body = options.body && JSON.parse(options.body);
      calls.push({ method: options.method, body });
      if (fail === options.method) return { ok: false, status: 503, json: async () => ({ error: 'unavailable' }) };
      if (body?.compare) {
        const matches = body.compare.filter((candidate) => remote.flows.some((existing) => existing.id === candidate.id && JSON.stringify([existing.title, existing.description, existing.steps]) === JSON.stringify([candidate.title, candidate.description, candidate.steps]))).map((candidate) => candidate.id);
        return { ok: true, json: async () => ({ flows: copy(remote.flows.map(maskFlow)), revision: String(remote.revision), compareFlows: true, matches }) };
      }
      if (options.method === 'POST' && pausePost) await new Promise((resolve) => { releasePost = resolve; });
      if (options.method === 'POST' && !legacyServer && body.revision !== String(remote.revision)) {
        return { ok: false, status: 409, json: async () => ({ revision: String(remote.revision), deleted: (remote.deleted[body.flow.id] ?? -1) > Number(body.revision) }) };
      }
      if (options.method === 'POST') remote.flows = [...remote.flows.filter((f) => f.id !== body.flow.id), copy(body.flow)];
      if (options.method === 'DELETE') { remote.flows = remote.flows.filter((f) => f.id !== body.id); remote.deleted[body.id] = remote.revision + 1; }
      if (options.method !== 'GET') remote.revision++;
      if (options.method === 'POST' && failAfterCommit) { failAfterCommit = false; return { ok: false, status: 503, json: async () => ({ error: 'dropped' }) }; }
      return { ok: true, json: async () => (legacyServer ? { flows: copy(remote.flows.map(maskFlow)) } : { flows: copy(remote.flows.map(maskFlow)), revision: String(remote.revision), compareFlows: true }) };
    },
  };
  const api = vm.runInNewContext(source + '\n;({ loadCustomFlows, saveCustomFlow, deleteCustomFlow, syncCustomFlows, importLegacyFlows })', context);
  return { api, context, saved, calls, renders, toasts, activeForm, key, remote: () => remote.flows, fail: (method) => { fail = method; }, dropNextPostResponse: () => { failAfterCommit = true; }, retry: () => retry?.(), releasePost: () => releasePost() };
}

test('browser flows survive HTTP failures, migrate on retry, and refresh the menu and overview', async () => {
  const v = viewer({ pending: [flow('local')], server: [flow('server')], failure: 'GET' });
  v.api.loadCustomFlows();
  await settle();
  assert.deepEqual(v.context.G.flows.map((f) => f.id), ['local']);
  assert.deepEqual(v.saved.get(v.key('flows')), [flow('local')]);
  v.fail(null);
  v.retry();
  await settle();
  assert.deepEqual(v.remote().map((f) => f.id).sort(), ['local', 'server']);
  assert.deepEqual(v.context.G.flows.map((f) => f.id).sort(), ['local', 'server']);
  assert.deepEqual(v.saved.get(v.key('flows')), []);
  assert.ok(v.renders.menu && v.renders.panel);
});

test('an HTTP error saving leaves the flow pending until a successful retry', async () => {
  const v = viewer({ pending: [flow('local')], failure: 'POST' });
  v.api.loadCustomFlows();
  await settle();
  assert.deepEqual(v.saved.get(v.key('flows')), [{ ...flow('local'), baseRevision: '0' }]);
  assert.equal(v.context.G.flows[0].id, 'local');
  v.fail(null);
  v.retry();
  await settle();
  assert.deepEqual(v.remote().map((f) => f.id), ['local']);
  assert.deepEqual(v.saved.get(v.key('flows')), []);
});

test('pending flow collisions preserve both flows without replacing the server copy', async () => {
  const v = viewer({ pending: [flow('same', 'Browser')], server: [flow('same', 'Server')] });
  v.api.loadCustomFlows();
  await settle();
  assert.deepEqual(v.remote().map((f) => f.title).sort(), ['Browser', 'Server']);
  assert.equal(new Set(v.remote().map((f) => f.id)).size, 2);
  assert.equal(new Set(v.context.G.flows.map((f) => f.id)).size, 2);
  assert.deepEqual(v.saved.get(v.key('flows')), []);
});

test('failed deletion remains hidden until acknowledged and cannot return from the built graph', async () => {
  const old = flow('old');
  const v = viewer({ server: [old], built: [{ ...old, custom: true }], failure: 'DELETE' });
  await v.api.deleteCustomFlow('old');
  await settle();
  assert.deepEqual(v.saved.get(v.key('deleted-flows')), ['old']);
  assert.equal(v.context.G.flows.length, 0);
  v.fail(null);
  v.retry();
  await settle();
  assert.deepEqual(v.remote(), []);
  assert.deepEqual(v.saved.get(v.key('deleted-flows')), []);
  assert.equal(v.context.G.flows.length, 0);
  const offline = viewer({ built: [{ ...old, custom: true }], hidden: v.saved.get(v.key('hidden-flows')), failure: 'GET' });
  offline.api.loadCustomFlows();
  await settle();
  assert.equal(offline.context.G.flows.length, 0);
});

test('deleting while a save is in flight does not resurrect the flow', async () => {
  const v = viewer({ pausePost: true });
  const local = { ...flow('local'), custom: true };
  v.context.G.flows.push(local);
  await v.api.saveCustomFlow(local);
  await settle();
  await v.api.deleteCustomFlow('local');
  v.releasePost();
  await settle();
  assert.deepEqual(v.remote(), []);
  assert.equal(v.context.G.flows.length, 0);
  assert.deepEqual(v.saved.get(v.key('flows')), []);
  assert.deepEqual(v.saved.get(v.key('deleted-flows')), []);
});

test('same-named checkouts do not share pending writes or deletions', async () => {
  const saved = new Map([['flows:shop', [flow('legacy')]], ['deleted-flows:shop', ['legacy-delete']]]);
  const first = viewer({ root: '/one/shop', saved, pending: [flow('pending')], deleted: ['remove'], failure: 'GET' });
  first.api.loadCustomFlows();
  await settle();
  const second = viewer({ root: '/two/shop', saved, server: [flow('remove'), flow('legacy-delete')] });
  second.api.loadCustomFlows();
  await settle();
  assert.deepEqual(second.remote().map((f) => f.id), ['remove', 'legacy-delete']);
  assert.deepEqual(second.calls.map((c) => c.method), ['GET']);
  assert.deepEqual(saved.get(first.key('flows')), [flow('pending')]);
  assert.deepEqual(saved.get(first.key('deleted-flows')), ['remove']);
  assert.deepEqual(saved.get('flows:shop'), [flow('legacy')]);
  const offline = viewer({ saved, served: false });
  offline.api.loadCustomFlows();
  await settle();
  assert.deepEqual(offline.context.G.flows, []);
  offline.api.importLegacyFlows();
  await settle();
  assert.deepEqual(offline.context.G.flows.map((f) => f.title), ['legacy']);
  assert.notEqual(offline.context.G.flows[0].id, 'legacy');
});

test('served queue follows the actual checkout rather than the embedded map root', async () => {
  const saved = new Map();
  const moved = viewer({ root: '/new/shop', metaRoot: '/old/shop', saved, pending: [flow('new')], failure: 'GET' });
  moved.api.loadCustomFlows();
  await settle();
  const original = viewer({ root: '/old/shop', metaRoot: '/old/shop', saved });
  original.api.loadCustomFlows();
  await settle();
  assert.deepEqual(original.remote(), []);
  assert.deepEqual(saved.get('flows:dir:/new/shop/floorplan'), [flow('new')]);
});

test('artifact browser storage is shared across fragment changes', async () => {
  const saved = new Map();
  const first = viewer({ served: false, metaRoot: '', href: 'file:///maps/shop.html#one', saved, pending: [flow('draft')] });
  first.api.loadCustomFlows();
  await settle();
  const second = viewer({ served: false, metaRoot: '', href: 'file:///maps/shop.html#two', saved });
  second.api.loadCustomFlows();
  await settle();
  assert.deepEqual(second.context.G.flows.map((f) => f.id), ['draft']);
});

test('legacy flows require consent and preserve collisions and unresolvable entries', async () => {
  const missing = { ...flow('missing'), steps: [{ ref: 'missing' }, { ref: 'n:b' }] };
  const saved = new Map([['flows:shop', [flow('same', 'Older'), missing]]]);
  const declined = viewer({ saved, confirm: false, server: [flow('same', 'Current')] });
  declined.api.loadCustomFlows();
  await settle();
  declined.api.importLegacyFlows();
  assert.deepEqual(saved.get('flows:shop'), [flow('same', 'Older'), missing]);
  assert.deepEqual(declined.remote().map((f) => f.title), ['Current']);
  const accepted = viewer({ saved, server: [flow('same', 'Current')] });
  accepted.api.loadCustomFlows();
  await settle();
  accepted.api.importLegacyFlows();
  await settle();
  assert.deepEqual(accepted.remote().map((f) => f.title).sort(), ['Current', 'Older']);
  assert.equal(new Set(accepted.remote().map((f) => f.id)).size, 2);
  assert.deepEqual(saved.get('flows:shop'), [missing]);
});

test('another tab can delete a flow while its stale save is in flight', async () => {
  const saved = new Map(), remoteState = { flows: [], revision: 0 };
  const first = viewer({ saved, remoteState, pausePost: true });
  const second = viewer({ saved, remoteState });
  await first.api.saveCustomFlow({ ...flow('draft'), custom: true });
  await settle();
  await second.api.deleteCustomFlow('draft');
  await settle();
  assert.deepEqual(second.remote(), []);
  assert.deepEqual(saved.get(second.key('deleted-flows')), []);
  first.releasePost();
  await settle();
  assert.deepEqual(first.remote(), []);
  assert.deepEqual(saved.get(first.key('flows')), []);
  assert.equal(first.context.G.flows.length, 0);
});

test('a stale save in a tab with separate storage cannot undo a deletion', async () => {
  const remoteState = { flows: [], revision: 0 };
  const first = viewer({ remoteState, pausePost: true });
  const second = viewer({ remoteState });
  await first.api.saveCustomFlow({ ...flow('draft'), custom: true });
  await settle();
  await second.api.deleteCustomFlow('draft');
  await settle();
  first.releasePost();
  await settle();
  assert.deepEqual(first.remote(), []);
  assert.deepEqual(first.saved.get(first.key('flows')), []);
  assert.deepEqual(first.saved.get(first.key('hidden-flows')), ['draft']);
});

test('background flow sync leaves an open request form and its draft intact', async () => {
  const v = viewer({ server: [flow('server')], form: true });
  v.api.loadCustomFlows();
  await settle();
  assert.equal(v.renders.menu, 0);
  assert.ok(v.renders.panel);
  assert.equal(v.activeForm.value, 'unfinished request');
  assert.deepEqual(v.context.G.flows.map((f) => f.id), ['server']);
});

test('sibling --out maps in the same checkout do not share pending queues', async () => {
  const saved = new Map();
  const first = viewer({ root: '/checkout/shop', mapDir: '/checkout/shop/map-a', saved, pending: [flow('a-only')], failure: 'GET' });
  first.api.loadCustomFlows();
  await settle();
  const second = viewer({ root: '/checkout/shop', mapDir: '/checkout/shop/map-b', saved });
  second.api.loadCustomFlows();
  await settle();
  assert.deepEqual(second.remote(), []);
  assert.deepEqual(saved.get('flows:dir:/checkout/shop/map-a'), [flow('a-only')]);
});

test('live upgrade from a pre-revision server keeps syncing flows and avoids ephemeral token stranding', async () => {
  const saved = new Map();
  const upgraded = viewer({ legacyServer: true, metaRoot: '/checkout/shop', saved, pending: [flow('queued')], server: [flow('existing')] });
  upgraded.api.loadCustomFlows();
  await settle();
  assert.deepEqual(upgraded.remote().map((f) => f.id).sort(), ['existing', 'queued']);
  assert.deepEqual(saved.get('flows:root:/checkout/shop'), []);
});

test('upgrading migrates root-scoped pending flows and tombstones only into the chosen checkout map', async () => {
  const saved = new Map();
  const old = viewer({ legacyServer: true, saved, pending: [flow('queued')], deleted: ['remove'], hidden: ['hidden'], failure: 'GET' });
  old.api.loadCustomFlows();
  await settle();
  const other = viewer({ root: '/other/shop', metaRoot: '/checkout/shop', saved });
  other.api.loadCustomFlows();
  await settle();
  assert.deepEqual(other.remote(), []);
  assert.deepEqual(saved.get('flows:root:/checkout/shop'), [flow('queued')]);
  const declined = viewer({ saved, confirm: false, server: [flow('remove')] });
  declined.api.loadCustomFlows();
  await settle();
  assert.deepEqual(declined.remote().map((f) => f.id), ['remove']);
  const upgraded = viewer({ saved, server: [flow('remove')], built: [{ ...flow('hidden'), custom: true }], failure: 'GET' });
  upgraded.api.loadCustomFlows();
  await settle();
  assert.deepEqual(upgraded.context.G.flows.map((f) => f.id), ['queued']);
  assert.deepEqual(saved.get(upgraded.key('deleted-flows')), ['remove']);
  assert.deepEqual(saved.get(upgraded.key('hidden-flows')), ['hidden']);
  upgraded.fail(null);
  upgraded.retry();
  await settle();
  assert.deepEqual(upgraded.remote().map((f) => f.id), ['queued']);
  assert.deepEqual(saved.get('flows:root:/checkout/shop'), []);
  assert.deepEqual(saved.get('deleted-flows:root:/checkout/shop'), []);
  assert.deepEqual(saved.get('hidden-flows:root:/checkout/shop'), []);
});

test('root migration preserves conflicting destination flows and retains source on quota failure', async () => {
  const saved = new Map([
    ['flows:root:/checkout/shop', [flow('same', 'Old map')]],
    ['flows:dir:/checkout/shop/floorplan', [flow('same', 'Current map')]],
  ]);
  const v = viewer({ saved, quotaFailOn: 'flows:dir:/checkout/shop/floorplan', failure: 'GET' });
  v.api.loadCustomFlows();
  await settle();
  assert.deepEqual(saved.get('flows:root:/checkout/shop'), [flow('same', 'Old map')]);
  assert.deepEqual(v.context.G.flows.map((f) => f.title).sort(), ['Current map', 'Old map']);
  const retry = viewer({ saved, failure: 'GET' });
  retry.api.loadCustomFlows();
  await settle();
  assert.deepEqual(retry.context.G.flows.map((f) => f.title).sort(), ['Current map', 'Old map']);
  assert.deepEqual(saved.get('flows:root:/checkout/shop'), []);
});

test('storage failure reports an unsaved flow and keeps it in memory for server retry', async () => {
  const v = viewer({ quotaFailOn: 'flows:dir:/checkout/shop/floorplan', failure: 'POST' });
  const local = { ...flow('local'), custom: true };
  v.context.G.flows.push(local);
  await assert.rejects(v.api.saveCustomFlow(local), /storage could not save/i);
  await settle();
  assert.deepEqual(v.remote(), []);
  assert.equal(v.context.G.flows[0].id, 'local');
  v.fail(null);
  v.retry();
  await settle();
  assert.deepEqual(v.remote().map((f) => f.id), ['local']);
});

test('save retry after a lost response does not resurrect a flow deleted by another browser', async () => {
  const remoteState = { flows: [], revision: 0 };
  const first = viewer({ remoteState });
  const second = viewer({ remoteState });
  first.dropNextPostResponse();
  await first.api.saveCustomFlow({ ...flow('lost-ack'), custom: true });
  await settle();
  assert.equal(remoteState.flows.length, 1, 'first POST committed on disk before response dropped');
  assert.equal(first.saved.get(first.key('flows')).length, 1, 'first browser kept flow pending');
  await second.api.deleteCustomFlow('lost-ack');
  await settle();
  assert.deepEqual(remoteState.flows, []);
  first.retry();
  await settle();
  assert.deepEqual(remoteState.flows, [], 'retrying with saved baseRevision sees intervening deletion');
  assert.deepEqual(first.saved.get(first.key('flows')), []);
  assert.deepEqual(first.saved.get(first.key('hidden-flows')), ['lost-ack']);
});

test('a lost response to importing a flow with secrets is acknowledged without duplication', async () => {
  const secret = 'token=legacy-secret';
  const original = { ...flow('old', secret), description: secret, steps: [{ ref: 'n:a', note: secret }, { ref: 'n:b', note: '' }] };
  const saved = new Map([['flows:shop', [original]]]);
  const maskFlow = (f) => JSON.parse(JSON.stringify(f).replaceAll(secret, 'token=[REDACTED]'));
  const v = viewer({ saved, maskFlow });
  v.api.loadCustomFlows();
  await settle();
  v.dropNextPostResponse();
  v.api.importLegacyFlows();
  await settle();
  const importedId = v.remote()[0].id;
  assert.equal(v.saved.get(v.key('flows')).length, 1);
  v.retry();
  await settle();
  assert.equal(v.remote().length, 1);
  assert.equal(v.remote()[0].id, importedId);
  assert.deepEqual(v.saved.get(v.key('flows')), []);
  assert.equal(v.context.G.flows.length, 1);
  assert.equal(v.context.G.flows[0].title, 'token=[REDACTED]');
  assert.equal(v.context.G.flows[0].description, 'token=[REDACTED]');
  assert.equal(v.context.G.flows[0].steps[0].note, 'token=[REDACTED]');
  assert.equal(v.calls.filter((call) => call.body?.flow).length, 1);
  assert.equal(v.calls.filter((call) => call.body?.compare).length, 1);
});

test('different flows with the same masked representation remain distinct on collision', async () => {
  const browser = [flow('same', 'token=browser-secret'), flow('literal', 'token=[REDACTED]')];
  const server = [flow('same', 'token=server-secret'), flow('literal', 'token=other-secret')];
  const maskFlow = (f) => ({ ...f, title: f.title.replace(/token=[\w-]+/, 'token=[REDACTED]') });
  const v = viewer({ pending: browser, server, maskFlow });
  v.api.loadCustomFlows();
  await settle();
  assert.deepEqual(v.remote().map((f) => f.title).sort(), ['token=[REDACTED]', 'token=browser-secret', 'token=other-secret', 'token=server-secret'].sort());
  assert.equal(new Set(v.remote().map((f) => f.id)).size, 4);
  assert.deepEqual(v.saved.get(v.key('flows')), []);
  assert.deepEqual(v.context.G.flows.map((f) => f.title), Array(4).fill('token=[REDACTED]'));
});

test('deleting a newly imported legacy flow before sync cannot delete an unrelated server flow with the same ID', async () => {
  const saved = new Map([['flows:shop', [flow('shared', 'Legacy copy')]]]);
  const v = viewer({ saved, server: [flow('shared', 'Server copy')], failure: 'GET' });
  v.api.loadCustomFlows();
  await settle();
  v.api.importLegacyFlows();
  await settle();
  const importedId = v.context.G.flows[0].id;
  assert.notEqual(importedId, 'shared');
  await v.api.deleteCustomFlow(importedId);
  await settle();
  v.fail(null);
  v.retry();
  await settle();
  assert.deepEqual(v.remote().map((f) => [f.id, f.title]), [['shared', 'Server copy']]);
});

test('legacy import keeps original browser flows when destination storage quota fails', async () => {
  const saved = new Map([['flows:shop', [flow('keep-me')]]]);
  const offline = viewer({ saved, served: false, quotaFailOn: 'flows:root:/checkout/shop' });
  offline.api.loadCustomFlows();
  await settle();
  offline.api.importLegacyFlows();
  assert.deepEqual(saved.get('flows:shop'), [flow('keep-me')]);
  assert.match(offline.toasts[0] || '', /storage is full/i);
});

test('live sync resolves duplicate routes to the last matching route like build and export', async () => {
  const dupRoute = { m: 'GET', p: '/api/items' };
  const v = viewer({
    routes: [dupRoute, dupRoute],
    server: [{ id: 'dup', title: 'Dup', description: '', steps: [{ ref: 'route:GET /api/items', note: '' }, { ref: 'n:a', note: '' }] }],
  });
  v.api.loadCustomFlows();
  await settle();
  assert.equal(v.context.G.flows[0].steps[0].ref, 'r:1');
});

test('saved route steps retain their handler through sync and route reordering', async () => {
  const first = { m: 'GET', p: '/api/items', f: 'src/a.js', h: 'list' };
  const second = { ...first, f: 'src/b.js', h: 'listOther' };
  const third = { ...first, h: 'listAlternate' };
  const v = viewer({ routes: [first, second, third] });
  await v.api.saveCustomFlow({ id: 'selected', title: 'Selected', description: '', steps: [{ ref: 'r:0', note: '' }, { ref: 'r:2', note: '' }] });
  await settle();
  assert.deepEqual(v.remote()[0].steps.map((s) => s.ref), [
    'route@' + JSON.stringify(['GET', '/api/items', 'src/a.js', 'list']),
    'route@' + JSON.stringify(['GET', '/api/items', 'src/a.js', 'listAlternate']),
  ]);
  const reopened = viewer({ routes: [third, second, first], server: v.remote() });
  reopened.api.loadCustomFlows();
  await settle();
  assert.deepEqual(copy(reopened.context.G.flows[0].steps.map((s) => s.ref)), ['r:2', 'r:0']);
});

test('a removed qualified handler does not silently select a different matching route', async () => {
  const removed = 'route@' + JSON.stringify(['GET', '/api/items', 'src/a.js', null]);
  const v = viewer({
    routes: [{ m: 'GET', p: '/api/items', f: 'src/b.js', h: null }],
    server: [{ id: 'missing', title: 'Missing', steps: [{ ref: removed }, { ref: 'n:a' }, { ref: 'n:b' }] }],
  });
  v.api.loadCustomFlows();
  await settle();
  assert.deepEqual(copy(v.context.G.flows[0].steps.map((s) => s.ref)), ['n:a', 'n:b']);
});

test('identical anonymous routes use their line and never guess after it changes', async () => {
  const first = { m: 'GET', p: '/items', f: 'src/a.js', h: null, l: 10 };
  const second = { ...first, l: 20 };
  const v = viewer({ routes: [first, second] });
  await v.api.saveCustomFlow({ id: 'anonymous', title: 'Anonymous', steps: [{ ref: 'r:0', note: '' }, { ref: 'n:a', note: '' }, { ref: 'n:b', note: '' }] });
  await settle();
  assert.equal(v.remote()[0].steps[0].ref, 'route@' + JSON.stringify(['GET', '/items', 'src/a.js', null, 10]));
  const reordered = viewer({ routes: [second, first], server: v.remote() });
  reordered.api.loadCustomFlows();
  await settle();
  assert.equal(reordered.context.G.flows[0].steps[0].ref, 'r:1');
  const moved = viewer({ routes: [{ ...first, l: 11 }, second], server: v.remote() });
  moved.api.loadCustomFlows();
  await settle();
  assert.deepEqual(copy(moved.context.G.flows[0].steps.map((s) => s.ref)), ['n:a', 'n:b']);
  const removed = viewer({ routes: [second], server: v.remote() });
  removed.api.loadCustomFlows();
  await settle();
  assert.deepEqual(copy(removed.context.G.flows[0].steps.map((s) => s.ref)), ['n:a', 'n:b']);
});

test('a previously unique route does not guess when it becomes ambiguous', async () => {
  const route = { m: 'GET', p: '/items', f: 'src/a.js', h: 'list', l: 10 };
  const v = viewer({ routes: [route] });
  await v.api.saveCustomFlow({ id: 'unique', title: 'Unique', steps: [{ ref: 'r:0', note: '' }, { ref: 'n:a', note: '' }, { ref: 'n:b', note: '' }] });
  await settle();
  const moved = viewer({ routes: [{ ...route, l: 11 }], server: v.remote() });
  moved.api.loadCustomFlows();
  await settle();
  assert.equal(moved.context.G.flows[0].steps[0].ref, 'r:0');
  const ambiguous = viewer({ routes: [route, { ...route, l: 20 }], server: v.remote() });
  ambiguous.api.loadCustomFlows();
  await settle();
  assert.deepEqual(copy(ambiguous.context.G.flows[0].steps.map((s) => s.ref)), ['n:a', 'n:b']);
});
