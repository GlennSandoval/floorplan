// End to end: map a small two-repo shop the way the skill does, then check the map, the Health
// check, the privacy promises (offline, no secret values, nothing committed) and an update.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { shopApp, scanAndBuild, run, readGraph, readJson, writeJson, routeKeys, openEndpoints, allFiles, cleanup, FAKE_PASSWORD } from './helpers.mjs';

let root, graph, output;
before(() => { root = shopApp(); output = scanAndBuild(root); graph = readGraph(root); });
after(() => cleanup(root));

test('both repos are found and every file lands in a part of the map', () => {
  assert.deepEqual(graph.meta.repos.map((r) => r.path).sort(), ['shop-api', 'shop-web']);
  assert.equal(graph.meta.counts.unassigned, 0);
  assert.ok(graph.files.some((f) => f.p === 'shop-web/src/App.jsx' && f.n === 'web'));
});

test('endpoints get the prefix of the router they are mounted under', () => {
  assert.deepEqual(routeKeys(graph), ['DELETE /admin/users/:id', 'GET /api/orders', 'POST /api/notes', 'POST /api/orders/:id/refund']);
});

test("the website's requests are matched to the server's endpoints across repos", () => {
  const http = graph.links.filter((l) => l.k === 'http' && l.a === 'f:shop-web/src/api.js').map((l) => l.b);
  assert.ok(http.includes('f:shop-api/routes/orders.js'), JSON.stringify(graph.links.filter((l) => l.k === 'http')));
  assert.ok(graph.links.some((l) => l.k === 'import' && l.a === 'f:shop-web/src/App.jsx' && l.b === 'f:shop-web/src/api.js'));
});

test('Health flags only the endpoint with no login check, and the hard-coded password', () => {
  // orders use requireAuth on the route, admin is checked where it's mounted, notes has nothing
  assert.deepEqual(openEndpoints(graph), ['POST /api/notes']);
  const secret = graph.health.issues.find((i) => i.kind === 'secret');
  assert.ok(secret, 'the password in config.js is reported');
  assert.deepEqual(secret.locations, [{ file: 'shop-api/config.js', line: 1 }]);
});

test('the secret value is never written anywhere Floorplan writes, or printed', () => {
  assert.ok(!output.includes(FAKE_PASSWORD), 'scan/build output');
  for (const f of allFiles(path.join(root, 'floorplan'))) assert.ok(!f.text.includes(FAKE_PASSWORD), path.relative(root, f.path));
});

test('the map makes no outside requests: scripts, styles and fonts are all inside the file', () => {
  const html = fs.readFileSync(path.join(root, 'floorplan', 'index.html'), 'utf8');
  assert.doesNotMatch(html, /<script[^>]*\ssrc\s*=\s*["']?(https?:)?\/\//i);
  assert.doesNotMatch(html, /<link[^>]*\shref\s*=\s*["']?(https?:)?\/\//i);
  assert.doesNotMatch(html, /url\(\s*["']?(https?:)?\/\//i);
  assert.doesNotMatch(html, /@import/);
  assert.match(html, /@font-face\{font-family:"Inter"/);
});

test('nothing Floorplan makes is committed: floorplan/ ignores itself', () => {
  assert.equal(fs.readFileSync(path.join(root, 'floorplan', '.gitignore'), 'utf8').trim().split('\n').pop(), '*');
});

test('query.mjs finds things on the map by plain words', () => {
  const found = JSON.parse(execFileSync(process.execPath, [path.join(root, 'floorplan', 'query.mjs'), 'find', 'refund'], { encoding: 'utf8' }));
  const ids = JSON.stringify(found);
  assert.ok(ids.includes('r:'), `an endpoint is found: ${ids.slice(0, 300)}`);
});

test('an update carries descriptions over to a renamed file', () => {
  const descFile = path.join(root, 'floorplan', 'descriptions', 'api.json');
  const desc = { name: 'Customer notes', description: 'Saves a note a customer leaves.' };
  writeJson(descFile, { files: { 'shop-api/routes/notes.js': desc } });
  fs.renameSync(path.join(root, 'shop-api/routes/notes.js'), path.join(root, 'shop-api/routes/feedback.js'));
  const server = path.join(root, 'shop-api/server.js');
  fs.writeFileSync(server, fs.readFileSync(server, 'utf8').replaceAll('notes', 'feedback'));
  run('refresh.mjs', root);
  const files = readJson(descFile).files;
  assert.deepEqual(files['shop-api/routes/feedback.js'], desc);
  assert.equal(files['shop-api/routes/notes.js'], undefined);
  assert.equal(readGraph(root).files.find((f) => f.p === 'shop-api/routes/feedback.js').name, 'Customer notes');
});

test('code refresh forwards explicit agent selection', () => {
  for (const flags of [['--agent', 'omp'], ['--agent=codex'], ['--agent', 'opencode'], ['--agent=opencode']]) {
    run('refresh.mjs', root, ...flags);
    assert.equal(readGraph(root).meta.agent, flags.at(-1).replace('--agent=', ''));
  }
});

test('custom flow route references keep the selected handler across rebuilds', () => {
  const project = shopApp();
  try {
    run('scan.mjs', project);
    const scanFile = path.join(project, 'floorplan', '.cache', 'scan.json');
    const scan = readJson(scanFile);
    const first = { ...scan.routes[0], handler: 'firstHandler' };
    scan.routes[0] = first;
    const other = { ...first, handler: 'anotherHandler' };
    const anonymous = { ...first, handler: null, line: 100 };
    const anonymousOther = { ...anonymous, line: 200 };
    scan.routes.push(other, anonymous, anonymousOther);
    writeJson(scanFile, scan);
    const qualified = (r) => 'route@' + JSON.stringify([r.method, r.path, r.file, r.handler || null]);
    writeJson(path.join(project, 'floorplan', 'custom-flows.json'), { flows: [
      { id: 'selected', title: 'Selected', steps: [{ ref: qualified(first) }, { ref: qualified(other) }] },
      { id: 'legacy', title: 'Legacy', steps: [{ ref: `route:${first.method} ${first.path}` }, { ref: 'n:web' }] },
      { id: 'removed', title: 'Removed', steps: [{ ref: qualified({ ...first, handler: 'missing' }) }, { ref: 'n:web' }, { ref: 'n:api' }] },
      { id: 'anonymous', title: 'Anonymous', steps: [{ ref: 'route@' + JSON.stringify([anonymous.method, anonymous.path, anonymous.file, null, 100]) }, { ref: 'n:web' }, { ref: 'n:api' }] },
    ] });
    run('build.mjs', project, '--no-claude-md');
    let graph = readGraph(project);
    let indices = [first, other].map((r) => graph.routes.findIndex((x) => x.f === r.file && x.m === r.method && x.p === r.path && x.h === (r.handler || null)));
    assert.ok(indices.every((i) => i >= 0));
    assert.deepEqual(graph.flows.find((f) => f.id === 'selected').steps.map((s) => s.ref), indices.map((i) => `r:${i}`));
    assert.equal(graph.flows.find((f) => f.id === 'legacy').steps[0].ref, `r:${graph.routes.length - 1}`);
    assert.deepEqual(graph.flows.find((f) => f.id === 'removed').steps.map((s) => s.ref), ['n:web', 'n:api']);
    assert.equal(graph.routes[+graph.flows.find((f) => f.id === 'anonymous').steps[0].ref.slice(2)].l, 100);
    scan.routes.reverse();
    writeJson(scanFile, scan);
    run('build.mjs', project, '--no-claude-md');
    graph = readGraph(project);
    indices = [first, other].map((r) => graph.routes.findIndex((x) => x.f === r.file && x.m === r.method && x.p === r.path && x.h === (r.handler || null)));
    assert.deepEqual(graph.flows.find((f) => f.id === 'selected').steps.map((s) => s.ref), indices.map((i) => `r:${i}`));
    assert.equal(graph.routes[+graph.flows.find((f) => f.id === 'anonymous').steps[0].ref.slice(2)].l, 100);
    anonymous.line = 101;
    writeJson(scanFile, scan);
    run('build.mjs', project, '--no-claude-md');
    graph = readGraph(project);
    assert.deepEqual(graph.flows.find((f) => f.id === 'anonymous').steps.map((s) => s.ref), ['n:web', 'n:api']);
  } finally { cleanup(project); }
});
