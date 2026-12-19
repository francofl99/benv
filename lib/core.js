'use strict';

/*
 * Shared multi-project state discovery, Docker inspection, and instance lifecycle helpers
 * used by both the CLI (`bin/benv`) and the local web dashboard (`lib/dashboard.js`).
 * Zero external dependencies — Node core modules only.
 */

const fs = require('fs');
const path = require('path');
const os = require('os');
const cp = require('child_process');

function homeDir() {
  return os.homedir();
}

function expandHome(p) {
  const home = homeDir();
  if (p === '~') return home;
  if (p && p.startsWith('~/')) return path.join(home, p.slice(2));
  return p;
}

function contractHome(p) {
  const home = homeDir();
  if (!p) return p;
  if (p === home) return '~';
  if (p.startsWith(home + path.sep)) return '~' + p.slice(home.length);
  return p;
}

function benvRootDir() {
  return path.join(homeDir(), '.benv');
}

function slug(s) {
  return String(s).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
}

function isSafeProjectName(name) {
  if (typeof name !== 'string' || !name) return false;
  if (name === '.' || name === '..') return false;
  if (name.includes('/') || name.includes('\\') || name.includes('\0')) return false;
  return path.basename(name) === name;
}

function projectStateFile(projectName) {
  if (!isSafeProjectName(projectName)) {
    throw new Error(`invalid project name: "${projectName}"`);
  }
  return path.join(benvRootDir(), projectName, 'state.json');
}

function loadProjectState(projectName) {
  const f = projectStateFile(projectName);
  if (!fs.existsSync(f)) return { instances: {} };
  try {
    const parsed = JSON.parse(fs.readFileSync(f, 'utf8'));
    if (!parsed || typeof parsed !== 'object') return { instances: {} };
    if (!parsed.instances || typeof parsed.instances !== 'object') parsed.instances = {};
    return parsed;
  } catch {
    return { instances: {} };
  }
}

function saveProjectState(projectName, state) {
  const f = projectStateFile(projectName);
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, JSON.stringify(state, null, 2));
}

// Serialize state mutations per project so parallel API calls never clobber state.json.
const projectLocks = new Map();

function mutateProjectState(projectName, mutator) {
  const prev = projectLocks.get(projectName) || Promise.resolve();
  const next = prev.then(() => {
    const state = loadProjectState(projectName);
    const result = mutator(state);
    saveProjectState(projectName, state);
    return result;
  });
  // Keep queue alive even if one mutation rejects.
  projectLocks.set(projectName, next.catch(() => {}));
  return next;
}

function loadManifestFromFile(file) {
  if (!file || typeof file !== 'string') return null;
  if (!fs.existsSync(file)) return null;
  try {
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    const manifestDir = path.dirname(file);
    const name = raw.name || slug(path.basename(manifestDir));
    const workspaceRoot = path.resolve(manifestDir, raw.workspaceRoot || '.');
    const repoSubdir = raw.repoSubdir || '.';
    const instancesRoot = expandHome(raw.instancesRoot || path.join('~/.benv', name, 'instances'));
    return {
      file,
      manifestDir,
      name,
      workspaceRoot,
      repoSubdir,
      instancesRoot,
      portOffsetStep: raw.portOffsetStep || 100,
      compose: raw.compose || null,
      up: raw.up || null,
      down: raw.down || null,
      postUp: raw.postUp || [],
      excludes: raw.excludes || [],
      raw,
    };
  } catch {
    return null;
  }
}

function listProjectNames() {
  const root = benvRootDir();
  if (!fs.existsSync(root)) return [];
  let entries;
  try {
    entries = fs.readdirSync(root, { withFileTypes: true });
  } catch {
    return [];
  }
  const names = [];
  for (const ent of entries) {
    if (!ent.isDirectory()) continue;
    if (!isSafeProjectName(ent.name)) continue;
    const sf = path.join(root, ent.name, 'state.json');
    if (fs.existsSync(sf)) names.push(ent.name);
  }
  names.sort((a, b) => a.localeCompare(b));
  return names;
}

// Environment exported into processes run inside an instance (shell, editor, up/down hooks).
function instanceEnv(r) {
  return {
    ...process.env,
    BENV_NAME: r.name,
    BENV_PROJECT: r.project,
    BENV_PORT_OFFSET: String(r.offset),
    BENV_DIR: r.dir,
    BENV_REPO: r.repoDir || r.dir,
  };
}

// Async runner for work done concurrently (bulk `rm`, `down`, `start`).
// - If `onLine(stream, line)` is provided, stdout/stderr are piped line-by-line to it.
// - Else if `tag` is non-empty, output is piped to process.stdout/stderr with `tag` prefix.
// - Else output inherits the terminal directly.
// `opts.shell` runs `file` as a manifest-authored shell string, with the same trust as shell().
function spawnTagged(file, argv, { tag = '', onLine = null, ...opts } = {}) {
  return new Promise((resolve, reject) => {
    const piped = Boolean(tag || onLine);
    const child = cp.spawn(file, argv, { ...opts, stdio: piped ? ['ignore', 'pipe', 'pipe'] : 'inherit' });
    if (piped) {
      const emit = (stream, line) => {
        if (onLine) {
          onLine(stream, line);
        } else {
          const dst = stream === 'stderr' ? process.stderr : process.stdout;
          dst.write(`${tag}${line}\n`);
        }
      };
      for (const [src, stream] of [[child.stdout, 'stdout'], [child.stderr, 'stderr']]) {
        let buf = '';
        src.setEncoding('utf8');
        src.on('data', (chunk) => {
          const lines = (buf + chunk).split(/\r?\n|\r/);
          buf = lines.pop();
          for (const l of lines) if (l.trim()) emit(stream, l);
        });
        src.on('end', () => { if (buf.trim()) emit(stream, buf); });
      }
    }
    child.on('error', reject);
    child.on('close', (code) => (code === 0 ? resolve() : reject(new Error(`\`${file}\` exited with code ${code}`))));
  });
}

// Single fast `docker ps -a` call to get live container status across all projects.
function getDockerContainers() {
  if (process.env.BENV_SKIP_DOCKER === '1') {
    return Promise.resolve({ available: false, skipped: true, byProject: new Map(), byName: new Map() });
  }
  return new Promise((resolve) => {
    const fmt = '{{.Label "com.docker.compose.project"}}\t{{.Label "com.docker.compose.service"}}\t{{.State}}\t{{.Status}}\t{{.Names}}';
    cp.execFile('docker', ['ps', '-a', '--format', fmt], { encoding: 'utf8', timeout: 5000 }, (err, stdout) => {
      if (err) {
        return resolve({ available: false, error: err.message, byProject: new Map(), byName: new Map() });
      }
      const byProject = new Map();
      const byName = new Map();
      for (const line of String(stdout || '').split(/\r?\n/)) {
        if (!line.trim()) continue;
        const [proj, service, state, status, name] = line.split('\t');
        const info = {
          project: proj || '',
          service: service || '',
          state: (state || '').toLowerCase(),
          status: status || '',
          name: name || '',
        };
        if (info.project) {
          if (!byProject.has(info.project)) byProject.set(info.project, []);
          byProject.get(info.project).push(info);
        }
        if (info.name) {
          byName.set(info.name, info);
        }
      }
      resolve({ available: true, byProject, byName });
    });
  });
}

function resolveSharedAppServices(manifest, r) {
  if (Array.isArray(r.appServices) && r.appServices.length > 0) return r.appServices;
  if (manifest && manifest.compose && Array.isArray(manifest.compose.appServices) && manifest.compose.appServices.length > 0) {
    return manifest.compose.appServices;
  }
  const fromPorts = [...new Set((r.portMap || []).map((p) => p.service).filter(Boolean))];
  if (fromPorts.length > 0) return fromPorts;
  return [];
}

function canStartInstance(manifest, r, dirExists) {
  if (!dirExists) return false;
  if (r.composeFile && fs.existsSync(r.composeFile)) {
    if (r.mode === 'shared') return resolveSharedAppServices(manifest, r).length > 0;
    return true;
  }
  if (manifest && manifest.up) return true;
  return false;
}

function computeInstanceStatus(r, dirExists, docker) {
  if (!dirExists) return { status: 'missing', containers: [] };

  const isCompose = Boolean(r.composeFile) || r.mode === 'shared' || r.mode === 'isolated';
  if (isCompose) {
    if (!docker.available) return { status: 'unknown', containers: [] };
    const containers = docker.byProject.get(r.project) || [];
    if (containers.length === 0) return { status: 'stopped', containers: [] };
    const running = containers.filter((c) => c.state === 'running').length;
    if (running === 0) return { status: 'stopped', containers };
    if (running === containers.length) return { status: 'running', containers };
    return { status: 'partial', containers };
  }

  // Command-based instance: check if a Docker container matches `r.project` by name.
  if (docker.available && docker.byName.has(r.project)) {
    const c = docker.byName.get(r.project);
    return { status: c.state === 'running' ? 'running' : 'stopped', containers: [c] };
  }
  return { status: 'command', containers: [] };
}

async function getAllProjectsSnapshot() {
  const docker = await getDockerContainers();
  const projectNames = listProjectNames();
  const projects = [];

  for (const projectName of projectNames) {
    const state = loadProjectState(projectName);
    const manifest = loadManifestFromFile(state.manifest);
    const entries = Object.values(state.instances || {});
    if (entries.length === 0) continue;

    const instances = entries.map((r) => {
      const dirExists = Boolean(r.dir && fs.existsSync(r.dir));
      const { status, containers } = computeInstanceStatus(r, dirExists, docker);
      return {
        projectName,
        name: r.name,
        branch: r.branch || r.name,
        slot: r.slot,
        offset: r.offset,
        dir: r.dir,
        dirShort: contractHome(r.dir),
        repoDir: r.repoDir || r.dir,
        repoDirShort: contractHome(r.repoDir || r.dir),
        composeProject: r.project,
        composeFile: r.composeFile || null,
        mode: r.mode || (r.composeFile ? 'isolated' : 'command'),
        created: r.created || null,
        portMap: Array.isArray(r.portMap) ? r.portMap : [],
        dirExists,
        canStart: canStartInstance(manifest, r, dirExists),
        status,
        containers,
      };
    });

    instances.sort((a, b) => (a.slot || 0) - (b.slot || 0) || a.name.localeCompare(b.name));

    projects.push({
      name: projectName,
      manifest: state.manifest || null,
      workspaceRoot: state.workspaceRoot || (manifest ? manifest.workspaceRoot : null),
      workspaceRootShort: contractHome(state.workspaceRoot || (manifest ? manifest.workspaceRoot : null)),
      instances,
    });
  }

  return {
    dockerAvailable: docker.available,
    benvDir: benvRootDir(),
    benvDirShort: contractHome(benvRootDir()),
    projects,
  };
}

async function stopInstance(manifest, r, { tag = '', onLine = null, warnOnly = true } = {}) {
  const emitWarn = (msg) => {
    if (onLine) onLine('stderr', msg);
    else console.error(`${tag}${msg}`);
  };
  if (r.composeFile && fs.existsSync(r.composeFile)) {
    try {
      // No `-v`: never removes volumes. External networks (shared mode) are left intact.
      await spawnTagged('docker', ['compose', '-p', r.project, '-f', r.composeFile, 'down'], { cwd: r.dir, tag, onLine });
    } catch (e) {
      if (!warnOnly) throw e;
      emitWarn(`  warn: compose down failed: ${e.message}`);
    }
  } else if (manifest && manifest.down) {
    try {
      await spawnTagged(manifest.down, [], {
        shell: true,
        tag,
        onLine,
        cwd: r.repoDir && fs.existsSync(r.repoDir) ? r.repoDir : undefined,
        env: instanceEnv(r),
      });
    } catch (e) {
      if (!warnOnly) throw e;
      emitWarn(`  warn: down command failed: ${e.message}`);
    }
  }
}

async function startInstance(manifest, r, { tag = '', onLine = null } = {}) {
  if (!r.dir || !fs.existsSync(r.dir)) {
    throw new Error(`instance directory missing: ${r.dir}`);
  }
  if (r.composeFile && fs.existsSync(r.composeFile)) {
    if (r.mode === 'shared') {
      const appServices = resolveSharedAppServices(manifest, r);
      if (appServices.length === 0) {
        throw new Error(`cannot start shared-mode instance "${r.name}": appServices unknown (re-run \`benv up\` from the project directory)`);
      }
      await spawnTagged('docker', ['compose', '-p', r.project, '-f', r.composeFile, 'up', '-d', '--no-deps', ...appServices], {
        cwd: r.dir,
        tag,
        onLine,
      });
    } else {
      await spawnTagged('docker', ['compose', '-p', r.project, '-f', r.composeFile, 'up', '-d'], {
        cwd: r.dir,
        tag,
        onLine,
      });
    }
    return;
  }
  if (manifest && manifest.up) {
    await spawnTagged(manifest.up, [], {
      shell: true,
      tag,
      onLine,
      cwd: r.repoDir && fs.existsSync(r.repoDir) ? r.repoDir : r.dir,
      env: instanceEnv(r),
    });
    return;
  }
  throw new Error(`no compose file or manifest \`up\` command available to start "${r.name}"`);
}

async function removeInstanceFiles(r, { tag = '', onLine = null } = {}) {
  if (r.dir && fs.existsSync(r.dir)) {
    const msg = `Removing ${r.dir}`;
    if (onLine) onLine('stdout', msg);
    else console.log(`${tag}${msg}`);
    // Native `rm -rf` is much faster than fs.rm on large clones (node_modules, vendor).
    await spawnTagged('rm', ['-rf', '--', r.dir], { tag, onLine });
  }
}

function launchEditor(r, editorCmd, { root = false } = {}) {
  const dir = root ? r.dir : (r.repoDir || r.dir);
  if (!dir || !fs.existsSync(dir)) {
    throw new Error(`directory does not exist: ${dir}`);
  }
  const trimmed = String(editorCmd || '').trim();
  if (!trimmed) throw new Error('editor command is required');
  const parts = trimmed.split(/\s+/);
  const bin = parts[0];
  const args = [...parts.slice(1), dir];
  // Spawn detached without a shell so paths/args are passed verbatim.
  const child = cp.spawn(bin, args, {
    detached: true,
    stdio: 'ignore',
    env: instanceEnv(r),
  });
  return new Promise((resolve, reject) => {
    let settled = false;
    child.once('error', (err) => {
      if (!settled) {
        settled = true;
        reject(new Error(`failed to launch "${bin}": ${err.message}`));
      }
    });
    // Wait briefly for immediate ENOENT before detaching.
    setTimeout(() => {
      if (!settled) {
        settled = true;
        child.unref();
        resolve({ dir, editor: trimmed });
      }
    }, 80);
  });
}

function openBrowserUrl(url) {
  let cmd;
  let args;
  if (process.platform === 'darwin') {
    cmd = 'open';
    args = [url];
  } else if (process.platform === 'win32') {
    cmd = 'cmd';
    args = ['/c', 'start', '', url];
  } else {
    cmd = 'xdg-open';
    args = [url];
  }
  try {
    const child = cp.spawn(cmd, args, { detached: true, stdio: 'ignore' });
    child.on('error', () => {});
    child.unref();
  } catch {
    /* ignore if no desktop browser launcher is available */
  }
}

module.exports = {
  homeDir,
  expandHome,
  contractHome,
  benvRootDir,
  slug,
  isSafeProjectName,
  projectStateFile,
  loadProjectState,
  saveProjectState,
  mutateProjectState,
  loadManifestFromFile,
  listProjectNames,
  instanceEnv,
  spawnTagged,
  getDockerContainers,
  resolveSharedAppServices,
  canStartInstance,
  getAllProjectsSnapshot,
  stopInstance,
  startInstance,
  removeInstanceFiles,
  launchEditor,
  openBrowserUrl,
};
