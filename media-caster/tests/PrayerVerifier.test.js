const fs = require('fs');
const os = require('os');
const path = require('path');
const { DateTime } = require('luxon');
const PlaybackLogger = require('../services/PlaybackLogger');
const PrayerVerifier = require('../services/PrayerVerifier');

const TZ = 'America/Los_Angeles';
const MIN = 60 * 1000;

describe('PrayerVerifier', () => {
  let root;
  let clock;
  let scheduler;
  let logger;
  let host;
  let disk;
  let push;
  let firestore;
  let jobs;
  let verifier;

  const today = () => clock.startOf('day');
  const fajr = () => today().set({ hour: 5, minute: 57 });
  const ctx = () => ({ audioFile: 'fajr.mp3', scheduleTime: fajr(), todayEntry: { e: 1 } });
  const at = (h, m) => { clock = today().set({ hour: h, minute: m, second: 0 }); };

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'verifier-'));
    fs.mkdirSync(path.join(root, 'repo', 'images'), { recursive: true });
    fs.writeFileSync(path.join(root, 'repo', 'images', 'fallback_adhan.mp4'), 'mp4');
    fs.mkdirSync(path.join(root, 'audio'));
    fs.writeFileSync(path.join(root, 'audio', 'fajr.mp3'), 'mp3');
    jest.spyOn(console, 'error').mockImplementation(() => {});

    clock = DateTime.fromISO('2026-12-14T06:00:00', { zone: TZ });
    logger = new PlaybackLogger(path.join(root, 'data'), TZ);
    // Real code would use luxon's "now"; pin the logger to the test clock.
    logger._now = () => clock;

    scheduler = {
      activeRuns: new Set(),
      sessionStatus: new Map(),
      _runStartedAt: new Map(),
      _pendingRetries: new Map(),
      _armed: { date: '2026-12-14', times: { Fajr: '05:57', Dhuhr: '12:03', Asr: '14:34', Maghrib: '16:51', Isha: '18:09', Sunrise: '07:14' } },
      _schedulingToday: false,
      _castCachePath: path.join(root, '.cast-cache.json'),
      executePreFlightAndCast: jest.fn().mockResolvedValue(undefined),
      releaseRun: jest.fn(function release(p, st) {
        const had = this.activeRuns.delete(p);
        if (had) this.sessionStatus.set(p, st);
        return had;
      }),
      scheduleToday: jest.fn().mockResolvedValue(true),
      discoverDeviceByName: jest.fn().mockResolvedValue({ close: jest.fn() }),
    };

    disk = { freeMb: 2000 };
    const level = () => (disk.freeMb < 150 ? 'critical' : disk.freeMb < 500 ? 'low' : 'ok');
    host = {
      minFreeMb: 500,
      criticalFreeMb: 150,
      exec: jest.fn().mockResolvedValue({ ok: true, stdout: '', stderr: '' }),
      snapshot: jest.fn(async () => ({
        freeMb: disk.freeMb,
        writable: disk.freeMb > 0 ? { ok: true, code: null } : { ok: false, code: 'ENOSPC' },
        level: level(),
      })),
      freeSpace: jest.fn(async () => {
        const before = disk.freeMb;
        disk.freeMb += disk.reclaimableMb || 0;
        return { freeMbBefore: before, freeMbAfter: disk.freeMb, freedMb: disk.freeMb - before, actions: [] };
      }),
    };
    push = { notifyAlert: jest.fn().mockResolvedValue(2) };
    firestore = { publishHealth: jest.fn().mockResolvedValue(true), syncNow: jest.fn(), fetchRecentEvents: jest.fn().mockResolvedValue([]) };
    jobs = [];
    const fakeSchedule = { scheduleJob: jest.fn((date, fn) => { const j = { date, fn, cancel: jest.fn() }; jobs.push(j); return j; }) };

    verifier = new PrayerVerifier({
      scheduler,
      playbackLogger: logger,
      hostHealth: host,
      pushNotifier: push,
      firestoreSync: firestore,
      media: { cacheAudioSources: jest.fn() },
      config: { timezone: TZ, device: { name: 'Google Display' } },
      dataDir: path.join(root, 'data'),
      repoRoot: path.join(root, 'repo'),
      audioDir: path.join(root, 'audio'),
      log: jest.fn(),
      schedule: fakeSchedule,
      nowFn: () => clock,
      verifyAfterMs: 3 * MIN,
      recheckMs: 4 * MIN,
      windowMs: 20 * MIN,
      maxRecoveries: 2,
      tickMs: 0,
    });
  });

  afterEach(() => {
    jest.restoreAllMocks();
    fs.rmSync(root, { recursive: true, force: true });
  });

  /** Simulates a run that started at T-5 and reached `state`. */
  const runReached = (state, { startedMin = 52, active = false } = {}) => {
    scheduler._runStartedAt.set('Fajr', today().set({ hour: 5, minute: startedMin }).toMillis());
    scheduler.sessionStatus.set('Fajr', state);
    if (active) scheduler.activeRuns.add('Fajr');
  };

  it('passes a played Adhan quietly', async () => {
    runReached('DUA', { active: true });
    const r = await verifier.verify('Fajr', ctx());
    expect(r.kind).toBe('played');
    expect(push.notifyAlert).not.toHaveBeenCalled();
    expect(scheduler.executePreFlightAndCast).not.toHaveBeenCalled();
    expect(firestore.publishHealth).toHaveBeenCalledWith(expect.objectContaining({ status: 'ok' }));
  });

  it("does not mistake yesterday's COMPLETED status for today's playback", async () => {
    scheduler._runStartedAt.set('Fajr', fajr().minus({ days: 1 }).toMillis());
    scheduler.sessionStatus.set('Fajr', 'COMPLETED');
    const r = await verifier.verify('Fajr', ctx());
    expect(r.kind).toBe('missing');
    expect(logger.getEvent('Fajr')).toMatchObject({ status: 'FAILED', failureReason: 'NOT_TRIGGERED' });
    expect(scheduler.executePreFlightAndCast).toHaveBeenCalledWith(
      'Fajr', 'fajr.mp3', expect.anything(), { e: 1 }, { recovery: true },
    );
  });

  // The 2026-12-14 scenario: disk full, encode failed, failure row on record.
  it('diagnoses a full disk, frees space, re-casts and alerts the phone', async () => {
    disk.freeMb = 0;
    disk.reclaimableMb = 1400;
    logger.startEvent('Fajr', '05:57');
    logger.recordFailed('Fajr', 'DISK_FULL');
    runReached('FAILED');

    const r = await verifier.verify('Fajr', ctx());

    expect(r.recovering).toBe(true);
    expect(r.issues.map((i) => i.id)).toContain('DISK_FULL');
    expect(host.freeSpace).toHaveBeenCalled();
    expect(scheduler.executePreFlightAndCast).toHaveBeenCalledWith('Fajr', 'fajr.mp3', expect.anything(), { e: 1 }, { recovery: true });
    const alert = push.notifyAlert.mock.calls[0][0];
    expect(alert.title).toBe('⚠️ Fajr Adhan did not play');
    expect(alert.body).toMatch(/disk full/);
    expect(alert.body).toMatch(/freed disk space/);
    expect(alert.body).toMatch(/Re-casting now \(attempt 1\/2\)/);
    expect(jobs).toHaveLength(1); // re-check armed
    expect(firestore.publishHealth).toHaveBeenLastCalledWith(expect.objectContaining({
      status: 'failing',
      lastIncident: expect.objectContaining({ prayer: 'Fajr', outcome: 'recovering', causes: expect.arrayContaining(['DISK_FULL']) }),
    }));
  });

  it('reports the recovery on the re-check and resolves the incident', async () => {
    disk.freeMb = 0;
    disk.reclaimableMb = 1400;
    logger.startEvent('Fajr', '05:57');
    logger.recordFailed('Fajr', 'DISK_FULL');
    await verifier.verify('Fajr', ctx());

    // The recovery cast ran and is now playing.
    at(6, 4);
    runReached('PLAYING', { startedMin: 0, active: true });
    scheduler._runStartedAt.set('Fajr', today().set({ hour: 6, minute: 0 }).toMillis());
    const r = await verifier.verify('Fajr', ctx(), 1);

    expect(r.kind).toBe('played');
    expect(push.notifyAlert).toHaveBeenLastCalledWith(expect.objectContaining({ title: '✅ Fajr Adhan recovered' }));
    expect(firestore.publishHealth).toHaveBeenLastCalledWith(expect.objectContaining({
      status: 'ok',
      lastIncident: expect.objectContaining({ outcome: 'recovered', resolvedAt: expect.any(String) }),
    }));
  });

  // The other 2026-12-14 failure: the run never released its slot.
  it('releases a run stuck past its encode budget, records it, and recovers', async () => {
    at(6, 10); // Fajr encode budget is 17.5 min + 1; the run started 05:52 → stuck after ~06:10:30
    clock = clock.plus({ minutes: 1 });
    logger.startEvent('Fajr', '05:57');
    runReached('GENERATING', { active: true });

    const r = await verifier.verify('Fajr', ctx());

    expect(r.kind).toBe('stuck');
    expect(scheduler.releaseRun).toHaveBeenCalledWith('Fajr', 'FAILED');
    expect(logger.getEvent('Fajr')).toMatchObject({ status: 'FAILED', failureReason: 'STUCK_RUN' });
    expect(scheduler.executePreFlightAndCast).toHaveBeenCalledWith('Fajr', 'fajr.mp3', expect.anything(), { e: 1 }, { recovery: true });
  });

  it('waits for a run that is still legitimately encoding', async () => {
    logger.startEvent('Fajr', '05:57');
    runReached('GENERATING', { active: true });
    const r = await verifier.verify('Fajr', ctx());
    expect(r).toEqual({ kind: 'in-progress', rechecking: true });
    expect(scheduler.releaseRun).not.toHaveBeenCalled();
    expect(push.notifyAlert).not.toHaveBeenCalled();
    expect(jobs).toHaveLength(1);
  });

  it('defers to a pending discovery window-retry', async () => {
    logger.startEvent('Fajr', '05:57');
    logger.recordFailed('Fajr', 'DISCOVERY_TIMEOUT');
    scheduler._pendingRetries.set('Fajr', {});
    const r = await verifier.verify('Fajr', ctx());
    expect(r.rechecking).toBe(true);
    expect(scheduler.executePreFlightAndCast).not.toHaveBeenCalled();
  });

  it('gives up after the window with a final alert and a hint', async () => {
    at(6, 18);
    logger.startEvent('Fajr', '05:57');
    logger.recordFailed('Fajr', 'DISCOVERY_TIMEOUT');
    scheduler.discoverDeviceByName.mockResolvedValue(null); // display is off

    const r = await verifier.verify('Fajr', ctx(), 3);

    expect(r.final).toBe(true);
    expect(scheduler.executePreFlightAndCast).not.toHaveBeenCalled();
    const alert = push.notifyAlert.mock.calls[0][0];
    expect(alert.title).toBe('❌ Fajr Adhan missed');
    expect(alert.body).toMatch(/Google Display not found/);
    expect(alert.body).toMatch(/reset the cast cache/);
    expect(alert.body).toMatch(/on and on Wi-Fi/);
  });

  it('stops re-casting after maxRecoveries', async () => {
    logger.recordMissed('Fajr', '05:57', 'DISK_FULL');
    await verifier.verify('Fajr', ctx());
    at(6, 4);
    await verifier.verify('Fajr', ctx(), 1);
    at(6, 8);
    const r = await verifier.verify('Fajr', ctx(), 2);
    expect(scheduler.executePreFlightAndCast).toHaveBeenCalledTimes(2);
    expect(r.final).toBe(true);
  });

  it('flags a fallback play as degraded and fixes the cause', async () => {
    disk.freeMb = 300;
    disk.reclaimableMb = 1000;
    logger.startEvent('Fajr', '05:57');
    logger.recordEncodingFailed('Fajr', 'DISK_FULL');
    logger.recordUsedFallback('Fajr');
    runReached('PLAYING', { active: true });

    const r = await verifier.verify('Fajr', ctx());

    expect(r).toMatchObject({ kind: 'played', degraded: true });
    expect(host.freeSpace).toHaveBeenCalled();
    expect(push.notifyAlert).toHaveBeenCalledWith(expect.objectContaining({ title: '⚠️ Fajr played the backup video' }));
    expect(scheduler.executePreFlightAndCast).not.toHaveBeenCalled();
  });

  describe('healthTick', () => {
    it('frees space on a low disk and alerts only while it stays low (rate-limited)', async () => {
      disk.freeMb = 300; // nothing reclaimable
      await verifier.healthTick();
      await verifier.healthTick();
      expect(host.freeSpace).toHaveBeenCalledTimes(2);
      expect(push.notifyAlert).toHaveBeenCalledTimes(1);
      expect(push.notifyAlert.mock.calls[0][0].title).toBe('⚠️ Adhan Pi: disk almost full');
      expect(firestore.publishHealth).toHaveBeenLastCalledWith(expect.objectContaining({
        status: 'degraded',
        diskFreeMb: 300,
        issues: [expect.objectContaining({ id: 'DISK_LOW' })],
      }));
    });

    it('stays quiet when the cleanup fixes it', async () => {
      disk.freeMb = 300;
      disk.reclaimableMb = 1000;
      await verifier.healthTick();
      expect(push.notifyAlert).not.toHaveBeenCalled();
      expect(firestore.publishHealth).toHaveBeenLastCalledWith(expect.objectContaining({ status: 'ok', issues: [] }));
    });

    it('releases any run stuck for longer than the backstop', async () => {
      scheduler.activeRuns.add('Dhuhr');
      scheduler._runStartedAt.set('Dhuhr', clock.minus({ minutes: 30 }).toMillis());
      await verifier.healthTick();
      expect(scheduler.releaseRun).toHaveBeenCalledWith('Dhuhr', 'FAILED');
    });

    it('re-arms the day when the schedule was never armed', async () => {
      scheduler._armed = { date: '2026-12-13', times: {} };
      await verifier.healthTick();
      expect(scheduler.scheduleToday).toHaveBeenCalled();
    });

    it('records prayers that passed with no playback record at all', async () => {
      at(15, 30);
      logger.importEvents([{ date: '2026-12-13', prayer: 'Isha', status: 'PLAYED' }]);
      logger.startEvent('Fajr', '05:57');
      logger.recordCompleted('Fajr');

      const r = await verifier.healthTick();

      expect(r.missed).toEqual(['Dhuhr', 'Asr']); // Maghrib/Isha not due yet; Fajr played
      expect(logger.getEvent('Dhuhr')).toMatchObject({ status: 'FAILED', failureReason: 'NOT_TRIGGERED' });
      expect(push.notifyAlert).toHaveBeenCalledWith(expect.objectContaining({ title: '❌ Adhan missed: Dhuhr, Asr' }));
      expect(firestore.syncNow).toHaveBeenCalled();
    });

    it('does not sweep on an empty log (fresh install)', async () => {
      at(15, 30);
      const r = await verifier.healthTick();
      expect(r.missed).toEqual([]);
    });
  });

  it('restores rows the local log lost from Firestore, without touching existing ones', async () => {
    logger.recordMissed('Fajr', '05:57', 'DISK_FULL'); // today's row, recorded locally
    firestore.fetchRecentEvents.mockResolvedValue([
      { date: '2026-12-12', prayer: 'Isha', status: 'PLAYED' },
      { date: '2026-12-13', prayer: 'Fajr', status: 'PLAYED' },
      { date: '2026-12-14', prayer: 'Fajr', status: 'PLAYED' }, // stale remote copy: ignored
    ]);
    expect(await verifier.restoreHistory()).toBe(2);
    expect(await verifier.restoreHistory()).toBe(0); // idempotent
    expect(logger.getEvent('Fajr', '2026-12-14').status).toBe('FAILED');
  });

  it('keeps incident state across restarts', async () => {
    logger.recordMissed('Fajr', '05:57', 'DISK_FULL');
    await verifier.verify('Fajr', ctx());
    const again = new PrayerVerifier({
      scheduler, hostHealth: host, config: { timezone: TZ, device: {} },
      dataDir: path.join(root, 'data'), repoRoot: path.join(root, 'repo'), log: jest.fn(),
    });
    expect(again._state.lastIncident).toMatchObject({ prayer: 'Fajr', outcome: 'recovering' });
  });
});
