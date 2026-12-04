// The skill notices which agent is running it, and the map remembers, so its
// Ask bar and "Fix with …" prompts name the right one. Only Claude Code gets the CLAUDE.local.md note.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { lib, shopApp, run, readGraph, readJson, cleanup } from './helpers.mjs';

const { detectAgent, cliLabel } = await lib('agent.mjs');

test('Codex is recognised by the variables it sets for every command', () => {
  assert.equal(detectAgent({}, { CODEX_THREAD_ID: 'abc' }), 'codex');
  assert.equal(detectAgent({}, { CODEX_SESSION_ID: 'abc' }), 'codex');
  assert.equal(detectAgent({}, {}), 'claude');
  assert.equal(detectAgent({}, { CLAUDECODE: '1' }), 'claude');
});

test('omp is recognised by its session marker, even inside another agent environment', () => {
  assert.equal(detectAgent({}, { OMPCODE: '1' }), 'omp');
  assert.equal(detectAgent({}, { OMPCODE: '1', CODEX_THREAD_ID: 'abc', CLAUDECODE: '1' }), 'omp');
  assert.equal(detectAgent({}, { OMPCODE: '' }), 'claude');
});

test('Pi is recognised by its session marker and can be selected explicitly', () => {
  assert.equal(detectAgent({}, { PI_CODING_AGENT: 'true' }), 'pi');
  const nested = { PI_CODING_AGENT: 'true', CODEX_THREAD_ID: 'abc' };
  assert.equal(detectAgent({}, nested), 'codex');
  assert.equal(detectAgent({ agent: 'pi' }, nested), 'pi');
  assert.equal(detectAgent({}, { PI_CODING_AGENT: 'false' }), 'claude');
  assert.equal(detectAgent({}, { PI_CODING_AGENT: 'true', FLOORPLAN_UNATTENDED: '1' }), 'none');
  assert.equal(detectAgent({ agent: 'PI' }, {}), 'pi');
  assert.equal(cliLabel('pi', '1.7.0'), 'Pi');
});

test('OpenCode is recognised by its session marker and can be selected explicitly', () => {
  assert.equal(detectAgent({}, { OPENCODE: '1' }), 'opencode');
  assert.equal(detectAgent({}, { OPENCODE: '1', CODEX_THREAD_ID: 'abc', CLAUDECODE: '1' }), 'opencode');
  assert.equal(detectAgent({}, { OPENCODE: '' }), 'claude');
  assert.equal(detectAgent({ agent: 'OPENCODE' }, {}), 'opencode');
  assert.equal(detectAgent({}, { OPENCODE: '1', FLOORPLAN_UNATTENDED: '1' }), 'none');
});

test('--agent and FLOORPLAN_AGENT override the guess, and nonsense is ignored', () => {
  assert.equal(detectAgent({ agent: 'codex' }, {}), 'codex');
  assert.equal(detectAgent({ agent: 'Claude' }, { CODEX_THREAD_ID: 'abc' }), 'claude');
  assert.equal(detectAgent({}, { FLOORPLAN_AGENT: 'codex' }), 'codex');
  assert.equal(detectAgent({ agent: 'OMP' }, { CODEX_THREAD_ID: 'abc' }), 'omp');
  assert.equal(detectAgent({}, { FLOORPLAN_AGENT: 'omp' }), 'omp');
  assert.equal(detectAgent({ agent: 'opencode' }, { CODEX_THREAD_ID: 'abc' }), 'opencode');
  assert.equal(detectAgent({}, { FLOORPLAN_AGENT: 'opencode' }), 'opencode');
  assert.equal(detectAgent({}, { OMPCODE: '1', FLOORPLAN_UNATTENDED: '1' }), 'none');
  assert.equal(detectAgent({ agent: 'omp' }, { FLOORPLAN_UNATTENDED: '1' }), 'omp');
  assert.equal(detectAgent({ agent: 'codex' }, { OMPCODE: '1' }), 'codex');
  assert.equal(detectAgent({ agent: 'gpt' }, { CODEX_THREAD_ID: 'abc' }), 'codex');
});

test('a map built under Codex records it, and leaves the project notes alone', () => {
  const root = shopApp();
  try {
    run('scan.mjs', root);
    const out = run('build.mjs', root, '--agent', 'codex');
    assert.equal(readGraph(root).meta.agent, 'codex');
    assert.match(out, /AGENT {2}Codex/);
    assert.ok(!fs.existsSync(path.join(root, 'CLAUDE.local.md')), 'no CLAUDE.local.md');
    assert.ok(!fs.existsSync(path.join(root, 'AGENTS.md')), 'no AGENTS.md');
  } finally { cleanup(root); }
});
for (const [id, name] of [['omp', 'omp'], ['pi', 'Pi'], ['opencode', 'OpenCode']]) test(`a map built under ${name} records it, and leaves the project notes alone`, () => {
  const root = shopApp();
  try {
    run('scan.mjs', root);
    const out = run('build.mjs', root, '--agent', id, '--claude-md');
    assert.equal(readGraph(root).meta.agent, id);
    assert.match(out, new RegExp(`AGENT {2}${name}`));
    const html = fs.readFileSync(path.join(root, 'floorplan', 'index.html'), 'utf8');
    const start = html.indexOf('const AGENT_ID =');
    const end = html.indexOf('const Cap =', start);
    assert.ok(start >= 0 && end > start);
    const label = (server) => vm.runInNewContext(html.slice(start, end) + '\nAGENT', {
      window: { FLOORPLAN_SERVER: server }, G: { meta: { agent: id } },
    });
    assert.equal(label(null).name, name);
    assert.equal(label({ engine: id }).cli, name);
    assert.equal(label({ want: id }).app, name);
    assert.equal(label({ engine: 'codex', want: id }).name, 'Codex');
    assert.ok(!fs.existsSync(path.join(root, 'CLAUDE.local.md')), 'no CLAUDE.local.md');
    assert.ok(!fs.existsSync(path.join(root, 'AGENTS.md')), 'no AGENTS.md');
  } finally { cleanup(root); }
});


test('a map built under Claude Code records it, and adds the CLAUDE.local.md note only when asked', () => {
  const root = shopApp();
  const notes = path.join(root, 'CLAUDE.local.md');
  try {
    run('scan.mjs', root);
    assert.match(run('build.mjs', root, '--agent', 'claude'), /CLAUDE\.LOCAL\.MD {2}not added/);
    assert.equal(readGraph(root).meta.agent, 'claude');
    assert.ok(!fs.existsSync(notes), 'no CLAUDE.local.md until the user says yes');
    run('build.mjs', root, '--agent', 'claude', '--claude-md');
    assert.match(fs.readFileSync(notes, 'utf8'), /floorplan\/query\.mjs/);
  } finally { cleanup(root); }
});

test('a CLAUDE.local.md note that already exists is kept current, and the opt-out marker still wins', () => {
  const root = shopApp();
  const notes = path.join(root, 'CLAUDE.local.md');
  try {
    run('scan.mjs', root);
    fs.writeFileSync(notes, 'my notes\n\n<!-- floorplan:start -->\nold\n<!-- floorplan:end -->\n');
    run('build.mjs', root, '--agent', 'claude');
    const text = fs.readFileSync(notes, 'utf8');
    assert.match(text, /^my notes/);
    assert.match(text, /floorplan\/query\.mjs/);
    assert.doesNotMatch(text, /\nold\n/);
    fs.writeFileSync(notes, 'my notes\n<!-- floorplan:off -->\n');
    assert.match(run('build.mjs', root, '--agent', 'claude', '--claude-md'), /CLAUDE\.LOCAL\.MD {2}skipped \(opted out\)/);
    assert.equal(fs.readFileSync(notes, 'utf8'), 'my notes\n<!-- floorplan:off -->\n');
  } finally { cleanup(root); }
});

test('the copy for the Claude app always says Claude, whoever built the map', () => {
  const root = shopApp();
  try {
    run('scan.mjs', root);
    run('build.mjs', root, '--agent', 'codex', '--artifact', '--no-claude-md');
    const html = fs.readFileSync(path.join(root, 'floorplan', 'artifact.html'), 'utf8');
    assert.match(html, /"agent":"claude"/);
    assert.equal(readJson(path.join(root, 'floorplan', 'graph.json')).meta.agent, 'codex');
  } finally { cleanup(root); }
});

test("open.mjs names the program that answers questions, even when another one answers to the claude command (#95)", () => {
  assert.equal(cliLabel('claude', '2.0.14 (Claude Code)'), 'the Claude Code CLI');
  assert.equal(cliLabel('claude', ''), 'the Claude Code CLI');
  assert.equal(cliLabel('codex', 'codex-cli 0.46.0'), 'Codex');
  assert.equal(cliLabel('omp', 'omp v19.4.1'), 'omp');
  // a wrapper installed as `claude` says what it is in its --version
  assert.equal(cliLabel('claude', 'devin 3000.11.238'), 'devin, found as the claude command');
  assert.equal(cliLabel('codex', 'othertool v1.2.0'), 'othertool, found as the codex command');
  assert.equal(cliLabel('omp', 'othertool v1.2.0'), 'othertool, found as the omp command');
  // text that isn't a program and its version leaves the usual name
  assert.equal(cliLabel('claude', 'unknown'), 'the Claude Code CLI');
  assert.equal(cliLabel('opencode', 'opencode v2.4.3'), 'OpenCode');
  assert.equal(cliLabel('opencode', 'othertool v1.2.0'), 'othertool, found as the opencode command');
});
