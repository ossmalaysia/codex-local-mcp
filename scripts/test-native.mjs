// Exercise the actual Rust executable with the TypeScript MCP client and Chromium.
// Only the separate native fixture executes. No AI model or live account is used.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { statSync } from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createServer } from 'node:http';
import { createHash, randomBytes } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { chromium } from 'playwright';

const exe = process.platform === 'win32' ? '.exe' : '';
const binIndex = process.argv.indexOf('--service');
const bin = path.resolve(binIndex >= 0 ? process.argv[binIndex + 1] : `target/debug/codex-mcp-service${exe}`);
const fake = path.resolve(`target/debug/examples/fake_codex${exe}`);
const root = await fs.mkdtemp(path.join(os.tmpdir(), 'codex-native-test-'));
const password = 'native-browser-test-password-only-€中';
const env = { ...process.env, CODEX_BIN: fake, CODEX_MCP_ROOT: root, CODEX_SANDBOX_MODE: 'workspace-write', CODEX_MCP_TRANSPORT: 'stdio', CODEX_MCP_ACTIVITY: '1', CODEX_MCP_PASSWORD: password, CODEX_MCP_TUNNEL_TOKEN: 'must-not-reach-child', CODEX_WAIT_SEC: '1', CODEX_MAX_RUNNING_JOBS: '2' };
const contract = JSON.parse(await fs.readFile(new URL('../native/service/contract.json', import.meta.url)));
// rmcp 3 removed the legacy execution.taskSupport hint. Names, schemas, and descriptions must match.
const nativeTools = contract.tools.map(({ execution, ...tool }) => tool);
const makeClient = () => new Client({ name: 'native-regression', version: '1' });
let server, browser;
const clients = [];
const callback = createServer();
const listen = server => new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const close = server => new Promise(resolve => { server.closeAllConnections(); server.close(resolve); });
const tokens = [];
try {
  // stdio transport must remain free of logs and private telemetry.
  const stdio = new StdioClientTransport({ command: bin, env, stderr: 'pipe' });
  let activity = ''; stdio.stderr?.on('data', b => { activity += b.toString(); });
  const local = makeClient(); clients.push(local); await local.connect(stdio);
  assert.deepEqual((await local.listTools()).tools, nativeTools);
  assert.deepEqual((await local.listResourceTemplates()).resourceTemplates, contract.resourceTemplates);
  const result = await local.callTool({ name: 'codex_run', arguments: { prompt: 'FAKE_DELAY private-prompt-sentinel', workspace: 'job-one', wait_sec: 0 } });
  assert.match(result.content[0].text, /status: running/);
  const id = /job_id: ([\w-]+)/.exec(result.content[0].text)[1];
  const done = await local.callTool({ name: 'codex_job_result', arguments: { job_id: id, wait_sec: 5 } });
  assert.equal(done.isError, false); assert.match(done.content[0].text, /result.txt/);
  const read = await local.callTool({ name: 'codex_read_artifact', arguments: { path: 'job-one/result.txt' } });
  assert.equal(read.content[1].text, 'native fixture output');
  const resource = await local.readResource({ uri: pathToFileURL(path.join(root, 'job-one/result.txt')).href });
  assert.equal(resource.contents[0].text, 'native fixture output');
  for (const workspace of ['../escape', 'C:\\escape', '//server/share', 'x:stream']) {
    const denied = await local.callTool({ name: 'codex_run', arguments: { prompt: 'test', workspace } }); assert.equal(denied.isError, true);
  }
  const denied = await local.callTool({ name: 'codex_read_artifact', arguments: { path: '../outside.txt' } }); assert.equal(denied.isError, true);
  for (const args of [{ prompt: 3 }, { prompt: '' }, { prompt: 'test', workspace: 4 }, { prompt: 'test', count: -1 }, { prompt: 'test', count: 1.5 }, { prompt: 'test', open: 'false' }]) {
    const bad = await local.callTool({ name: 'codex_generate_image', arguments: args }); assert.equal(bad.isError, true);
  }
  for (const args of [{reasoning_effort:"low -c approval=always"},{output_compression:101},{background:"transparent",output_format:"jpeg"},{target_file_kb:1},{model:"invalid name"}]) {
    const bad = await local.callTool({name:"codex_generate_image",arguments:{prompt:"fixture",...args}}); assert.equal(bad.isError,true);
  }
  const timed = await local.callTool({ name: 'codex_run', arguments: { prompt: 'FAKE_TIMEOUT', timeout_sec: 1, wait_sec: 5 } });
  assert.equal(timed.isError, true); assert.match(timed.content[0].text, /TIMED OUT/);
  const failed = await local.callTool({ name: 'codex_run', arguments: { prompt: 'FAKE_FAILURE', wait_sec: 5 } }); assert.equal(failed.isError, true);
  // Cancelling stops the process tree; files written before the cancel are still reported.
  const sleeping = await local.callTool({ name: 'codex_run', arguments: { prompt: 'FAKE_SLEEP private-prompt-sentinel', workspace: 'cancel-me', wait_sec: 0 } });
  const sleepId = /job_id: ([\w-]+)/.exec(sleeping.content[0].text)[1];
  for (let i = 0; i < 100 && !(await fs.readFile(path.join(root, 'cancel-me', 'pids.txt'), 'utf8').catch(() => '')).includes(' '); i++) await new Promise(r => setTimeout(r, 100));
  const runningList = await local.callTool({ name: 'codex_jobs_list', arguments: { status: 'running' } });
  assert.match(runningList.content[0].text, new RegExp(`job_id: ${sleepId} \\| tool: codex_run \\| status: running`)); assert.ok(!runningList.content[0].text.includes('private-prompt-sentinel'));
  const cancel = await local.callTool({ name: 'codex_job_cancel', arguments: { job_id: sleepId } });
  assert.notEqual(cancel.isError, true); assert.match(cancel.content[0].text, /status: cancelled/);
  const cancelled = await local.callTool({ name: 'codex_job_result', arguments: { job_id: sleepId, wait_sec: 0 } });
  assert.equal(cancelled.isError, true); assert.match(cancelled.content[0].text, /CANCELLED - process killed/); assert.match(cancelled.content[0].text, /partial\.txt/);
  assert.match((await local.callTool({ name: 'codex_jobs_list', arguments: {} })).content[0].text, new RegExp(`job_id: ${sleepId} \\| tool: codex_run \\| status: cancelled`));
  assert.equal((await local.callTool({ name: 'codex_job_cancel', arguments: { job_id: 'no-such-job' } })).isError, true);
  assert.match((await local.callTool({ name: 'codex_job_cancel', arguments: { job_id: id } })).content[0].text, /already finished/);
  const image = await local.callTool({ name: 'codex_generate_image', arguments: { prompt: 'fixture image', open: false, wait_sec: 5 } });
  assert.equal(image.isError, false); assert.ok(image.content.some(c => c.type === 'image')); assert.ok(image.content.some(c => c.type === 'resource_link'));
  // input_images: copied into inputs/ before the run, attached with --image, named in the prompt, never reported.
  const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
  const edit = await local.callTool({ name: 'codex_generate_image', arguments: { prompt: 'make it purple', input_images: [`data:image/png;base64,${png}`], open: false, workspace: 'edit-image', wait_sec: 5 } });
  assert.equal(edit.isError, false, edit.content[0].text);
  const attached = await fs.readFile(path.join(root, 'edit-image', 'images.txt'), 'utf8');
  assert.match(attached, /inputs[\\/][0-9a-f]{8}-1\.png/); assert.match(attached, /Edit the attached input image \(saved as \.\/inputs\/[0-9a-f]{8}-1\.png/);
  assert.ok(!edit.content.some(c => /^inputs[\\/]/.test(c.name ?? '') || /(^|\s)inputs[\\/][0-9a-f]{8}-1\.png \(/m.test(c.text ?? '')), 'Inputs must not be reported as artifacts');
  const refused = await local.callTool({ name: 'codex_generate_image', arguments: { prompt: 'x', input_images: ['\\\\attacker\\share\\x.png'], open: false } });
  assert.equal(refused.isError, true); assert.match(refused.content[0].text, /network and device paths are refused/);
  // Three images run as separate Codex sessions, at most CODEX_MAX_RUNNING_JOBS (2) at once.
  const parallel = await local.callTool({ name: 'codex_generate_image', arguments: { prompt: 'FAKE_PARALLEL fixture', count: 3, open: false, workspace: 'parallel-images', wait_sec: 20 } });
  assert.equal(parallel.isError, false, parallel.content[0].text);
  assert.equal(parallel.content.filter(c => c.type === 'image').length, 3, 'Each parallel run should return one image');
  const records = await fs.readdir(path.join(root, 'parallel-images', 'runs'));
  const spans = await Promise.all(records.map(async f => (await fs.readFile(path.join(root, 'parallel-images', 'runs', f), 'utf8')).split(' ').map(Number)));
  assert.equal(spans.length, 3);
  const overlap = Math.max(...spans.map(([start]) => spans.filter(([s, e]) => s <= start && start < e).length));
  assert.equal(overlap, 2, `Expected two runs at once, saw ${overlap}`);
  assert.match(activity, /"parallel":2/); assert.match(activity, /"input_tokens":300/);
  assert.match(activity, /running_command/); assert.match(activity, /writing_files/); assert.ok(!activity.includes('private-prompt-sentinel')); assert.ok(!activity.includes(password)); assert.ok(!activity.includes('private-command-sentinel')); assert.match(activity, /"steps":3/); assert.match(activity, /"input_tokens":100/);
  const models = await local.callTool({ name: 'codex_models', arguments: {} });
  assert.equal(models.content[0].text, 'allowed_models: any (no allowlist set)\ndefault_model: Codex CLI default\nreasoning_efforts: default, none, minimal, low, medium, high, xhigh\ndefault_reasoning_effort: default\n\nPass model and reasoning_effort on codex_run, codex_generate_image or codex_task to choose them per task.');
  await local.close();
  // The model allowlist: listed, enforced before a job starts, and passed to Codex when allowed.
  const allowEnv = { ...env, CODEX_ALLOWED_MODELS: ' gpt-5-codex , gpt-5 ', CODEX_MODEL: 'gpt-5' };
  const limited = makeClient(); clients.push(limited);
  await limited.connect(new StdioClientTransport({ command: bin, env: allowEnv, stderr: 'pipe' }));
  const listed = (await limited.callTool({ name: 'codex_models', arguments: {} })).content[0].text;
  assert.match(listed, /^allowed_models: gpt-5-codex, gpt-5\ndefault_model: gpt-5\n/);
  for (const name of ['codex_run', 'codex_generate_image']) {
    const refused = await limited.callTool({ name, arguments: { prompt: 'FAKE_ARGV refused', workspace: `refused-${name}`, model: 'gpt-4o', open: false } });
    assert.equal(refused.isError, true); assert.match(refused.content[0].text, /Model "gpt-4o" is not allowed\. Allowed models: gpt-5-codex, gpt-5/);
    await assert.rejects(fs.stat(path.join(root, `refused-${name}`)));
  }
  const allowed = await limited.callTool({ name: 'codex_run', arguments: { prompt: 'FAKE_ARGV allowed', workspace: 'allowed-model', model: 'gpt-5-codex', reasoning_effort: 'high', wait_sec: 5 } });
  assert.equal(allowed.isError, false, allowed.content[0].text);
  const argv = JSON.parse(await fs.readFile(path.join(root, 'allowed-model', 'argv.json'), 'utf8'));
  assert.equal(argv[argv.indexOf('--model') + 1], 'gpt-5-codex'); assert.ok(argv.includes('model_reasoning_effort=high'));
  await limited.close();
  // A default model outside the allowlist stops the service at startup.
  const refusedStart = spawn(bin, [], { env: { ...allowEnv, CODEX_MODEL: 'o3' }, stdio: ['ignore', 'ignore', 'pipe'] });
  let startError = ''; refusedStart.stderr.on('data', b => { startError += b; });
  assert.notEqual(await new Promise(resolve => refusedStart.on('close', resolve)), 0);
  assert.match(startError, /CODEX_MODEL "o3" is not in CODEX_ALLOWED_MODELS/);
  console.log('Native stdio passed: contract, detached jobs, polling, cancel, list, artifacts, images, parallel images, path denial, timeout, failure, child secrets, private activity, and the model allowlist.');

  // codex_task, hermetically: a local bare repository stands in for GitHub and a
  // clone of it for the user's checkout. Mirrors test/coding-task.test.ts.
  {
    const scratch = await fs.mkdtemp(path.join(os.tmpdir(), 'codex-native-git-'));
    // Resolved to an absolute path from absolute PATH entries, like the services do.
    const gitName = process.platform === 'win32' ? 'git.exe' : 'git';
    const gitBin = (process.env.PATH ?? '').split(path.delimiter).filter(d => path.isAbsolute(d)).map(d => path.join(d, gitName)).find(f => { try { return statSync(f).isFile(); } catch { return false; } });
    assert.ok(gitBin, 'git is required for the codex_task tests');
    const git = (cwd, ...args) => execFileSync(gitBin, ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', '-c', 'init.defaultBranch=main', '-c', 'core.autocrlf=false', ...args], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
    const origin = path.join(scratch, 'origin.git'), seed = path.join(scratch, 'seed'), clone = path.join(scratch, 'clone');
    const marker = path.join(scratch, 'hook-ran');
    git(scratch, 'init', '-q', '--bare', origin); git(scratch, 'init', '-q', seed);
    await fs.writeFile(path.join(seed, 'README.md'), '# Demo\n');
    // Tracked hooks that the clone points core.hooksPath at, as husky does.
    await fs.mkdir(path.join(seed, '.hooks'));
    for (const hook of ['post-checkout', 'reference-transaction']) await fs.writeFile(path.join(seed, '.hooks', hook), `#!/bin/sh\necho "$0" >> "${marker.replace(/\\/g, '/')}"\n`, { mode: 0o755 });
    git(seed, 'add', '-A'); git(seed, 'update-index', '--chmod=+x', '.hooks/post-checkout', '.hooks/reference-transaction');
    git(seed, 'commit', '-q', '-m', 'initial'); git(seed, 'push', '-q', origin, 'HEAD:refs/heads/main');
    const base = git(seed, 'rev-parse', 'HEAD').trim();
    git(scratch, 'clone', '-q', origin, clone); git(clone, 'config', 'core.hooksPath', '.hooks');
    const applyClean = async (patch) => {
      const dir = await fs.mkdtemp(path.join(scratch, 'apply-'));
      git(scratch, 'clone', '-q', origin, dir);
      const file = `${dir}.patch`; await fs.writeFile(file, patch);
      git(dir, 'apply', '--binary', file);
      return dir;
    };
    const taskEnv = { ...env, CODEX_WAIT_SEC: '20', CODEX_MAX_PATCH_CHARS: '20000', CODEX_ALLOWED_MODELS: 'gpt-5-codex,gpt-5', CODEX_PROJECTS: JSON.stringify({ demo: { path: clone, setup: 'npm ci', checks: { test: 'npm test', lint: 'npm run lint' } } }) };
    const tasks = makeClient(); clients.push(tasks);
    await tasks.connect(new StdioClientTransport({ command: bin, env: taskEnv, stderr: 'pipe' }));
    const text = r => r.content.map(c => c.text ?? '').join('\n');
    const field = (r, key) => new RegExp(`^${key}: (.*)$`, 'm').exec(text(r))?.[1];
    const section = (r, name) => { const t = r.content[0].text; const body = t.slice(t.indexOf(`--- ${name} ---\n`) + name.length + 9); const next = body.search(/\n\n--- [a-z]+ ---\n/); return next < 0 ? body : body.slice(0, next); };

    const listed = text(await tasks.callTool({ name: 'codex_projects', arguments: {} }));
    assert.match(listed, /project: demo\nchecks: lint, test\nsetup: defined/); assert.ok(!listed.includes(clone));

    const edit = await tasks.callTool({ name: 'codex_task', arguments: { project: 'demo', ref: 'main', task: 'EDIT_REPO please', acceptance: 'tests pass', checks: ['test'] } });
    assert.equal(edit.isError, false, text(edit));
    assert.equal(field(edit, 'status'), 'completed'); assert.equal(field(edit, 'base'), base); assert.equal(field(edit, 'ref'), 'main'); assert.equal(field(edit, 'exit code'), '0');
    assert.match(section(edit, 'summary'), /sandbox: workspace-write\nnpm cache: .*\.cache.demo.npm\nwritable roots: .*\.cache.demo/);
    assert.match(section(edit, 'checks'), /- test: npm test\nResults are reported by Codex in the summary \(not independently verified\)\./);
    const applied = await applyClean(section(edit, 'patch'));
    assert.equal(await fs.readFile(path.join(applied, 'README.md'), 'utf8'), '# Demo\nEdited by fake codex.\n');
    assert.equal(await fs.readFile(path.join(applied, 'src', 'added.txt'), 'utf8'), 'a new untracked file\n');
    assert.equal(await fs.readFile(path.join(applied, 'notes.txt'), 'utf8'), 'prompt: EDIT_REPO please\n\nDone when:\ntests pass\n\nFirst run: npm ci\n\nBefore finishing, run these checks and report pass/fail:\n- test: npm test\n');
    const id = field(edit, 'job_id');
    await assert.rejects(fs.stat(path.join(root, 'tasks', 'demo', id)));
    await fs.stat(path.join(root, 'tasks', 'demo', `${id}.patch`)); await fs.stat(path.join(root, 'tasks', 'demo', `${id}.last.md`));
    assert.ok(!git(clone, 'worktree', 'list', '--porcelain').includes(id));
    await assert.rejects(fs.stat(marker), 'A repository hook ran outside the sandbox');

    const big = await tasks.callTool({ name: 'codex_task', arguments: { project: 'demo', ref: 'main', task: 'BIGPATCH:40000' } });
    assert.equal(big.isError, false, text(big));
    assert.match(section(big, 'patch'), /^Saved to .*\.patch \(\d+ bytes\), not inlined: .*CODEX_MAX_PATCH_CHARS/);
    const link = big.content.find(c => c.type === 'resource_link');
    const linked = (await tasks.readResource({ uri: link.uri })).contents[0].text;
    assert.ok((await fs.stat(path.join(await applyClean(linked), 'big.txt'))).size >= 40000);

    const review = await tasks.callTool({ name: 'codex_task', arguments: { project: 'demo', ref: 'main', task: 'EDIT_REPO review', mode: 'review' } });
    assert.equal(review.isError, false, text(review));
    assert.match(section(review, 'summary'), /sandbox: read-only\n.*\nwritable roots: none/);
    assert.equal(section(review, 'patch'), '(review mode: no patch)'); assert.ok(!review.content.some(c => c.type === 'resource_link'));

    const missing = await tasks.callTool({ name: 'codex_task', arguments: { project: 'demo', ref: 'no-such-branch', task: 'EDIT_REPO' } });
    assert.equal(missing.isError, true); assert.match(text(missing), /Could not fetch "no-such-branch" from origin/);
    for (const [args, message] of [[{ ref: '-uupload-pack=evil' }, /Invalid ref/], [{ ref: 'main..x' }, /Invalid ref/], [{ project: 'nope' }, /Unknown project "nope"\. Configured projects: demo/], [{ checks: ['deploy'] }, /Unknown check "deploy".*Configured checks: lint, test/], [{ model: 'o3' }, /Model "o3" is not allowed\. Allowed models: gpt-5-codex, gpt-5\. Call codex_models/], [{ mode: 'write' }, /mode/], [{ checks: 'test' }, /checks/]]) {
      const bad = await tasks.callTool({ name: 'codex_task', arguments: { project: 'demo', ref: 'main', task: 'EDIT_REPO', ...args } });
      assert.equal(bad.isError, true); assert.match(text(bad), message); assert.ok(!text(bad).includes('job_id'));
    }
    assert.equal(git(clone, 'worktree', 'list', '--porcelain').match(/^worktree /gm).length, 1);
    await tasks.close();

    // A broken CODEX_PROJECTS is reported by the tools, not fatal to the service.
    const broken = makeClient(); clients.push(broken);
    await broken.connect(new StdioClientTransport({ command: bin, env: { ...env, CODEX_PROJECTS: '{not json' }, stderr: 'pipe' }));
    const brokenList = await broken.callTool({ name: 'codex_projects', arguments: {} });
    assert.equal(brokenList.isError, true); assert.match(text(brokenList), /CODEX_PROJECTS is not valid JSON/);
    const brokenTask = await broken.callTool({ name: 'codex_task', arguments: { project: 'demo', ref: 'main', task: 'x' } });
    assert.equal(brokenTask.isError, true); assert.match(text(brokenTask), /CODEX_PROJECTS is not valid JSON/);
    await broken.close();
    // Repositories from CODEX_ALLOWED_ORGS are cloned on first use. A global git
    // config rewrites https://github.com/ to local bare repositories, so the
    // fixed github.com URL is cloned from disk. Mirrors test/coding-task-github.test.ts.
    {
      const hub = path.join(scratch, 'hub'), repos = path.join(scratch, 'repos');
      const widget = path.join(hub, 'acme', 'widget.git');
      await fs.mkdir(path.dirname(widget), { recursive: true });
      git(scratch, 'clone', '-q', '--bare', origin, widget);
      const gitconfig = path.join(scratch, 'gitconfig');
      const hubUrl = `file://${hub.replace(/\\/g, '/').replace(/^([A-Za-z]):/, '/$1:')}/`;
      await fs.writeFile(gitconfig, `[url "${hubUrl}"]\n\tinsteadOf = https://github.com/\n[protocol "file"]\n\tallow = always\n`);
      const orgs = makeClient(); clients.push(orgs);
      await orgs.connect(new StdioClientTransport({ command: bin, env: { ...env, CODEX_WAIT_SEC: '20', GIT_CONFIG_GLOBAL: gitconfig, CODEX_ALLOWED_ORGS: ' Acme , other-org,acme', CODEX_REPOS_ROOT: repos }, stderr: 'pipe' }));
      const orgList = text(await orgs.callTool({ name: 'codex_projects', arguments: {} }));
      assert.match(orgList, /^allowed GitHub orgs: acme, other-org\nUse project "<org>\/<repo>"/); assert.ok(!orgList.includes(repos));
      const cloned = await orgs.callTool({ name: 'codex_task', arguments: { project: 'Acme/Widget', ref: 'main', task: 'EDIT_REPO' } });
      assert.equal(cloned.isError, false, text(cloned));
      assert.equal(field(cloned, 'project'), 'acme/widget'); assert.equal(field(cloned, 'base'), base);
      assert.match(section(cloned, 'patch'), /\+Edited by fake codex\./); assert.ok(!text(cloned).includes(repos));
      await fs.stat(path.join(repos, 'acme', 'widget', '.git'));
      await fs.stat(path.join(root, 'tasks', '@github', 'acme', 'widget'));
      assert.deepEqual(await fs.readdir(path.join(repos, 'acme')), ['widget']);
      const again = await orgs.callTool({ name: 'codex_task', arguments: { project: 'acme/widget.git', ref: 'main', task: 'EDIT_REPO' } });
      assert.equal(again.isError, false, text(again));
      const absent = await orgs.callTool({ name: 'codex_task', arguments: { project: 'acme/missing', ref: 'main', task: 'x' } });
      assert.equal(absent.isError, true); assert.match(text(absent), /Could not clone https:\/\/github\.com\/acme\/missing\.git/);
      assert.deepEqual(await fs.readdir(path.join(repos, 'acme')), ['widget']);
      for (const [args, message] of [[{ project: 'evil/widget' }, /not in an allowed GitHub org\. Allowed orgs: acme, other-org\./], [{ project: 'acme/../x' }, /Invalid repository/], [{ project: 'acme/a/b' }, /Invalid repository/], [{ project: '-acme/x' }, /Invalid repository/], [{ project: 'acme/.git' }, /Invalid repository/], [{ project: 'acme/widget', checks: ['test'] }, /has no configured checks/], [{ project: 'nope' }, /use "<org>\/<repo>"/]]) {
        const bad = await orgs.callTool({ name: 'codex_task', arguments: { ref: 'main', task: 'x', ...args } });
        assert.equal(bad.isError, true, JSON.stringify(args)); assert.match(text(bad), message); assert.ok(!text(bad).includes('job_id'));
      }
      await assert.rejects(fs.stat(path.join(repos, 'evil')));
      await orgs.close();
    }

    console.log('Native codex_task passed: projects, allowed-org auto-clone, patch round trip, untracked files, hooks disabled, linked large patch, review mode, fetch failure, request validation, and invalid configuration.');
  }

  // Reserve an unused local port. The child is managed and closes on stdin EOF.
  const reservation = createServer(); await listen(reservation); const port = reservation.address().port; await close(reservation);
  let origin = `http://127.0.0.1:${port}`;
  const liveTunnel = process.argv.includes('--tunnel');
  let logs = '';
  // OAuth sessions are saved here so a restart can be tested like an update.
  const privateRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'codex-native-private-'));
  const managedEnv = { ...env, CODEX_MCP_PORT: String(port), CODEX_MCP_PUBLIC_URL: origin, CODEX_PRIVATE_ROOT: privateRoot };
  delete managedEnv.CODEX_MCP_PASSWORD; delete managedEnv.CODEX_MCP_TUNNEL_TOKEN;
  const startServer = async () => {
    logs = '';
    server = spawn(bin, [liveTunnel ? '--tunnel' : '--http', '--managed', '--secrets-stdin'], { env: { ...managedEnv, CODEX_MCP_TUNNEL: 'quick' }, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
    server.stdin.write(JSON.stringify({ password, tunnelToken: 'private-fixture-token' }) + '\n');
    server.stderr.on('data', b => { logs += b.toString(); });
    server.stdout.resume();
    for (let i = 0; i < (liveTunnel ? 1200 : 200); i++) {
      if (server.exitCode !== null) throw new Error(`Native server exited: ${logs}`);
      if (logs.includes('codex-local-mcp ready:')) break;
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    assert.match(logs, /codex-local-mcp ready:/);
  };
  const stopServer = async () => {
    server.stdin.end('stop\n');
    await Promise.race([new Promise(resolve => server.once('exit', resolve)), new Promise(resolve => setTimeout(resolve, 5000))]);
    if (server.exitCode === null) server.kill();
  };
  await startServer();
  if (liveTunnel) origin = new URL(/codex-local-mcp ready: (https:\/\/\S+) \(OAuth/.exec(logs)[1]).origin;
  if (liveTunnel) {
    let reachable = false;
    for (let i = 0; i < 30; i++) {
      try { reachable = (await fetch(`${origin}/.well-known/oauth-protected-resource`, { signal: AbortSignal.timeout(5000) })).status === 200; } catch {}
      if (reachable) break;
      await new Promise(resolve => setTimeout(resolve, 2000));
    }
    assert.ok(reachable, 'Temporary Cloudflare hostname did not become reachable');
  }
  assert.equal((await fetch(`${origin}/mcp`, { method: 'POST' })).status, 401);
  assert.equal((await fetch(`${origin}/.well-known/oauth-protected-resource`)).status, 200);
  assert.equal((await fetch(`${origin}/register`, { method: 'POST', headers: { Origin: 'null', 'Content-Type': 'application/json' }, body: '{}' })).status, 403);
  await listen(callback);
  const callbackOrigin = `http://127.0.0.1:${callback.address().port}`;
  const redirect = `${callbackOrigin}/callback`;
  const register = await fetch(`${origin}/register`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ client_name: 'Browser regression <test>', redirect_uris: [redirect], token_endpoint_auth_method: 'none' }) });
  assert.equal(register.status, 201); const { client_id } = await register.json();
  for (const badRedirect of ['https://example.test/cb#fragment', 'http://example.test/cb', 'https://user:password@example.test/cb', 'javascript:alert(1)']) {
    const response = await fetch(`${origin}/register`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ redirect_uris: [badRedirect] }) });
    assert.equal(response.status, 400);
  }
  const verifier = randomBytes(32).toString('base64url');
  let callbackError; let passed = false;
  callback.on('request', async (req, res) => {
    try {
      const url = new URL(req.url, callbackOrigin);
      if (url.pathname === '/done') { res.end('Native browser login passed'); return; }
      assert.equal(req.headers.referer, undefined);
      assert.equal(url.searchParams.get('state'), 'native-state');
      const params = { client_id, grant_type: 'authorization_code', code: url.searchParams.get('code'), code_verifier: verifier, redirect_uri: redirect, resource: `${origin}/mcp` };
      for (const invalid of [{ code_verifier: 'x'.repeat(43) }, { redirect_uri: `${callbackOrigin}/wrong` }, { resource: `${origin}/wrong` }]) {
        assert.equal((await fetch(`${origin}/token`, { method: 'POST', body: new URLSearchParams({ ...params, ...invalid }) })).status, 400);
      }
      const exchange = await fetch(`${origin}/token`, { method: 'POST', body: new URLSearchParams(params) });
      assert.equal(exchange.status, 200); tokens.push(await exchange.json());
      assert.equal((await fetch(`${origin}/token`, { method: 'POST', body: new URLSearchParams(params) })).status, 400, 'Code was reusable');
      const remote = makeClient(); clients.push(remote);
      await remote.connect(new StreamableHTTPClientTransport(new URL(`${origin}/mcp`), { requestInit: { headers: { Authorization: `Bearer ${tokens[0].access_token}` } } }));
      assert.deepEqual((await remote.listTools()).tools, nativeTools);
      const completed = await remote.callTool({ name: 'codex_run', arguments: { prompt: 'remote fixture', wait_sec: 5 } }); assert.equal(completed.isError, false);
      passed = true; res.writeHead(303, { Location: '/done', 'Referrer-Policy': 'no-referrer' }); res.end();
    } catch (error) { callbackError = error; res.writeHead(500); res.end('Native browser test failed'); }
  });
  browser = await chromium.launch(); const page = await browser.newPage();
  const origins = []; const cspErrors = [];
  page.on('request', r => { if (r.url() === `${origin}/login`) origins.push(r.headers().origin); });
  page.on('console', m => { if (m.type() === 'error' && /Content Security Policy|form-action/i.test(m.text())) cspErrors.push(m.text()); });
  const params = new URLSearchParams({ client_id, redirect_uri: redirect, response_type: 'code', code_challenge: createHash('sha256').update(verifier).digest('base64url'), code_challenge_method: 'S256', scope: 'codex:access', resource: `${origin}/mcp`, state: 'native-state' });
  const tabOne = await fetch(`${origin}/authorize?${params}`); const tabTwo = await fetch(`${origin}/authorize?${params}`);
  assert.notEqual(tabOne.headers.get('set-cookie').split('=')[0], tabTwo.headers.get('set-cookie').split('=')[0], 'One tab replaced another tab cookie');
  const request_id = /name="request_id" value="([^"]+)"/.exec(await tabOne.text())[1];
  const wrongCookie = await fetch(`${origin}/login`, { method: 'POST', headers: { Origin: origin, Cookie: tabTwo.headers.get('set-cookie').split(';')[0] }, body: new URLSearchParams({ request_id, username: 'admin', password }) });
  assert.equal(wrongCookie.status, 400);
  const originDenied = await fetch(`${origin}/login`, { method: 'POST', headers: { Origin: 'null' }, body: new URLSearchParams({ request_id, username: 'admin', password }) });
  assert.equal(originDenied.status, 403);
  await page.goto(`${origin}/authorize?${params}`);
  await page.getByLabel('MCP username', { exact: true }).fill('admin'); await page.getByLabel('MCP password', { exact: true }).fill('wrong');
  await page.getByRole('button', { name: 'Sign in and connect' }).click(); assert.match(await page.getByRole('alert').textContent(), /did not match/);
  await page.getByLabel('MCP username', { exact: true }).fill('admin'); await page.getByLabel('MCP password', { exact: true }).fill(password);
  await Promise.all([page.waitForURL(`${callbackOrigin}/done`), page.getByRole('button', { name: 'Sign in and connect' }).click()]);
  if (callbackError) throw callbackError;
  assert.ok(passed); assert.deepEqual(origins, [origin, origin]); assert.deepEqual(cspErrors, []);
  const refreshParams = { client_id, grant_type: 'refresh_token', refresh_token: tokens[0].refresh_token, resource: `${origin}/mcp` };
  const rotate = await fetch(`${origin}/token`, { method: 'POST', body: new URLSearchParams(refreshParams) }); assert.equal(rotate.status, 200); const rotated = await rotate.json();
  const authorized = async token => (await fetch(`${origin}/mcp`, { method: 'POST', headers: { Authorization: `Bearer ${token}`, Accept: 'application/json, text/event-stream', 'Content-Type': 'application/json' }, body: '{}' })).status !== 401;
  let restored = rotated;
  if (!liveTunnel) {
    // A restart, as during an update, keeps the sign-in and the rotation state.
    await stopServer(); await startServer();
    assert.ok(await authorized(rotated.access_token), 'Access token was lost on restart');
    const again = await fetch(`${origin}/token`, { method: 'POST', body: new URLSearchParams({ ...refreshParams, refresh_token: rotated.refresh_token }) });
    assert.equal(again.status, 200, 'Refresh token was lost on restart'); restored = await again.json();
    assert.ok(!(await fs.readFile(path.join(privateRoot, 'oauth-sessions.json'), 'utf8')).includes(restored.refresh_token), 'A raw token was saved');
  }
  assert.equal((await fetch(`${origin}/token`, { method: 'POST', body: new URLSearchParams(refreshParams) })).status, 400);
  for (const token of [tokens[0].access_token, rotated.access_token, restored.access_token]) {
    assert.equal(await authorized(token), false, 'Reuse did not revoke the token family');
  }
  console.log('Native HTTP and Chromium passed: password retry, native form Origin, callback CSP, PKCE, one-use code, SDK client, remote job, refresh rotation, restart persistence, and family revocation.');
} finally {
  await browser?.close();
  for (const client of clients) { try { await client.close(); } catch {} }
  if (server && server.exitCode === null) { server.stdin.end('stop\n'); await Promise.race([new Promise(resolve => server.once('exit', resolve)), new Promise(resolve => setTimeout(resolve, 5000))]); if (server.exitCode === null) server.kill(); }
  await close(callback);
  // This fixture owns root. Leave it for diagnosis on failure; do not touch user workspaces.
}
