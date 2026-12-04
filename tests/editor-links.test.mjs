// "Open in editor" opens the editor people use: VS Code by default, or one set by name or as a link template in
// architecture.json ("editor") or on the map's server (--editor, FLOORPLAN_EDITOR). The setting is text Floorplan
// didn't write, so only editors' own link schemes are taken, never a script, data, web or file: link, and the page
// checks it again before building a link. The page's own code is run here (not a real browser).
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import vm from 'node:vm';
import { pathToFileURL } from 'node:url';
import { spawn, execFileSync } from 'node:child_process';
import { SKILL, shopApp, run, readGraph, readJson, writeJson, cleanup } from './helpers.mjs';

const { editorTemplate, EDITOR_PRESETS, EDITOR_SCHEMES } = await import(new URL('../skills/floorplan/assets/page-safety.mjs', import.meta.url));

const roots = [];
const servers = [];
after(async () => {
  await Promise.all(servers.filter((s) => s.exitCode === null).map((s) => new Promise((resolve) => { s.once('exit', resolve); s.kill(); })));
  roots.forEach(cleanup);
});
const fails = (fn) => { try { fn(); } catch (e) { return String(e.stdout || '') + String(e.stderr || ''); } assert.fail('expected the script to fail'); };

/** A shop map built with this architecture.json "editor" (left out when undefined). */
function built(editor) {
  const root = shopApp();
  roots.push(root);
  const file = path.join(root, 'floorplan', 'architecture.json');
  if (editor !== undefined) writeJson(file, { ...readJson(file), editor });
  run('scan.mjs', root);
  run('build.mjs', root, '--no-claude-md', '--agent', 'claude');
  return root;
}

// Discovery only checks for an executable; these tests never invoke SQLite.
function sqlitePath(root) {
  const bin = path.join(root, 'fixture-bin');
  fs.mkdirSync(bin, { recursive: true });
  const sqlite = path.join(bin, process.platform === 'win32' ? 'sqlite3.exe' : 'sqlite3');
  if (process.platform === 'win32') fs.copyFileSync(process.execPath, sqlite);
  else fs.writeFileSync(sqlite, '#!/bin/sh\nexit 1\n', { mode: 0o755 });
  return `${bin}${path.delimiter}${process.env.PATH || ''}`;
}

const START = '// ---------- editor links ----------';
const END = '// ---------- end: editor links ----------';
/** The page's editor-link code, from the built map, run with this graph and (optionally) what the server injected. */
function pageLinks(html, G, server) {
  const a = html.indexOf(START), b = html.indexOf(END);
  assert.ok(a > 0 && b > a, 'the built page has its editor-link code between the expected markers');
  const ctx = { window: server ? { FLOORPLAN_SERVER: server } : {}, G, PLAN: !!G.meta.blueprint };
  return vm.runInNewContext(html.slice(a, b) + '\n;({ editorUrl, EDITOR, EDITOR_SCHEMES })', ctx);
}
const page = (root) => fs.readFileSync(path.join(root, 'floorplan', 'index.html'), 'utf8');
const rootPath = (root) => encodeURI(readGraph(root).meta.root.replace(/\\/g, '/'));

test('editor settings: named editors and link templates in an editor\'s scheme are taken, anything else is named', () => {
  assert.deepEqual(editorTemplate(undefined), { template: null });
  assert.deepEqual(editorTemplate(''), { template: null });
  assert.equal(editorTemplate('cursor').template, 'cursor://file/{path}:{line}');
  assert.equal(editorTemplate(' Zed ').template, EDITOR_PRESETS.zed);
  assert.equal(editorTemplate('idea').template, 'idea://open?file={path}&line={line}');
  for (const name of ['vscode', 'vscode-insiders', 'vscodium', 'windsurf', 'phpstorm']) assert.ok(editorTemplate(name).template, name);
  assert.equal(editorTemplate('zed://file/{path}:{line}:{column}').template, 'zed://file/{path}:{line}:{column}');
  assert.equal(editorTemplate('CURSOR://file/{path}').template, 'CURSOR://file/{path}');
  // near miss: "file://" inside an editor's own link is fine, it's the editor that reads it
  assert.equal(editorTemplate('subl://open?url=file://{path}&line={line}').template, 'subl://open?url=file://{path}&line={line}');

  const refused = {
    'javascript:alert(1)//{path}': /starts with "javascript:", which isn't an editor's link/,
    'JavaScript:alert(1)//{path}': /starts with "javascript:"/,
    'data:text/html,{path}': /"data:"/,
    'http://example.com/{path}': /"http:"/,
    'https://example.com/open?f={path}': /"https:"/,
    'file:///{path}': /"file:"/,
    'vbscript:{path}': /"vbscript:"/,
    'ms-msdt:/id {path}': /"ms-msdt:"/,
    'notepad': /isn't an editor's name/,
    '//{path}': /isn't an editor's name/,
    'vscode://file/a.js': /needs \{path\}/,
    'vscode://file/{path}:{lines}': /has \{lines\}/,
    'vscode://file/{path}" onclick="x': /space, quote/,
    'vscode://file/{path}<b>': /space, quote/,
    'vscode://file/{path}\tx': /control character/,
    [`vscode://file/${'a'.repeat(300)}{path}`]: /longer than 300/,
  };
  for (const [value, why] of Object.entries(refused)) assert.match(editorTemplate(value).error || '', why, value);
  assert.match(editorTemplate(42).error, /must be an editor's name/);
});

test('by default the links open VS Code, exactly as before', () => {
  const root = built(undefined);
  const g = readGraph(root);
  assert.equal(g.meta.editor, undefined);
  const { editorUrl, EDITOR } = pageLinks(page(root), g);
  assert.equal(EDITOR, 'vscode://file/{path}:{line}');
  assert.equal(editorUrl('shop-api/server.js'), `vscode://file/${rootPath(root)}/shop-api/server.js:1`);
  assert.equal(editorUrl('shop-api/routes/orders.js', 7), `vscode://file/${rootPath(root)}/shop-api/routes/orders.js:7`);
});

test('architecture.json "editor" picks the editor by name or by link, for the buttons and the right-click menu', () => {
  const root = built('cursor');
  const g = readGraph(root);
  assert.equal(g.meta.editor, 'cursor://file/{path}:{line}');
  assert.equal(pageLinks(page(root), g).editorUrl('shop-api/server.js', 3), `cursor://file/${rootPath(root)}/shop-api/server.js:3`);
  // the page builds every editor link through editorUrl, and escapes it in the button's href
  assert.doesNotMatch(page(root), /vscode:\/\/file\/\$\{/);
  assert.equal((page(root).match(/href="\$\{hk\(url\)\}"/g) || []).length, 3);

  const jb = built('idea://open?file={path}&line={line}');
  const links = pageLinks(page(jb), readGraph(jb));
  assert.equal(links.editorUrl('shop-web/src/App.jsx', 2), `idea://open?file=${rootPath(jb)}/shop-web/src/App.jsx&line=2`);
});

test('a path that would break the link is encoded: query and fragment characters, quotes, spaces', () => {
  const root = built('idea');
  const g = readGraph(root);
  const { editorUrl } = pageLinks(page(root), g);
  const url = editorUrl('notes/a b#1&x=y+"z".js', 4);
  assert.equal(url, `idea://open?file=${rootPath(root)}/notes/a%20b%231%26x%3Dy%2B%22z%22.js&line=4`);
  assert.doesNotMatch(url.slice(url.indexOf('?file=') + 6, url.indexOf('&line=')), /[#&?="<> ]/);
  // a path encodeURI can't take gets no link rather than an error
  assert.equal(editorUrl('bad' + String.fromCharCode(0xd800) + '.js'), null);
});

test('a hostile "editor" is a build error, and one put in the page some other way is never used', () => {
  const root = shopApp();
  roots.push(root);
  const file = path.join(root, 'floorplan', 'architecture.json');
  run('scan.mjs', root);
  for (const bad of ['javascript:alert(document.domain)//{path}', 'https://example.com/?f={path}', 'data:text/html;base64,PHNjcmlwdD4={path}', 'vscode://file/{path}"><img src=x onerror=alert(1)>']) {
    writeJson(file, { ...readJson(file), editor: bad });
    assert.match(fails(() => run('build.mjs', root, '--no-claude-md')), /editor "/);
  }
  // the page checks again: a graph or server setting that skipped the checks falls back to VS Code
  writeJson(file, { ...readJson(file), editor: undefined });
  run('build.mjs', root, '--no-claude-md');
  const html = page(root), g = readGraph(root);
  for (const bad of ['javascript:alert(1)//{path}', 'http://example.com/{path}', 'vscode://file/{path}"x', 'data:,{path}', 'ms-msdt:{path}', 'zed://file/', 42]) {
    assert.equal(pageLinks(html, { ...g, meta: { ...g.meta, editor: bad } }).EDITOR, 'vscode://file/{path}:{line}', String(bad));
    assert.equal(pageLinks(html, g, { editor: bad }).EDITOR, 'vscode://file/{path}:{line}', String(bad));
  }
  // near miss: a good setting in either place is used
  assert.equal(pageLinks(html, { ...g, meta: { ...g.meta, editor: 'zed://file/{path}:{line}' } }).EDITOR, 'zed://file/{path}:{line}');
});

test('an exported copy and a blueprint have no editor links, whatever the setting', () => {
  const root = built('cursor');
  const g = readGraph(root);
  assert.equal(pageLinks(page(root), { ...g, meta: { ...g.meta, root: null } }).editorUrl('shop-api/server.js'), null);
  assert.equal(pageLinks(page(root), { ...g, meta: { ...g.meta, blueprint: {} } }).editorUrl('shop-api/server.js'), null);
});

test('the page and page-safety.mjs allow the same editor schemes', () => {
  const root = built(undefined);
  assert.deepEqual([...pageLinks(page(root), readGraph(root)).EDITOR_SCHEMES], EDITOR_SCHEMES);
  for (const t of Object.values(EDITOR_PRESETS)) assert.equal(editorTemplate(t).template, t, `${t} passes its own check`);
});

/** Starts the map's server with these arguments and environment; resolves { page } or { exit, out }. */
function serve(root, args = [], env = {}) {
  const port = 20000 + Math.floor(Math.random() * 20000);
  const s = spawn(process.execPath, [path.join(root, 'floorplan', 'serve.mjs'), '--port', String(port), '--no-open', ...args], {
    cwd: root, env: { ...process.env, FLOORPLAN_CLAUDE: path.join(root, 'no-such-cli'), FLOORPLAN_CODEX: path.join(root, 'no-such-cli'), FLOORPLAN_NO_PROMPTS: '1', FLOORPLAN_EDITOR: '', ...env }, stdio: ['ignore', 'pipe', 'pipe'],
  });
  servers.push(s);
  return new Promise((resolve, reject) => {
    let out = '';
    const timer = setTimeout(() => reject(new Error(`server didn't start: ${out}`)), 20000);
    s.stdout.on('data', async (d) => {
      out += d;
      const m = /Floorplan: (http:\/\/\S+)/.exec(out);
      if (!m) return;
      clearTimeout(timer);
      const html = await (await fetch(m[1] + '/')).text();
      const server = JSON.parse(/window\.FLOORPLAN_SERVER=(\{.*?\});/.exec(html)[1]);
      const token = server.token;
      const status = await (await fetch(m[1] + '/api/status', { headers: { 'x-floorplan-token': token } })).json();
      resolve({ html, server, status });
    });
    s.stderr.on('data', (d) => { out += d; });
    s.on('exit', (code) => { clearTimeout(timer); resolve({ exit: code, out }); });
  });
}

test('the map\'s server can set the editor for every map it shows, over architecture.json, and refuses a bad one', async () => {
  const root = built('cursor');
  const g = readGraph(root);
  const flag = await serve(root, ['--editor', 'zed']);
  assert.equal(flag.server.editor, 'zed://file/{path}:{line}');
  assert.equal(flag.status.editor, 'zed://file/{path}:{line}', 'open.mjs can tell which editor a running server uses');
  assert.equal(pageLinks(flag.html, g, flag.server).editorUrl('shop-api/server.js'), `zed://file/${rootPath(root)}/shop-api/server.js:1`);

  const fromEnv = await serve(root, [], { FLOORPLAN_EDITOR: 'windsurf' });
  assert.equal(fromEnv.server.editor, 'windsurf://file/{path}:{line}');
  // without either, the page uses architecture.json's
  const none = await serve(root);
  assert.equal(none.server.editor, null);
  assert.equal(pageLinks(none.html, g, none.server).EDITOR, 'cursor://file/{path}:{line}');

  const bad = await serve(root, ['--editor', 'javascript:alert(1)//{path}']);
  assert.equal(bad.exit, 1);
  assert.match(bad.out, /--editor "javascript:alert\(1\)\/\/\{path\}" starts with "javascript:"/);
  const badEnv = await serve(root, [], { FLOORPLAN_EDITOR: 'https://example.com/{path}' });
  assert.equal(badEnv.exit, 1);
  assert.match(badEnv.out, /FLOORPLAN_EDITOR "https:/);
});

test('open.mjs names a bad --editor before starting anything', () => {
  const root = built(undefined);
  const out = fails(() => execFileSync(process.execPath, [path.join(SKILL, 'scripts', 'open.mjs'), root, '--no-open', '--editor=file:///{path}'], { encoding: 'utf8', stdio: 'pipe' }));
  assert.match(out, /--editor "file:\/\/\/\{path\}" starts with "file:"/);
  assert.ok(!fs.existsSync(path.join(root, 'floorplan', '.cache', 'server.json')), 'no server was started');
});

test('open.mjs can recover a running map server with a missing omp CLI', () => {
  const root = built(undefined);
  const missing = path.join(root, 'no-such-omp');
  const cli = path.join(root, 'omp.mjs');
  fs.writeFileSync(cli, 'console.log("omp v1.2.3");\n');
  const state = path.join(root, 'floorplan', '.cache', 'server.json');
  const open = (...args) => execFileSync(process.execPath, [
    path.join(SKILL, 'scripts', 'open.mjs'), root, '--no-open', ...args,
  ], {
    encoding: 'utf8', stdio: 'pipe',
    env: { ...process.env, FLOORPLAN_ENGINE: undefined, FLOORPLAN_OMP: undefined, FLOORPLAN_UNATTENDED: '' },
  });
  try {
    assert.match(open('--engine', 'omp', '--omp', missing), /ASK  needs omp, which was not found;/);
    const before = readJson(state);
    assert.match(open('--omp', cli), /ASK  works: questions run through omp \(omp v1\.2\.3\)/);
    const after = readJson(state);
    assert.notEqual(after.pid, before.pid);
    assert.equal(after.url, before.url);
    assert.match(open('--omp', cli), /ASK  works: questions run through omp/);
    assert.equal(readJson(state).pid, after.pid, 'unchanged options reuse the server');
  } finally {
    if (fs.existsSync(state)) process.kill(readJson(state).pid);
  }
});

test('open.mjs can recover a running map server with a missing opencode CLI', () => {
  const root = built(undefined);
  const missing = path.join(root, 'no-such-opencode');
  const cli = path.join(root, 'opencode.mjs');
  fs.writeFileSync(cli, 'console.log("opencode v2.4.4");\n');
  const state = path.join(root, 'floorplan', '.cache', 'server.json');
  const open = (...args) => execFileSync(process.execPath, [
    path.join(SKILL, 'scripts', 'open.mjs'), root, '--no-open', ...args,
  ], {
    encoding: 'utf8', stdio: 'pipe',
    env: { ...process.env, PATH: sqlitePath(root), FLOORPLAN_ENGINE: undefined, FLOORPLAN_OPENCODE: undefined, FLOORPLAN_UNATTENDED: '' },
  });
  try {
    assert.match(open('--engine', 'opencode', '--opencode', missing), /ASK  needs OpenCode, which was not found;/);
    const before = readJson(state);
    assert.match(open('--engine', 'opencode', '--opencode', cli), /ASK  works: questions run through OpenCode \(opencode v2\.4\.4\)/);
    const after = readJson(state);
    assert.notEqual(after.pid, before.pid);
    assert.equal(after.url, before.url);
    assert.match(open('--engine', 'opencode', '--opencode', cli), /ASK  works: questions run through OpenCode/);
    assert.equal(readJson(state).pid, after.pid, 'unchanged options reuse the server');
  } finally {
    if (fs.existsSync(state)) process.kill(readJson(state).pid);
  }
});

test('open.mjs resolves relative OpenCode overrides against the invoking directory', () => {
  const root = built(undefined);
  const state = path.join(root, 'floorplan', '.cache', 'server.json');
  const firstDir = path.join(root, 'shop-api'), secondDir = path.join(root, 'shop-web');
  for (const dir of [firstDir, secondDir]) fs.writeFileSync(path.join(dir, 'opencode.mjs'), 'console.log("opencode v2.4.4");\n');
  const env = { ...process.env, PATH: sqlitePath(root), FLOORPLAN_UNATTENDED: '', FLOORPLAN_ENGINE: '', FLOORPLAN_OPENCODE: '' };
  const open = (cwd, cli) => execFileSync(process.execPath, [
    path.join(SKILL, 'scripts', 'open.mjs'), root, '--no-open', '--engine', 'opencode', '--opencode', cli,
  ], { cwd, encoding: 'utf8', stdio: 'pipe', env });
  try {
    assert.match(open(firstDir, './opencode.mjs'), /ASK  works: questions run through OpenCode/);
    const first = readJson(state);
    assert.match(open(secondDir, './opencode.mjs'), /ASK  works: questions run through OpenCode/);
    const second = readJson(state);
    assert.notEqual(second.pid, first.pid, 'the same relative path names a different executable');
    open(firstDir, path.join(secondDir, 'opencode.mjs'));
    assert.equal(readJson(state).pid, second.pid, 'the equivalent absolute override reuses the server');
  } finally {
    if (fs.existsSync(state)) process.kill(readJson(state).pid);
  }
});

test('open.mjs preserves a retargeted OpenCode override symlink across restarts', { skip: process.platform === 'win32' }, () => {
  const root = built(undefined);
  const state = path.join(root, 'floorplan', '.cache', 'server.json');
  const oldCli = path.join(root, 'old-opencode.mjs');
  const newCli = path.join(root, 'new-opencode.mjs');
  const link = path.join(root, 'opencode-current.mjs');
  fs.writeFileSync(oldCli, 'console.log("opencode v2.4.4");\n');
  fs.writeFileSync(newCli, 'console.log("opencode v2.4.5");\n');
  fs.symlinkSync(path.basename(oldCli), link);
  const env = { ...process.env, PATH: sqlitePath(root), FLOORPLAN_ENGINE: undefined, FLOORPLAN_OPENCODE: undefined, FLOORPLAN_UNATTENDED: '' };
  const open = (...args) => execFileSync(process.execPath, [
    path.join(SKILL, 'scripts', 'open.mjs'), root, '--no-open', '--engine', 'opencode', '--opencode', link, ...args,
  ], { encoding: 'utf8', stdio: 'pipe', env });
  const reopen = (...args) => execFileSync(process.execPath, [
    path.join(SKILL, 'scripts', 'open.mjs'), root, '--no-open', ...args,
  ], { encoding: 'utf8', stdio: 'pipe', env });
  try {
    assert.match(open(), /OpenCode \(opencode v2\.4\.4\)/);
    const first = readJson(state);
    fs.unlinkSync(link);
    fs.symlinkSync(path.basename(newCli), link);
    fs.unlinkSync(oldCli);
    assert.match(reopen('--model', 'example/model'), /OpenCode \(opencode v2\.4\.5\)/);
    assert.notEqual(readJson(state).pid, first.pid);
  } finally {
    if (fs.existsSync(state)) { try { process.kill(readJson(state).pid); } catch {} }
  }
});

test('open.mjs resolves a direct server relative OpenCode override from its launch directory', { skip: process.platform === 'win32' }, async () => {
  const root = built(undefined);
  const launchDir = path.join(root, 'shop-api');
  const otherDir = path.join(root, 'shop-web');
  const cli = path.join(launchDir, 'opencode.mjs');
  fs.writeFileSync(cli, 'console.log("opencode v2.4.6");\n');
  fs.writeFileSync(path.join(otherDir, 'opencode.mjs'), 'console.log("opencode v2.4.7");\n');
  const state = path.join(root, 'floorplan', '.cache', 'server.json');
  const env = { ...process.env, PATH: sqlitePath(root), FLOORPLAN_ENGINE: undefined, FLOORPLAN_OPENCODE: undefined, FLOORPLAN_NO_PROMPTS: '1', FLOORPLAN_UNATTENDED: '' };
  const server = spawn(process.execPath, [path.join(root, 'floorplan', 'serve.mjs'), '--no-open', '--port', String(20000 + Math.floor(Math.random() * 20000)), '--engine', 'opencode', '--opencode', './opencode.mjs'], {
    cwd: launchDir, env, stdio: ['ignore', 'pipe', 'pipe'],
  });
  servers.push(server);
  let output = '';
  try {
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`direct server did not start: ${output}`)), 15000);
      server.stdout.on('data', (chunk) => {
        output += chunk;
        if (output.includes('Floorplan: ')) { clearTimeout(timer); resolve(); }
      });
      server.stderr.on('data', (chunk) => { output += chunk; });
      server.once('error', reject);
      server.once('exit', (code) => reject(new Error(`direct server exited (${code}): ${output}`)));
    });
    const recorded = readJson(state);
    const status = await (await fetch(recorded.url + '/api/status', { headers: { 'x-floorplan-token': recorded.token } })).json();
    assert.equal(status.agentOptions.opencode, path.join(fs.realpathSync(launchDir), 'opencode.mjs'));
    const result = await command([
      path.join(SKILL, 'scripts', 'open.mjs'), root, '--no-open', '--model', 'example/model',
    ], { cwd: otherDir, env });
    assert.equal(result.code, 0, result.out);
    assert.match(result.out, /OpenCode \(opencode v2\.4\.6\)/);
    assert.notEqual(readJson(state).pid, recorded.pid);
  } finally {
    if (fs.existsSync(state)) { try { process.kill(readJson(state).pid); } catch {} }
    if (server.exitCode === null) server.kill();
  }
});

test('open.mjs restarts the server when the Pi profile changes', () => {
  const root = built(undefined);
  const state = path.join(root, 'floorplan', '.cache', 'server.json');
  const open = (profile) => execFileSync(process.execPath, [
    path.join(SKILL, 'scripts', 'open.mjs'), root, '--no-open', '--engine', 'pi', '--pi', path.join(root, 'missing-pi'),
  ], {
    encoding: 'utf8', stdio: 'pipe',
    env: { ...process.env, FLOORPLAN_UNATTENDED: '', PI_CODING_AGENT_DIR: profile },
  });
  try {
    open(path.join(root, 'profile-one'));
    const first = readJson(state);
    open(path.join(root, 'profile-two'));
    const second = readJson(state);
    assert.notEqual(second.pid, first.pid);
    open(path.join(root, 'profile-two'));
    assert.equal(readJson(state).pid, second.pid);
  } finally {
    if (fs.existsSync(state)) process.kill(readJson(state).pid);
  }
});

test('open.mjs resolves relative Pi profiles from the invoking directory and reuses equivalent paths', () => {
  const root = built(undefined);
  const state = path.join(root, 'floorplan', '.cache', 'server.json');
  const open = (cwd, profile) => execFileSync(process.execPath, [
    path.join(SKILL, 'scripts', 'open.mjs'), root, '--no-open', '--engine', 'pi', '--pi', path.join(root, 'missing-pi'),
  ], { cwd, encoding: 'utf8', stdio: 'pipe', env: { ...process.env, FLOORPLAN_UNATTENDED: '', PI_CODING_AGENT_DIR: profile } });
  const firstDir = path.join(root, 'shop-api'), secondDir = path.join(root, 'shop-web');
  try {
    open(firstDir, 'profile');
    const first = readJson(state);
    open(secondDir, 'profile');
    const second = readJson(state);
    assert.notEqual(second.pid, first.pid, 'the same relative path names different profiles');
    open(firstDir, path.join(secondDir, 'profile'));
    assert.equal(readJson(state).pid, second.pid, 'an equivalent absolute profile reuses the server');
    open(firstDir, pathToFileURL(path.join(secondDir, 'profile')).href);
    assert.equal(readJson(state).pid, second.pid, 'a file URL for the same profile reuses the server');
  } finally {
    if (fs.existsSync(state)) process.kill(readJson(state).pid);
  }
});

test('open.mjs treats file: relative Pi profiles as literal paths', { skip: process.platform === 'win32' }, () => {
  const root = built(undefined);
  const state = path.join(root, 'floorplan', '.cache', 'server.json');
  const cwd = path.join(root, 'shop-api');
  const open = (profile) => execFileSync(process.execPath, [
    path.join(SKILL, 'scripts', 'open.mjs'), root, '--no-open', '--engine', 'pi', '--pi', path.join(root, 'missing-pi'),
  ], { cwd, encoding: 'utf8', stdio: 'pipe', env: { ...process.env, FLOORPLAN_UNATTENDED: '', PI_CODING_AGENT_DIR: profile } });
  try {
    open('file:%');
    const first = readJson(state);
    open(path.join(cwd, 'file:%'));
    assert.equal(readJson(state).pid, first.pid, 'literal path and its absolute equivalent reuse the server');
    open('file:relative');
    assert.notEqual(readJson(state).pid, first.pid, 'a different literal profile restarts the server');
  } finally {
    if (fs.existsSync(state)) process.kill(readJson(state).pid);
  }
});

test('open.mjs opens and reuses a non-Pi server with malformed Pi profile configuration', () => {
  const root = built(undefined);
  const state = path.join(root, 'floorplan', '.cache', 'server.json');
  const open = (profile) => execFileSync(process.execPath, [
    path.join(SKILL, 'scripts', 'open.mjs'), root, '--no-open', '--engine', 'claude', '--claude', path.join(root, 'missing-claude'),
  ], { encoding: 'utf8', stdio: 'pipe', env: { ...process.env, FLOORPLAN_UNATTENDED: '', PI_CODING_AGENT_DIR: profile } });
  try {
    assert.match(open('file:///%'), /FLOORPLAN/);
    const first = readJson(state);
    open('file:///%');
    assert.equal(readJson(state).pid, first.pid, 'unchanged malformed configuration reuses the server');
    open('file:///%zz');
    assert.notEqual(readJson(state).pid, first.pid, 'changed malformed configuration restarts the server');
  } finally {
    if (fs.existsSync(state)) process.kill(readJson(state).pid);
  }
});

test('open.mjs restarts when a server runtime helper changes', () => {
  const root = built(undefined);
  const state = path.join(root, 'floorplan', '.cache', 'server.json');
  const open = () => execFileSync(process.execPath, [
    path.join(SKILL, 'scripts', 'open.mjs'), root, '--no-open', '--engine', 'pi', '--pi', path.join(root, 'missing-pi'),
  ], { encoding: 'utf8', stdio: 'pipe', env: { ...process.env, FLOORPLAN_UNATTENDED: '', PI_CODING_AGENT_DIR: '' } });
  try {
    open();
    let previous = readJson(state);
    for (const helper of ['page-safety.mjs', 'server-lib/health.mjs']) {
      fs.appendFileSync(path.join(root, 'floorplan', helper), '\n// changed runtime helper\n');
      open();
      const next = readJson(state);
      assert.notEqual(next.pid, previous.pid, helper);
      open();
      assert.equal(readJson(state).pid, next.pid, 'unchanged runtime is reused');
      previous = next;
    }
  } finally {
    if (fs.existsSync(state)) process.kill(readJson(state).pid);
  }
});

test('open.mjs still opens a legacy map built before server-lib existed', () => {
  const root = built(undefined);
  const dir = path.join(root, 'floorplan');
  fs.rmSync(path.join(dir, 'server-lib'), { recursive: true, force: true });
  fs.writeFileSync(path.join(dir, 'serve.mjs'), `import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
const here = path.dirname(fileURLToPath(import.meta.url));
const hash = crypto.createHash('sha1').update(fs.readFileSync(fileURLToPath(import.meta.url))).digest('hex').slice(0, 12);
const token = 'legacy';
const stateFile = path.join(here, '.cache', 'server.json');
const server = http.createServer((req, res) => {
  res.writeHead(200, { 'Content-Type': 'application/json' });
  if (req.url === '/api/status') return res.end(JSON.stringify({ tabs: 0, pid: process.pid, hash, root: path.resolve(here, '..'), editor: null, agentOptions: {} }));
  res.end(JSON.stringify({ cli: false, engine: null, want: 'claude', version: null }));
});
server.listen(0, '127.0.0.1', () => {
  const { port } = server.address();
  fs.mkdirSync(path.dirname(stateFile), { recursive: true });
  fs.writeFileSync(stateFile, JSON.stringify({ pid: process.pid, port, url: 'http://127.0.0.1:' + port, token, hash }));
});
`);
  const state = path.join(dir, '.cache', 'server.json');
  const open = (args = [], env = {}) => execFileSync(process.execPath, [
    path.join(SKILL, 'scripts', 'open.mjs'), root, '--no-open', ...args,
  ], { encoding: 'utf8', stdio: 'pipe', env: {
    ...process.env, FLOORPLAN_UNATTENDED: '', PI_CODING_AGENT_DIR: '', FLOORPLAN_ENGINE: '', ...env,
  } });
  for (const [args, env] of [[['--engine', 'pi'], {}], [[], { FLOORPLAN_ENGINE: 'pi' }]]) {
    assert.match(fails(() => open(args, env)), /does not support Pi.*Rebuild.*build\.mjs/);
    assert.ok(!fs.existsSync(state), 'an incompatible server is not started');
  }
  try {
    assert.match(open(), /^FLOORPLAN  http:\/\/127\.0\.0\.1:/m);
    const first = readJson(state);
    assert.match(fails(() => open(['--engine', 'pi'])), /does not support Pi.*Rebuild.*build\.mjs/);
    assert.equal(readJson(state).pid, first.pid, 'a refused Pi selection leaves the existing server running');
    open();
    assert.equal(readJson(state).pid, first.pid, 'legacy map server is reused when serve.mjs is unchanged');
  } finally {
    if (fs.existsSync(state)) process.kill(readJson(state).pid);
  }
});

test('open.mjs upgrades an authenticated legacy server but refuses a mismatched identity', () => {
  const root = built(undefined);
  const dir = path.join(root, 'floorplan');
  const serveFile = path.join(dir, 'serve.mjs');
  const original = fs.readFileSync(serveFile, 'utf8');
  const state = path.join(dir, '.cache', 'server.json');
  const mismatch = path.join(dir, '.cache', 'mismatch');
  fs.writeFileSync(serveFile, `import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
const here = path.dirname(fileURLToPath(import.meta.url));
const state = path.join(here, '.cache', 'server.json');
const token = 'legacy-secret';
const server = http.createServer((req, res) => {
  if (req.headers['x-floorplan-token'] !== token) { res.writeHead(403); return res.end(); }
  if (req.method === 'GET' && req.url === '/api/status') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ pid: fs.existsSync(path.join(here, '.cache', 'mismatch')) ? process.pid + 1 : process.pid, root: path.resolve(here, '..'), hash: 'legacy-hash', tabs: 0, editor: null, agentOptions: {} }));
  }
  if (req.method === 'GET' && req.url === '/api/health') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ cli: false, want: 'claude' }));
  }
  res.writeHead(404); res.end();
});
server.listen(0, '127.0.0.1', () => {
  const port = server.address().port;
  fs.mkdirSync(path.dirname(state), { recursive: true });
  fs.writeFileSync(state, JSON.stringify({ pid: process.pid, port, url: 'http://127.0.0.1:' + port, token, hash: 'legacy-hash' }));
});
`);
  const legacySource = fs.readFileSync(serveFile, 'utf8');
  const stop = () => execFileSync(process.execPath, [serveFile, '--stop'], { encoding: 'utf8', stdio: 'pipe' });
  const open = () => execFileSync(process.execPath, [
    path.join(SKILL, 'scripts', 'open.mjs'), root, '--no-open',
  ], { encoding: 'utf8', stdio: 'pipe', env: { ...process.env, FLOORPLAN_UNATTENDED: '', FLOORPLAN_ENGINE: '', PI_CODING_AGENT_DIR: '' } });
  try {
    open();
    const legacy = readJson(state);
    fs.writeFileSync(serveFile, original);
    fs.writeFileSync(mismatch, '');
    assert.match(fails(open), /identity could not be verified/);
    assert.equal(readJson(state).pid, legacy.pid);
    assert.doesNotThrow(() => process.kill(legacy.pid, 0), 'unverified process remains alive');
    fs.unlinkSync(mismatch);
    assert.match(open(), /^FLOORPLAN  http:\/\/127\.0\.0\.1:/m);
    const upgraded = readJson(state);
    assert.notEqual(upgraded.pid, legacy.pid);
    assert.equal(upgraded.url, legacy.url, 'the upgraded server reuses the old address');
    stop();
    fs.writeFileSync(serveFile, legacySource);
    open();
    const nextLegacy = readJson(state);
    fs.writeFileSync(serveFile, original);
    fs.writeFileSync(mismatch, '');
    assert.match(fails(stop), /could not be stopped/);
    assert.doesNotThrow(() => process.kill(nextLegacy.pid, 0), 'unverified legacy server stays alive');
    fs.unlinkSync(mismatch);
    assert.match(stop(), /Stopped the map server/);
    assert.throws(() => process.kill(nextLegacy.pid, 0), { code: 'ESRCH' });
  } finally {
    if (fs.existsSync(state)) {
      try { process.kill(readJson(state).pid); } catch {}
    }
  }
});

function command(args, options = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, args, { ...options, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    child.stdout.on('data', (data) => { out += data; });
    child.stderr.on('data', (data) => { out += data; });
    child.on('error', reject);
    child.on('exit', (code) => resolve({ code, out }));
  });
}

test('a direct server preserves an OpenCode symlink across reuse and restart', { skip: process.platform === 'win32' }, async () => {
  const root = built(undefined);
  const cli = path.join(root, 'opencode.mjs');
  const link = path.join(root, 'opencode-link');
  fs.writeFileSync(cli, 'console.log("opencode v2.4.4");\n');
  fs.symlinkSync(cli, link);
  const env = { ...process.env, PATH: sqlitePath(root), FLOORPLAN_ENGINE: undefined, FLOORPLAN_OPENCODE: undefined, FLOORPLAN_UNATTENDED: '', PI_CODING_AGENT_DIR: '' };
  const started = await serve(root, ['--engine', 'opencode', '--opencode', './opencode-link'], env);
  assert.equal(started.status.agentOptions.opencode, path.join(fs.realpathSync(root), 'opencode-link'));
  const state = path.join(root, 'floorplan', '.cache', 'server.json');
  const open = (...args) => command([path.join(SKILL, 'scripts', 'open.mjs'), root, '--no-open', ...args], { cwd: root, env });
  try {
    const first = readJson(state);
    const reused = await open();
    assert.equal(reused.code, 0, reused.out);
    assert.equal(readJson(state).pid, first.pid);
    const restarted = await open('--editor', 'zed');
    assert.equal(restarted.code, 0, restarted.out);
    const next = readJson(state);
    assert.notEqual(next.pid, first.pid);
    const status = await (await fetch(next.url + '/api/status', { headers: { 'x-floorplan-token': next.token } })).json();
    assert.equal(status.agentOptions.opencode, path.join(fs.realpathSync(root), 'opencode-link'));
    const again = await open('--opencode', link);
    assert.equal(again.code, 0, again.out);
    assert.equal(readJson(state).pid, next.pid);
  } finally {
    if (fs.existsSync(state)) { try { process.kill(readJson(state).pid); } catch {} }
  }
});

test('stop treats dead state as already stopped without removing replacement state or signalling a live PID', async () => {
  const root = built(undefined);
  const state = path.join(root, 'floorplan', '.cache', 'server.json');
  fs.mkdirSync(path.dirname(state), { recursive: true });
  const exited = spawn(process.execPath, ['-e', '']);
  await new Promise((resolve) => exited.on('exit', resolve));
  const replacement = { pid: process.pid, port: 1234, url: 'http://127.0.0.1:1234', token: 'replacement', hash: 'new' };
  const server = http.createServer((req, res) => {
    writeJson(state, replacement);
    res.writeHead(503);
    res.end();
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const stop = () => command([path.join(root, 'floorplan', 'serve.mjs'), '--stop']);
  try {
    writeJson(state, { pid: exited.pid, port: server.address().port, token: 'old', url: 'http://127.0.0.1:' + server.address().port });
    const dead = await stop();
    assert.equal(dead.code, 0, dead.out);
    assert.match(dead.out, /already stopped/);
    assert.deepEqual(readJson(state), replacement);
    writeJson(state, { ...replacement, port: 0 });
    const live = await stop();
    assert.equal(live.code, 1, live.out);
    assert.match(live.out, /could not be stopped/);
    assert.deepEqual(readJson(state), { ...replacement, port: 0 });
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('an exiting server does not remove a replacement state with the same PID', async () => {
  const root = built(undefined);
  const started = await serve(root);
  const state = path.join(root, 'floorplan', '.cache', 'server.json');
  const original = readJson(state);
  const replacement = { ...original, token: 'replacement-token' };
  writeJson(state, replacement);
  const response = await fetch(original.url + '/api/shutdown', { method: 'POST', headers: { 'x-floorplan-token': original.token } });
  assert.equal(response.status, 204);
  const child = servers.find((server) => server.pid === original.pid);
  if (child.exitCode === null) await new Promise((resolve) => child.once('exit', resolve));
  assert.deepEqual(readJson(state), replacement);
});

test('open restarts a Linux server whose exited process has not been reaped', { skip: process.platform !== 'linux' }, async () => {
  const root = built(undefined);
  const state = path.join(root, 'floorplan', '.cache', 'server.json');
  const wrapper = spawn(process.execPath, ['-e', `
    const { spawn } = require('node:child_process');
    spawn(process.execPath, [process.argv[1], '--no-open'], { cwd: process.argv[2], stdio: 'ignore' });
    process.kill(process.pid, 'SIGSTOP');
  `, path.join(root, 'floorplan', 'serve.mjs'), root], { stdio: 'ignore' });
  const env = { ...process.env, FLOORPLAN_UNATTENDED: '', FLOORPLAN_ENGINE: '', PI_CODING_AGENT_DIR: '' };
  try {
    let first;
    for (let i = 0; i < 100; i++) {
      if (fs.existsSync(state)) { first = readJson(state); break; }
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    assert.ok(first, 'server started');
    const opened = await command([path.join(SKILL, 'scripts', 'open.mjs'), root, '--no-open', '--editor', 'zed'], { env });
    assert.equal(opened.code, 0, opened.out);
    assert.notEqual(readJson(state).pid, first.pid);
    assert.equal(fs.readFileSync(`/proc/${first.pid}/stat`, 'utf8').split(') ')[1][0], 'Z');
  } finally {
    if (fs.existsSync(state)) { try { process.kill(readJson(state).pid); } catch {} }
    wrapper.kill('SIGCONT');
    wrapper.kill();
  }
});
