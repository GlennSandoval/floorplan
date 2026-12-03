// Exporting a copy of the map to share: serve.mjs --export and the map's Export button (POST /api/export)
// write the same self-contained page, marked as exported, without this computer's details or the server's
// token, and with only the extras asked for. Health and recent work are left out unless asked for.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawn, execFileSync } from 'node:child_process';
import { shopApp, run, readJson, writeJson, cleanup, FAKE_PASSWORD } from './helpers.mjs';

const TOKEN_IN_REMOTE = 'ghp-not-a-real-token-1234';
let root, server, base, token;
const serveJs = () => path.join(root, 'floorplan', 'serve.mjs');
/** The graph inside an exported page. */
const dataOf = (html) => JSON.parse(/<script>window\.FLOORPLAN = (.*?);<\/script>/s.exec(html)[1]);
/** Runs serve.mjs --export with these arguments; returns the exported page and what it printed. */
function exportCli(...args) {
  const out = execFileSync(process.execPath, [serveJs(), '--export', ...args], { cwd: root, encoding: 'utf8' });
  const file = /Exported the map to (.+)/.exec(out)[1].trim();
  return { out, html: fs.readFileSync(file, 'utf8'), file };
}

before(async () => {
  root = shopApp();
  execFileSync('git', ['-C', path.join(root, 'shop-api'), 'remote', 'add', 'origin', `https://someone:${TOKEN_IN_REMOTE}@example.com/shop-api.git`]);
  const arch = readJson(path.join(root, 'floorplan', 'architecture.json'));
  writeJson(path.join(root, 'floorplan', 'architecture.json'), {
    ...arch,
    annotations: [{ path: 'shop-api/config.js', note: 'Moving to the secrets manager next sprint.' }],
    flows: [{ id: 'refund', title: 'Refund', description: 'A customer asks for a refund.', steps: [{ node: 'web', note: 'The website asks.' }, { node: 'api', note: 'The server refunds.' }] }],
  });
  writeJson(path.join(root, 'floorplan', 'recent-work.json'), { tasks: [{ title: 'Refunds', summary: 'Added refunds.', items: [{ ref: 'shop-api/routes/orders.js', change: 'changed', note: 'Refund endpoint.' }] }] });
  run('scan.mjs', root);
  run('build.mjs', root, '--no-claude-md');

  const port = 20000 + Math.floor(Math.random() * 20000);
  server = spawn(process.execPath, [serveJs(), '--port', String(port), '--no-open'], {
    cwd: root, env: { ...process.env, FLOORPLAN_CLAUDE: path.join(root, 'no-such-cli'), FLOORPLAN_CODEX: path.join(root, 'no-such-cli'), FLOORPLAN_NO_PROMPTS: '1' }, stdio: ['ignore', 'pipe', 'pipe'],
  });
  base = await new Promise((resolve, reject) => {
    let out = '';
    const timer = setTimeout(() => reject(new Error(`server didn't start: ${out}`)), 20000);
    server.stdout.on('data', (d) => { out += d; const m = /Floorplan: (http:\/\/\S+)/.exec(out); if (m) { clearTimeout(timer); resolve(m[1]); } });
    server.on('exit', (code) => reject(new Error(`server exited (${code}): ${out}`)));
  });
  token = /"token":"([0-9a-f]+)"/.exec(await (await fetch(base + '/')).text())[1];
});
after(async () => {
  if (server && server.exitCode === null) await new Promise((resolve) => { server.once('exit', resolve); server.kill(); });
  cleanup(root);
});

test('the map has health, recent work, a note, a flow and a remote to leave out', () => {
  const g = dataOf(fs.readFileSync(path.join(root, 'floorplan', 'index.html'), 'utf8'));
  assert.ok(g.health.issues.length > 0);
  assert.equal(g.recent.items.length, 1);
  assert.ok(g.files.some((f) => f.note));
  assert.equal(g.flows.length, 1);
  assert.ok(g.meta.root);
});

test('by default the export keeps flows and notes, and leaves out health, recent work and this computer', () => {
  const { html, file, out } = exportCli();
  assert.equal(path.basename(file), 'shop-map.html');
  assert.equal(path.dirname(file), path.join(fs.realpathSync(root), 'floorplan'));
  const g = dataOf(html);
  assert.match(g.meta.exported.at, /^\d{4}-\d\d-\d\dT/);
  assert.deepEqual(g.meta.exported.include, ['flows', 'notes']);
  assert.equal(g.health, undefined);
  assert.equal(g.recent, undefined);
  assert.equal(g.flows.length, 1);
  assert.ok(g.files.some((f) => f.note));
  assert.equal(g.meta.root, null);
  assert.ok(g.meta.repos.every((r) => !('remote' in r)));
  assert.ok(!html.includes(TOKEN_IN_REMOTE), 'no sign-in token from a git remote');
  const here = readJson(path.join(root, 'floorplan', 'graph.json')).meta.root;
  assert.ok(here && !html.includes(here), 'no folder path from this computer');
  assert.ok(!html.includes('FLOORPLAN_SERVER='), 'no server details');
  assert.match(out, /no Ask bar/);
  assert.doesNotMatch(out, /Share it only with people you trust/);
});

test('health and recent work go in only when asked for, with a warning about health', () => {
  const { html, out } = exportCli(path.join(root, 'all.html'), '--include', 'flows,notes,recent,health');
  const g = dataOf(html);
  assert.deepEqual(g.meta.exported.include, ['flows', 'notes', 'recent', 'health']);
  assert.ok(g.health.issues.length > 0);
  assert.equal(g.recent.items.length, 1);
  assert.match(out, /Share it only with people you trust/);
  // where a secret sits, never the secret itself
  assert.ok(!html.includes(FAKE_PASSWORD));
});

test('flows, the tour and notes can be left out too', () => {
  const { html } = exportCli(path.join(root, 'bare.html'), '--include', 'none');
  const g = dataOf(html);
  assert.deepEqual(g.meta.exported.include, []);
  assert.deepEqual(g.flows, []);
  assert.deepEqual(g.tour, []);
  assert.ok(g.files.every((f) => !('note' in f)));
});

test('the exported page is still the whole map, ready to open', () => {
  const { html } = exportCli(path.join(root, 'page.html'));
  const g = dataOf(html);
  const built = readJson(path.join(root, 'floorplan', 'graph.json'));
  assert.equal(g.files.length, built.files.length);
  assert.equal(g.routes.length, built.routes.length);
  assert.equal(g.links.length, built.links.length);
  assert.match(html, /^<!doctype html>/i);
  assert.match(html, /ui\/60-export\.js/);
});

const api = (body, headers = {}) => fetch(base + '/api/export', { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });

test('the Export button needs the map page’s token', async () => {
  assert.equal((await api({ include: ['flows'] })).status, 403);
  assert.equal((await api({ include: ['flows'] }, { 'x-floorplan-token': 'wrong' })).status, 403);
});

test('the Export button downloads the copy, with flows requested since the last build', async () => {
  const extra = { id: 'custom-1', title: `password="${FAKE_PASSWORD}"`, description: '', steps: [{ ref: 'n:web', note: 'First.' }, { ref: 'n:api', note: `password="${FAKE_PASSWORD}"` }] };
  const r = await api({ include: ['flows', 'health'], flows: [extra, { id: 'bad', steps: 'nope' }] }, { 'x-floorplan-token': token });
  assert.equal(r.status, 200);
  assert.match(r.headers.get('content-type'), /text\/html/);
  assert.equal(r.headers.get('content-disposition'), 'attachment; filename="shop-map.html"');
  const g = dataOf(await r.text());
  assert.deepEqual(g.meta.exported.include, ['flows', 'health']);
  assert.deepEqual(g.flows.map((f) => f.id), ['refund', 'custom-1']);
  assert.equal(g.flows[1].custom, true);
  assert.match(g.flows[1].title, /«hidden»/);
  assert.ok(!JSON.stringify(g.flows).includes(FAKE_PASSWORD));
  assert.ok(g.files.every((f) => !('note' in f)), 'notes weren’t ticked');
  assert.equal(g.recent, undefined);
  assert.ok(g.health);
});

test('live flows and both exports use current masked records, not built or stale client copies', async () => {
  const file = path.join(root, 'floorplan', 'custom-flows.json');
  const graph = readJson(path.join(root, 'floorplan', 'graph.json'));
  const route = graph.routes[0];
  const symFile = graph.files.find((f) => f.s?.length);
  const secret = `password="${FAKE_PASSWORD}"`;
  const original = {
    id: 'kept', title: [secret], description: [secret], extra: 'preserved',
    steps: [{ ref: `route:${route.m} ${route.p}`, note: [secret] }, { ref: `sym:${symFile.p}#${symFile.s[0][0]}`, note: [secret] }],
  };
  const removed = { id: 'removed', title: 'Deleted', steps: [{ ref: 'n:web' }, { ref: 'n:api' }] };
  writeJson(file, { flows: [original, removed] });
  run('build.mjs', root, '--no-claude-md');
  const flowApi = async (method, body) => {
    const response = await fetch(base + '/api/flows', { method, headers: { 'content-type': 'application/json', 'x-floorplan-token': token }, ...(body ? { body: JSON.stringify(body) } : {}) });
    assert.equal(response.status, 200);
    return response.json();
  };
  const get = await flowApi('GET');
  assert.ok(!JSON.stringify(get).includes(FAKE_PASSWORD));
  assert.deepEqual(readJson(file).flows[0], original);
  const posted = await flowApi('POST', { flow: { id: 'added', title: secret, steps: [{ ref: 'n:web', note: secret }, { ref: 'n:api', note: secret }] } });
  assert.ok(!JSON.stringify(posted).includes(FAKE_PASSWORD));
  assert.deepEqual(readJson(file).flows[0], original);
  await flowApi('DELETE', { id: 'removed' });
  assert.deepEqual(readJson(file).flows[0], original);
  const stale = { ...removed, title: secret };
  const response = await api({ include: ['flows'], flows: [stale] }, { 'x-floorplan-token': token });
  const apiGraph = dataOf(await response.text());
  const cliGraph = dataOf(exportCli(path.join(root, 'current.html')).html);
  for (const g of [apiGraph, cliGraph]) {
    assert.deepEqual(g.flows.map((f) => f.id), ['refund', 'kept', 'added']);
    assert.deepEqual(g.flows[1].steps.map((s) => s.ref), ['r:0', `s:${symFile.p}#0`]);
    assert.ok(!JSON.stringify(g.flows).includes(FAKE_PASSWORD));
    assert.match(g.flows[1].title[0], /«hidden»/);
    assert.match(g.flows[1].description[0], /«hidden»/);
    assert.match(g.flows[1].steps[0].note[0], /«hidden»/);
  }
  const noFlows = dataOf((await exportCli(path.join(root, 'no-current-flows.html'), '--include', 'notes')).html);
  assert.deepEqual(noFlows.flows, []);
});

test('export includes pending browser additions, preserves collisions, masks before truncation, and honours pending deletions', async () => {
  const file = path.join(root, 'floorplan', 'custom-flows.json');
  writeJson(file, {
    flows: [
      { id: 'kept', title: 'Kept', steps: [{ ref: 'n:web', note: 'One' }, { ref: 'n:api', note: 'Two' }] },
      { id: 'added', title: 'Saved added', steps: [{ ref: 'n:web', note: 'One' }, { ref: 'n:api', note: 'Two' }] },
      { id: 'collide', title: 'Saved collision', steps: [{ ref: 'n:web', note: 'One' }, { ref: 'n:api', note: 'Two' }] },
    ],
  });
  const longPrefix = 'x'.repeat(1990);
  const longNote = `${longPrefix} password="${FAKE_PASSWORD}"`;
  const pending = { id: 'pending', title: `password="${FAKE_PASSWORD}"`, steps: [{ ref: 'n:web', note: longNote }, { ref: 'n:api', note: 'Finish' }] };
  const colliding = { id: 'collide', title: 'Pending collision', steps: [{ ref: 'n:web', note: 'A' }, { ref: 'n:api', note: 'B' }] };
  const response = await api({ include: ['flows'], pendingFlows: [pending, colliding], deletedFlowIds: ['added'] }, { 'x-floorplan-token': token });
  assert.equal(response.status, 200);
  const g = dataOf(await response.text());
  assert.deepEqual(g.flows.map((f) => f.title), ['Refund', 'Kept', 'Saved collision', 'password="«hidden»"', 'Pending collision']);
  assert.equal(new Set(g.flows.map((f) => f.id)).size, g.flows.length);
  assert.ok(!JSON.stringify(g.flows).includes(FAKE_PASSWORD), 'long note secret is masked before truncation');
  assert.ok(readJson(file).flows.some((f) => f.id === 'added'), 'export does not mutate saved flows');
});

test('export deduplicates raw saved drafts without conflating truncated or masked collisions', async () => {
  const prefix = 'x'.repeat(210);
  const saved = { id: 'duplicate', title: `${prefix} saved`, description: '', steps: [{ ref: 'n:web', note: `password="${FAKE_PASSWORD}"` }, { ref: 'n:api', note: '' }] };
  const collision = { ...saved, title: `${prefix} different` };
  const secretCollision = { ...saved, steps: [{ ref: 'n:web', note: 'password="another-secret-value"' }, saved.steps[1]] };
  writeJson(path.join(root, 'floorplan', 'custom-flows.json'), { flows: [saved] });
  const response = await api({ include: ['flows'], pendingFlows: [saved, collision, secretCollision] }, { 'x-floorplan-token': token });
  const flows = dataOf(await response.text()).flows.filter((f) => f.id.startsWith('duplicate'));
  assert.deepEqual(flows.map((f) => f.id), ['duplicate', 'duplicate-pending-1', 'duplicate-pending-2']);
  assert.ok(!JSON.stringify(flows).includes(FAKE_PASSWORD));
});

test('flow lock recovery keeps a live old owner and serialises competing servers after its crash', async () => {
  const holder = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
  const lock = path.join(root, 'floorplan', '.custom-flows.lock.d');
  fs.mkdirSync(lock, { recursive: true });
  const dirs = ['a', 'b', 'c'].map((letter) => path.join(lock, `${holder.pid}-${letter.repeat(32)}`));
  for (const dir of dirs) fs.mkdirSync(dir);
  fs.writeFileSync(path.join(dirs[0], 'ticket'), '1');
  fs.writeFileSync(path.join(dirs[1], 'ticket'), '2');
  const old = new Date(Date.now() - 60000);
  dirs.forEach((dir) => fs.utimesSync(dir, old, old));
  let second;
  try {
    second = spawn(process.execPath, [serveJs(), '--port', String(20000 + Math.floor(Math.random() * 20000)), '--no-open'], {
      cwd: root, env: { ...process.env, FLOORPLAN_ENGINE: 'claude', FLOORPLAN_CLAUDE: path.join(root, 'missing'), FLOORPLAN_NO_PROMPTS: '1' }, stdio: ['ignore', 'pipe', 'pipe'],
    });
    const otherBase = await new Promise((resolve, reject) => {
      let out = '';
      const timer = setTimeout(() => reject(new Error(`second server did not start: ${out}`)), 20000);
      second.stdout.on('data', (chunk) => { out += chunk; const match = /Floorplan: (http:\/\/\S+)/.exec(out); if (match) { clearTimeout(timer); resolve(match[1]); } });
      second.once('exit', (code) => { clearTimeout(timer); reject(new Error(`second server exited: ${code}`)); });
    });
    const otherToken = /"token":"([0-9a-f]+)"/.exec(await (await fetch(otherBase + '/')).text())[1];
    const post = (url, auth, id) => fetch(url + '/api/flows', {
      method: 'POST', headers: { 'content-type': 'application/json', 'x-floorplan-token': auth },
      body: JSON.stringify({ flow: { id, title: id, steps: [{ ref: 'n:web' }, { ref: 'n:api' }] } }),
    });
    const first = post(base, token, 'lock-first');
    const next = post(otherBase, otherToken, 'lock-second');
    const sameProcess = post(base, token, 'lock-third');
    const deadline = Date.now() + 3000;
    while (Date.now() < deadline) {
      const entries = fs.readdirSync(lock);
      const ready = (pid) => entries.filter((name) => name.startsWith(`${pid}-`) && fs.existsSync(path.join(lock, name, 'ticket'))).length;
      if (ready(server.pid) >= 2 && ready(second.pid) >= 1) break;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    const entries = fs.readdirSync(lock);
    assert.ok(entries.filter((name) => name.startsWith(`${server.pid}-`) && fs.existsSync(path.join(lock, name, 'ticket'))).length >= 2);
    assert.ok(entries.some((name) => name.startsWith(`${second.pid}-`) && fs.existsSync(path.join(lock, name, 'ticket'))));
    assert.ok(dirs.every((dir) => fs.existsSync(dir)), 'old but live owner must not be evicted');
    await new Promise((resolve) => { holder.once('exit', resolve); holder.kill(); });
    const responses = await Promise.all([first, next, sameProcess]);
    assert.deepEqual(responses.map((response) => response.status), [200, 200, 200]);
    const flows = readJson(path.join(root, 'floorplan', 'custom-flows.json')).flows;
    for (const id of ['lock-first', 'lock-second', 'lock-third']) assert.ok(flows.some((f) => f.id === id));
  } finally {
    if (holder.exitCode === null && holder.signalCode === null) await new Promise((resolve) => { holder.once('exit', resolve); holder.kill(); });
    if (second && second.exitCode === null && second.signalCode === null) await new Promise((resolve) => { second.once('exit', resolve); second.kill(); });
  }
});

test('pending export resolves a long qualified route without truncating its identity', async () => {
  const file = path.join(root, 'floorplan', 'index.html');
  const html = fs.readFileSync(file, 'utf8');
  const graph = dataOf(html);
  const route = { ...graph.routes[0], p: '/' + 'segment'.repeat(60), f: 'handler.js', h: 'handler', l: 42 };
  graph.routes.push(route);
  fs.writeFileSync(file, html.replace(/(<script>window\.FLOORPLAN = ).*?(;<\/script>)/s, (_, a, b) => a + JSON.stringify(graph) + b));
  try {
    const ref = 'route@' + JSON.stringify([route.m, route.p, route.f, route.h, route.l]);
    const pending = { id: 'long-route', steps: [{ ref }, { ref: 'n:web' }] };
    const response = await api({ include: ['flows'], pendingFlows: [pending] }, { 'x-floorplan-token': token });
    assert.equal(response.status, 200);
    assert.equal(dataOf(await response.text()).flows.find((f) => f.id === pending.id).steps[0].ref, `r:${graph.routes.length - 1}`);
  } finally { fs.writeFileSync(file, html); }
});

test('flow retry comparison identifies raw matches without exposing secrets or writing', async () => {
  const url = base + '/api/flows';
  const headers = { 'content-type': 'application/json', 'x-floorplan-token': token };
  const flow = { id: 'compare-secret', title: `password="${FAKE_PASSWORD}"`, description: '', steps: [{ ref: 'n:web', note: '' }, { ref: 'n:api', note: '' }] };
  await fetch(url, { method: 'POST', headers, body: JSON.stringify({ flow }) });
  const before = await (await fetch(url, { headers })).json();
  assert.equal(before.compareFlows, true);
  const response = await (await fetch(url, { method: 'POST', headers, body: JSON.stringify({ compare: [flow, { ...flow, title: 'different' }] }) })).json();
  assert.deepEqual(response.matches, [flow.id]);
  assert.equal(response.revision, before.revision);
  assert.ok(!JSON.stringify(response).includes(FAKE_PASSWORD));
});

test('a deletion invalidates stale flow saves, including deletion of an absent ID', async () => {
  const headers = { 'content-type': 'application/json', 'x-floorplan-token': token };
  const get = async () => (await fetch(base + '/api/flows', { headers })).json();
  const before = await get();
  const deleted = await fetch(base + '/api/flows', { method: 'DELETE', headers, body: JSON.stringify({ id: 'stale-tab' }) });
  const after = await deleted.json();
  assert.notEqual(after.revision, before.revision);
  const flow = { id: 'stale-tab', title: 'Stale', steps: [{ ref: 'n:web' }, { ref: 'n:api' }] };
  const stale = await fetch(base + '/api/flows', { method: 'POST', headers, body: JSON.stringify({ flow, revision: before.revision }) });
  assert.equal(stale.status, 409);
  assert.equal((await stale.json()).deleted, true);
  assert.ok(!(await get()).flows.some((f) => f.id === flow.id));
});

test('pending exports respect tombstones and the revision a draft was based on', async () => {
  const headers = { 'content-type': 'application/json', 'x-floorplan-token': token };
  const read = async () => (await fetch(base + '/api/flows', { headers })).json();
  const before = await read();
  const id = 'export-tombstone';
  const removed = await (await fetch(base + '/api/flows', { method: 'DELETE', headers, body: JSON.stringify({ id }) })).json();
  const flow = { id, title: 'Draft', steps: [{ ref: 'n:web' }, { ref: 'n:api' }] };
  const exported = async (pendingFlows) => dataOf(await (await api({ include: ['flows'], pendingFlows }, headers)).text()).flows;
  assert.ok(!(await exported([{ ...flow, baseRevision: before.revision }])).some((f) => f.id === id));
  assert.ok(!(await exported([flow])).some((f) => f.id === id));
  assert.ok((await exported([{ ...flow, baseRevision: removed.revision }])).some((f) => f.id === id));
  assert.ok((await exported([{ ...flow, id: 'never-deleted' }])).some((f) => f.id === 'never-deleted'));
});

test('qualified route references identify the correct handler and reject ambiguous or missing matches', () => {
  const project = shopApp();
  try {
    run('scan.mjs', project);
    run('build.mjs', project, '--no-claude-md');
    const file = path.join(project, 'floorplan', 'index.html');
    const html = fs.readFileSync(file, 'utf8');
    const graph = dataOf(html);
    const first = { ...graph.routes[0], f: 'one.js', h: 'handler', l: 10 };
    const second = { ...first, f: 'two.js', l: 20 };
    const third = { ...first, l: 30 };
    graph.routes = [first, second, third];
    fs.writeFileSync(file, html.replace(/(<script>window\.FLOORPLAN = ).*?(;<\/script>)/s, (_, a, b) => a + JSON.stringify(graph) + b));
    const tuple = (r) => [r.m, r.p, r.f, r.h ?? null];
    const flow = (id, ref) => ({ id, title: id, steps: [{ ref }, { ref: 'n:web' }] });
    writeJson(path.join(project, 'floorplan', 'custom-flows.json'), { flows: [
      flow('unique', 'route@' + JSON.stringify(tuple(second))),
      flow('line', 'route@' + JSON.stringify([...tuple(first), first.l])),
      flow('ambiguous', 'route@' + JSON.stringify(tuple(first))),
      flow('missing', 'route@' + JSON.stringify([...tuple(first), 99])),
      flow('legacy', `route:${first.m} ${first.p}`),
    ] });
    const out = path.join(project, 'out.html');
    execFileSync(process.execPath, [path.join(project, 'floorplan', 'serve.mjs'), '--export', out], { cwd: project });
    const flows = dataOf(fs.readFileSync(out, 'utf8')).flows;
    assert.equal(flows.find((f) => f.id === 'unique').steps[0].ref, 'r:1');
    assert.equal(flows.find((f) => f.id === 'line').steps[0].ref, 'r:0');
    assert.ok(!flows.some((f) => f.id === 'ambiguous' || f.id === 'missing'));
    assert.equal(flows.find((f) => f.id === 'legacy').steps[0].ref, 'r:2');
  } finally { cleanup(project); }
});

test('export resolves duplicate routes to the last route, as a build does', () => {
  const project = shopApp();
  try {
    run('scan.mjs', project);
    run('build.mjs', project, '--no-claude-md');
    const file = path.join(project, 'floorplan', 'index.html');
    const html = fs.readFileSync(file, 'utf8');
    const graph = dataOf(html);
    graph.routes.push({ ...graph.routes[0] });
    const last = graph.routes.length - 1;
    fs.writeFileSync(file, html.replace(/(<script>window\.FLOORPLAN = ).*?(;<\/script>)/s, (_, a, b) => a + JSON.stringify(graph) + b));
    writeJson(path.join(project, 'floorplan', 'custom-flows.json'), { flows: [{ id: 'duplicate-route', title: 'Duplicate', steps: [{ ref: `route:${graph.routes[0].m} ${graph.routes[0].p}` }, { ref: 'n:web' }] }] });
    const out = path.join(project, 'out.html');
    execFileSync(process.execPath, [path.join(project, 'floorplan', 'serve.mjs'), '--export', out], { cwd: project });
    assert.equal(dataOf(fs.readFileSync(out, 'utf8')).flows.find((f) => f.id === 'duplicate-route').steps[0].ref, `r:${last}`);
  } finally { cleanup(project); }
});

test('server and CLI export work after the disposable cache is deleted', async () => {
  const project = shopApp();
  let child;
  try {
    run('scan.mjs', project);
    run('build.mjs', project, '--no-claude-md');
    fs.rmSync(path.join(project, 'floorplan', '.cache'), { recursive: true, force: true });
    const script = path.join(project, 'floorplan', 'serve.mjs');
    const outFile = path.join(project, 'export.html');
    execFileSync(process.execPath, [script, '--export', outFile], { cwd: project, encoding: 'utf8' });
    assert.ok(dataOf(fs.readFileSync(outFile, 'utf8')).meta.exported);
    child = spawn(process.execPath, [script, '--port', String(20000 + Math.floor(Math.random() * 20000)), '--no-open'], {
      cwd: project, env: { ...process.env, FLOORPLAN_ENGINE: 'claude', FLOORPLAN_CLAUDE: path.join(project, 'missing') }, stdio: ['ignore', 'pipe', 'pipe'],
    });
    const url = await new Promise((resolve, reject) => {
      let out = '', err = '';
      const timer = setTimeout(() => reject(new Error(`server did not start: ${err}`)), 15000);
      child.stdout.on('data', (d) => { out += d; const m = /Floorplan: (http:\/\/\S+)/.exec(out); if (m) { clearTimeout(timer); resolve(m[1]); } });
      child.stderr.on('data', (d) => { err += d; });
      child.once('exit', (code) => { clearTimeout(timer); reject(new Error(`server exited ${code}: ${err}`)); });
    });
    assert.equal((await fetch(url)).status, 200);
  } finally {
    if (child && child.exitCode === null) await new Promise((resolve) => { child.once('exit', resolve); child.kill(); });
    cleanup(project);
  }
});
