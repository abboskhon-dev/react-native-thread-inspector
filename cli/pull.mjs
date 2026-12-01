import { execFileSync } from 'node:child_process';
import {
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { gunzipSync } from 'node:zlib';

const DIRS = { incidents: 'rnti-incidents', sessions: 'rnti-sessions' };
const PREFIX = { incidents: 'incident-', sessions: 'session-' };

function exec(cmd, args) {
  return execFileSync(cmd, args, {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

function pullAndroid({ app, device, out }, run) {
  const adb = device ? ['-s', device] : [];
  const base = `/sdcard/Android/data/${app}/files`;
  const found = [];
  for (const dir of Object.values(DIRS)) {
    try {
      run('adb', [...adb, 'shell', 'ls', `${base}/${dir}`]);
    } catch {
      continue;
    }
    run('adb', [...adb, 'pull', `${base}/${dir}`, out]);
    found.push(dir);
  }
  if (!found.length)
    throw new Error(
      `nothing under ${base} on the device; check the app id, that the app has started the inspector, and \`adb devices\``
    );
}

function pullIosSimulator({ app, device, out }, run) {
  const container = run('xcrun', [
    'simctl',
    'get_app_container',
    device ?? 'booted',
    app,
    'data',
  ]).trim();
  const base = join(container, 'Library', 'Application Support');
  let found = false;
  for (const dir of Object.values(DIRS)) {
    if (!existsSync(join(base, dir))) continue;
    cpSync(join(base, dir), join(out, dir), { recursive: true });
    found = true;
  }
  if (!found)
    throw new Error(
      `nothing under ${base}; has the app started the inspector?`
    );
}

// UDID only: devicectl also takes names, and a phone may share a simulator's name.
export function isSimulator(device, run) {
  const { devices } = JSON.parse(
    run('xcrun', ['simctl', 'list', 'devices', '-j'])
  );
  return Object.values(devices)
    .flat()
    .some((d) => d.udid === device);
}

// devicectl reads the app data container only from development builds (get-task-allow).
function pullIosDevice({ app, device, out }, run) {
  let found = false;
  let lastError;
  for (const dir of Object.values(DIRS)) {
    try {
      run('xcrun', [
        'devicectl',
        'device',
        'copy',
        'from',
        '--device',
        device,
        '--domain-type',
        'appDataContainer',
        '--domain-identifier',
        app,
        '--source',
        `Library/Application Support/${dir}`,
        '--destination',
        join(out, dir),
        '--quiet',
      ]);
    } catch (e) {
      lastError = e.stderr?.trim() || e.message;
      continue;
    }
    found = true;
  }
  if (!found)
    throw new Error(
      `nothing copied from ${device}; check that it is unlocked, that ${app} is a development build, and that the app has started the inspector (devicectl: ${lastError})`
    );
}

function startedAt(sessionDir) {
  try {
    const file = join(sessionDir, 'session.json');
    return JSON.parse(readFileSync(file, 'utf8')).start.wall_us ?? 0;
  } catch {
    return 0;
  }
}

function listed(out, kind) {
  const dir = join(out, DIRS[kind]);
  if (!existsSync(dir)) return [];
  const paths = readdirSync(dir)
    .filter((n) => n.startsWith(PREFIX[kind]))
    .sort()
    .map((n) => join(dir, n));
  if (kind !== 'sessions') return paths;
  // Folder names carry uptime, which restarts on reboot and does not sort as text.
  const at = new Map(paths.map((p) => [p, startedAt(p)]));
  return paths.sort((a, b) => at.get(a) - at.get(b));
}

function field(block, start, length) {
  const raw = block.subarray(start, start + length);
  const end = raw.indexOf(0);
  return raw.subarray(0, end < 0 ? length : end).toString('utf8');
}

// Reads the ustar subset IncidentUpload.cpp writes: files and directories under one incident folder.
const MAX_UNPACKED = 256 * 1024 * 1024;

export function readIncidentArchive(gz, maxBytes = MAX_UNPACKED) {
  // A cap, so a compression bomb fails this archive instead of the process.
  const tar = gunzipSync(gz, { maxOutputLength: maxBytes });
  const entries = [];
  let top;
  for (let at = 0; at + 512 <= tar.length;) {
    const block = tar.subarray(at, at + 512);
    if (block.every((b) => b === 0)) break;
    const prefix = field(block, 345, 155);
    const name = prefix
      ? `${prefix}/${field(block, 0, 100)}`
      : field(block, 0, 100);
    const size = parseInt(field(block, 124, 12).trim() || '0', 8);
    const type = String.fromCharCode(block[156] || 48);
    if (field(block, 257, 6) !== 'ustar') throw new Error('not a tar archive');
    if (!Number.isFinite(size) || at + 512 + size > tar.length)
      throw new Error(`truncated entry ${name}`);
    if (type !== '0' && type !== '5')
      throw new Error(`unsupported entry ${name} (type ${type})`);
    const parts = name.replace(/\/$/, '').split('/');
    // Backslash and colon are path syntax on Windows.
    if (
      parts.some((p) => p === '' || p === '.' || p === '..' || /[\\:]/.test(p))
    )
      throw new Error(`unsafe path ${name}`);
    if (parts.length === 1 && type !== '5')
      throw new Error(`entry ${name} is a file, not a folder`);
    top ??= parts[0];
    if (parts[0] !== top || !/^incident-[A-Za-z0-9._-]+$/.test(top))
      throw new Error(`entry ${name} is outside one incident folder`);
    entries.push({
      path: parts.slice(1).join('/'),
      dir: type === '5',
      data: tar.subarray(at + 512, at + 512 + size),
    });
    at += 512 + Math.ceil(size / 512) * 512;
  }
  if (!top) throw new Error('empty archive');
  return { name: top, entries };
}

function unpackIncident(file, incidentsDir) {
  const { name, entries } = readIncidentArchive(readFileSync(file));
  const dest = join(incidentsDir, name);
  if (existsSync(dest)) {
    // A device pull during the save can leave a partial copy; never overwrite it silently.
    const differs = entries.some((e) => {
      const p = join(dest, e.path);
      return e.dir
        ? !existsSync(p)
        : !existsSync(p) || statSync(p).size !== e.data.length;
    });
    if (differs)
      throw new Error(`differs from ${dest}; remove that folder to replace it`);
    return false;
  }
  const tmp = join(incidentsDir, `.${name}.partial`);
  rmSync(tmp, { recursive: true, force: true });
  try {
    mkdirSync(tmp, { recursive: true });
    for (const e of entries) {
      const target = join(tmp, e.path);
      if (e.dir) mkdirSync(target, { recursive: true });
      else {
        mkdirSync(dirname(target), { recursive: true });
        writeFileSync(target, e.data);
      }
    }
    renameSync(tmp, dest);
  } catch (err) {
    rmSync(tmp, { recursive: true, force: true });
    throw err;
  }
  return true;
}

// Follows symlinked folders (sync tools create them); realpaths guard against loops.
function findArchives(root, failed, seen = new Set()) {
  let real;
  let names;
  try {
    real = realpathSync(root);
    if (seen.has(real)) return [];
    seen.add(real);
    names = readdirSync(root);
  } catch (e) {
    failed.push({ archive: root, error: e.message });
    return [];
  }
  const found = [];
  for (const name of names) {
    const p = join(root, name);
    let st;
    try {
      st = statSync(p);
    } catch {
      continue;
    }
    if (st.isDirectory()) found.push(...findArchives(p, failed, seen));
    else if (name.endsWith('.tar.gz')) found.push(p);
  }
  return found;
}

// Read-only on `from`: unpacks uploaded archives into the layout a device pull writes.
function pullFrom({ from, out }) {
  if (!existsSync(from) || !statSync(from).isDirectory())
    throw new Error(`not a directory: ${from}`);
  const result = { added: 0, skipped: 0, failed: [] };
  const archives = findArchives(from, result.failed).sort();
  if (!archives.length && !result.failed.length)
    throw new Error(`no .tar.gz archives in ${from}`);
  const incidentsDir = join(out, DIRS.incidents);
  mkdirSync(incidentsDir, { recursive: true });
  for (const file of archives) {
    try {
      if (unpackIncident(file, incidentsDir)) result.added++;
      else result.skipped++;
    } catch (e) {
      result.failed.push({ archive: file, error: e.message });
    }
  }
  return result;
}

// Read-only on the device: copies saved incidents and sampling sessions to `out`.
export function pull(
  { platform, app, device, from, out = 'rnti-data' },
  run = exec
) {
  if (from !== undefined) {
    return {
      out,
      ...pullFrom({ from, out }),
      incidents: listed(out, 'incidents'),
      sessions: listed(out, 'sessions'),
    };
  }
  // The id is spliced into a device shell path.
  if (!/^[A-Za-z0-9._-]+$/.test(app ?? ''))
    throw new Error(`invalid app id: ${app}`);
  mkdirSync(out, { recursive: true });
  if (platform === 'android') pullAndroid({ app, device, out }, run);
  else if (platform === 'ios' && device && !isSimulator(device, run))
    pullIosDevice({ app, device, out }, run);
  else if (platform === 'ios') pullIosSimulator({ app, device, out }, run);
  else throw new Error(`unknown platform: ${platform} (android or ios)`);
  return {
    out,
    incidents: listed(out, 'incidents'),
    sessions: listed(out, 'sessions'),
  };
}
