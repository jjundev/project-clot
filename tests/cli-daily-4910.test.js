import './setup-env.js';
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  shouldSkipDeferredDaily,
  syncAndPushDailyData,
  run4910DailyJob,
  is4910CompleteOnDate,
  build4910Schedule,
  generate4910PlistContent,
  CAFFEINATE_PATH,
  parseArgs,
} from '../src/cli.js';
import { Store4910 } from '../src/site4910/store.js';

const TODAY = '2026-12-22';

function makeTmpDir(prefix = 'clot-daily-4910-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function spyFn(returnVal = true) {
  const fn = async (...args) => {
    fn.calls.push(args);
    return typeof returnVal === 'function' ? returnVal(...args) : returnVal;
  };
  fn.calls = [];
  return fn;
}

describe('Deferred Mac daily skip guard', () => {
  test('skips deferred runs on local Mac unless --skip-opencli or --force-https-auth is set', () => {
    assert.equal(shouldSkipDeferredDaily({ deferred: true, flags: {} }), true);
    assert.equal(shouldSkipDeferredDaily({ deferred: true, flags: { force: true } }), true);
    assert.equal(shouldSkipDeferredDaily({ deferred: false, flags: {} }), false);
    assert.equal(shouldSkipDeferredDaily({ deferred: true, flags: { 'skip-opencli': true } }), false);
    assert.equal(shouldSkipDeferredDaily({ deferred: true, flags: { 'force-https-auth': true } }), false);
  });

  test('parseArgs treats --force-https-auth and --no-pages as boolean flags', () => {
    assert.deepEqual(parseArgs(['daily', '--force-https-auth']).flags, { 'force-https-auth': true });
    assert.deepEqual(parseArgs(['daily-4910', '--no-pages', '--force']).flags, { 'no-pages': true, force: true });
  });
});

describe('syncAndPushDailyData git sync & push hardening', () => {
  test('commits, rebases with --autostash, and pushes cleanly', async () => {
    const dir = makeTmpDir('clot-git-ok-');
    fs.mkdirSync(path.join(dir, '.git'));
    const cmds = [];
    const notify = spyFn();
    try {
      const res = await syncAndPushDailyData({
        rootDir: dir,
        today: TODAY,
        dbInstance: { checkpoint: () => {} },
        exportFn: () => {},
        execFn: (cmd) => {
          cmds.push(cmd);
          if (cmd.startsWith('git status')) return ' M data/prices.db\n';
          return '';
        },
        notify,
        log: () => {},
        warn: () => {},
        errorLog: () => {},
      });
      assert.deepEqual(res, { ok: true, committed: true, pushed: true });
      assert.deepEqual(cmds, [
        'git add data/',
        'git status --porcelain data/',
        `git commit -m "chore(tracker): update daily prices [${TODAY}]"`,
        'git pull --rebase --autostash origin main',
        'git push origin main',
      ]);
      assert.equal(notify.calls.length, 0);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('aborts rebase and alerts Telegram on rebase failure', async () => {
    const dir = makeTmpDir('clot-git-rebase-');
    fs.mkdirSync(path.join(dir, '.git'));
    const cmds = [];
    const notify = spyFn();
    try {
      const res = await syncAndPushDailyData({
        rootDir: dir,
        today: TODAY,
        dbInstance: { checkpoint: () => {} },
        exportFn: () => {},
        execFn: (cmd) => {
          cmds.push(cmd);
          if (cmd.startsWith('git status')) return ' M data/prices.db\n';
          if (cmd.startsWith('git pull --rebase')) throw new Error('CONFLICT in data/prices.db');
          return '';
        },
        notify,
        log: () => {},
        warn: () => {},
        errorLog: () => {},
      });
      assert.equal(res.ok, false);
      assert.equal(res.committed, true);
      assert.equal(res.pushed, false);
      assert.ok(cmds.includes('git rebase --abort'));
      assert.ok(!cmds.includes('git push origin main'));
      assert.equal(notify.calls.length, 1);
      assert.match(notify.calls[0][0], /Git rebase 동기화 실패/);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('alerts Telegram and returns ok=false on git push failure', async () => {
    const dir = makeTmpDir('clot-git-push-');
    fs.mkdirSync(path.join(dir, '.git'));
    const notify = spyFn();
    try {
      const res = await syncAndPushDailyData({
        rootDir: dir,
        today: TODAY,
        dbInstance: { checkpoint: () => {} },
        exportFn: () => {},
        execFn: (cmd) => {
          if (cmd.startsWith('git status')) return ' M data/prices.db\n';
          if (cmd.startsWith('git push')) throw new Error('remote rejected');
          return '';
        },
        notify,
        log: () => {},
        warn: () => {},
        errorLog: () => {},
      });
      assert.equal(res.ok, false);
      assert.equal(res.pushed, false);
      assert.equal(notify.calls.length, 1);
      assert.match(notify.calls[0][0], /Git push 실패/);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('run4910DailyJob local Mac pipeline & lock', () => {
  test('happy path chains pull -> track -> push -> pages.yml and skips subsequent catch-up ticks via marker', async () => {
    const dir = makeTmpDir();
    const statePath = path.join(dir, 'state.json');
    const dbPath = path.join(dir, '4910.db');
    const order = [];
    const notify = spyFn();
    try {
      const res1 = await run4910DailyJob({
        today: TODAY,
        dbPath,
        statePath,
        pullStep: () => { order.push('pull'); return { ok: true }; },
        trackStep: async () => { order.push('track'); return { ok: true, result: {}, liked: null }; },
        pushStep: () => { order.push('push'); return { ok: true }; },
        checkComplete: () => false,
        triggerPages: () => { order.push('pages'); },
        notify,
        log: () => {},
        warn: () => {},
      });
      assert.equal(res1.ok, true);
      assert.equal(res1.skipped, false);
      assert.equal(res1.pagesTriggered, true);
      assert.deepEqual(order, ['pull', 'track', 'push', 'pages']);
      assert.equal(notify.calls.length, 0);

      // Catch-up tick later the same day must skip before pull
      const res2 = await run4910DailyJob({
        today: TODAY,
        dbPath,
        statePath,
        pullStep: () => { order.push('pull-2'); return { ok: true }; },
        trackStep: async () => { order.push('track-2'); return { ok: true }; },
        pushStep: () => { order.push('push-2'); return { ok: true }; },
        checkComplete: () => false,
        triggerPages: () => { order.push('pages-2'); },
        notify,
        log: () => {},
        warn: () => {},
      });
      assert.deepEqual(res2, { ok: true, skipped: true, reason: 'already_completed_marker' });
      assert.deepEqual(order, ['pull', 'track', 'push', 'pages']);

      // --force bypasses marker
      const res3 = await run4910DailyJob({
        flags: { force: true, 'no-pages': true },
        today: TODAY,
        dbPath,
        statePath,
        pullStep: () => { order.push('pull-force'); return { ok: true }; },
        trackStep: async () => { order.push('track-force'); return { ok: true }; },
        pushStep: () => { order.push('push-force'); return { ok: true }; },
        checkComplete: () => true,
        triggerPages: () => { order.push('pages-force'); },
        notify,
        log: () => {},
        warn: () => {},
      });
      assert.equal(res3.ok, true);
      assert.equal(res3.skipped, false);
      assert.equal(res3.pagesTriggered, false);
      assert.deepEqual(order.slice(-3), ['pull-force', 'track-force', 'push-force']);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('skips before pull when local 4910.db already has scan_runs.complete=1 for today', async () => {
    const dir = makeTmpDir();
    const dbPath = path.join(dir, '4910.db');
    const statePath = path.join(dir, 'state.json');
    const store = new Store4910(dbPath);
    store.recordScanRun({ date: TODAY, brandCounts: [], complete: true, changed: 0, added: 0, dropped: 0, durationMs: 10 });
    store.close();
    let pulled = false;
    try {
      assert.equal(is4910CompleteOnDate(dbPath, TODAY), true);
      assert.equal(is4910CompleteOnDate(dbPath, '2026-12-21'), false);
      const res = await run4910DailyJob({
        today: TODAY,
        dbPath,
        statePath,
        pullStep: () => { pulled = true; return { ok: true }; },
        trackStep: async () => { throw new Error('must not run'); },
        pushStep: () => { throw new Error('must not run'); },
        log: () => {},
        warn: () => {},
      });
      assert.deepEqual(res, { ok: true, skipped: true, reason: 'already_completed_db' });
      assert.equal(pulled, false);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('aborts strictly on pull/track failure and deduplicates Telegram alerts per day', async () => {
    const dir = makeTmpDir();
    const statePath = path.join(dir, 'state.json');
    const notify = spyFn();
    let trackCalled = false;
    let pushCalled = false;
    try {
      const pullFail = await run4910DailyJob({
        today: TODAY,
        dbPath: path.join(dir, 'missing.db'),
        statePath,
        pullStep: () => ({ ok: false, error: 'gh network error' }),
        trackStep: async () => { trackCalled = true; return { ok: true }; },
        pushStep: () => { pushCalled = true; return { ok: true }; },
        checkComplete: () => false,
        notify,
        log: () => {},
        warn: () => {},
      });
      assert.equal(pullFail.ok, false);
      assert.equal(pullFail.stage, 'pull');
      assert.equal(trackCalled, false);
      assert.equal(pushCalled, false);
      assert.equal(notify.calls.length, 1);

      // Second failure the same day does not spam Telegram
      const trackFail = await run4910DailyJob({
        today: TODAY,
        dbPath: path.join(dir, 'missing.db'),
        statePath,
        pullStep: () => ({ ok: true }),
        trackStep: async () => ({ ok: false, error: 'HTTP 403' }),
        pushStep: () => { pushCalled = true; return { ok: true }; },
        checkComplete: () => false,
        notify,
        log: () => {},
        warn: () => {},
      });
      assert.equal(trackFail.ok, false);
      assert.equal(trackFail.stage, 'track');
      assert.equal(pushCalled, false);
      assert.equal(notify.calls.length, 1, 'failure alert deduplicated per day');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('pages.yml trigger failure warns without failing an already-pushed 4910 run', async () => {
    const dir = makeTmpDir();
    const statePath = path.join(dir, 'state.json');
    try {
      const res = await run4910DailyJob({
        today: TODAY,
        dbPath: path.join(dir, '4910.db'),
        statePath,
        pullStep: () => ({ ok: true }),
        trackStep: async () => ({ ok: true, result: {}, liked: null }),
        pushStep: () => ({ ok: true }),
        checkComplete: () => false,
        triggerPages: () => { throw new Error('gh auth missing'); },
        notify: spyFn(),
        log: () => {},
        warn: () => {},
      });
      assert.equal(res.ok, true);
      assert.equal(res.pagesTriggered, false);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('4910 LaunchAgent plist & schedule', () => {
  test('build4910Schedule starts at 10:30 with 30-min catch-up until 22:00', () => {
    const schedule = build4910Schedule();
    assert.deepEqual(schedule[0], { hour: 10, minute: 30 });
    assert.deepEqual(schedule[1], { hour: 11, minute: 0 });
    assert.deepEqual(schedule[schedule.length - 1], { hour: 21, minute: 30 });
    assert.equal(schedule.length, 1 + 11 * 2);
  });

  test('generate4910PlistContent wraps daily-4910 in caffeinate -i -s with 4910 logs', () => {
    const plist = generate4910PlistContent({
      nodePath: '/usr/local/bin/node',
      scriptPath: '/test/src/cli.js',
      rootDir: '/test',
      logDir: '/test/logs',
      extendedPath: '/usr/bin',
      homeDir: '/Users/testuser',
    });
    assert.ok(plist.includes('<string>com.clot.4910-tracker</string>'));
    const programArgs = plist.split('<key>ProgramArguments</key>')[1].split('</array>')[0];
    assert.ok(programArgs.includes(`<string>${CAFFEINATE_PATH}</string>`));
    assert.ok(programArgs.includes('<string>-i</string>'));
    assert.ok(programArgs.includes('<string>-s</string>'));
    assert.ok(!programArgs.includes('<string>-u</string>'));
    assert.ok(programArgs.includes('<string>daily-4910</string>'));
    assert.ok(plist.includes('/test/logs/4910.log'));
    assert.ok(plist.includes('/test/logs/4910.err'));
  });
});
