import assert from 'node:assert/strict';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { test } from 'node:test';
import { gzipSync } from 'node:zlib';
import { pull, readIncidentArchive } from './pull.mjs';

const tmp = () => mkdtempSync(join(tmpdir(), 'rnti-pull-'));

test('android pulls both directories from app external files', () => {
  const out = tmp();
  const calls = [];
  const run = (cmd, args) => {
    calls.push([cmd, ...args].join(' '));
    if (args.includes('pull'))
      mkdirSync(join(out, args.at(-2).split('/').pop(), 'incident-x-1'), {
        recursive: true,
      });
    return '';
  };
  const r = pull(
    { platform: 'android', app: 'com.app', device: 'S1', out },
    run
  );
  assert.deepEqual(calls, [
    'adb -s S1 shell ls /sdcard/Android/data/com.app/files/rnti-incidents',
    `adb -s S1 pull /sdcard/Android/data/com.app/files/rnti-incidents ${out}`,
    'adb -s S1 shell ls /sdcard/Android/data/com.app/files/rnti-sessions',
    `adb -s S1 pull /sdcard/Android/data/com.app/files/rnti-sessions ${out}`,
  ]);
  assert.equal(r.incidents.length, 1);
  assert.equal(r.sessions.length, 0);
});

test('android skips a missing directory and fails when both are missing', () => {
  const out = tmp();
  const pulled = [];
  const run = (cmd, args) => {
    if (args.includes('ls') && args.at(-1).endsWith('rnti-sessions'))
      throw new Error('No such file or directory');
    if (args.includes('pull')) pulled.push(args.at(-2));
    return '';
  };
  pull({ platform: 'android', app: 'com.app', out }, run);
  assert.deepEqual(pulled, [
    '/sdcard/Android/data/com.app/files/rnti-incidents',
  ]);
  assert.throws(
    () =>
      pull({ platform: 'android', app: 'com.app', out }, () => {
        throw new Error('no device');
      }),
    /nothing under/
  );
});

test('ios copies from the simulator data container', () => {
  const container = tmp();
  const out = tmp();
  mkdirSync(
    join(container, 'Library/Application Support/rnti-sessions/session-9'),
    { recursive: true }
  );
  const r = pull({ platform: 'ios', app: 'com.app', out }, (cmd, args) => {
    assert.deepEqual(
      [cmd, ...args],
      ['xcrun', 'simctl', 'get_app_container', 'booted', 'com.app', 'data']
    );
    return `${container}\n`;
  });
  assert.deepEqual(r.sessions, [join(out, 'rnti-sessions', 'session-9')]);
});

test('ios copies from a physical device with devicectl', () => {
  const out = tmp();
  const calls = [];
  const run = (cmd, args) => {
    calls.push([cmd, ...args].join(' '));
    if (args[0] === 'simctl')
      return JSON.stringify({
        devices: { 'iOS-26': [{ udid: 'SIM-1', name: 'iPhone 17' }] },
      });
    if (args.at(-4).endsWith('rnti-sessions')) throw new Error('no such file');
    mkdirSync(join(args.at(-2), 'incident-x-1'), { recursive: true });
    return '';
  };
  const r = pull(
    { platform: 'ios', app: 'com.app', device: 'PHONE-1', out },
    run
  );
  assert.equal(
    calls[1],
    `xcrun devicectl device copy from --device PHONE-1 --domain-type appDataContainer --domain-identifier com.app --source Library/Application Support/rnti-incidents --destination ${join(out, 'rnti-incidents')} --quiet`
  );
  assert.equal(r.incidents.length, 1);
  assert.equal(r.sessions.length, 0);
  assert.throws(
    () =>
      pull(
        { platform: 'ios', app: 'com.app', device: 'PHONE-1', out },
        (cmd, args) => {
          if (args[0] === 'simctl') return '{"devices":{}}';
          throw new Error('device locked');
        }
      ),
    /development build.*device locked/
  );
});

test('ios --device with a simulator udid reads its container', () => {
  const container = tmp();
  mkdirSync(
    join(container, 'Library/Application Support/rnti-incidents/incident-1'),
    {
      recursive: true,
    }
  );
  const r = pull(
    { platform: 'ios', app: 'com.app', device: 'SIM-1', out: tmp() },
    (cmd, args) => {
      if (args[1] === 'list')
        return JSON.stringify({
          devices: { 'iOS-26': [{ udid: 'SIM-1', name: 'iPhone 17' }] },
        });
      assert.deepEqual(args, [
        'simctl',
        'get_app_container',
        'SIM-1',
        'com.app',
        'data',
      ]);
      return container;
    }
  );
  assert.equal(r.incidents.length, 1);
});

test('sessions are listed oldest first by start time, not by name', () => {
  const container = tmp();
  const base = join(container, 'Library/Application Support/rnti-sessions');
  const names = ['session-9999999', 'session-10000000', 'session-500'];
  names.forEach((name, i) => {
    mkdirSync(join(base, name), { recursive: true });
    writeFileSync(
      join(base, name, 'session.json'),
      JSON.stringify({ start: { wall_us: i + 1 } })
    );
  });
  const r = pull(
    { platform: 'ios', app: 'com.app', out: tmp() },
    () => container
  );
  assert.deepEqual(
    r.sessions.map((p) => basename(p)),
    names
  );
});

test('rejects app ids that could reach the device shell', () => {
  assert.throws(
    () => pull({ platform: 'android', app: 'a; rm -rf /', out: tmp() }),
    /invalid app id/
  );
  assert.throws(
    () => pull({ platform: 'web', app: 'a', out: tmp() }),
    /unknown platform/
  );
});

function tarGz(entries) {
  const blocks = [];
  for (const [name, body] of entries) {
    const h = Buffer.alloc(512);
    // Split like IncidentUpload.cpp: prefix (155) and name (100) at a '/'.
    const cut = name.length > 100 ? name.indexOf('/', name.length - 101) : -1;
    if (cut >= 0) h.write(name.slice(0, cut), 345);
    h.write(name.slice(cut + 1), 0);
    const data = Buffer.from(body ?? '');
    h.write(
      (body === undefined ? 0o755 : 0o644).toString(8).padStart(7, '0'),
      100
    );
    h.write(data.length.toString(8).padStart(11, '0'), 124);
    h.write(body === undefined ? '5' : '0', 156);
    h.write('ustar\0', 257);
    blocks.push(h, data, Buffer.alloc((512 - (data.length % 512)) % 512));
  }
  blocks.push(Buffer.alloc(1024));
  return gzipSync(Buffer.concat(blocks));
}

test('--from unpacks archives into the device pull layout and skips known ones', () => {
  const from = tmp();
  const out = tmp();
  mkdirSync(join(from, 'bucket'));
  writeFileSync(
    join(from, 'bucket', 'incident-s-1.tar.gz'),
    tarGz([
      ['incident-s-1/'],
      ['incident-s-1/incident.json', '{"a":1}'],
      ['incident-s-1/js-stacks/'],
      ['incident-s-1/js-stacks/0.cpuprofile', 'x'.repeat(700)],
      [`incident-s-1/js-stacks/${'d'.repeat(120)}/1.cpuprofile`, 'y'],
    ])
  );
  writeFileSync(join(from, 'notes.txt'), 'ignored');
  const r = pull({ from, out });
  assert.equal(r.added, 1);
  assert.deepEqual(r.incidents, [join(out, 'rnti-incidents', 'incident-s-1')]);
  assert.equal(
    readFileSync(join(r.incidents[0], 'js-stacks', '0.cpuprofile'), 'utf8'),
    'x'.repeat(700)
  );
  assert.equal(
    readFileSync(
      join(r.incidents[0], 'js-stacks', 'd'.repeat(120), '1.cpuprofile'),
      'utf8'
    ),
    'y'
  );
  const again = pull({ from, out });
  assert.deepEqual([again.added, again.skipped], [0, 1]);
});

test('--from refuses archives that write outside one incident folder', () => {
  const from = tmp();
  const out = tmp();
  writeFileSync(
    join(from, 'a.tar.gz'),
    tarGz([['incident-a/../../evil', 'x']])
  );
  writeFileSync(join(from, 'b.tar.gz'), tarGz([['evil/x', 'x']]));
  writeFileSync(
    join(from, 'c.tar.gz'),
    tarGz([
      ['incident-c/x', 'x'],
      ['incident-d/y', 'y'],
    ])
  );
  writeFileSync(join(from, 'd.tar.gz'), 'not gzip');
  writeFileSync(
    join(from, 'e.tar.gz'),
    tarGz([['incident-e/..\\..\\evil', 'x']])
  );
  const r = pull({ from, out });
  assert.equal(r.added, 0);
  assert.deepEqual(
    r.failed.map((f) => basename(f.archive)),
    ['a.tar.gz', 'b.tar.gz', 'c.tar.gz', 'd.tar.gz', 'e.tar.gz']
  );
  assert.deepEqual(readdirSync(join(out, 'rnti-incidents')), []);
  assert.throws(
    () => pull({ from: join(from, 'none'), out }),
    /not a directory/
  );
});

test('an archive that inflates past the cap fails on its own', () => {
  assert.throws(
    () => readIncidentArchive(gzipSync(Buffer.alloc(1 << 20)), 1 << 16),
    /larger than/
  );
});

test('--from refuses to skip over a different copy already in rnti-data', () => {
  const from = tmp();
  const out = tmp();
  writeFileSync(
    join(from, 'a.tar.gz'),
    tarGz([
      ['incident-a/incident.json', '{}'],
      ['incident-a/trace.json', '[]'],
    ])
  );
  mkdirSync(join(out, 'rnti-incidents', 'incident-a'), { recursive: true });
  writeFileSync(
    join(out, 'rnti-incidents', 'incident-a', 'incident.json'),
    '{}'
  );
  const r = pull({ from, out });
  assert.match(r.failed[0].error, /differs from .*incident-a/);
  rmSync(join(out, 'rnti-incidents', 'incident-a'), { recursive: true });
  assert.equal(pull({ from, out }).added, 1);
});

test('--from follows symlinked folders without looping', () => {
  const from = tmp();
  const real = tmp();
  writeFileSync(join(real, 'a.tar.gz'), tarGz([['incident-a/x', 'x']]));
  symlinkSync(real, join(from, 'synced'));
  symlinkSync(from, join(real, 'loop'));
  const r = pull({ from, out: tmp() });
  assert.deepEqual([r.added, r.failed.length], [1, 0]);
});
