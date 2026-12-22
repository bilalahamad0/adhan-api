'use strict';

const { Cron } = require('croner');

/**
 * Drop-in replacement for node-schedule's RecurrenceRule backed by croner.
 */
class RecurrenceRule {
  constructor() {
    this.second = 0;
    this.minute = null;
    this.hour = null;
    this.date = null;
    this.month = null;
    this.dayOfWeek = null;
    this.tz = undefined;
  }
}

function fieldValue(val, offset = 0) {
  if (val == null) return '*';
  if (Array.isArray(val)) return val.map((v) => Number(v) + offset).join(',');
  return String(Number(val) + offset);
}

function ruleToCronPattern(rule) {
  return [
    fieldValue(rule.second),
    fieldValue(rule.minute),
    fieldValue(rule.hour),
    fieldValue(rule.date),
    fieldValue(rule.month, 1),
    fieldValue(rule.dayOfWeek),
  ].join(' ');
}

function wrapCronJob(cronJob) {
  return {
    cancel() {
      cronJob.stop();
      return true;
    },
    nextInvocation() {
      const next = cronJob.nextRun();
      if (!next) return null;
      // Attach toDate() on the Date instance for node-schedule CronDate compatibility.
      next.toDate = () => next;
      return next;
    },
  };
}

/**
 * Schedules a one-shot Date, a RecurrenceRule, or a cron string using croner.
 * Returns a job handle with cancel() and nextInvocation(), or null if a Date
 * is invalid or already in the past.
 */
function scheduleJob(spec, callback) {
  if (typeof callback !== 'function') {
    throw new TypeError('scheduleJob requires a callback function');
  }

  if (spec instanceof Date) {
    if (Number.isNaN(spec.getTime()) || spec.getTime() <= Date.now()) {
      return null;
    }
    const job = new Cron(spec, callback);
    if (!job.nextRun()) {
      job.stop();
      return null;
    }
    return wrapCronJob(job);
  }

  if (spec instanceof RecurrenceRule) {
    const pattern = ruleToCronPattern(spec);
    const opts = spec.tz ? { timezone: spec.tz } : {};
    return wrapCronJob(new Cron(pattern, opts, callback));
  }

  if (typeof spec === 'string') {
    return wrapCronJob(new Cron(spec, callback));
  }

  throw new TypeError('scheduleJob expects a Date, RecurrenceRule, or cron string');
}

module.exports = {
  RecurrenceRule,
  scheduleJob,
};
