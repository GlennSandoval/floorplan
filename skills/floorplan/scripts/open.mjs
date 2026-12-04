#!/usr/bin/env node
// Show the map to the user after a build or refresh. Reuses this map's server if it's running (open tabs
// have already reloaded themselves), restarts it if serve.mjs changed, otherwise starts it in the
// background and opens a browser tab. Prints the URL and how to stop it.
// usage: node open.mjs [root] [--no-open] [--port N] [--engine claude|codex|omp|pi|opencode] [--model M] [--claude PATH] [--codex PATH] [--omp PATH] [--pi PATH] [--opencode PATH]
//                      [--editor NAME|LINK]   (the editor "Open in editor" opens, e.g. cursor or "zed://file/{path}:{line}")
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import { parseArgs, mapDir, unattendedMode, readJsonFile } from './lib/common.mjs';
import { editorTemplate } from '../assets/page-safety.mjs';
import { cliLabel } from './lib/agent.mjs';

const args = parseArgs(process.argv.slice(2));
const root = path.resolve(args._[0] || '.');
// unattended: nobody is there to look, so start nothing and open nothing
if (unattendedMode(args)) {
  console.log('Unattended mode: not starting the map\'s server or opening a browser. The map is floorplan/index.html; to look around in it with Ask, run node floorplan/serve.mjs in the codebase.');
  process.exit(0);
}
const dir = mapDir(root);
const serveFile = path.join(dir, 'serve.mjs');
const stateFile = path.join(dir, '.cache', 'server.json');
const rel = path.relative(process.cwd(), dir).replace(/\\/g, '/') || '.';
const IDLE_MINUTES = 120;

if (!fs.existsSync(path.join(dir, 'index.html')) || !fs.existsSync(serveFile)) {
  console.error('✗ No built map here yet. Run build.mjs first.');
  process.exit(1);
}

// --editor: checked here too, so a mistake is named now rather than in the server's log
const editor = args.editor === undefined ? null : editorTemplate(args.editor === true ? '' : String(args.editor));
if (editor?.error) { console.error(`✗ --editor ${editor.error}`); process.exit(1); }

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const readState = () => { try { return readJsonFile(stateFile); } catch { return null; } };
const alive = (pid) => {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); } catch (e) { return e.code === 'EPERM'; }
  if (process.platform === 'linux') {
    try {
      const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
      if (stat.slice(stat.lastIndexOf(')') + 2, stat.lastIndexOf(')') + 3) === 'Z') return false;
    } catch {}
  }
  return true;
};
async function api(s, p) {
  try {
    const r = await fetch(s.url + p, { headers: { 'x-floorplan-token': s.token }, signal: AbortSignal.timeout(3000) });
    return r.ok ? await r.json() : null;
  } catch { return null; }
}
function openBrowser(u) {
  const [cmd, a] = process.platform === 'win32' ? ['cmd', ['/c', 'start', '', u]] : process.platform === 'darwin' ? ['open', [u]] : ['xdg-open', [u]];
  try { spawn(cmd, a, { stdio: 'ignore', detached: true, windowsHide: true }).unref(); return true; } catch { return false; }
}
const serverLibDir = path.join(dir, 'server-lib');
let hash;
if (fs.existsSync(serverLibDir)) {
  const runtimeFiles = ['serve.mjs', 'page-safety.mjs', ...fs.readdirSync(serverLibDir)
    .filter((name) => name.endsWith('.mjs')).map((name) => `server-lib/${name}`)].sort();
  const runtimeHash = crypto.createHash('sha1');
  for (const name of runtimeFiles) runtimeHash.update(name).update('\0').update(fs.readFileSync(path.join(dir, name))).update('\0');
  hash = runtimeHash.digest('hex').slice(0, 12);
} else {
  hash = crypto.createHash('sha1').update(fs.readFileSync(serveFile)).digest('hex').slice(0, 12);
}
let piProfile = process.env.PI_CODING_AGENT_DIR || '';
if (piProfile) {
  if (process.platform === 'win32' && !piProfile.includes('\\')) {
    piProfile = piProfile.replace(/^\/(?:mnt\/|cygdrive\/)?([a-z])(?:\/(.*))?$/i,
      (_, drive, suffix = '') => `${drive.toUpperCase()}:\\${suffix.replaceAll('/', '\\')}`);
  }
  if (piProfile === '~' || piProfile.startsWith('~/') || (process.platform === 'win32' && piProfile.startsWith('~\\'))) {
    piProfile = path.join(os.homedir(), piProfile.slice(2));
  }
  if (/^file:\/\//.test(piProfile)) {
    try { piProfile = fileURLToPath(piProfile); } catch { piProfile = null; }
  }
  if (piProfile !== null) {
    piProfile = path.resolve(piProfile);
    // Resolve existing ancestors so symlinked working directories compare consistently,
    // including profiles that have not been created yet.
    let ancestor = piProfile;
    while (!fs.existsSync(ancestor) && path.dirname(ancestor) !== ancestor) ancestor = path.dirname(ancestor);
    piProfile = path.join(fs.realpathSync(ancestor), path.relative(ancestor, piProfile));
  } else {
    // Keep invalid Pi configuration intact; another engine can still use the map.
    piProfile = process.env.PI_CODING_AGENT_DIR;
  }
}

let s = readState();
let status = s?.pid && alive(s.pid) ? await api(s, '/api/status') : null;
let restarted = false;
const hadTabs = status?.tabs > 0;

const agentOptions = ['engine', 'model', 'claude', 'codex', 'omp', 'pi', 'opencode'].map((k) => {
  let value = args[k] ? String(args[k]) : process.env['FLOORPLAN_' + k.toUpperCase()] ?? status?.agentOptions?.[k] ?? '';
  if (k === 'opencode' && value) {
    const absolute = path.resolve(value);
    try { value = path.join(fs.realpathSync(path.dirname(absolute)), path.basename(absolute)); }
    catch { value = absolute; }
  }
  return [k, value];
});
// Older generated servers silently ignore an unknown engine and can fall back to another provider.
const requestedEngine = agentOptions.find(([k]) => k === 'engine')[1];
const requiredServerCode = { pi: ['piProfileEnv', 'Pi'], opencode: ['function opencodeRun(', 'OpenCode'] };
const required = Object.hasOwn(requiredServerCode, requestedEngine) && requiredServerCode[requestedEngine];
if (required && !fs.readFileSync(serveFile, 'utf8').includes(required[0])) {
  console.error(`✗ This map was built with a server that does not support ${required[1]}. Rebuild the map with the current build.mjs, then open it again.`);
  process.exit(1);
}
const changedAgent = status && (agentOptions.some(([k, v]) => v !== (status.agentOptions?.[k] ?? ''))
  || piProfile !== (status.piProfileEnv || ''));
const chosenEditor = editor?.template || status?.editor;
// New server code or explicit settings require a restart; open tabs reconnect on the same address.
if (status && (status.hash !== hash || changedAgent || chosenEditor !== status.editor)) {
  let shutdown;
  try {
    shutdown = await fetch(s.url + '/api/shutdown', {
      method: 'POST', headers: { 'x-floorplan-token': s.token }, signal: AbortSignal.timeout(3000),
    });
  } catch {}
  if (shutdown?.status === 404 && alive(s.pid)) {
    // Legacy servers have no shutdown endpoint. Recheck their authenticated identity
    // and the state file immediately before signalling the recorded process.
    const identity = await api(s, '/api/status');
    const current = readState();
    let sameRoot = false;
    try { sameRoot = fs.realpathSync(identity.root) === fs.realpathSync(root); } catch {}
    if (Number.isInteger(s.pid) && s.pid > 0 && identity?.pid === s.pid && sameRoot
      && identity.hash === s.hash && current?.pid === s.pid && current?.url === s.url
      && current?.token === s.token && current?.hash === s.hash) {
      try { process.kill(s.pid, 'SIGTERM'); } catch {}
    } else {
      console.error(`✗ The running map server's identity could not be verified. Stop the server at ${s.url} (PID ${s.pid}) manually, then open the map again.`);
      process.exit(1);
    }
  } else if (shutdown?.status !== 204 && alive(s.pid)) {
    console.error(`✗ The running map server could not be shut down safely. Stop the server at ${s.url} (PID ${s.pid}) manually, then open the map again.`);
    process.exit(1);
  }
  for (let i = 0; i < 200 && alive(s.pid); i++) await sleep(150);
  if (alive(s.pid)) {
    console.error(`✗ The map server at ${s.url} (PID ${s.pid}) did not exit after shutdown. Wait for it to stop, then open the map again.`);
    process.exit(1);
  }
  status = null;
  restarted = true;
}

if (!status) {
  const pass = [...agentOptions, ['port', args.port || s?.port], ['editor', chosenEditor]]
    .flatMap(([k, v]) => v ? ['--' + k, String(v)] : []);
  fs.mkdirSync(path.dirname(stateFile), { recursive: true });
  const log = fs.openSync(path.join(dir, '.cache', 'server.log'), 'w');
  const prev = s?.pid;
  spawn(process.execPath, [serveFile, '--no-open', '--idle-exit', String(IDLE_MINUTES), ...pass], {
    cwd: root, detached: true, stdio: ['ignore', log, log], windowsHide: true,
    env: { ...process.env, ...(piProfile ? { PI_CODING_AGENT_DIR: piProfile } : {}) },
  }).unref();
  // finding the agent CLI takes a few seconds before the server listens
  for (let i = 0; i < 100; i++) {
    await sleep(200);
    const n = readState();
    if (n?.pid && n.pid !== prev && alive(n.pid)) { s = n; status = await api(s, '/api/status'); if (status) break; }
  }
  if (!status) {
    console.error(`✗ The map server didn't start. Its log is in ${rel}/.cache/server.log. The map still opens as a file: ${rel}/index.html`);
    process.exit(1);
  }
  // tabs from before a restart come back on their own within a few seconds
  if (restarted && hadTabs) for (let i = 0; i < 50 && !(status?.tabs > 0); i++) { await sleep(200); status = await api(s, '/api/status'); }
}

const health = await api(s, '/api/health');
let shown;
if (status.tabs > 0) shown = `already open in ${status.tabs === 1 ? 'a browser tab' : status.tabs + ' browser tabs'}, which reloaded with the latest map`;
else if (args['no-open']) shown = 'not opened in a browser (--no-open): open the URL yourself';
else shown = openBrowser(s.url) ? 'opened in the browser' : 'could not open a browser: open the URL yourself';

console.log(`FLOORPLAN  ${s.url}  (${shown})`);
const CLI = {
  opencode: { name: 'OpenCode', docs: 'https://opencode.ai' },
  claude: { name: 'the Claude Code CLI', docs: 'https://docs.claude.com/en/docs/claude-code' },
  codex: { name: 'Codex', docs: 'https://developers.openai.com/codex' },
  pi: { name: 'Pi', docs: 'https://pi.dev' },
  omp: { name: 'omp', docs: 'https://github.com/can1357/oh-my-pi' },
};
console.log(health?.cli
  ? `ASK  works: questions run through ${cliLabel(health.engine, health.version)}${health.version ? ' (' + health.version + ')' : ''}`
  : health?.error ? `ASK  ${health.error}` : `ASK  needs ${(CLI[health?.want] || CLI.claude).name}, which was not found; the map itself works (${(CLI[health?.want] || CLI.claude).docs})`);
console.log(`SERVER  runs in the background, updates open tabs when the map is rebuilt, and stops ${IDLE_MINUTES / 60} hours after the last tab closes. Stop it now: node ${rel}/serve.mjs --stop`);
