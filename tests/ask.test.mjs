// Asking questions on the map: serve.mjs runs the Claude Code CLI or Codex on the person's own sign-in,
// read-only, and turns their event stream into progress lines and an answer board. Stand-in CLIs
// (fixtures/fake-cli) record what they were given, so these run without either one installed.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { spawn } from 'node:child_process';
import { REPO, shopApp, run, cleanup, FAKE_PASSWORD } from './helpers.mjs';

const FAKE = path.join(REPO, 'tests', 'fixtures', 'fake-cli');
let root;
const servers = [];
const projects = [];

/** Starts the map's server with these environment overrides; returns { base, token, page, log }. */
async function serve(env, project = root) {
  const log = path.join(project, `fake-${servers.length}.log`);
  const port = 20000 + Math.floor(Math.random() * 20000);
  const server = spawn(process.execPath, [path.join(project, 'floorplan', 'serve.mjs'), '--port', String(port), '--no-open'], {
    cwd: project, env: { ...process.env, FLOORPLAN_NO_PROMPTS: '1', FLOORPLAN_ENGINE: '', FLOORPLAN_OMP: path.join(project, 'no-such-omp'), FLOORPLAN_PI: path.join(project, 'no-such-pi'), PI_CODING_AGENT_DIR: path.join(root, 'fake-pi-agent'), FAKE_LOG: log, ...env }, stdio: ['ignore', 'pipe', 'pipe'],
  });
  servers.push(server);
  const base = await new Promise((resolve, reject) => {
    let out = '';
    const timer = setTimeout(() => reject(new Error(`server didn't start: ${out}`)), 20000);
    server.stdout.on('data', (d) => { out += d; const m = /Floorplan: (http:\/\/\S+)/.exec(out); if (m) { clearTimeout(timer); resolve(m[1]); } });
    server.on('exit', (code) => reject(new Error(`server exited (${code}): ${out}`)));
  });
  const readPage = async () => {
    const html = await (await fetch(base + '/')).text();
    return JSON.parse(/window\.FLOORPLAN_SERVER=(\{.*?\});/.exec(html)[1]);
  };
  const page = await readPage();
  return { base, token: page.token, page, readPage, calls: () => fs.readFileSync(log, 'utf8').trim().split('\n').map((l) => JSON.parse(l)) };
}

/** Asks one question and returns its server-sent events as [{ event, data }]. */
async function ask(s, question, session, mode, engine = s.page.engine) {
  const r = await fetch(s.base + '/api/ask', { method: 'POST', headers: { 'content-type': 'application/json', 'x-floorplan-token': s.token }, body: JSON.stringify({ question, session, mode, engine }) });
  return (await r.text()).split('\n\n').filter(Boolean).map((b) => ({ event: /^event: (\w+)/.exec(b)[1], data: JSON.parse(/^data: (.*)$/m.exec(b)[1]) }));
}
const pick = (events, name) => events.filter((e) => e.event === name).map((e) => e.data);

// built "by Claude Code" whichever agent runs the tests, so the engine order below is predictable
before(() => {
  root = shopApp();
  run('scan.mjs', root);
  run('build.mjs', root, '--no-claude-md', '--agent', 'claude');
  const bin = path.join(root, 'fake-pi-agent', 'bin');
  fs.mkdirSync(bin, { recursive: true });
  linkNode(path.join(bin, process.platform === 'win32' ? 'rg.exe' : 'rg'));
});
after(async () => {
  // wait for the servers to exit first: on Windows their working folder can't be removed while they run
  await Promise.all(servers.filter((s) => s.exitCode === null).map((s) => new Promise((resolve) => { s.once('exit', resolve); s.kill(); })));
  cleanup(root);
  projects.forEach(cleanup);
});

test('with only Codex installed, questions run through Codex, read-only and out of its history', async () => {
  const s = await serve({ FLOORPLAN_CLAUDE: path.join(root, 'no-such-cli'), FLOORPLAN_CODEX: path.join(FAKE, 'fake-codex.mjs') });
  assert.equal(s.page.engine, 'codex');
  assert.equal(s.page.cli, true);

  const events = await ask(s, 'How do refunds work?');
  assert.deepEqual(pick(events, 'progress').map((p) => p.text), ['Searching the map for "refund"', 'Reading shop-api/routes/orders.js']);
  const [answer] = pick(events, 'answer');
  assert.equal(answer.title, 'Refunds');
  assert.deepEqual(answer.items.map((i) => i.id), ['f:shop-api/routes/orders.js']);
  assert.match(answer.session, /^[0-9a-f]{16}$/);

  const [call] = s.calls();
  const flag = (name) => call.args[call.args.indexOf(name) + 1];
  assert.equal(call.args[0], 'exec');
  assert.equal(flag('--sandbox'), 'read-only');
  assert.ok(call.args.includes('--ephemeral'), 'nothing is saved to the Codex history');
  // Node runs serve.mjs from its real path, and on macOS the temp folder /var/… is really /private/var/…
  assert.equal(fs.realpathSync(flag('-C')), fs.realpathSync(root));
  assert.match(call.input, /How do refunds work\?/);
  assert.match(call.input, /node floorplan\/query\.mjs/);
});

test('Codex gets an answer schema it accepts: every property required, nothing extra', async () => {
  const s = await serve({ FLOORPLAN_CLAUDE: path.join(root, 'no-such-cli'), FLOORPLAN_CODEX: path.join(FAKE, 'fake-codex.mjs') });
  await ask(s, 'What is this?');
  const { schema } = s.calls()[0];
  const check = (node, where) => {
    if (node.type === 'object') {
      assert.equal(node.additionalProperties, false, where);
      assert.deepEqual([...node.required].sort(), Object.keys(node.properties).sort(), where);
      for (const [k, v] of Object.entries(node.properties)) check(v, `${where}.${k}`);
    }
    if (node.type === 'array') check(node.items, `${where}[]`);
  };
  check(schema, 'answer');
  assert.ok(schema.required.includes('steps') && schema.required.includes('followups'));
});

test('a Codex follow-up carries the conversation so far', async () => {
  const s = await serve({ FLOORPLAN_CLAUDE: path.join(root, 'no-such-cli'), FLOORPLAN_CODEX: path.join(FAKE, 'fake-codex.mjs') });
  const [first] = pick(await ask(s, 'How do refunds work?'), 'answer');
  const [second] = pick(await ask(s, 'Who can ask for one?', first.session), 'answer');
  assert.equal(second.session, first.session);
  const calls = s.calls();
  assert.doesNotMatch(calls[0].input, /Earlier in this conversation/);
  assert.match(calls[1].input, /Earlier in this conversation:\nQ: How do refunds work\?\nA: Refunds go through/);
  // an unknown session starts a fresh conversation
  const [other] = pick(await ask(s, 'Start over', 'not-a-session'), 'answer');
  assert.notEqual(other.session, first.session);
  assert.doesNotMatch(s.calls()[2].input, /Earlier in this conversation/);
});

test('a signed-out Codex says so, so the map can tell the person to sign in', async () => {
  const s = await serve({ FLOORPLAN_CLAUDE: path.join(root, 'no-such-cli'), FLOORPLAN_CODEX: path.join(FAKE, 'fake-codex.mjs') });
  const [failure] = pick(await ask(s, 'SIGNED-OUT question'), 'failure');
  assert.equal(failure.code, 'not_logged_in');
  assert.equal(pick(await ask(s, 'SIGNED-OUT again'), 'answer').length, 0);
});

test('the Claude Code CLI comes first for a map Claude built, with read-only tools, and follow-ups resume', async () => {
  const s = await serve({ FLOORPLAN_CLAUDE: path.join(FAKE, 'fake-claude.mjs'), FLOORPLAN_CODEX: path.join(FAKE, 'fake-codex.mjs') });
  assert.equal(s.page.engine, 'claude');
  const events = await ask(s, 'How do refunds work?');
  assert.deepEqual(pick(events, 'progress').map((p) => p.text), ['Reading the map overview', 'Reading shop-api/routes/orders.js']);
  const [answer] = pick(events, 'answer');
  assert.equal(answer.session, 'test-session');
  await ask(s, 'And then?', answer.session);
  const [first, second] = s.calls();
  assert.ok(first.args.includes('-p'));
  assert.deepEqual(first.args.slice(first.args.indexOf('--allowedTools') + 1), ['Bash(node floorplan/query.mjs:*)', 'Read', 'Grep', 'Glob']);
  assert.ok(first.args.slice(first.args.indexOf('--disallowedTools') + 1).includes('Read(floorplan/index.html)'), 'the generated map page is off limits');
  // none of the person's MCP servers: the empty config arrives as one argument, exactly, on every platform
  assert.ok(first.args.includes('--strict-mcp-config'), 'only the MCP servers given here');
  assert.equal(first.args[first.args.indexOf('--mcp-config') + 1], '{"mcpServers":{}}');
  assert.deepEqual(JSON.parse(first.args[first.args.indexOf('--mcp-config') + 1]), { mcpServers: {} });
  assert.ok(second.args.includes('--strict-mcp-config') && second.args.includes('--mcp-config'), 'follow-ups too');
  assert.equal(first.input, 'How do refunds work?');
  assert.equal(second.args[second.args.indexOf('--resume') + 1], 'test-session');
});

test('a person with many MCP servers still gets answers: Claude Code is started with none of them', async () => {
  const s = await serve({ FAKE_MANY_MCP: '1', FLOORPLAN_CLAUDE: path.join(FAKE, 'fake-claude.mjs'), FLOORPLAN_CODEX: path.join(root, 'no-such-cli') });
  const events = await ask(s, 'How do refunds work?');
  assert.deepEqual(pick(events, 'failure'), []);
  assert.equal(pick(events, 'answer')[0]?.title, 'Refunds');
  // the same for the other kinds of request: a new guided flow
  const flow = await fetch(s.base + '/api/ask', { method: 'POST', headers: { 'content-type': 'application/json', 'x-floorplan-token': s.token }, body: JSON.stringify({ question: 'Show checkout', mode: 'flow', engine: s.page.engine }) });
  assert.doesNotMatch(await flow.text(), /Prompt is too long/);
  for (const call of s.calls()) assert.equal(call.args[call.args.indexOf('--mcp-config') + 1], '{"mcpServers":{}}');
});

test('--engine picks one CLI and never falls back to the other', async () => {
  const s = await serve({ FLOORPLAN_ENGINE: 'codex', FLOORPLAN_CLAUDE: path.join(FAKE, 'fake-claude.mjs'), FLOORPLAN_CODEX: path.join(root, 'no-such-cli') });
  assert.equal(s.page.cli, false);
  assert.equal(s.page.want, 'codex');
  const [failure] = pick(await ask(s, 'Anything?'), 'failure');
  assert.equal(failure.code, 'cli_missing');
  assert.match(failure.message, /Codex not found/);
});

test('omp answers with read-only tools, carries follow-ups, and reports errors', async () => {
  const fake = path.join(root, 'fake-omp.mjs');
  fs.writeFileSync(fake, `
import fs from 'node:fs';
const args = process.argv.slice(2);
if (args[0] === '--version') { console.log('omp test'); process.exit(0); }
let input = '';
process.stdin.on('data', d => { input += d; });
process.stdin.on('end', () => {
  fs.appendFileSync(process.env.FAKE_LOG, JSON.stringify({ args, input }) + '\\n');
  const out = ev => console.log(JSON.stringify(ev));
  if (input.includes('SIGNED-OUT')) {
    out({ type: 'message_end', message: { role: 'assistant', stopReason: 'error', errorMessage: 'Not logged in' } });
    return;
  }
  out({ type: 'tool_execution_start', toolName: 'read', args: { path: 'shop-api/routes/orders.js' } });
  const text = input.includes('INVALID-TEXT') ? 'not json' : JSON.stringify(
    input.includes('INVALID-ASK') ? { title: 'Oops', answer: 'text', items: [], followups: 'wrong' } :
    input.includes('INVALID-FLOW') ? { title: 'Oops', steps: 'wrong' } :
    { title: 'Refunds', answer: 'Refunds go through orders.', items: [] });
  out({ type: 'message_end', message: { role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text }] } });
  out({ type: 'agent_end', messages: [] });
});
`);
  const s = await serve({ FLOORPLAN_ENGINE: 'omp', FLOORPLAN_OMP: fake, FLOORPLAN_MODEL: 'example/model' });
  assert.equal(s.page.engine, 'omp');
  assert.equal(s.page.change, true);
  const events = await ask(s, 'How do refunds work?');
  assert.deepEqual(pick(events, 'progress').map((p) => p.text), ['Reading shop-api/routes/orders.js']);
  const [first] = pick(events, 'answer');
  assert.equal(first.title, 'Refunds');
  const [second] = pick(await ask(s, 'Who can ask?', first.session), 'answer');
  assert.equal(second.session, first.session);
  const [call, followup] = s.calls();
  for (const flag of ['-p', '--no-session', '--no-tools', '--no-extensions', '--no-skills', '--no-rules', '--no-context-files']) assert.ok(call.args.includes(flag), flag);
  assert.equal(call.args[call.args.indexOf('--tools') + 1], 'read,grep,glob');
  assert.equal(call.args[call.args.indexOf('--mode') + 1], 'json');
  assert.equal(call.args[call.args.indexOf('--model') + 1], 'example/model');
  assert.match(call.input, /floorplan\/graph\.json/);
  assert.match(call.input, /graph\.json\?q=\.routes\|to_entries\|map\(select\(\.value\.p\|ascii_downcase\|contains\("refund"\)\)\)&limit=20/);
  assert.match(call.input, /original key from to_entries/);
  assert.doesNotMatch(call.input, /node floorplan\/query\.mjs/);
  assert.match(followup.input, /Earlier in this conversation:\nQ: How do refunds work\?\nA: Refunds go through orders\./);
  const [failure] = pick(await ask(s, 'SIGNED-OUT'), 'failure');
  assert.equal(failure.code, 'not_logged_in');
  for (const [question, mode] of [['INVALID-TEXT', 'ask'], ['INVALID-ASK', 'ask'], ['INVALID-FLOW', 'flow']]) {
    const result = await ask(s, question, undefined, mode);
    assert.equal(pick(result, 'failure')[0].code, 'invalid_json');
    assert.equal(pick(result, 'answer').length, 0);
  }
  const fallback = await serve({ FLOORPLAN_CLAUDE: path.join(root, 'no-such-cli'), FLOORPLAN_CODEX: path.join(root, 'no-such-cli'), FLOORPLAN_OMP: fake });
  assert.equal(fallback.page.engine, 'omp');
  assert.equal(pick(await ask(fallback, 'Anything?'), 'answer')[0].title, 'Refunds');
});

test('missing ripgrep disables explicitly selected Pi and falls back otherwise', async () => {
  const project = shopApp();
  projects.push(project);
  run('scan.mjs', project);
  run('build.mjs', project, '--agent', 'pi');
  const bin = path.join(project, 'only-node');
  fs.mkdirSync(bin);
  linkNode(path.join(bin, process.platform === 'win32' ? 'node.exe' : 'node'));
  const fake = path.join(project, 'pi.mjs');
  fs.writeFileSync(fake, "console.log('1.7.0');\n");
  const env = { PATH: bin, HOME: bin, LOCALAPPDATA: bin, PI_CODING_AGENT_DIR: bin, FLOORPLAN_PI: fake, FLOORPLAN_CLAUDE: path.join(project, 'missing'), FLOORPLAN_CODEX: path.join(FAKE, 'fake-codex.mjs') };
  const fallback = await serve(env, project);
  assert.equal(fallback.page.engine, 'codex');
  assert.equal(pick(await ask(fallback, 'How do refunds work?'), 'answer')[0].title, 'Refunds');
  const forced = await serve({ ...env, FLOORPLAN_ENGINE: 'pi' }, project);
  assert.equal(forced.page.cli, false);
  const [failure] = pick(await ask(forced, 'How do refunds work?'), 'failure');
  assert.equal(failure.code, 'cli_missing');
  assert.match(failure.message, /ripgrep.*(?:install|PATH)/i);
});

test('a map built by Pi selects Pi and can search map records without shell tools', async () => {
  const project = shopApp();
  projects.push(project);
  run('scan.mjs', project);
  run('build.mjs', project, '--agent', 'pi');
  fs.mkdirSync(path.join(project, '.pi', 'commands'), { recursive: true });
  const fake = path.join(project, 'fake-pi.mjs');
  fs.writeFileSync(fake, `
import fs from 'node:fs';
import path from 'node:path';
const args = process.argv.slice(2);
if (args[0] === '--version') { fs.writeFileSync(process.env.FAKE_VERSION_LOG, process.cwd()); console.log('1.7.0'); process.exit(0); }
const input = fs.readFileSync(0, 'utf8');
fs.appendFileSync(process.env.FAKE_LOG, JSON.stringify({ args, input, cwd: process.cwd() }) + '\\n');
const out = ev => console.log(JSON.stringify(ev));
const file = path.join(process.env.FAKE_PROJECT, 'floorplan', '.cache', 'pi-map.jsonl');
const route = fs.readFileSync(file, 'utf8').trim().split('\\n').map(JSON.parse)
  .find(record => record.id?.startsWith('r:') && record.p.includes('orders'));
out({ type: 'tool_execution_start', toolName: 'grep', args: { path: file, pattern: 'orders' } });
const text = JSON.stringify({ title: 'Orders', answer: route.id, items: [] });
out({ type: 'message_end', message: { role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text }] } });
`);
  const versionLog = path.join(project, 'pi-version-cwd');
  const s = await serve({ FLOORPLAN_PI: fake, FLOORPLAN_MODEL: 'example/model', FAKE_PROJECT: project, FAKE_VERSION_LOG: versionLog }, project);
  assert.equal(s.page.engine, 'pi');
  assert.equal(s.page.want, 'pi');
  const events = await ask(s, 'Where are orders?');
  assert.deepEqual(pick(events, 'progress').map((p) => p.text), ['Searching code for "orders"']);
  const [first] = pick(events, 'answer');
  assert.match(first.answer, /^r:\d+$/);
  assert.equal(pick(await ask(s, 'Tell me more', first.session), 'answer')[0].session, first.session);
  const [call, followup] = s.calls();
  for (const flag of ['-p', '--no-session', '--no-extensions', '--no-mcp', '--no-skills', '--no-context-files', '--no-prompt-templates', '--no-approve', '--offline']) assert.ok(call.args.includes(flag), flag);
  assert.equal(call.args[call.args.indexOf('--tools') + 1], 'read,grep,ls');
  assert.equal(call.args[call.args.indexOf('--mode') + 1], 'json');
  assert.equal(call.args[call.args.indexOf('--model') + 1], 'example/model');
  assert.ok(call.input.includes(JSON.stringify(path.join(fs.realpathSync(project), 'floorplan', '.cache', 'pi-map.jsonl'))));
  assert.match(call.input, /\bgrep\b/i, 'Pi is instructed to search map records');
  assert.ok(call.input.includes(JSON.stringify(fs.realpathSync(project))), 'the prompt identifies the project when Pi starts elsewhere');
  assert.notEqual(fs.realpathSync(call.cwd), fs.realpathSync(project), 'Pi startup cannot migrate project files');
  assert.notEqual(fs.realpathSync(fs.readFileSync(versionLog, 'utf8')), fs.realpathSync(project), 'the version probe is isolated too');
  assert.ok(fs.existsSync(path.join(project, '.pi', 'commands')));
  assert.ok(!fs.existsSync(path.join(project, '.pi', 'prompts')));
  assert.doesNotMatch(call.input, /node floorplan\/query\.mjs/);
  assert.match(followup.input, /Earlier in this conversation:\nQ: Where are orders\?/);
});

test('an unsupported Pi version falls back, but an explicitly selected Pi reports an upgrade', async () => {
  const project = shopApp();
  projects.push(project);
  run('scan.mjs', project);
  run('build.mjs', project, '--agent', 'pi');
  const fake = path.join(project, 'old-pi.mjs');
  for (const version of ['0.67.0', 'unrecognizable']) {
    fs.writeFileSync(fake, `console.log(${JSON.stringify(version)});\n`);
    const env = { FLOORPLAN_PI: fake, FLOORPLAN_CLAUDE: path.join(project, 'missing'), FLOORPLAN_CODEX: path.join(FAKE, 'fake-codex.mjs') };
    const fallback = await serve(env, project);
    assert.equal(fallback.page.engine, 'codex');
    assert.equal(pick(await ask(fallback, 'How do refunds work?'), 'answer')[0].title, 'Refunds');
    const forced = await serve({ ...env, FLOORPLAN_ENGINE: 'pi' }, project);
    assert.equal(forced.page.cli, false);
    const [failure] = pick(await ask(forced, 'How do refunds work?'), 'failure');
    assert.match(failure.message, /(?:1\.7|upgrade|version)/i);
  }
});

test('Pi map records expose IDs before long descriptions', async () => {
  const project = shopApp();
  projects.push(project);
  run('scan.mjs', project);
  run('build.mjs', project, '--agent', 'pi');
  const graphFile = path.join(project, 'floorplan', 'graph.json');
  const graph = JSON.parse(fs.readFileSync(graphFile, 'utf8'));
  graph.nodes[0].description = 'long description '.repeat(100);
  graph.files[0].description = 'long description '.repeat(100);
  graph.routes[0].description = 'long description '.repeat(100);
  fs.writeFileSync(graphFile, JSON.stringify(graph));
  const fake = path.join(project, 'pi-version.mjs');
  fs.writeFileSync(fake, "console.log('1.7.0');\n");
  await serve({ FLOORPLAN_PI: fake }, project);
  const lines = fs.readFileSync(path.join(project, 'floorplan', '.cache', 'pi-map.jsonl'), 'utf8').trim().split('\n');
  for (const prefix of ['n:', 'f:', 'r:']) {
    const line = lines.find((value) => JSON.parse(value).id?.startsWith(prefix));
    assert.ok(line, `missing ${prefix} record`);
    assert.match(line.slice(0, 500), new RegExp(`^\\{"id":"${prefix}`));
  }
});

test('flow deletions invalidate stale saves through a second server', async () => {
  const project = shopApp();
  projects.push(project);
  run('scan.mjs', project);
  run('build.mjs', project, '--no-claude-md');
  const first = await serve({}, project);
  const second = await serve({}, project);
  const headers = (s) => ({ 'content-type': 'application/json', 'x-floorplan-token': s.token });
  const before = await (await fetch(first.base + '/api/flows', { headers: headers(first) })).json();
  const deleted = await fetch(second.base + '/api/flows', { method: 'DELETE', headers: headers(second), body: JSON.stringify({ id: 'deleted-elsewhere' }) });
  assert.equal(deleted.status, 200);
  const flow = { id: 'deleted-elsewhere', title: 'Stale', steps: [{ ref: 'n:web' }, { ref: 'n:api' }] };
  const stale = await fetch(first.base + '/api/flows', { method: 'POST', headers: headers(first), body: JSON.stringify({ flow, revision: before.revision }) });
  assert.equal(stale.status, 409);
  assert.equal((await stale.json()).deleted, true);
});

test('concurrent flow saves and deletions across two servers stay consistent', async () => {
  const project = shopApp();
  projects.push(project);
  run('scan.mjs', project);
  run('build.mjs', project, '--no-claude-md');
  const first = await serve({}, project);
  const second = await serve({}, project);
  const headers = (s) => ({ 'content-type': 'application/json', 'x-floorplan-token': s.token });
  const before = await (await fetch(first.base + '/api/flows', { headers: headers(first) })).json();
  const flow = { id: 'race-flow', title: 'Race', steps: [{ ref: 'n:web' }, { ref: 'n:api' }] };
  const [postRes, delRes] = await Promise.all([
    fetch(first.base + '/api/flows', { method: 'POST', headers: headers(first), body: JSON.stringify({ flow, revision: before.revision }) }),
    fetch(second.base + '/api/flows', { method: 'DELETE', headers: headers(second), body: JSON.stringify({ id: 'race-flow' }) }),
  ]);
  assert.equal(delRes.status, 200);
  assert.ok([200, 409].includes(postRes.status));
  const finalState = await (await fetch(first.base + '/api/flows', { headers: headers(first) })).json();
  assert.deepEqual(finalState.flows, [], 'serialized DELETE wins whether it runs before or after POST');
});

test('Pi searches map records and current flows without a rebuild', async () => {
  const project = shopApp();
  projects.push(project);
  run('scan.mjs', project);
  run('build.mjs', project, '--agent', 'pi');
  const graphFile = path.join(project, 'floorplan', 'graph.json');
  const graph = JSON.parse(fs.readFileSync(graphFile, 'utf8'));
  const steps = graph.files.slice(0, 2).map((f) => ({ ref: `f:${f.p}`, note: '' }));
  graph.flows = [
    { id: 'refund-flow', title: 'Unusual refund journey', steps },
    { id: 'saved-flow', title: 'Previously built journey', steps, custom: true },
  ];
  graph.recent = { tasks: [{ title: 'Unusual inventory migration', request: 'Move stock', summary: 'Inventory moved' }], items: [{ task: 0, id: 'n:shop', note: 'Stock moved' }] };
  fs.writeFileSync(graphFile, JSON.stringify(graph));
  const secret = `password="${FAKE_PASSWORD}"`;
  const original = { id: 'saved-flow', title: 'Updated saved journey', description: [secret], steps: [null, ...steps.map((s) => ({ ...s, note: [secret] }))] };
  fs.writeFileSync(path.join(project, 'floorplan', 'custom-flows.json'), JSON.stringify({
    flows: [null, {}, { id: 'bad', steps: null }, original],
  }));
  const fake = path.join(project, 'pi-search.mjs');
  fs.writeFileSync(fake, `
import fs from 'node:fs';
if (process.argv[2] === '--version') { console.log('1.7.0'); process.exit(0); }
const input = fs.readFileSync(0, 'utf8');
const indexes = [...input.matchAll(/(?:Use grep with path|For flows, also search) ("(?:[^"\\\\]|\\\\.)*")/g)]
  .map(([, file]) => JSON.parse(file));
const term = input.split('\\nThe question:\\n').at(-1);
if (term === 'Generate a secret flow') {
  const secret = ${JSON.stringify(secret)};
  const text = JSON.stringify({ title: secret, description: secret, steps: [{ id: 'n:api', note: secret }, { id: 'n:web', note: secret }] });
  console.log(JSON.stringify({ type: 'message_end', message: { role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text }] } }));
  process.exit(0);
}
const answer = indexes.flatMap(file => fs.readFileSync(file, 'utf8').trim().split('\\n'))
  .find(line => line && JSON.parse(line).title === term) || 'not found';
console.log(JSON.stringify({ type: 'message_end', message: { role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text: JSON.stringify({ title: 'Search', answer, items: [] }) }] } }));
`);
  const s = await serve({ FLOORPLAN_ENGINE: 'pi', FLOORPLAN_PI: fake }, project);
  assert.equal(s.page.root, fs.realpathSync(project));
  const search = async (term) => pick(await ask(s, term), 'answer')[0].answer;
  const update = async (method, body) => {
    const response = await fetch(s.base + '/api/flows', { method, headers: { 'content-type': 'application/json', 'x-floorplan-token': s.token }, body: JSON.stringify(body) });
    assert.equal(response.status, 200);
    await response.json();
  };
  assert.match(await search('Unusual refund journey'), /Unusual refund journey/);
  assert.match(await search('Unusual inventory migration'), /Unusual inventory migration/);
  assert.match(await search('Updated saved journey'), /Updated saved journey/);
  assert.ok(!(await search('Updated saved journey')).includes(FAKE_PASSWORD));
  assert.match(await search('Updated saved journey'), /«hidden»/);
  const generated = pick(await ask(s, 'Generate a secret flow', undefined, 'flow'), 'answer')[0];
  assert.ok(!JSON.stringify(generated).includes(FAKE_PASSWORD));
  assert.match(generated.title, /«hidden»/);
  assert.match(generated.steps[0].note, /«hidden»/);
  fs.writeFileSync(path.join(project, 'floorplan', 'custom-flows.json'), JSON.stringify({ flows: [{ ...original, title: 'Changed on disk' }] }));
  assert.equal(await search('Updated saved journey'), 'not found');
  assert.match(await search('Changed on disk'), /«hidden»/);
  fs.writeFileSync(path.join(project, 'floorplan', 'custom-flows.json'), JSON.stringify({ flows: [null, {}, { id: 'bad', steps: null }, original] }));
  assert.equal(await search('Previously built journey'), 'not found');
  fs.rmSync(path.join(project, 'floorplan', '.cache'), { recursive: true, force: true });
  assert.match(await search('Unusual refund journey'), /Unusual refund journey/);
  assert.match(await search('Updated saved journey'), /Updated saved journey/);
  fs.rmSync(path.join(project, 'floorplan', '.cache'), { recursive: true, force: true });
  await update('POST', { flow: { id: 'new-flow', title: 'New live journey', steps } });
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(project, 'floorplan', 'custom-flows.json'), 'utf8')).flows[3], original);
  assert.match(await search('New live journey'), /New live journey/);
  await update('DELETE', { id: 'saved-flow' });
  assert.equal(await search('Updated saved journey'), 'not found');
  assert.equal(await search('Previously built journey'), 'not found');
  fs.rmSync(path.join(project, 'floorplan', '.cache'), { recursive: true, force: true });
  fs.writeFileSync(path.join(project, 'floorplan', '.cache'), 'not a directory');
  assert.equal(pick(await ask(s, 'Unusual refund journey'), 'failure').length, 1);
  const failed = await fetch(s.base + '/api/flows', {
    method: 'POST', headers: { 'content-type': 'application/json', 'x-floorplan-token': s.token },
    body: JSON.stringify({ flow: { id: 'failure-flow', title: 'Failure', steps } }),
  });
  assert.equal(failed.status, 200);
  fs.rmSync(path.join(project, 'floorplan', '.cache'), { force: true });
  assert.match(await search('Failure'), /Failure/);
  assert.equal((await fetch(s.base + '/api/health', { headers: { 'x-floorplan-token': s.token } })).status, 200);
});

test('Pi index failure at startup leaves the map available and Ask disabled', async () => {
  const project = shopApp();
  projects.push(project);
  run('scan.mjs', project);
  run('build.mjs', project, '--agent', 'pi');
  const cache = path.join(project, 'floorplan', '.cache');
  fs.rmSync(cache, { recursive: true, force: true });
  fs.writeFileSync(cache, 'not a directory');
  const fake = path.join(project, 'pi.mjs');
  fs.writeFileSync(fake, "console.log('1.7.0');\n");
  const s = await serve({ FLOORPLAN_ENGINE: 'pi', FLOORPLAN_PI: fake }, project);
  assert.equal((await fetch(s.base + '/')).status, 200);
  assert.equal(s.page.cli, false);
  assert.match(s.page.error, /index/i);
  const health = await (await fetch(s.base + '/api/health', { headers: { 'x-floorplan-token': s.token } })).json();
  assert.equal(health.cli, false);
  assert.match(pick(await ask(s, 'Orders'), 'failure')[0].message, /index/i);
});

test('Pi retains a relative profile when it starts outside the project', async () => {
  const profile = path.join(root, 'relative-pi-profile');
  const bin = path.join(profile, 'bin');
  fs.mkdirSync(bin, { recursive: true });
  linkNode(path.join(bin, process.platform === 'win32' ? 'rg.exe' : 'rg'));
  fs.writeFileSync(path.join(profile, 'settings.json'), '{"marker":"profile retained"}');
  const fake = path.join(root, 'profile-pi.mjs');
  fs.writeFileSync(fake, `
import fs from 'node:fs';
import path from 'node:path';
if (process.argv[2] === '--version') { console.log('1.7.0'); process.exit(0); }
fs.readFileSync(0, 'utf8');
const answer = JSON.parse(fs.readFileSync(path.join(process.env.PI_CODING_AGENT_DIR, 'settings.json'), 'utf8')).marker;
console.log(JSON.stringify({ type: 'message_end', message: { role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text: JSON.stringify({ title: 'Profile', answer, items: [] }) }] } }));
`);
  const s = await serve({ FLOORPLAN_ENGINE: 'pi', FLOORPLAN_PI: fake, PI_CODING_AGENT_DIR: './relative-pi-profile' });
  assert.equal(pick(await ask(s, 'Which profile?'), 'answer')[0].answer, 'profile retained');
  const url = pathToFileURL(profile).href;
  const urlServer = await serve({ FLOORPLAN_ENGINE: 'pi', FLOORPLAN_PI: fake, PI_CODING_AGENT_DIR: url });
  assert.equal(pick(await ask(urlServer, 'Which profile?'), 'answer')[0].answer, 'profile retained');
  const status = await (await fetch(urlServer.base + '/api/status', { headers: { 'x-floorplan-token': urlServer.token } })).json();
  assert.equal(status.piProfileEnv, profile);
  const dir = path.join(root, 'floorplan');
  const files = ['serve.mjs', 'page-safety.mjs', ...fs.readdirSync(path.join(dir, 'server-lib')).filter((f) => f.endsWith('.mjs')).map((f) => `server-lib/${f}`)].sort();
  const hash = crypto.createHash('sha1');
  for (const file of files) hash.update(file).update('\0').update(fs.readFileSync(path.join(dir, file))).update('\0');
  assert.equal(status.hash, hash.digest('hex').slice(0, 12));
  if (process.platform === 'win32') {
    for (const prefix of ['', 'mnt/', 'cygdrive/']) {
      const bashPath = profile.replace(/^([A-Za-z]):/, (_, drive) => '/' + prefix + drive.toLowerCase()).replaceAll('\\', '/');
      const bashServer = await serve({ FLOORPLAN_ENGINE: 'pi', FLOORPLAN_PI: fake, PI_CODING_AGENT_DIR: bashPath });
      assert.equal(pick(await ask(bashServer, 'Which profile?'), 'answer')[0].answer, 'profile retained');
    }
  }
});

test('Pi treats file: relative profiles as paths and malformed file URLs do not break other engines', async () => {
  const profile = path.join(root, process.platform === 'win32' ? 'literal-profile' : 'file:relative-profile');
  fs.mkdirSync(path.join(profile, 'bin'), { recursive: true });
  linkNode(path.join(profile, 'bin', process.platform === 'win32' ? 'rg.exe' : 'rg'));
  const fake = path.join(root, 'literal-profile-pi.mjs');
  fs.writeFileSync(fake, `
import fs from 'node:fs';
if (process.argv[2] === '--version') console.log('1.7.0');
else { fs.readFileSync(0); console.log(JSON.stringify({ type: 'message_end', message: { role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text: JSON.stringify({ title: 'Profile', answer: process.env.PI_CODING_AGENT_DIR, items: [] }) }] } })); }
`);
  if (process.platform !== 'win32') {
    const s = await serve({ FLOORPLAN_ENGINE: 'pi', FLOORPLAN_PI: fake, PI_CODING_AGENT_DIR: 'file:relative-profile' });
    assert.equal(pick(await ask(s, 'Profile?'), 'answer')[0].answer, fs.realpathSync(profile));
  }
  const malformed = 'file:///%ZZ';
  const other = await serve({ FLOORPLAN_ENGINE: 'codex', FLOORPLAN_CODEX: path.join(FAKE, 'fake-codex.mjs'), PI_CODING_AGENT_DIR: malformed });
  const status = await (await fetch(other.base + '/api/status', { headers: { 'x-floorplan-token': other.token } })).json();
  assert.equal(status.piProfileEnv, malformed);
  assert.equal(pick(await ask(other, 'Question'), 'answer')[0].title, 'Refunds');
  const pi = await serve({ FLOORPLAN_ENGINE: 'pi', FLOORPLAN_PI: fake, PI_CODING_AGENT_DIR: malformed });
  assert.match(pick(await ask(pi, 'Question'), 'failure')[0].message, /profile.*invalid/i);
});

test('Pi rejects an unusable cached ripgrep even when PATH has a usable copy', { skip: process.platform === 'win32' }, async () => {
  const profile = path.join(root, 'broken-pi-profile');
  const bin = path.join(profile, 'bin');
  const pathBin = path.join(root, 'working-rg-bin');
  fs.mkdirSync(bin, { recursive: true });
  fs.mkdirSync(pathBin, { recursive: true });
  fs.writeFileSync(path.join(bin, 'rg'), 'unusable', { mode: 0o644 });
  linkNode(path.join(pathBin, 'rg'));
  const fake = path.join(root, 'broken-profile-pi.mjs');
  fs.writeFileSync(fake, "console.log('1.7.0');\n");
  const s = await serve({ FLOORPLAN_ENGINE: 'pi', FLOORPLAN_PI: fake, PI_CODING_AGENT_DIR: profile, PATH: [pathBin, process.env.PATH].join(path.delimiter) });
  assert.equal(s.page.cli, false);
  assert.match(pick(await ask(s, 'Search'), 'failure')[0].message, /ripgrep|rg/i);
});

test('Pi falls back to PATH for a dangling cached ripgrep symlink', { skip: process.platform === 'win32' }, async () => {
  const profile = path.join(root, 'dangling-pi-profile');
  const bin = path.join(profile, 'bin');
  const pathBin = path.join(root, 'dangling-path-bin');
  fs.mkdirSync(bin, { recursive: true });
  fs.mkdirSync(pathBin);
  fs.symlinkSync(path.join(root, 'missing-rg'), path.join(bin, 'rg'));
  linkNode(path.join(pathBin, 'rg'));
  const fake = path.join(root, 'dangling-profile-pi.mjs');
  fs.writeFileSync(fake, "console.log('1.7.0');\n");
  const s = await serve({ FLOORPLAN_ENGINE: 'pi', FLOORPLAN_PI: fake, PI_CODING_AGENT_DIR: profile, PATH: pathBin });
  assert.equal(s.page.engine, 'pi');
});

test('Pi rejects shell wrappers and native launchers instead of trusting their PATH or preload', { skip: process.platform === 'win32' }, async () => {
  const marker = path.join(root, 'unsafe-pi-launched');
  const wrapper = path.join(root, 'unsafe-pi-wrapper');
  const bun = path.join(root, 'unsafe-bun-pi');
  fs.writeFileSync(wrapper, `#!/bin/sh\nexport PATH="relative-rg:$PATH"\nunset NODE_OPTIONS\necho unsafe > "${marker}"\nexec "${process.execPath}" "$@"\n`, { mode: 0o755 });
  fs.writeFileSync(bun, `#!/usr/bin/env bun\nconsole.log('1.7.0');\n`);
  for (const launcher of [wrapper, bun, process.execPath]) {
    const s = await serve({ FLOORPLAN_ENGINE: 'pi', FLOORPLAN_PI: launcher });
    assert.equal(s.page.cli, false);
    assert.equal(pick(await ask(s, 'Search'), 'failure')[0].code, 'cli_missing');
    assert.equal(fs.existsSync(marker), false, 'an unsupported wrapper must never execute, even for version discovery');
  }
});

test('a rejected wrapper does not hide a later Node Pi installation', { skip: process.platform === 'win32' }, async () => {
  const first = path.join(root, 'unsafe-wrapper-first');
  const second = path.join(root, 'safe-node-second');
  fs.mkdirSync(first);
  fs.mkdirSync(second);
  fs.writeFileSync(path.join(first, 'pi'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
  fs.writeFileSync(path.join(second, 'pi'), `#!${process.execPath}
if (process.argv[2] === '--version') console.log('1.7.0');
else { process.stdin.resume(); process.stdin.on('end', () => console.log(JSON.stringify({ type: 'message_end', message: { role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text: JSON.stringify({ title: 'OK', answer: 'safe Node', items: [] }) }] } }))); }
`, { mode: 0o755 });
  const s = await serve({ FLOORPLAN_ENGINE: 'pi', FLOORPLAN_PI: '', PATH: [first, second].join(path.delimiter) });
  assert.equal(pick(await ask(s, 'Question'), 'answer')[0].answer, 'safe Node');
});

test('Pi temporary directory failure allows another agent or an unavailable Pi', async () => {
  const project = shopApp();
  projects.push(project);
  run('scan.mjs', project);
  run('build.mjs', project, '--agent', 'pi');
  const notDir = path.join(project, 'not-a-temp-directory');
  fs.writeFileSync(notDir, 'file');
  const fake = path.join(project, 'pi.mjs');
  fs.writeFileSync(fake, "console.log('1.7.0');\n");
  const env = { TMPDIR: notDir, TMP: notDir, TEMP: notDir, FLOORPLAN_PI: fake, FLOORPLAN_CLAUDE: path.join(project, 'missing'), FLOORPLAN_CODEX: path.join(FAKE, 'fake-codex.mjs') };
  const fallback = await serve(env, project);
  assert.equal(fallback.page.engine, 'codex');
  assert.equal(pick(await ask(fallback, 'Question'), 'answer')[0].title, 'Refunds');
  const forced = await serve({ ...env, FLOORPLAN_ENGINE: 'pi' }, project);
  assert.equal(forced.page.cli, false);
  assert.match(pick(await ask(forced, 'Question'), 'failure')[0].message, /temporary directory/i);
});

test('Pi discovers managed launcher inside configured PI_CODING_AGENT_DIR', { skip: process.platform === 'win32' }, async () => {
  const customProfile = path.join(root, 'custom-managed-profile');
  const bin = path.join(customProfile, 'bin');
  fs.mkdirSync(bin, { recursive: true });
  linkNode(path.join(bin, 'rg'));
  fs.writeFileSync(path.join(bin, 'pi'), `#!${process.execPath}
if (process.argv[2] === '--version') console.log('1.7.0');
else { process.stdin.resume(); process.stdin.on('end', () => console.log(JSON.stringify({ type: 'message_end', message: { role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text: JSON.stringify({ title: 'OK', answer: 'custom-profile-pi', items: [] }) }] } }))); }
`, { mode: 0o755 });
  const s = await serve({ FLOORPLAN_ENGINE: 'pi', FLOORPLAN_PI: '', HOME: path.join(root, 'empty-home'), PATH: path.join(root, 'empty-path'), PI_CODING_AGENT_DIR: customProfile });
  assert.equal(s.page.engine, 'pi');
  assert.equal(pick(await ask(s, 'Who?'), 'answer')[0].answer, 'custom-profile-pi');
});

test('served FLOORPLAN_SERVER preserves literal $$ in checkout path', async () => {
  const parent = fs.mkdtempSync(path.join(os.tmpdir(), 'floorplan-dir$$literal-'));
  projects.push(parent);
  const source = shopApp();
  projects.push(source);
  const project = path.join(parent, 'app');
  fs.cpSync(source, project, { recursive: true });
  run('scan.mjs', project);
  run('build.mjs', project, '--no-claude-md', '--agent', 'claude');
  const s = await serve({ FLOORPLAN_CLAUDE: path.join(FAKE, 'fake-claude.mjs') }, project);
  const realProject = fs.realpathSync(project);
  assert.equal(s.page.root, realProject);
  assert.equal(s.page.mapDir, path.join(realProject, 'floorplan'));
});
test('Pi tries a later compatible installation after an old PATH candidate', { skip: process.platform === 'win32' }, async () => {
  const home = path.join(root, 'candidate-home');
  const bin = path.join(root, 'old-pi-bin');
  const managed = path.join(home, '.pi', 'agent', 'bin');
  fs.mkdirSync(bin, { recursive: true });
  fs.mkdirSync(managed, { recursive: true });
  fs.writeFileSync(path.join(bin, 'pi'), '#!/bin/sh\necho 1.6.0\n', { mode: 0o755 });
  fs.writeFileSync(path.join(managed, 'pi'), `#!${process.execPath}
if (process.argv[2] === '--version') console.log('1.7.0');
else { process.stdin.resume(); process.stdin.on('end', () => console.log(JSON.stringify({ type: 'message_end', message: { role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text: JSON.stringify({ title: 'Pi', answer: 'new install', items: [] }) }] } }))); }
`, { mode: 0o755 });
  const s = await serve({ HOME: home, PATH: bin, FLOORPLAN_ENGINE: 'pi', FLOORPLAN_PI: '' });
  const forced = await serve({ HOME: home, PATH: bin, FLOORPLAN_ENGINE: 'pi', FLOORPLAN_PI: path.join(bin, 'pi') });
  assert.equal(forced.page.cli, false, 'an explicit old installation must not fall back to another Pi');
  assert.equal(pick(await ask(s, 'Which install?'), 'answer')[0].answer, 'new install');
});

test('Pi probes aliases of the same launcher once before trying the next installation', { skip: process.platform === 'win32' }, async () => {
  const dirs = ['pi-alias-one', 'pi-alias-two', 'pi-alias-next'].map((name) => path.join(root, name));
  dirs.forEach((dir) => fs.mkdirSync(dir));
  const count = path.join(root, 'pi-alias-probes');
  const old = path.join(root, 'pi-alias-old.mjs');
  fs.writeFileSync(old, "import fs from 'node:fs'; fs.appendFileSync(process.env.PROBE_LOG, 'x'); console.log('1.6.0');\n", { mode: 0o755 });
  for (const dir of dirs.slice(0, 2)) fs.symlinkSync(old, path.join(dir, 'pi'));
  const next = path.join(dirs[2], 'cli.mjs');
  fs.writeFileSync(next, "console.log('1.7.0');\n", { mode: 0o755 });
  fs.symlinkSync(next, path.join(dirs[2], 'pi'));
  const s = await serve({ PATH: dirs.join(path.delimiter), FLOORPLAN_ENGINE: 'pi', FLOORPLAN_PI: '', PROBE_LOG: count });
  assert.equal(s.page.version, '1.7.0');
  assert.equal(fs.readFileSync(count, 'utf8'), 'x');
});

test('two unresponsive Pi candidates do not delay startup past the discovery deadline', { skip: process.platform === 'win32' }, async () => {
  const dirs = ['hung-pi-one', 'hung-pi-two', 'working-pi'].map((name) => path.join(root, name));
  for (const [i, dir] of dirs.entries()) {
    fs.mkdirSync(dir);
    const entry = path.join(dir, 'cli.mjs');
    const script = i < 2 ? 'setInterval(() => {}, 1000);' : `
if (process.argv[2] === '--version') console.log('1.7.0');
else {
  process.stdin.resume();
  process.stdin.on('end', () => console.log(JSON.stringify({ type: 'message_end', message: {
    role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text: JSON.stringify({ title: 'Pi', answer: 'available', items: [] }) }],
  } })));
}
`;
    fs.writeFileSync(entry, script, { mode: 0o755 });
    fs.symlinkSync(entry, path.join(dir, 'pi'));
  }
  const s = await serve({ PATH: dirs.join(path.delimiter), FLOORPLAN_ENGINE: 'pi', FLOORPLAN_PI: '' });
  assert.equal(pick(await ask(s, 'Are you there?'), 'answer')[0].answer, 'available');
});

test('a hanging Pi version leaves time to select another agent', async () => {
  const project = shopApp();
  projects.push(project);
  run('scan.mjs', project);
  run('build.mjs', project, '--agent', 'pi');
  const fake = path.join(project, 'hanging-pi.mjs');
  fs.writeFileSync(fake, 'setInterval(() => {}, 1000);\n');
  const s = await serve({ FLOORPLAN_PI: fake, FLOORPLAN_CLAUDE: path.join(FAKE, 'fake-claude.mjs'), FLOORPLAN_CODEX: path.join(project, 'no-codex') }, project);
  assert.equal(s.page.engine, 'claude');
  assert.equal(pick(await ask(s, 'How do refunds work?'), 'answer')[0].title, 'Refunds');
});

test('Pi npm entry points use the Node runtime on PATH', async () => {
  const bin = path.join(root, 'fake-pi-npm');
  const pkg = path.join(bin, 'node_modules', '@earendil-works', 'pi-coding-agent', 'dist', 'bundle');
  fs.mkdirSync(pkg, { recursive: true });
  const runtime = path.join(bin, process.platform === 'win32' ? 'node.exe' : 'node');
  linkNode(runtime);
  const entry = path.join(pkg, 'cli.js');
  fs.writeFileSync(entry, `
if (process.argv0 !== ${JSON.stringify(runtime)}) process.exit(1);
if (process.argv[2] === '--version') console.log('1.7.0');
else {
  process.stdin.resume();
  process.stdin.on('end', () => console.log(JSON.stringify({ type: 'message_end', message: {
    role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text: JSON.stringify({ title: 'Answer', answer: 'Using PATH Node', items: [] }) }],
  } })));
}
`);
  const shim = path.join(bin, 'pi.cmd');
  fs.writeFileSync(shim, '@exit /b 1\r\n');
  for (const cli of [entry, shim]) {
    const s = await serve({ PATH: [bin, process.env.PATH].join(path.delimiter), FLOORPLAN_ENGINE: 'pi', FLOORPLAN_PI: cli });
    assert.equal(s.page.version, '1.7.0');
    assert.equal(pick(await ask(s, 'What do you know?'), 'answer')[0].answer, 'Using PATH Node');
  }
});

test('Pi retries a JavaScript entry with a compatible Node when PATH Node cannot run it', { skip: process.platform === 'win32' }, async () => {
  const bin = path.join(root, 'old-node-bin');
  fs.mkdirSync(bin, { recursive: true });
  fs.writeFileSync(path.join(bin, 'node'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
  const entry = path.join(root, 'node-fallback-pi.mjs');
  fs.writeFileSync(entry, `
if (process.argv[2] === '--version') console.log('1.7.0');
else { process.stdin.resume(); process.stdin.on('end', () => console.log(JSON.stringify({ type: 'message_end', message: { role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text: JSON.stringify({ title: 'Node', answer: 'compatible', items: [] }) }] } }))); }
`);
  const s = await serve({ FLOORPLAN_ENGINE: 'pi', FLOORPLAN_PI: entry, PATH: bin });
  assert.equal(pick(await ask(s, 'Question'), 'answer')[0].answer, 'compatible');
});

test('Windows managed Pi resolves its launcher and managed Node without running the shim', { skip: process.platform !== 'win32' }, async () => {
  const home = path.join(root, 'pi-home');
  const bin = path.join(home, '.pi', 'agent', 'bin');
  const local = path.join(root, 'pi-local');
  const runtime = path.join(local, 'pi-node', 'current', 'node.exe');
  fs.mkdirSync(bin, { recursive: true });
  fs.mkdirSync(path.dirname(runtime), { recursive: true });
  linkNode(runtime);
  const shim = path.join(bin, 'pi.cmd');
  fs.writeFileSync(shim, '@echo off\r\n"%LOCALAPPDATA%\\pi-node\\current\\node.exe" "%~dp0pi-launcher.js" %*\r\n');
  const pkg = path.join(home, '.pi', 'agent', 'install', 'releases', '1.7.0', 'node_modules', '@earendil-works', 'pi-coding-agent');
  fs.mkdirSync(pkg, { recursive: true });
  fs.writeFileSync(path.join(home, '.pi', 'agent', 'install', 'current-version'), '1.7.0');
  fs.writeFileSync(path.join(pkg, 'package.json'), JSON.stringify({ bin: { pi: 'cli.js' } }));
  fs.writeFileSync(path.join(bin, 'pi-launcher.js'), 'process.exit(1);\n');
  const extensionless = path.join(bin, 'pi');
  fs.writeFileSync(extensionless, '#!/bin/sh\nexec "$LOCALAPPDATA/pi-node/current/node.exe" "$0" "$@"\n');
  fs.writeFileSync(path.join(pkg, 'cli.js'), `
if (process.argv0 !== ${JSON.stringify(runtime)}) process.exit(1);
if (process.argv[2] === '--version') console.log('1.7.0');
else {
  process.stdin.resume();
  process.stdin.on('end', () => console.log(JSON.stringify({ type: 'message_end', message: {
    role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text: JSON.stringify({ title: 'Answer', answer: 'Managed Pi', items: [] }) }],
  } })));
}
`);
  for (const cli of [shim, extensionless, '']) {
    const s = await serve({ HOME: home, USERPROFILE: home, LOCALAPPDATA: local, FLOORPLAN_ENGINE: 'pi', FLOORPLAN_PI: cli });
    assert.equal(s.page.version, '1.7.0');
    assert.equal(pick(await ask(s, 'What do you know?'), 'answer')[0].answer, 'Managed Pi');
  }
  const s = await serve({ HOME: home, USERPROFILE: home, LOCALAPPDATA: local, FLOORPLAN_ENGINE: 'pi', FLOORPLAN_PI: shim });
  const newer = path.join(home, '.pi', 'agent', 'install', 'releases', '1.8.0', 'node_modules', '@earendil-works', 'pi-coding-agent');
  fs.mkdirSync(newer, { recursive: true });
  fs.writeFileSync(path.join(newer, 'package.json'), JSON.stringify({ bin: { pi: 'cli.js' } }));
  fs.writeFileSync(path.join(newer, 'cli.js'), `
if (process.argv[2] === '--version') { console.log('1.8.0'); process.exit(0); }
process.stdin.resume();
process.stdin.on('end', () => console.log(JSON.stringify({ type: 'message_end', message: {
  role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text: JSON.stringify({ title: 'Answer', answer: 'Updated Pi', items: [] }) }],
} })));
`);
  fs.writeFileSync(path.join(home, '.pi', 'agent', 'install', 'current-version'), '1.8.0');
  assert.equal(pick(await ask(s, 'After update?'), 'answer')[0].answer, 'Updated Pi');
  const older = path.join(home, '.pi', 'agent', 'install', 'releases', '1.6.0', 'node_modules', '@earendil-works', 'pi-coding-agent');
  fs.mkdirSync(older, { recursive: true });
  fs.writeFileSync(path.join(older, 'package.json'), JSON.stringify({ bin: { pi: 'cli.js' } }));
  fs.writeFileSync(path.join(older, 'cli.js'), "console.log('1.6.0');\n");
  fs.writeFileSync(path.join(home, '.pi', 'agent', 'install', 'current-version'), '1.6.0');
  assert.match(pick(await ask(s, 'After rollback?'), 'failure')[0].message, /1\.7\.0 or newer/);
});

test('managed Pi keeps the successfully probed Node runtime across requests and release changes', { skip: process.platform !== 'win32' }, async () => {
  const home = path.join(root, 'fallback-managed-home');
  const agent = path.join(home, '.pi', 'agent');
  const bin = path.join(agent, 'bin');
  const local = path.join(root, 'fallback-managed-local');
  const managedNode = path.join(local, 'pi-node', 'current', 'node.exe');
  fs.mkdirSync(bin, { recursive: true });
  fs.mkdirSync(path.dirname(managedNode), { recursive: true });
  linkNode(managedNode);
  const shim = path.join(bin, 'pi.cmd');
  fs.writeFileSync(shim, '@echo off\r\n"%LOCALAPPDATA%\\pi-node\\current\\node.exe" "%~dp0pi-launcher.js" %*\r\n');
  fs.writeFileSync(path.join(bin, 'pi-launcher.js'), 'process.exit(1);\n');
  const install = path.join(agent, 'install');
  const release = (version) => {
    const pkg = path.join(install, 'releases', version, 'node_modules', '@earendil-works', 'pi-coding-agent');
    fs.mkdirSync(pkg, { recursive: true });
    fs.writeFileSync(path.join(pkg, 'package.json'), JSON.stringify({ bin: { pi: 'cli.js' } }));
    fs.writeFileSync(path.join(pkg, 'cli.js'), `
if (process.argv0 !== ${JSON.stringify(process.execPath)}) process.exit(1);
if (process.argv[2] === '--version') { console.log(${JSON.stringify(version)}); process.exit(0); }
process.stdin.resume();
process.stdin.on('end', () => console.log(JSON.stringify({ type: 'message_end', message: {
  role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text: JSON.stringify({ title: 'Pi', answer: ${JSON.stringify(version)}, items: [] }) }],
} })));
`);
  };
  release('1.7.0');
  release('1.8.0');
  fs.writeFileSync(path.join(install, 'current-version'), '1.7.0');
  const s = await serve({ HOME: home, USERPROFILE: home, LOCALAPPDATA: local, PATH: '', FLOORPLAN_ENGINE: 'pi', FLOORPLAN_PI: shim });
  assert.equal(s.page.version, '1.7.0');
  assert.equal(pick(await ask(s, 'First?'), 'answer')[0].answer, '1.7.0');
  fs.writeFileSync(path.join(install, 'current-version'), '1.8.0');
  assert.equal(pick(await ask(s, 'After update?'), 'answer')[0].answer, '1.8.0');
});

test('stopping a managed Windows Pi request stops the provider process', { skip: process.platform !== 'win32' }, async () => {
  const home = path.join(root, 'cancel-pi-home');
  const agent = path.join(home, '.pi', 'agent');
  const bin = path.join(agent, 'bin');
  const pkg = path.join(agent, 'install', 'releases', '1.7.0', 'node_modules', '@earendil-works', 'pi-coding-agent');
  const marker = path.join(root, 'cancel-pi-finished');
  fs.mkdirSync(bin, { recursive: true });
  fs.mkdirSync(pkg, { recursive: true });
  fs.writeFileSync(path.join(agent, 'install', 'current-version'), '1.7.0');
  fs.writeFileSync(path.join(pkg, 'package.json'), JSON.stringify({ bin: { pi: 'cli.js' } }));
  fs.writeFileSync(path.join(bin, 'pi.cmd'), '@echo off\r\nnode "%~dp0pi-launcher.js" %*\r\n');
  fs.writeFileSync(path.join(bin, 'pi-launcher.js'), `
const { spawnSync } = require('node:child_process');
spawnSync(process.execPath, [${JSON.stringify(path.join(pkg, 'cli.js'))}, ...process.argv.slice(2)], { stdio: 'inherit' });
`);
  fs.writeFileSync(path.join(pkg, 'cli.js'), `
const fs = require('node:fs');
if (process.argv[2] === '--version') { console.log('1.7.0'); process.exit(0); }
process.stdin.resume();
process.stdin.on('end', () => {
  console.log(JSON.stringify({ type: 'tool_execution_start', toolName: 'grep', args: { pattern: 'started' } }));
  setTimeout(() => fs.writeFileSync(process.env.FAKE_FINISHED, 'still running'), 1500);
});
`);
  const s = await serve({ HOME: home, USERPROFILE: home, FLOORPLAN_ENGINE: 'pi', FLOORPLAN_PI: path.join(bin, 'pi.cmd'), FAKE_FINISHED: marker });
  const controller = new AbortController();
  const response = await fetch(s.base + '/api/ask', {
    method: 'POST', headers: { 'content-type': 'application/json', 'x-floorplan-token': s.token },
    body: JSON.stringify({ question: 'Search', engine: 'pi' }), signal: controller.signal,
  });
  const reader = response.body.getReader();
  let text = '';
  while (!text.includes('Searching code for')) {
    const chunk = await reader.read();
    assert.equal(chunk.done, false, 'the Pi process must start before cancellation');
    text += new TextDecoder().decode(chunk.value);
  }
  controller.abort();
  await new Promise((resolve) => setTimeout(resolve, 2000));
  assert.equal(fs.existsSync(marker), false, 'the provider process continued after Stop');
});

test('Pi search on Windows does not execute a project-local rg.exe', { skip: process.platform !== 'win32' || Number(process.versions.node.split('.')[0]) < 20 }, async () => {
  const project = shopApp();
  projects.push(project);
  run('scan.mjs', project);
  run('build.mjs', project, '--agent', 'pi');
  const trustedBin = path.join(project, 'trusted-tools');
  const profile = path.join(project, 'empty-profile');
  fs.mkdirSync(trustedBin);
  fs.mkdirSync(profile);
  const trusted = path.join(trustedBin, 'rg.exe');
  linkNode(trusted);
  linkNode(path.join(project, 'rg.exe'));
  const probe = path.join(project, 'rg-probe.cjs');
  fs.writeFileSync(probe, 'console.log(process.execPath);\n');
  const fake = path.join(project, 'pi-search-windows.mjs');
  fs.writeFileSync(fake, `
import fs from 'node:fs';
import { spawnSync } from 'node:child_process';
if (process.argv[2] === '--version') { console.log('1.7.0'); process.exit(0); }
fs.readFileSync(0, 'utf8');
const result = spawnSync('rg', [process.env.FAKE_PROBE], { cwd: process.env.FAKE_PROJECT, encoding: 'utf8' });
const answer = result.stdout.trim();
console.log(JSON.stringify({ type: 'message_end', message: { role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text: JSON.stringify({ title: 'Search', answer, items: [] }) }] } }));
`);
  const s = await serve({ FLOORPLAN_ENGINE: 'pi', FLOORPLAN_PI: fake, PI_CODING_AGENT_DIR: profile, PATH: [trustedBin, process.env.PATH].join(path.delimiter), FAKE_PROJECT: project, FAKE_PROBE: probe }, project);
  assert.equal(pick(await ask(s, 'Search'), 'answer')[0].answer.toLowerCase(), trusted.toLowerCase());
});

test('Pi directory search uses an absolute helper path on Unix', { skip: process.platform === 'win32' }, async () => {
  const bin = path.join(root, 'unix-search-tools');
  const profile = path.join(root, 'unix-search-profile');
  fs.mkdirSync(bin);
  fs.mkdirSync(profile);
  fs.writeFileSync(path.join(bin, 'rg'), '#!/bin/sh\nprintf "%s\\n" trusted-ripgrep\n', { mode: 0o755 });
  fs.writeFileSync(path.join(root, 'rg'), '#!/bin/sh\nprintf "%s\\n" untrusted-ripgrep\n', { mode: 0o755 });
  const fake = path.join(root, 'pi-search-unix.mjs');
  fs.writeFileSync(fake, `
import fs from 'node:fs';
import { spawnSync } from 'node:child_process';
if (process.argv[2] === '--version') { console.log('1.7.0'); process.exit(0); }
fs.readFileSync(0, 'utf8');
if (!process.chdir.disabled) process.chdir(process.env.FAKE_PROJECT);
const result = spawnSync('rg', [], { cwd: process.env.FAKE_PROJECT, encoding: 'utf8', env: { ...process.env, PATH: process.env.FAKE_PROJECT } });
const answer = JSON.stringify({ search: result.stdout?.trim(), path: process.env.PATH, isolated: process.cwd() !== process.env.FAKE_PROJECT });
console.log(JSON.stringify({ type: 'message_end', message: { role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text: JSON.stringify({ title: 'Search', answer, items: [] }) }] } }));
`);
  const s = await serve({ FLOORPLAN_ENGINE: 'pi', FLOORPLAN_PI: fake, PI_CODING_AGENT_DIR: profile,
    PATH: ['', '.', 'relative-tools', bin, ''].join(path.delimiter), FAKE_PROJECT: root });
  assert.deepEqual(JSON.parse(pick(await ask(s, 'Search'), 'answer')[0].answer), { search: 'trusted-ripgrep', path: bin, isolated: true });
});

// Windows: a newer npm install of Claude Code has the real program at <npm>/node_modules/@anthropic-ai/claude-code/bin/claude.exe, no cli.js, and only
// shell shims beside it (the extensionless "claude" that `where claude` lists first, and claude.cmd), which can't be spawned. The server must use the real program.
test('on Windows, a Claude Code npm install with only bin/claude.exe is found and run (not the shell shim)', { skip: process.platform !== 'win32' }, async () => {
  const npm = path.join(root, 'fake-npm');
  const pkg = path.join(npm, 'node_modules', '@anthropic-ai', 'claude-code', 'bin');
  fs.mkdirSync(pkg, { recursive: true });
  fs.writeFileSync(path.join(npm, 'claude'), '#!/bin/sh\n'); // the shim: a text file that can't be run
  const fakeExe = path.join(pkg, 'claude.exe');
  fs.copyFileSync(process.execPath, fakeExe); // a program that answers --version (a copy, not a link: a link can't be removed afterwards on some Windows runners)
  fs.chmodSync(fakeExe, 0o666); // the copy keeps Node's read-only flag, which stops the folder being cleaned up
  const s = await serve({ FLOORPLAN_CLAUDE: path.join(npm, 'claude'), FLOORPLAN_CODEX: path.join(root, 'no-such-cli') });
  assert.equal(s.page.engine, 'claude');
  assert.equal(s.page.version, process.version);
});

function linkNode(file) {
  if (process.platform === 'win32') {
    fs.copyFileSync(process.execPath, file);
    fs.chmodSync(file, 0o666);
  } else fs.symlinkSync(process.execPath, file);
}

function ompReply(file, answer, startup = '') {
  fs.writeFileSync(file, `${startup}
if (process.argv[2] === '--version') console.log('omp v1.2.3');
else {
  process.stdin.resume();
  process.stdin.on('end', () => console.log(JSON.stringify({ type: 'message_end', message: {
    role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text: JSON.stringify({ title: 'Answer', answer: ${JSON.stringify(answer)}, items: [] }) }],
  } })));
}
`);
}

test('omp discovery ignores the project directory and relative PATH entries', async () => {
  const bin = path.join(root, 'empty-path');
  fs.mkdirSync(bin);
  linkNode(path.join(root, process.platform === 'win32' ? 'omp.exe' : 'omp'));
  const s = await serve({
    PATH: [bin, '.', ''].join(path.delimiter), HOME: bin, LOCALAPPDATA: bin,
    FLOORPLAN_ENGINE: 'omp', FLOORPLAN_OMP: '',
  });
  const [failure] = pick(await ask(s, 'How does checkout work?'), 'failure');
  assert.equal(failure.code, 'cli_missing');
});

test('omp npm shims and explicit bundles both run with Bun, not Node or the shell', async () => {
  const bin = path.join(root, 'fake-omp-npm');
  const pkg = path.join(bin, 'node_modules', '@oh-my-pi', 'pi-coding-agent', 'dist');
  fs.mkdirSync(pkg, { recursive: true });
  const shim = path.join(bin, 'omp.cmd');
  fs.writeFileSync(shim, '@exit /b 1\r\n');
  const runtime = process.platform === 'win32' ? 'bun.exe' : 'bun';
  linkNode(path.join(bin, runtime));
  const entry = path.join(pkg, 'cli.js');
  ompReply(entry, 'From npm', '#!/usr/bin/env bun\nif (!/bun(?:\\.exe)?$/i.test(process.argv0)) process.exit(1);');
  if (process.platform !== 'win32') {
    fs.chmodSync(entry, 0o755);
    fs.symlinkSync(entry, path.join(bin, 'omp'));
  }
  for (const cli of [shim, entry, '']) {
    const s = await serve({ PATH: [bin, process.env.PATH].join(path.delimiter), FLOORPLAN_ENGINE: 'omp', FLOORPLAN_OMP: cli });
    assert.equal(s.page.version, 'omp v1.2.3');
    assert.equal(pick(await ask(s, 'What do you know?'), 'answer')[0].answer, 'From npm');
  }
});

async function watchReload(s) {
  const stream = await fetch(s.base + '/api/events?token=' + s.token, { signal: AbortSignal.timeout(8000) });
  assert.ok(stream.ok);
  const reader = stream.body.getReader();
  return async () => {
    try {
      let data = '';
      while (!data.includes('event: reload\n')) {
        const chunk = await reader.read();
        assert.ok(!chunk.done, 'reload event expected');
        data += Buffer.from(chunk.value).toString();
      }
    } finally { await reader.cancel(); }
  };
}

test('an open map follows its rebuilt agent, but an explicitly selected engine stays put', async () => {
  const project = shopApp();
  projects.push(project);
  run('scan.mjs', project);
  const build = (engine) => run('build.mjs', project, '--no-claude-md', '--agent', engine);
  build('codex');
  const omp = path.join(project, 'omp.mjs');
  ompReply(omp, 'Hello from omp');
  const env = { FLOORPLAN_OMP: omp, FLOORPLAN_CODEX: path.join(FAKE, 'fake-codex.mjs') };
  const automatic = await serve(env, project);
  const forced = await serve({ ...env, FLOORPLAN_ENGINE: 'codex' }, project);
  assert.equal(automatic.page.engine, 'codex');
  const [waitAutomatic, waitForced] = await Promise.all([watchReload(automatic), watchReload(forced)]);
  build('omp');
  await Promise.all([waitAutomatic(), waitForced()]);
  assert.equal((await automatic.readPage()).engine, 'omp');
  for (const mode of ['ask', 'flow', 'change']) {
    const stale = await ask(automatic, 'Do not send this', undefined, mode);
    assert.equal(pick(stale, 'failure')[0].code, 'engine_changed');
    assert.deepEqual(pick(stale, 'start'), []);
  }
  automatic.page = await automatic.readPage();
  assert.equal(pick(await ask(automatic, 'What changed?'), 'answer')[0].answer, 'Hello from omp');
  assert.equal((await forced.readPage()).engine, 'codex');
  assert.equal(pick(await ask(forced, 'What changed?'), 'answer')[0].title, 'Refunds');

  const waitCodex = await watchReload(automatic);
  build('codex');
  await waitCodex();
  automatic.page = await automatic.readPage();
  assert.equal((await automatic.readPage()).engine, 'codex');
  assert.equal(pick(await ask(automatic, 'What changed?'), 'answer')[0].title, 'Refunds');
});

test('a slow version check does not block the open map during an agent switch', async () => {
  const project = shopApp();
  projects.push(project);
  run('scan.mjs', project);
  const build = (name) => run('build.mjs', project, '--no-claude-md', '--agent', name);
  build('codex');
  const marker = path.join(project, 'version-started');
  const release = path.join(project, 'version-release');
  const omp = path.join(project, 'slow-omp.mjs');
  fs.writeFileSync(omp, `
import fs from 'node:fs';
if (process.argv[2] === '--version') {
  fs.writeFileSync(${JSON.stringify(marker)}, 'started');
  const timer = setInterval(() => {
    if (fs.existsSync(${JSON.stringify(release)})) { clearInterval(timer); console.log('omp v1'); }
  }, 20);
} else {
  process.stdin.resume();
  process.stdin.on('end', () => console.log(JSON.stringify({ type: 'message_end', message: {
    role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text: '{"title":"Answer","answer":"omp","items":[]}' }],
  } })));
}
`);
  const s = await serve({ FLOORPLAN_OMP: omp, FLOORPLAN_CODEX: path.join(FAKE, 'fake-codex.mjs') }, project);
  const waitReload = await watchReload(s);
  try {
    build('omp');
    const deadline = Date.now() + 6000;
    while (!fs.existsSync(marker) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 20));
    assert.ok(fs.existsSync(marker), 'version probe started');
    const response = await fetch(s.base + '/api/health', {
      headers: { 'x-floorplan-token': s.token }, signal: AbortSignal.timeout(1000),
    });
    assert.equal((await response.json()).engine, 'codex');
    const cancel = await fetch(s.base + '/api/cancel', {
      method: 'POST', headers: { 'x-floorplan-token': s.token }, signal: AbortSignal.timeout(1000),
    });
    assert.equal(cancel.status, 204);
    assert.equal(pick(await ask(s, 'Still available?'), 'answer')[0].title, 'Refunds');
  } finally {
    fs.writeFileSync(release, 'continue');
  }
  await waitReload();
  s.page = await s.readPage();
  assert.equal(s.page.engine, 'omp');
  assert.equal(pick(await ask(s, 'Now?'), 'answer')[0].answer, 'omp');
});

test('split UTF-8 in an omp response is preserved', async () => {
  const fake = path.join(root, 'split-utf8.mjs');
  fs.writeFileSync(fake, `
if (process.argv[2] === '--version') { console.log('omp v1'); process.exit(0); }
process.stdin.resume();
process.stdin.on('end', () => {
  const event = { type: 'message_end', message: { role: 'assistant', stopReason: 'stop',
    content: [{ type: 'text', text: JSON.stringify({ title: 'Crème', answer: 'Café ☕', items: [] }) }] } };
  const bytes = Buffer.from(JSON.stringify(event) + '\\n');
  const index = bytes.indexOf(Buffer.from('è')) + 1;
  process.stdout.write(bytes.subarray(0, index));
  setTimeout(() => process.stdout.end(bytes.subarray(index)), 30);
});
`);
  const s = await serve({ FLOORPLAN_ENGINE: 'omp', FLOORPLAN_OMP: fake });
  const [answer] = pick(await ask(s, 'What is this?'), 'answer');
  assert.equal(answer.title, 'Crème');
  assert.equal(answer.answer, 'Café ☕');
});
