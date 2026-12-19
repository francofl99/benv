'use strict';

// End-to-end tests for multi-project discovery (`benv ls --all`) and the local
// web dashboard HTTP server/API (`lib/dashboard.js`), against a throwaway HOME.
// Run with: npm test  (or: node test/dashboard.test.js)

const assert = require('assert');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const cp = require('child_process');

const BIN = path.join(__dirname, '..', 'bin', 'benv');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'benv-dash-'));
const home = path.join(tmp, 'home');
const outsideDir = path.join(tmp, 'outside');
const projADir = path.join(tmp, 'proj-a');
const projBDir = path.join(tmp, 'proj-b');

fs.mkdirSync(home, { recursive: true });
fs.mkdirSync(outsideDir, { recursive: true });
fs.mkdirSync(projADir, { recursive: true });
fs.mkdirSync(projBDir, { recursive: true });

// Point HOME at our throwaway directory BEFORE requiring lib/dashboard.js or lib/core.js.
const origHome = process.env.HOME;
const origSkipDocker = process.env.BENV_SKIP_DOCKER;
process.env.HOME = home;
process.env.BENV_SKIP_DOCKER = '1';

const { createDashboardServer } = require(path.join(__dirname, '..', 'lib', 'dashboard'));

let passed = 0;
function ok(cond, msg) {
  assert.ok(cond, msg);
  passed++;
}

function writeManifest(dir, obj) {
  const file = path.join(dir, '.benv.json');
  fs.writeFileSync(file, JSON.stringify(obj, null, 2));
  return file;
}

function seedProject(projectName, manifestFile, workspaceRoot, specs) {
  const instances = {};
  for (const s of specs) {
    const dir = path.join(home, '.benv', projectName, 'instances', s.name);
    if (!s.missing) {
      fs.mkdirSync(path.join(dir, 'repo'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'repo', 'hello.txt'), s.name);
    }
    instances[s.name] = {
      name: s.name,
      branch: s.branch || s.name,
      slot: s.slot || 1,
      offset: s.offset || 100,
      dir,
      repoDir: path.join(dir, 'repo'),
      project: `${projectName}-${s.name}`,
      mode: s.mode || 'command',
      created: '2026-12-19T12:00:00.000Z',
      portMap: s.portMap || [{ from: 8080, to: 8080 + (s.offset || 100), container: 80 }],
    };
  }
  const statePath = path.join(home, '.benv', projectName, 'state.json');
  fs.mkdirSync(path.dirname(statePath), { recursive: true });
  fs.writeFileSync(statePath, JSON.stringify({
    manifest: manifestFile,
    workspaceRoot,
    instances,
  }, null, 2));
  return statePath;
}

function request(port, method, urlPath, { headers = {}, body = null } = {}) {
  return new Promise((resolve, reject) => {
    const payload = body !== null ? (typeof body === 'string' ? body : JSON.stringify(body)) : null;
    const reqHeaders = { ...headers };
    if (payload !== null && !reqHeaders['Content-Type']) {
      reqHeaders['Content-Type'] = 'application/json';
    }
    const req = http.request({
      host: '127.0.0.1',
      port,
      method,
      path: urlPath,
      headers: reqHeaders,
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        resolve({
          status: res.statusCode,
          headers: res.headers,
          body: Buffer.concat(chunks).toString('utf8'),
        });
      });
    });
    req.on('error', reject);
    if (payload !== null) req.write(payload);
    req.end();
  });
}

function parseNdjson(text) {
  return text.trim().split('\n').filter(Boolean).map((line) => JSON.parse(line));
}

function runBenv(args, cwd = outsideDir) {
  return cp.spawnSync(process.execPath, [BIN, ...args], {
    cwd,
    env: { ...process.env, HOME: home, BENV_SKIP_DOCKER: '1' },
    encoding: 'utf8',
  });
}

async function main() {
  const markerLog = path.join(tmp, 'hooks.log');
  const manifestA = writeManifest(projADir, {
    name: 'alpha',
    up: `echo "UP $BENV_NAME $BENV_PORT_OFFSET" >> "${markerLog}"; echo "started $BENV_NAME"`,
    down: `echo "DOWN $BENV_NAME" >> "${markerLog}"; sleep 0.4; echo "stopped $BENV_NAME"`,
  });
  const manifestB = writeManifest(projBDir, {
    name: 'beta',
    up: `echo "UP $BENV_NAME $BENV_PORT_OFFSET" >> "${markerLog}"; echo "started $BENV_NAME"`,
    down: `echo "DOWN $BENV_NAME" >> "${markerLog}"; sleep 0.4; echo "stopped $BENV_NAME"`,
  });

  const stateA = seedProject('alpha', manifestA, projADir, [
    { name: 'feat-1', branch: 'feat/one', slot: 1, offset: 100 },
    { name: 'feat-2', branch: 'feat/two', slot: 2, offset: 200 },
    { name: 'gone-a', branch: 'old/a', slot: 3, offset: 300, missing: true },
  ]);
  const stateB = seedProject('beta', manifestB, projBDir, [
    { name: 'fix-1', branch: 'fix/one', slot: 1, offset: 100 },
    { name: 'keep-b', branch: 'keep/b', slot: 2, offset: 200 },
    { name: 'gone-b', branch: 'old/b', slot: 3, offset: 300, missing: true },
  ]);

  // --- 1. CLI: `benv ls --all` works from outside any project ---
  {
    const res = runBenv(['ls', '--all']);
    ok(res.status === 0, `benv ls --all succeeds outside project: ${res.stderr}`);
    ok(res.stdout.includes('alpha (3 instances)'), 'lists alpha group');
    ok(res.stdout.includes('beta (3 instances)'), 'lists beta group');
    ok(res.stdout.includes('feat-1') && res.stdout.includes('8180'), 'shows instance + port');
    ok(res.stdout.includes('gone-a') && res.stdout.includes('missing'), 'shows missing status');

    const resShort = runBenv(['ls', '-a', '--json']);
    ok(resShort.status === 0, 'benv ls -a --json succeeds');
    const snap = JSON.parse(resShort.stdout);
    ok(snap.projects.length === 2, 'json snapshot contains 2 projects');
  }

  // --- 2. Start dashboard HTTP server on ephemeral localhost port ---
  const { server, token } = createDashboardServer({ version: '0.2.0-test' });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;

  try {
    // --- 3. Security checks (Host + X-Benv-Token) ---
    {
      const badHost = await request(port, 'GET', '/', { headers: { Host: 'evil.example.com' } });
      ok(badHost.status === 403, 'rejects non-loopback Host header (DNS rebinding protection)');

      const noToken = await request(port, 'GET', '/api/state');
      ok(noToken.status === 403, 'rejects /api/state without X-Benv-Token');

      const badToken = await request(port, 'GET', '/api/state', { headers: { 'X-Benv-Token': 'wrong' } });
      ok(badToken.status === 403, 'rejects /api/state with wrong X-Benv-Token');

      const htmlRes = await request(port, 'GET', '/');
      ok(htmlRes.status === 200, 'serves dashboard HTML');
      ok(htmlRes.headers['x-frame-options'] === 'DENY', 'sets X-Frame-Options: DENY');
      ok(htmlRes.body.includes(`content="${token}"`), 'embeds per-session token in HTML');
    }

    const auth = { 'X-Benv-Token': token };

    // --- 4. GET /api/state ---
    {
      const res = await request(port, 'GET', '/api/state', { headers: auth });
      ok(res.status === 200, 'GET /api/state succeeds with token');
      const data = JSON.parse(res.body);
      ok(data.version === '0.2.0-test', 'includes version');
      ok(data.projects.length === 2, 'returns both projects');
      const alpha = data.projects.find((p) => p.name === 'alpha');
      const gone = alpha.instances.find((i) => i.name === 'gone-a');
      const feat1 = alpha.instances.find((i) => i.name === 'feat-1');
      ok(gone.status === 'missing' && !gone.dirExists && !gone.canStart, 'missing instance flagged correctly');
      ok(feat1.dirExists && feat1.canStart, 'command-based instance with manifest.up is startable');
    }

    // --- 5. Bulk start across projects ---
    {
      const res = await request(port, 'POST', '/api/actions/start', {
        headers: auth,
        body: {
          targets: [
            { project: 'alpha', name: 'feat-1' },
            { project: 'beta', name: 'fix-1' },
          ],
        },
      });
      ok(res.status === 200, 'POST /api/actions/start returns 200');
      const events = parseNdjson(res.body);
      const done = events.find((e) => e.type === 'done');
      ok(done && done.succeeded.length === 2 && done.failed.length === 0, 'both instances started');
      ok(events.some((e) => e.type === 'log' && e.line.includes('started feat-1')), 'streams stdout log lines');
      const hooks = fs.readFileSync(markerLog, 'utf8');
      ok(hooks.includes('UP feat-1 100') && hooks.includes('UP fix-1 100'), 'ran manifest up hooks with BENV env');
    }

    // --- 6. Bulk down in parallel across projects ---
    {
      const t0 = Date.now();
      const res = await request(port, 'POST', '/api/actions/down', {
        headers: auth,
        body: {
          targets: [
            { project: 'alpha', name: 'feat-1' },
            { project: 'alpha', name: 'feat-2' },
            { project: 'beta', name: 'fix-1' },
          ],
        },
      });
      const elapsed = Date.now() - t0;
      ok(res.status === 200, 'POST /api/actions/down returns 200');
      ok(elapsed < 1000, `three 400ms downs ran in parallel (${elapsed}ms)`);
      const done = parseNdjson(res.body).find((e) => e.type === 'done');
      ok(done && done.succeeded.length === 3 && done.failed.length === 0, 'all 3 instances stopped');
      ok(fs.existsSync(path.join(home, '.benv', 'alpha', 'instances', 'feat-1')), 'down keeps instance dirs');
    }

    // --- 7. Open in editor (verifies shell-free launch + BENV_* env propagation) ---
    {
      const editorOut = path.join(tmp, 'editor-invoked.json');
      const fakeEditor = path.join(tmp, 'fake-editor.sh');
      fs.writeFileSync(
        fakeEditor,
        `#!/usr/bin/env node\n` +
        `const fs = require('fs');\n` +
        `fs.writeFileSync(${JSON.stringify(editorOut)}, JSON.stringify({ arg: process.argv[2], offset: process.env.BENV_PORT_OFFSET, name: process.env.BENV_NAME }));\n`,
        { mode: 0o755 },
      );

      const res = await request(port, 'POST', '/api/actions/open', {
        headers: auth,
        body: { project: 'beta', name: 'keep-b', editor: fakeEditor },
      });
      ok(res.status === 200, `POST /api/actions/open succeeds: ${res.body}`);
      // Wait briefly for the detached fake editor script to flush its file.
      await new Promise((r) => setTimeout(r, 200));
      ok(fs.existsSync(editorOut), 'fake editor ran');
      const invoked = JSON.parse(fs.readFileSync(editorOut, 'utf8'));
      ok(invoked.arg.endsWith(path.join('beta', 'instances', 'keep-b', 'repo')), 'passed repoDir to editor');
      ok(invoked.offset === '200' && invoked.name === 'keep-b', 'exported BENV_* env to editor');
    }

    // --- 8. Prune (safety check on existing dir + global prune) ---
    {
      const resSafe = await request(port, 'POST', '/api/actions/prune', {
        headers: auth,
        body: {
          targets: [
            { project: 'alpha', name: 'feat-1' }, // dir exists -> must NOT be pruned
            { project: 'alpha', name: 'gone-a' }, // dir missing -> pruned
          ],
        },
      });
      ok(resSafe.status === 200, 'targeted prune succeeds');
      const pBody = JSON.parse(resSafe.body);
      ok(pBody.pruned.length === 1 && pBody.pruned[0].name === 'gone-a', 'pruned only missing entry');
      ok(pBody.skippedExisting.length === 1 && pBody.skippedExisting[0].name === 'feat-1', 'refused to prune existing dir');

      const resAll = await request(port, 'POST', '/api/actions/prune', {
        headers: auth,
        body: {},
      });
      const allBody = JSON.parse(resAll.body);
      ok(allBody.pruned.length === 1 && allBody.pruned[0].name === 'gone-b', 'global prune cleared remaining missing entry');
    }

    // --- 9. Bulk remove across projects + path traversal rejection ---
    {
      const t0 = Date.now();
      const res = await request(port, 'POST', '/api/actions/rm', {
        headers: auth,
        body: {
          targets: [
            { project: 'alpha', name: 'feat-1' },
            { project: 'alpha', name: 'feat-2' },
            { project: 'beta', name: 'fix-1' },
            { project: '../evil', name: 'nope' },
          ],
        },
      });
      const elapsed = Date.now() - t0;
      ok(res.status === 200, 'POST /api/actions/rm returns 200');
      ok(elapsed < 1000, `bulk rm across projects ran in parallel (${elapsed}ms)`);
      const done = parseNdjson(res.body).find((e) => e.type === 'done');
      ok(done.succeeded.length === 3, 'removed 3 valid instances across 2 projects');
      ok(done.failed.length === 1 && done.failed[0].project === '../evil', 'rejected invalid project name safely');

      ok(!fs.existsSync(path.join(home, '.benv', 'alpha', 'instances', 'feat-1')), 'alpha/feat-1 dir removed');
      ok(!fs.existsSync(path.join(home, '.benv', 'alpha', 'instances', 'feat-2')), 'alpha/feat-2 dir removed');
      ok(!fs.existsSync(path.join(home, '.benv', 'beta', 'instances', 'fix-1')), 'beta/fix-1 dir removed');
      ok(fs.existsSync(path.join(home, '.benv', 'beta', 'instances', 'keep-b')), 'unrelated beta/keep-b kept');

      const leftA = Object.keys(JSON.parse(fs.readFileSync(stateA, 'utf8')).instances);
      const leftB = Object.keys(JSON.parse(fs.readFileSync(stateB, 'utf8')).instances);
      ok(leftA.length === 0, 'alpha state now empty');
      ok(leftB.length === 1 && leftB[0] === 'keep-b', 'beta state retains keep-b');

      // Verify empty project is omitted from /api/state snapshot.
      const snapRes = await request(port, 'GET', '/api/state', { headers: auth });
      const snap = JSON.parse(snapRes.body);
      ok(snap.projects.length === 1 && snap.projects[0].name === 'beta', 'empty project hidden from snapshot');
    }
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

main()
  .then(() => {
    console.log(`ok — ${passed} assertions passed`);
  })
  .catch((err) => {
    console.error(err);
    process.exitCode = 1;
  })
  .finally(() => {
    if (origHome === undefined) delete process.env.HOME;
    else process.env.HOME = origHome;
    if (origSkipDocker === undefined) delete process.env.BENV_SKIP_DOCKER;
    else process.env.BENV_SKIP_DOCKER = origSkipDocker;
    fs.rmSync(tmp, { recursive: true, force: true });
  });
