const { DateTime } = require('luxon');
const { RecurrenceRule, scheduleJob } = require('../services/JobScheduler');

describe('JobScheduler (croner adapter)', () => {
  const jobs = [];
  const track = (job) => {
    if (job) jobs.push(job);
    return job;
  };

  afterEach(() => {
    while (jobs.length) {
      const job = jobs.pop();
      try {
        job.cancel();
      } catch {
        /* ignore */
      }
    }
    jest.useRealTimers();
  });

  test('schedules a future Date and fires once, then returns null nextInvocation', () => {
    jest.useFakeTimers({ now: Date.parse('2026-10-02T15:00:00Z'), doNotFake: ['nextTick'] });
    const fn = jest.fn();
    const target = new Date(Date.now() + 5000);
    const job = track(scheduleJob(target, fn));

    expect(job).not.toBeNull();
    expect(job.nextInvocation().toDate().getTime()).toBe(target.getTime());
    expect(job.nextInvocation().toISOString()).toBe(target.toISOString());

    jest.advanceTimersByTime(4999);
    expect(fn).not.toHaveBeenCalled();

    jest.advanceTimersByTime(1);
    expect(fn).toHaveBeenCalledTimes(1);
    expect(job.nextInvocation()).toBeNull();
  });

  test('returns null for past or invalid Dates', () => {
    jest.useFakeTimers({ now: Date.parse('2026-10-02T15:00:00Z'), doNotFake: ['nextTick'] });
    expect(scheduleJob(new Date(Date.now() - 1), jest.fn())).toBeNull();
    expect(scheduleJob(new Date(Date.now()), jest.fn())).toBeNull();
    expect(scheduleJob(new Date('invalid'), jest.fn())).toBeNull();
  });

  test('cancel stops a scheduled Date job and clears nextInvocation', () => {
    jest.useFakeTimers({ now: Date.parse('2026-10-02T15:00:00Z'), doNotFake: ['nextTick'] });
    const fn = jest.fn();
    const job = track(scheduleJob(new Date(Date.now() + 10000), fn));

    expect(job.cancel()).toBe(true);
    expect(job.nextInvocation()).toBeNull();

    jest.advanceTimersByTime(20000);
    expect(fn).not.toHaveBeenCalled();
  });

  test('schedules RecurrenceRule in the specified timezone and fires at that instant', () => {
    // 2026-10-02T14:00:00Z is 07:00 PDT in America/Los_Angeles
    jest.useFakeTimers({ now: Date.parse('2026-10-02T14:00:00Z'), doNotFake: ['nextTick'] });
    const fn = jest.fn();
    const rule = new RecurrenceRule();
    rule.hour = 8;
    rule.minute = 30;
    rule.tz = 'America/Los_Angeles';

    const job = track(scheduleJob(rule, fn));
    const expected = DateTime.fromISO('2026-10-02T08:30:00', { zone: 'America/Los_Angeles' });
    expect(job.nextInvocation().toDate().toISOString()).toBe(expected.toJSDate().toISOString());

    jest.advanceTimersByTime(90 * 60 * 1000);
    expect(fn).toHaveBeenCalledTimes(1);
  });

  test('schedules cron expressions', () => {
    jest.useFakeTimers({ now: Date.parse('2026-10-02T14:00:00Z'), doNotFake: ['nextTick'] });
    const fn = jest.fn();
    const job = track(scheduleJob('55 23 * * *', fn));
    expect(job.nextInvocation()).not.toBeNull();
    expect(job.nextInvocation().toDate()).toBeInstanceOf(Date);
  });

  test('throws TypeError for missing callback or invalid spec', () => {
    expect(() => scheduleJob('0 0 * * *', null)).toThrow(TypeError);
    expect(() => scheduleJob(12345, jest.fn())).toThrow(TypeError);
  });
});
