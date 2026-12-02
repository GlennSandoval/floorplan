// Asking questions on the map: serve.mjs runs the Claude Code CLI or Codex on the person's own sign-in,
// read-only, and turns their event stream into progress lines and an answer board. Stand-in CLIs
// (fixtures/fake-cli) record what they were given, so these run without either one installed.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { REPO, shopApp, run, cleanup } from './helpers.mjs';

const FAKE = path.join(REPO, 'tests', 'fixtures', 'fake-cli');
let root;
const servers = [];
const projects = [];

/** Starts the map's server with these environment overrides; returns { base, token, page, log }. */
async function serve(env, project = root) {
  const log = path.join(project, `fake-${servers.length}.log`);
  const port = 20000 + Math.floor(Math.random() * 20000);
  const server = spawn(process.execPath, [path.join(project, 'floorplan', 'serve.mjs'), '--port', String(port), '--no-open'], {
    cwd: project, env: { ...process.env, FLOORPLAN_NO_PROMPTS: '1', FLOORPLAN_ENGINE: '', FLOORPLAN_OMP: path.join(project, 'no-such-omp'), FAKE_LOG: log, ...env }, stdio: ['ignore', 'pipe', 'pipe'],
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
before(() => { root = shopApp(); run('scan.mjs', root); run('build.mjs', root, '--no-claude-md', '--agent', 'claude'); });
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
