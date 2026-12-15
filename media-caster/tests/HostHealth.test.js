const path = require('path');
const HostHealth = require('../services/HostHealth');

const MB = 1024 * 1024;
const REPO = '/srv/adhan';
const DATA = '/home/pi/.adhan-data';
const GEN = path.join(REPO, 'images', 'generated');

/**
 * Fake fs whose free space is a number we control. Deleting a file adds its
 * size back; `onExec` lets a command (apt-get clean, …) free space too.
 */
function makeHost({ freeMb, files = {}, platform = 'linux', dockerLogMaxMb = 0, activeRuns = [], now = 10 * 3600 * 1000, writable = true } = {}) {
  const state = { freeMb, files: new Map(Object.entries(files)) };
  const fs = {
    statfsSync: () => ({ bavail: state.freeMb * MB / 4096, bsize: 4096 }),
    statSync: (p) => {
      const f = state.files.get(p);
      if (!f) { const e = new Error('ENOENT'); e.code = 'ENOENT'; throw e; }
      return { mtimeMs: f.mtimeMs, size: f.sizeMb * MB };
    },
    unlinkSync: (p) => {
      const f = state.files.get(p);
      if (f) { state.freeMb += f.sizeMb; state.files.delete(p); }
    },
    mkdirSync: () => {},
    writeFileSync: () => {
      if (!writable) { const e = new Error('ENOSPC'); e.code = 'ENOSPC'; throw e; }
    },
  };
  const exec = jest.fn(async (cmd, args) => {
    const line = [cmd, ...args].join(' ');
    if (line.includes('apt-get clean')) state.freeMb += state.aptMb || 0;
    if (line.includes('docker/containers')) {
      state.freeMb += state.dockerMb || 0;
      return { ok: true, code: 0, stdout: state.dockerMb ? '2\n' : '0\n', stderr: '' };
    }
    return { ok: true, code: 0, stdout: '', stderr: '' };
  });
  const host = new HostHealth({
    dataDir: DATA,
    repoRoot: REPO,
    fs,
    exec,
    platform,
    log: jest.fn(),
    activeRuns: () => activeRuns,
    dockerLogMaxMb,
    nowFn: () => now,
  });
  return { host, state, exec, fs };
}

const oldFile = (sizeMb) => ({ sizeMb, mtimeMs: 0 });

describe('HostHealth', () => {
  it('classifies headroom as ok / low / critical', async () => {
    expect((await makeHost({ freeMb: 2000 }).host.snapshot()).level).toBe('ok');
    expect((await makeHost({ freeMb: 400 }).host.snapshot()).level).toBe('low');
    expect((await makeHost({ freeMb: 100 }).host.snapshot()).level).toBe('critical');
    // A write that fails with ENOSPC is critical whatever statfs says.
    expect((await makeHost({ freeMb: 900, writable: false }).host.snapshot()).level).toBe('critical');
  });

  it('ensureHeadroom is a no-op when there is room', async () => {
    const { host, exec } = makeHost({ freeMb: 3000, files: { [path.join(GEN, 'fajr.mp4')]: oldFile(90) } });
    const r = await host.ensureHeadroom();
    expect(r.freed).toBeNull();
    expect(exec).not.toHaveBeenCalled();
  });

  it('frees space in order and stops once the target is reached', async () => {
    const { host, state, exec } = makeHost({
      freeMb: 0,
      files: {
        [path.join(GEN, 'fajr.mp4')]: oldFile(90),
        [path.join(GEN, 'asr.mp4')]: oldFile(40),
      },
    });
    state.aptMb = 1300;
    const r = await host.freeSpace({ targetMb: 1000 });
    expect(r.actions.map((a) => a.id)).toEqual(['generated-media', 'apt-cache']);
    expect(r.freeMbAfter).toBe(1430);
    expect(r.reachedTarget).toBe(true);
    // Docker logs were never touched: not opted in, and the target was already met.
    expect(exec.mock.calls.some(([, args]) => args.join(' ').includes('docker'))).toBe(false);
  });

  it('never deletes the video of an active run, or one baked within the hour', async () => {
    const now = 10 * 3600 * 1000;
    const { host, state } = makeHost({
      freeMb: 0,
      activeRuns: ['Isha'],
      now,
      files: {
        [path.join(GEN, 'isha.mp4')]: oldFile(47),
        [path.join(GEN, 'sunrise.mp4')]: { sizeMb: 5, mtimeMs: now - 10 * 60 * 1000 },
        [path.join(GEN, 'dhuhr.mp4')]: oldFile(36),
      },
    });
    await host.freeSpace({ targetMb: 5000 });
    expect(state.files.has(path.join(GEN, 'isha.mp4'))).toBe(true);
    expect(state.files.has(path.join(GEN, 'sunrise.mp4'))).toBe(true);
    expect(state.files.has(path.join(GEN, 'dhuhr.mp4'))).toBe(false);
  });

  it('trims Docker logs only when opted in, staging the tail in RAM', async () => {
    const off = makeHost({ freeMb: 0 });
    await off.host.freeSpace({ targetMb: 1000 });
    expect(off.exec.mock.calls.some(([, args]) => args.join(' ').includes('docker'))).toBe(false);

    const on = makeHost({ freeMb: 0, dockerLogMaxMb: 200 });
    on.state.dockerMb = 9000;
    const r = await on.host.freeSpace({ targetMb: 1000 });
    const call = on.exec.mock.calls.find(([, args]) => args.join(' ').includes('docker'));
    expect(call[0]).toBe('sudo');
    expect(call[1].join(' ')).toContain('/dev/shm/');
    expect(call[1].join(' ')).toContain(`-gt ${200 * MB}`);
    expect(r.actions.find((a) => a.id === 'docker-logs')).toMatchObject({ ok: true, freedMb: 9000 });
  });

  it('skips host-level steps off Linux', async () => {
    const { host, exec } = makeHost({ freeMb: 0, platform: 'darwin', dockerLogMaxMb: 200 });
    await host.freeSpace({ targetMb: 1000 });
    expect(exec).not.toHaveBeenCalled();
  });

  it('shares one cleanup between concurrent callers', async () => {
    const { host, exec } = makeHost({ freeMb: 0 });
    await Promise.all([host.freeSpace(), host.freeSpace(), host.freeSpace()]);
    expect(exec.mock.calls.filter(([, args]) => args.includes('apt-get'))).toHaveLength(1);
  });
});

describe('HostHealth.ensureHeadroom time cap', () => {
  it('returns after maxWaitMs even if cleanup is still running', async () => {
    const { host, exec } = makeHost({ freeMb: 100 });
    exec.mockImplementation(() => new Promise(() => {})); // apt-get never returns
    const started = Date.now();
    const r = await host.ensureHeadroom({ maxWaitMs: 50 });
    expect(Date.now() - started).toBeLessThan(1000);
    expect(r.freed).toBeNull();
    expect(r.level).toBe('critical');
  });
});
