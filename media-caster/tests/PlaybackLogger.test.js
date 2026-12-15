const fs = require('fs');
const os = require('os');
const path = require('path');
const PlaybackLogger = require('../services/PlaybackLogger');

const enospc = () => Object.assign(new Error('ENOSPC: no space left on device, write'), { code: 'ENOSPC' });

describe('PlaybackLogger: full-disk resilience (2026-12-14 incident)', () => {
  let dir;
  let logger;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pblog-'));
    logger = new PlaybackLogger(dir, 'America/Los_Angeles');
    jest.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    jest.restoreAllMocks();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const seedPlayed = (prayer) => {
    logger.startEvent(prayer, '05:57');
    logger.recordCompleted(prayer);
  };

  it('recordFailed never throws on ENOSPC and keeps the old log intact', () => {
    seedPlayed('Fajr');
    const before = fs.readFileSync(logger.logFilePath, 'utf8');

    logger.startEvent('Dhuhr', '12:03');
    jest.spyOn(fs, 'writeFileSync').mockImplementation(() => { throw enospc(); });
    expect(() => logger.recordFailed('Dhuhr', 'DISK_FULL')).not.toThrow();
    fs.writeFileSync.mockRestore();

    // The previous file survives byte-for-byte (a plain writeFileSync truncated it to 0 bytes).
    expect(fs.readFileSync(logger.logFilePath, 'utf8')).toBe(before);
    expect(logger.lastWriteError).toMatchObject({ code: 'ENOSPC' });
    // The failure is still visible to queries (and so to the Firestore sync).
    expect(logger.getEvent('Dhuhr')).toMatchObject({ status: 'FAILED', failureReason: 'DISK_FULL' });
    expect(logger.getTodayEvents().map((e) => e.prayer).sort()).toEqual(['Dhuhr', 'Fajr']);
    expect(logger.getDailySummary().failed).toBe(1);
  });

  it('flushPending writes the queued rows once the disk has room', () => {
    logger.startEvent('Asr', '14:34');
    jest.spyOn(fs, 'writeFileSync').mockImplementation(() => { throw enospc(); });
    logger.recordFailed('Asr', 'DISK_FULL');
    fs.writeFileSync.mockRestore();

    expect(logger.flushPending()).toBe(true);
    expect(logger.lastWriteError).toBeNull();
    const onDisk = JSON.parse(fs.readFileSync(logger.logFilePath, 'utf8'));
    expect(onDisk.events).toEqual([expect.objectContaining({ prayer: 'Asr', status: 'FAILED' })]);
  });

  it('leaves no temp files behind after a failed write', () => {
    logger.startEvent('Asr', '14:34');
    jest.spyOn(fs, 'renameSync').mockImplementation(() => { throw enospc(); });
    logger.recordFailed('Asr', 'DISK_FULL');
    fs.renameSync.mockRestore();
    expect(fs.readdirSync(dir).filter((f) => f.endsWith('.tmp'))).toEqual([]);
  });

  it('reads a 0-byte log as empty without throwing', () => {
    fs.writeFileSync(logger.logFilePath, '');
    expect(logger.getAllEvents()).toEqual([]);
    expect(logger.isEmpty()).toBe(true);
  });

  it('moves an unreadable log aside instead of overwriting it', () => {
    fs.writeFileSync(logger.logFilePath, '{"version":1,"events":[{"date":"2026-');
    expect(logger.getAllEvents()).toEqual([]);
    const aside = fs.readdirSync(dir).filter((f) => f.startsWith('playback_log.json.corrupt-'));
    expect(aside).toHaveLength(1);
  });

  it('does not throw from the constructor when the data dir cannot be written', () => {
    jest.spyOn(fs, 'writeFileSync').mockImplementation(() => { throw enospc(); });
    const fresh = path.join(dir, 'nested');
    let l;
    expect(() => { l = new PlaybackLogger(fresh); }).not.toThrow();
    expect(l.lastWriteError).toMatchObject({ code: 'ENOSPC' });
  });

  it('recordMissed adds a FAILED row only when the prayer has nothing yet', () => {
    seedPlayed('Fajr');
    expect(logger.recordMissed('Fajr', '05:57', 'NOT_TRIGGERED')).toBe(false);
    expect(logger.getEvent('Fajr').status).toBe('PLAYED');

    logger.startEvent('Dhuhr', '12:03'); // in flight
    expect(logger.recordMissed('Dhuhr', '12:03', 'NOT_TRIGGERED')).toBe(false);

    expect(logger.recordMissed('Asr', '14:34', 'NOT_TRIGGERED')).toBe(true);
    expect(logger.getEvent('Asr')).toMatchObject({ status: 'FAILED', failureReason: 'NOT_TRIGGERED', scheduledTime: '14:34' });
  });

  it('a recovery attempt completes as RECOVERED and replaces the FAILED row', () => {
    logger.recordMissed('Maghrib', '16:51', 'DISK_FULL');
    logger.startEvent('Maghrib', '16:51');
    logger.markRecoveryAttempt('Maghrib');
    logger.recordCompleted('Maghrib');
    const rows = logger.getTodayEvents().filter((e) => e.prayer === 'Maghrib');
    expect(rows).toHaveLength(1);
    expect(rows[0].status).toBe('RECOVERED');
  });

  it('importEvents restores history and skips rows it already has', () => {
    seedPlayed('Fajr');
    const today = logger.getEvent('Fajr').date;
    const added = logger.importEvents([
      { date: '2026-12-01', prayer: 'Fajr', status: 'PLAYED' },
      { date: '2026-12-01', prayer: 'Isha', status: 'PLAYED' },
      { date: today, prayer: 'Fajr', status: 'FAILED' }, // already present: kept as is
      { prayer: 'Asr' }, // malformed: skipped
    ]);
    expect(added).toBe(2);
    expect(logger.getEvent('Fajr').status).toBe('PLAYED');
    expect(logger.getAllEvents()).toHaveLength(3);
  });

  it('carries each prayer\'s failure reason into the daily summary (dashboard cells)', () => {
    logger.startEvent('Fajr', '05:57');
    logger.recordFailed('Fajr', 'DISK_FULL');
    logger.startEvent('Isha', '18:09');
    logger.recordCompleted('Isha');
    const date = logger.getEvent('Fajr').date;
    const { prayers } = logger.getDailyStats(date);
    expect(prayers.Fajr).toMatchObject({ status: 'FAILED', failureReason: 'DISK_FULL' });
    expect(prayers.Isha).toMatchObject({ status: 'PLAYED', failureReason: null });
  });
});
