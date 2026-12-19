'use strict';

/*
 * Local HTTP server and JSON/NDJSON API for the benv web dashboard.
 * Binds strictly to 127.0.0.1, validates Host headers, and requires a per-session
 * X-Benv-Token on all /api/* endpoints. Zero external dependencies.
 */

const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const {
  isSafeProjectName,
  loadProjectState,
  mutateProjectState,
  loadManifestFromFile,
  listProjectNames,
  getAllProjectsSnapshot,
  stopInstance,
  startInstance,
  removeInstanceFiles,
  launchEditor,
  openBrowserUrl,
} = require('./core');

const DEFAULT_PORT = 4545;
const MAX_BODY_BYTES = 256 * 1024;
const HTML_PATH = path.join(__dirname, 'dashboard.html');

function isAllowedHost(hostHeader) {
  if (!hostHeader || typeof hostHeader !== 'string') return false;
  return /^(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/i.test(hostHeader.trim());
}

function timingSafeEqualStr(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const bufA = Buffer.from(a);
  const bufB = Buffer.from(b);
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function sendJson(res, statusCode, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  });
  res.end(body);
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        reject(Object.assign(new Error('request body too large'), { statusCode: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8').trim();
      if (!raw) return resolve({});
      try {
        const parsed = JSON.parse(raw);
        if (!parsed || typeof parsed !== 'object') {
          return reject(Object.assign(new Error('JSON body must be an object'), { statusCode: 400 }));
        }
        resolve(parsed);
      } catch {
        reject(Object.assign(new Error('invalid JSON body'), { statusCode: 400 }));
      }
    });
    req.on('error', reject);
  });
}

function normalizeTargets(rawTargets) {
  if (!Array.isArray(rawTargets) || rawTargets.length === 0) return [];
  const seen = new Set();
  const out = [];
  for (const t of rawTargets) {
    if (!t || typeof t !== 'object') continue;
    const project = String(t.project || '');
    const name = String(t.name || '');
    if (!project || !name) continue;
    const key = `${project}/${name}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ project, name, key });
  }
  return out;
}

function resolveTarget(project, name) {
  if (!isSafeProjectName(project)) {
    return { error: `invalid project "${project}"` };
  }
  const state = loadProjectState(project);
  const record = state.instances && state.instances[name];
  if (!record) {
    return { error: `unknown instance "${project}/${name}"` };
  }
  const manifest = loadManifestFromFile(state.manifest);
  return { record, manifest };
}

async function handleStreamedBulkAction(req, res, action) {
  let body;
  try {
    body = await readJsonBody(req);
  } catch (e) {
    return sendJson(res, e.statusCode || 400, { error: e.message });
  }

  const targets = normalizeTargets(body.targets);
  if (targets.length === 0) {
    return sendJson(res, 400, { error: 'at least one target { project, name } is required' });
  }

  res.writeHead(200, {
    'Content-Type': 'application/x-ndjson; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  });

  const writeEvent = (evt) => {
    if (!res.writableEnded) {
      res.write(JSON.stringify(evt) + '\n');
    }
  };

  const succeeded = [];
  const failed = [];
  const removedByProject = new Map();

  await Promise.all(targets.map(async ({ project, name, key }) => {
    writeEvent({ type: 'start', action, key, project, name });
    const resolved = resolveTarget(project, name);
    if (resolved.error) {
      failed.push({ project, name, key, error: resolved.error });
      writeEvent({ type: 'item_done', action, key, project, name, ok: false, error: resolved.error });
      return;
    }

    const { record, manifest } = resolved;
    const onLine = (stream, line) => {
      writeEvent({ type: 'log', action, key, project, name, stream, line });
    };

    try {
      if (action === 'rm') {
        await stopInstance(manifest, record, { onLine, warnOnly: true });
        await removeInstanceFiles(record, { onLine });
        if (!removedByProject.has(project)) removedByProject.set(project, []);
        removedByProject.get(project).push(name);
      } else if (action === 'down') {
        await stopInstance(manifest, record, { onLine, warnOnly: false });
      } else if (action === 'start') {
        await startInstance(manifest, record, { onLine });
      }
      succeeded.push({ project, name, key });
      writeEvent({ type: 'item_done', action, key, project, name, ok: true });
    } catch (e) {
      const msg = e && e.message ? e.message : String(e);
      failed.push({ project, name, key, error: msg });
      writeEvent({ type: 'log', action, key, project, name, stream: 'stderr', line: msg });
      writeEvent({ type: 'item_done', action, key, project, name, ok: false, error: msg });
    }
  }));

  if (action === 'rm' && removedByProject.size > 0) {
    await Promise.all([...removedByProject.entries()].map(([project, names]) =>
      mutateProjectState(project, (state) => {
        for (const n of names) delete state.instances[n];
      }),
    ));
  }

  writeEvent({ type: 'done', action, succeeded, failed });
  res.end();
}

async function handlePrune(req, res) {
  let body;
  try {
    body = await readJsonBody(req);
  } catch (e) {
    return sendJson(res, e.statusCode || 400, { error: e.message });
  }

  const pruned = [];
  const skippedExisting = [];

  if (Array.isArray(body.targets) && body.targets.length > 0) {
    const targets = normalizeTargets(body.targets);
    const byProject = new Map();
    for (const t of targets) {
      if (!isSafeProjectName(t.project)) continue;
      if (!byProject.has(t.project)) byProject.set(t.project, []);
      byProject.get(t.project).push(t.name);
    }
    await Promise.all([...byProject.entries()].map(([project, names]) =>
      mutateProjectState(project, (state) => {
        for (const name of names) {
          const r = state.instances[name];
          if (!r) continue;
          if (r.dir && fs.existsSync(r.dir)) {
            skippedExisting.push({ project, name });
          } else {
            delete state.instances[name];
            pruned.push({ project, name });
          }
        }
      }),
    ));
  } else {
    let projectNames;
    if (body.project) {
      if (!isSafeProjectName(body.project)) {
        return sendJson(res, 400, { error: `invalid project "${body.project}"` });
      }
      projectNames = [body.project];
    } else {
      projectNames = listProjectNames();
    }

    await Promise.all(projectNames.map((project) =>
      mutateProjectState(project, (state) => {
        for (const [name, r] of Object.entries(state.instances)) {
          if (!r.dir || !fs.existsSync(r.dir)) {
            delete state.instances[name];
            pruned.push({ project, name });
          }
        }
      }),
    ));
  }

  sendJson(res, 200, { ok: true, pruned, skippedExisting });
}

async function handleOpen(req, res) {
  let body;
  try {
    body = await readJsonBody(req);
  } catch (e) {
    return sendJson(res, e.statusCode || 400, { error: e.message });
  }

  const project = String(body.project || '');
  const name = String(body.name || '');
  const editor = String(body.editor || '').trim();
  const root = Boolean(body.root);

  if (!project || !name || !editor) {
    return sendJson(res, 400, { error: 'project, name, and editor are required' });
  }

  const resolved = resolveTarget(project, name);
  if (resolved.error) {
    return sendJson(res, 404, { error: resolved.error });
  }

  try {
    const info = await launchEditor(resolved.record, editor, { root });
    sendJson(res, 200, { ok: true, ...info });
  } catch (e) {
    sendJson(res, 500, { error: e && e.message ? e.message : String(e) });
  }
}

function renderHtml(token) {
  const raw = fs.readFileSync(HTML_PATH, 'utf8');
  return raw.replace('__BENV_TOKEN__', token);
}

function createDashboardServer({ version = '0.0.0', token = crypto.randomBytes(24).toString('hex') } = {}) {
  const server = http.createServer(async (req, res) => {
    try {
      if (!isAllowedHost(req.headers.host)) {
        return sendJson(res, 403, { error: 'forbidden host' });
      }

      const parsedUrl = new URL(req.url || '/', 'http://127.0.0.1');
      const pathname = parsedUrl.pathname;

      if (req.method === 'GET' && (pathname === '/' || pathname === '/index.html')) {
        const html = renderHtml(token);
        res.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8',
          'Cache-Control': 'no-store',
          'X-Frame-Options': 'DENY',
          'X-Content-Type-Options': 'nosniff',
        });
        res.end(html);
        return;
      }

      if (pathname.startsWith('/api/')) {
        const provided = req.headers['x-benv-token'];
        if (!timingSafeEqualStr(String(provided || ''), token)) {
          return sendJson(res, 403, { error: 'invalid or missing session token' });
        }

        if (req.method === 'GET' && pathname === '/api/state') {
          const snapshot = await getAllProjectsSnapshot();
          return sendJson(res, 200, { version, ...snapshot });
        }

        if (req.method === 'POST' && pathname === '/api/actions/rm') {
          return await handleStreamedBulkAction(req, res, 'rm');
        }

        if (req.method === 'POST' && pathname === '/api/actions/down') {
          return await handleStreamedBulkAction(req, res, 'down');
        }

        if (req.method === 'POST' && pathname === '/api/actions/start') {
          return await handleStreamedBulkAction(req, res, 'start');
        }

        if (req.method === 'POST' && pathname === '/api/actions/prune') {
          return await handlePrune(req, res);
        }

        if (req.method === 'POST' && pathname === '/api/actions/open') {
          return await handleOpen(req, res);
        }

        return sendJson(res, 404, { error: 'not found' });
      }

      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Not found');
    } catch (e) {
      if (!res.headersSent) {
        sendJson(res, 500, { error: e && e.message ? e.message : String(e) });
      } else if (!res.writableEnded) {
        res.end();
      }
    }
  });

  return { server, token };
}

function listenOnPort(server, port) {
  return new Promise((resolve, reject) => {
    const onError = (err) => {
      server.removeListener('listening', onListening);
      reject(err);
    };
    const onListening = () => {
      server.removeListener('error', onError);
      resolve(server.address().port);
    };
    server.once('error', onError);
    server.once('listening', onListening);
    server.listen(port, '127.0.0.1');
  });
}

async function startDashboard({ port = null, open = true, version = '0.0.0' } = {}) {
  const { server } = createDashboardServer({ version });

  let boundPort;
  if (port !== null && port !== undefined) {
    const p = Number(port);
    if (!Number.isInteger(p) || p < 0 || p > 65535) {
      throw new Error(`invalid port: "${port}"`);
    }
    boundPort = await listenOnPort(server, p);
  } else {
    try {
      boundPort = await listenOnPort(server, DEFAULT_PORT);
    } catch (err) {
      if (err && err.code === 'EADDRINUSE') {
        boundPort = await listenOnPort(server, 0);
      } else {
        throw err;
      }
    }
  }

  const url = `http://127.0.0.1:${boundPort}`;
  console.log(`benv dashboard running at ${url}`);
  console.log('Press Ctrl+C to stop.');
  if (open) openBrowserUrl(url);

  return new Promise((resolve) => {
    const shutdown = () => {
      console.log('\nStopping benv dashboard...');
      server.close(() => resolve());
      if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
      setTimeout(() => resolve(), 500).unref();
    };
    process.once('SIGINT', shutdown);
    process.once('SIGTERM', shutdown);
  });
}

module.exports = {
  createDashboardServer,
  startDashboard,
  DEFAULT_PORT,
};
