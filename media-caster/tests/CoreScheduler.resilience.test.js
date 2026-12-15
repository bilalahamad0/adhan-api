// The cast path under the 2026-12-14 failure: a full disk. Each test here
// failed on the code that shipped that day.
jest.mock('fs', () => ({
  existsSync: jest.fn().mockReturnValue(true),
  readFileSync: jest.fn().mockReturnValue('{}'),
  writeFileSync: jest.fn(),
  mkdirSync: jest.fn(),
  readdirSync: jest.fn().mockReturnValue([]),
  statSync: jest.fn().mockReturnValue({ size: 1000 }),
}));

jest.mock('chromecast-api', () => jest.fn().mockImplementation(() => ({ on: jest.fn(), destroy: jest.fn() })));
jest.mock('ip', () => ({ address: jest.fn().mockReturnValue('10.0.0.100') }));
jest.mock('canvas', () => ({
  createCanvas: jest.fn(() => ({
    getContext: jest.fn(() => ({
      fillRect: jest.fn(), fillStyle: '', font: '', fillText: jest.fn(),
      measureText: jest.fn().mockReturnValue({ width: 100 }),
      drawImage: jest.fn(), textBaseline: '', textAlign: '',
      globalAlpha: 1, shadowColor: '', shadowBlur: 0, shadowOffsetX: 0, shadowOffsetY: 0,
      strokeStyle: '', lineWidth: 1,
      save: jest.fn(), restore: jest.fn(), beginPath: jest.fn(), arc: jest.fn(),
      fill: jest.fn(), stroke: jest.fn(), moveTo: jest.fn(), lineTo: jest.fn(),
      closePath: jest.fn(), quadraticCurveTo: jest.fn(), bezierCurveTo: jest.fn(),
      rect: jest.fn(), ellipse: jest.fn(), clip: jest.fn(), setLineDash: jest.fn(), roundRect: jest.fn(),
      createLinearGradient: jest.fn(() => ({ addColorStop: jest.fn() })),
      createRadialGradient: jest.fn(() => ({ addColorStop: jest.fn() })),
    })),
    toBuffer: jest.fn().mockReturnValue(Buffer.from('image')),
  })),
  loadImage: jest.fn().mockResolvedValue({ width: 1280, height: 800 }),
  registerFont: jest.fn(),
}));
jest.mock('axios', () => ({ get: jest.fn().mockResolvedValue({ data: {} }) }));

const fs = require('fs');
const { DateTime } = require('luxon');
const CoreScheduler = require('../services/CoreScheduler');

const enospc = () => Object.assign(new Error('ENOSPC: no space left on device, write'), { code: 'ENOSPC' });

/** A playback logger whose every method is a jest.fn (plus overrides). */
function fakeLogger(overrides = {}) {
  const target = { dataDir: '/tmp/adhan-test-data', ...overrides };
  return new Proxy(target, {
    get(t, k) {
      if (!(k in t)) t[k] = jest.fn();
      return t[k];
    },
  });
}

describe('CoreScheduler cast path on a full disk', () => {
  let scheduler;
  let fakeMedia;
  let device;
  let logger;
  const savedTvIp = process.env.TV_IP;

  beforeEach(() => {
    jest.clearAllMocks();
    jest.spyOn(console, 'log').mockImplementation(() => {});
    jest.spyOn(console, 'warn').mockImplementation(() => {});
    delete process.env.TV_IP;
    fs.existsSync.mockReturnValue(true);
    fs.writeFileSync.mockImplementation(() => {});

    fakeMedia = {
      encodeVideoFromImageAndAudio: jest.fn().mockReturnValue({ promise: Promise.resolve('x.mp4'), abort: jest.fn() }),
      getMediaDuration: jest.fn().mockResolvedValue(120),
    };
    device = {
      friendlyName: 'Google Display',
      getReceiverStatus: jest.fn((cb) => cb(null, { volume: { level: 0.5 } })),
      setVolume: jest.fn((v, cb) => cb && cb()),
      // Captures the media and never calls back: the test only needs the URL.
      play: jest.fn(),
      on: jest.fn(),
      removeListener: jest.fn(),
    };
    logger = fakeLogger();
    const config = {
      serverPort: 3001,
      timezone: 'America/Los_Angeles',
      device: { name: 'Google Display', targetVolume: 0.55 },
      location: { city: 'X', country: 'US', method: 2 },
      audio: { fajrCurrent: 'fajr', regularCurrent: 'generic_3' },
    };
    scheduler = new CoreScheduler(config, { isActuallyOn: jest.fn() }, fakeMedia, null, 'dummy.json', logger, null);
    scheduler.log = jest.fn();
    scheduler.discoverDeviceByName = jest.fn().mockResolvedValue(device);
  });

  afterEach(() => {
    console.log.mockRestore();
    console.warn.mockRestore();
    if (savedTvIp === undefined) delete process.env.TV_IP; else process.env.TV_IP = savedTvIp;
    (scheduler._scheduledJobs || []).forEach((j) => { try { j.cancel(); } catch (_) { /* ignore */ } });
  });

  const castUrl = () => device.play.mock.calls[0][0].url;

  it('casts the pre-rendered fallback when the dashboard write hits ENOSPC', async () => {
    fs.writeFileSync.mockImplementation((p) => {
      if (String(p).endsWith('current_dashboard.jpg')) throw enospc();
    });
    await scheduler.executePreFlightAndCast('Fajr', 'fajr.mp3', null);

    expect(device.play).toHaveBeenCalledTimes(1);
    expect(castUrl()).toContain('/images/fallback_adhan.mp4');
    expect(logger.recordEncodingFailed).toHaveBeenCalledWith('Fajr', 'DISK_FULL');
    expect(logger.recordUsedFallback).toHaveBeenCalledWith('Fajr');
    expect(logger.recordFailed).not.toHaveBeenCalled();
  });

  // The old code set 'RECOVERING' and then 'WAITING' before choosing the URL,
  // so the "Smart Reset" fallback was logged but never cast.
  it('really casts the fallback after a SMART_RECOVERY (corrupt audio)', async () => {
    fakeMedia.getMediaDuration.mockResolvedValue(5);
    await scheduler.executePreFlightAndCast('Isha', 'generic_3.mp3', null);
    expect(castUrl()).toContain('/images/fallback_adhan.mp4');
    expect(fakeMedia.encodeVideoFromImageAndAudio).not.toHaveBeenCalled();
  });

  it('casts the generated video when generation succeeds', async () => {
    await scheduler.executePreFlightAndCast('Isha', 'generic_3.mp3', null);
    expect(castUrl()).toContain('/images/generated/isha.mp4');
  });

  it('releases the run and records the failure when the fallback is missing too', async () => {
    fs.writeFileSync.mockImplementation((p) => {
      if (String(p).endsWith('current_dashboard.jpg')) throw enospc();
    });
    fs.existsSync.mockImplementation((p) => !String(p).endsWith('fallback_adhan.mp4'));
    await scheduler.executePreFlightAndCast('Dhuhr', 'generic_3.mp3', null);

    expect(device.play).not.toHaveBeenCalled();
    expect(scheduler.activeRuns.has('Dhuhr')).toBe(false);
    expect(logger.recordFailed).toHaveBeenCalledWith('Dhuhr', 'DISK_FULL');
  });

  it('never leaves a run stuck in activeRuns when the failure logger itself throws', async () => {
    fs.writeFileSync.mockImplementation((p) => {
      if (String(p).endsWith('current_dashboard.jpg')) throw enospc();
    });
    fs.existsSync.mockImplementation((p) => !String(p).endsWith('fallback_adhan.mp4'));
    logger.recordFailed = jest.fn(() => { throw enospc(); }); // the 2026-12-14 behaviour

    await expect(scheduler.executePreFlightAndCast('Asr', 'generic_3.mp3', null)).resolves.toBeUndefined();
    expect(scheduler.activeRuns.has('Asr')).toBe(false);
    expect(scheduler.sessionStatus.get('Asr')).toBe('FAILED');
    // A later run of the same prayer is not blocked as "already active".
    fs.existsSync.mockReturnValue(true);
    fs.writeFileSync.mockImplementation(() => {});
    logger.recordFailed = jest.fn();
    await scheduler.executePreFlightAndCast('Asr', 'generic_3.mp3', null);
    expect(device.play).toHaveBeenCalledTimes(1);
  });

  it('marks a verifier recovery cast as a recovery attempt', async () => {
    await scheduler.executePreFlightAndCast('Maghrib', 'generic_3.mp3', null, null, { recovery: true });
    expect(logger.markRecoveryAttempt).toHaveBeenCalledWith('Maghrib');
  });

  it('asks the host for disk headroom before encoding', async () => {
    const ensureHeadroom = jest.fn().mockResolvedValue({ level: 'ok' });
    scheduler.attachVerifier({ hostHealth: { ensureHeadroom }, verifyAfterMs: 180000 });
    await scheduler.executePreFlightAndCast('Isha', 'generic_3.mp3', null);
    expect(ensureHeadroom).toHaveBeenCalledTimes(1);
    expect(ensureHeadroom.mock.invocationCallOrder[0])
      .toBeLessThan(fakeMedia.encodeVideoFromImageAndAudio.mock.invocationCallOrder[0]);
  });

  it('arms one post-adhan verify job per upcoming prayer when a verifier is attached', () => {
    const tz = 'America/Los_Angeles';
    const tomorrow = DateTime.now().setZone(tz).plus({ days: 1 }).startOf('day');
    const entry = {
      date: { readable: 'tomorrow' },
      timings: { Fajr: '05:57', Sunrise: '07:15', Dhuhr: '12:03', Asr: '14:34', Maghrib: '16:51', Isha: '18:09' },
    };
    const now = DateTime.now().setZone(tz);
    scheduler._armToday(tomorrow, entry, { now });
    const without = scheduler._scheduledJobs.length;
    scheduler._cancelScheduledJobs();

    scheduler.attachVerifier({ verify: jest.fn(), verifyAfterMs: 180000 });
    scheduler._armToday(tomorrow, entry, { now });
    expect(scheduler._scheduledJobs.length - without).toBe(5);
    expect(scheduler.log).toHaveBeenCalledWith(expect.stringContaining('Verify: 6:00:00 AM'));
  });
});
