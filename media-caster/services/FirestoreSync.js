const fs = require('fs');
const PrayerScheduleStore = require('./PrayerScheduleStore');
const DEBOUNCE_MS = 30000; // Min 30s between Firestore writes to conserve Pi CPU
const WRITE_TIMEOUT_MS = 15000;

const PRAYER_NAMES = ['Fajr', 'Dhuhr', 'Asr', 'Maghrib', 'Isha'];

function stripUndefined(obj) {
  if (obj === null || typeof obj !== 'object') return obj;
  if (Array.isArray(obj)) return obj.map(stripUndefined);
  const clean = {};
  for (const [k, v] of Object.entries(obj)) {
    if (v === undefined) continue;
    clean[k] = typeof v === 'object' && v !== null ? stripUndefined(v) : v;
  }
  return clean;
}

class FirestoreSync {
  /**
   * Parse Aladhan `annual_schedule` day entry timings into HH:mm (24h) strings.
   * @param {object|null} todayEntry — one day from calendarByCity annual payload
   * @returns {Record<string, string>}
   */
  /** Top-level Firestore fields `st_Fajr` … `st_Isha` (avoids nested-map merge/client quirks). */
  static flattenScheduleFields(times) {
    const flat = {};
    for (const p of PRAYER_NAMES) {
      if (times[p]) flat[`st_${p}`] = times[p];
    }
    return flat;
  }

  static extractPrayerTimesHHmm(todayEntry) {
    const times = {};
    if (!todayEntry || !todayEntry.timings) return times;
    for (const p of PRAYER_NAMES) {
      const raw = todayEntry.timings[p];
      if (raw == null) continue;
      const token = String(raw).trim().split(/\s+/)[0];
      // Minutes may be one or two digits from some API responses (e.g. 21:5).
      const m = token.match(/^(\d{1,2}):(\d{1,2})/);
      if (!m) continue;
      const hh = String(Math.max(0, Math.min(23, parseInt(m[1], 10)))).padStart(2, '0');
      const mm = String(Math.max(0, Math.min(59, parseInt(m[2], 10)))).padStart(2, '0');
      times[p] = `${hh}:${mm}`;
    }
    return times;
  }

  constructor(serviceKeyBase64, timezone, scheduleFilePath) {
    this._serviceKeyBase64 = serviceKeyBase64;
    this._timezone = timezone;
    this._scheduleFilePath = scheduleFilePath || PrayerScheduleStore.resolvePath();
    this._db = null; // Lazy: firebase-admin loaded only on first write
    this._pendingTimer = null;
    this._pendingPayload = null;
    this._lastWriteMs = 0;
  }

  _resolveScheduleEntryForLuxonDate(dt) {
    try {
      if (!fs.existsSync(this._scheduleFilePath)) return null;
      const annualData = JSON.parse(fs.readFileSync(this._scheduleFilePath, 'utf8'));
      const monthData = annualData?.data?.[dt.month.toString()];
      if (!Array.isArray(monthData)) return null;
      return monthData.find((d) => parseInt(d?.date?.gregorian?.day, 10) === dt.day) || null;
    } catch {
      return null;
    }
  }

  _getScheduledTimesForISODate(isoDate) {
    const { DateTime } = require('luxon');
    const dt = DateTime.fromISO(isoDate, { zone: this._timezone });
    if (!dt.isValid) return {};
    const entry = this._resolveScheduleEntryForLuxonDate(dt);
    return FirestoreSync.extractPrayerTimesHHmm(entry);
  }

  /**
   * Writes meta/prayerSchedule and merges scheduledTimes onto dailyMetrics/{date}
   * so the dashboard shows all HH:mm even before every prayer has logged an event.
   */
  /** For health/debug: how many prayer HH:mm values resolve from disk for a given YYYY-MM-DD. */
  scheduleSummaryForDate(isoDate) {
    const times = this._getScheduledTimesForISODate(isoDate);
    return { date: isoDate, prayersScheduled: Object.keys(times).length, times };
  }

  async ensureTodayScheduleOnFirestore(isoDate) {
    const times = this._getScheduledTimesForISODate(isoDate);
    if (Object.keys(times).length === 0) {
      console.warn(`[FirestoreSync] No schedule times in file for ${isoDate}`);
      return false;
    }
    const db = this._initFirestore();
    if (!db) return false;
    try {
      await this.publishPrayerSchedule(isoDate, times);
      const flat = FirestoreSync.flattenScheduleFields(times);
      await db.collection('dailyMetrics').doc(isoDate).set(
        {
          date: isoDate,
          scheduledTimes: times,
          scheduleUpdatedAt: new Date().toISOString(),
          ...flat,
        },
        { merge: true },
      );
      return true;
    } catch (e) {
      console.error(`[FirestoreSync] ensureTodayScheduleOnFirestore failed: ${e.message}`);
      return false;
    }
  }

  /**
   * Publish next-day prayer schedule to Firestore so the dashboard countdown
   * timer can bridge Isha → next-day Fajr without waiting for midnight.
   *
   * Called at Maghrib+5min. Reads from the local annual_schedule.json
   * (no external API call). Merges a `nextDay` field onto the existing
   * meta/prayerSchedule document and pre-populates dailyMetrics/{tomorrow}.
   *
   * @param {string} tomorrowIsoDate — YYYY-MM-DD for the next day
   * @returns {Promise<boolean>} true if published successfully
   */
  async ensureNextDayScheduleOnFirestore(tomorrowIsoDate) {
    const times = this._getScheduledTimesForISODate(tomorrowIsoDate);
    if (Object.keys(times).length === 0) {
      console.warn(`[FirestoreSync] No schedule times in file for next day ${tomorrowIsoDate}`);
      return false;
    }
    const db = this._initFirestore();
    if (!db) return false;
    try {
      // Merge nextDay onto the existing prayerSchedule document (preserves today's times)
      await db.collection('meta').doc('prayerSchedule').set(
        {
          nextDay: {
            date: tomorrowIsoDate,
            times: times,
          },
          updatedAt: new Date().toISOString(),
        },
        { merge: true },
      );

      // Pre-populate dailyMetrics for tomorrow with scheduled times
      const flat = FirestoreSync.flattenScheduleFields(times);
      await db.collection('dailyMetrics').doc(tomorrowIsoDate).set(
        {
          date: tomorrowIsoDate,
          scheduledTimes: times,
          scheduleUpdatedAt: new Date().toISOString(),
          ...flat,
        },
        { merge: true },
      );

      console.log(`[FirestoreSync] Next-day schedule published for ${tomorrowIsoDate}`);
      return true;
    } catch (e) {
      console.error(`[FirestoreSync] ensureNextDayScheduleOnFirestore failed: ${e.message}`);
      return false;
    }
  }

  /**
   * Publishes tomorrow's schedule (meta/prayerSchedule.nextDay) at today's
   * Maghrib + 5 min, read from the schedule cache: right away once that has
   * passed or when today has no Maghrib, otherwise from a job armed for it.
   * Each call cancels the job an earlier call armed, so calling it again after
   * a revalidation moved Maghrib re-arms the publish for the new time.
   * Resolves the DateTime the job is armed for, or null when it published now.
   */
  async scheduleNextDayPublish(now) {
    const { DateTime } = require('luxon');
    const schedule = require('./JobScheduler');
    const at = now || DateTime.now().setZone(this._timezone);
    const tomorrowIso = at.plus({ days: 1 }).toISODate();
    if (this._nextDayPublishJob) this._nextDayPublishJob.cancel();
    this._nextDayPublishJob = null;

    const maghrib = this._getScheduledTimesForISODate(at.toISODate()).Maghrib;
    if (maghrib) {
      const [hour, minute] = maghrib.split(':').map(Number);
      const publishAt = at.set({ hour, minute, second: 0, millisecond: 0 }).plus({ minutes: 5 });
      if (publishAt > at) {
        const job = schedule.scheduleJob(publishAt.toJSDate(), () => {
          if (this._nextDayPublishJob === job) this._nextDayPublishJob = null;
          this.ensureNextDayScheduleOnFirestore(tomorrowIso).catch((e) => {
            console.error(`[FirestoreSync] Next-day publish failed: ${e.message}`);
          });
        });
        if (job) {
          this._nextDayPublishJob = job;
          console.log(`📅 Scheduled next-day schedule publish for ${publishAt.toFormat('HH:mm:ss')}`);
          return publishAt;
        }
      }
    }
    await this.ensureNextDayScheduleOnFirestore(tomorrowIso);
    return null;
  }

  /**
   * A revalidation moved today's times: re-publish them, then re-arm the
   * Maghrib+5 next-day publish for the new Maghrib. The today publish replaces
   * meta/prayerSchedule wholesale, dropping the nextDay field, so nextDay is
   * re-added right away when the new Maghrib+5 has passed. Resolves the today
   * publish's result.
   */
  async republishTodaySchedule(now) {
    const { DateTime } = require('luxon');
    const at = now || DateTime.now().setZone(this._timezone);
    const ok = await this.ensureTodayScheduleOnFirestore(at.toISODate());
    await this.scheduleNextDayPublish(at);
    return ok;
  }

  _initFirestore() {
    if (this._db) return this._db;
    if (!this._serviceKeyBase64) {
      console.warn('[FirestoreSync] No FIREBASE_SERVICE_KEY set, sync disabled.');
      return null;
    }
    try {
      const admin = require('firebase-admin');
      const credentials = JSON.parse(
        Buffer.from(this._serviceKeyBase64, 'base64').toString('utf8'),
      );
      if (!admin.apps.length) {
        admin.initializeApp({
          credential: admin.credential.cert(credentials),
          projectId: credentials.project_id,
        });
      }
      this._db = admin.firestore();
      console.log('[FirestoreSync] Firestore initialized for project: ' + credentials.project_id);
      return this._db;
    } catch (e) {
      console.error('[FirestoreSync] Init failed:', e.message);
      return null;
    }
  }

  /**
   * Sync today's metrics to Firestore. Debounced to avoid hammering
   * the network on rapid successive prayer events.
   */
  syncNow(playbackLogger) {
    const payload = { logger: playbackLogger, requestedAt: Date.now() };
    const elapsed = Date.now() - this._lastWriteMs;

    if (elapsed < DEBOUNCE_MS) {
      // Debounce: schedule for later, replacing any pending timer
      this._pendingPayload = payload;
      if (!this._pendingTimer) {
        const waitMs = DEBOUNCE_MS - elapsed + 500;
        this._pendingTimer = setTimeout(() => {
          this._pendingTimer = null;
          if (this._pendingPayload) {
            this._doSync(this._pendingPayload.logger);
            this._pendingPayload = null;
          }
        }, waitMs);
      }
      return;
    }

    this._doSync(playbackLogger);
  }

  async _doSync(logger) {
    try {
      const { DateTime } = require('luxon');
      const today = DateTime.now().setZone(this._timezone).toISODate();
      await this.ensureTodayScheduleOnFirestore(today);
      await this.syncDate(logger, today, { updateLatest: true });
      this._lastWriteMs = Date.now();
    } catch (e) {
      console.error(`[FirestoreSync] Sync failed: ${e.message}`);
    }
  }

  async _writeDay(db, date, summary, events, { updateLatest = true } = {}) {
    const batch = db.batch();
    const scheduledTimes = this._getScheduledTimesForISODate(date);
    const flatSchedule = FirestoreSync.flattenScheduleFields(scheduledTimes);
    const metricsDoc = stripUndefined({
      ...summary,
      date,
      updatedAt: new Date().toISOString(),
      ...(Object.keys(scheduledTimes).length > 0 ? { scheduledTimes, ...flatSchedule } : {}),
    });

    batch.set(db.collection('dailyMetrics').doc(date), metricsDoc, { merge: true });

    batch.set(db.collection('dailyEvents').doc(date), stripUndefined({
      events,
      date,
      updatedAt: new Date().toISOString(),
    }));

    if (updateLatest) {
      batch.set(db.collection('meta').doc('latest'), stripUndefined({
        date,
        summary,
        events,
        uploadedAt: new Date().toISOString(),
      }));
    }

    await batch.commit();
  }

  async syncDate(logger, date, { updateLatest = false, allowEmpty = false } = {}) {
    const db = this._initFirestore();
    if (!db) return false;

    const summary = logger.getDailyStats(date);
    const events = logger.getDateRange(date, date);
    if (!allowEmpty && events.length === 0 && (!summary || !summary.total || summary.total === 0)) {
      console.log(`[FirestoreSync] Skip ${date}: no events to sync`);
      return false;
    }

    const writePromise = this._writeDay(db, date, summary, events, { updateLatest });
    const timeout = new Promise((_, reject) =>
      setTimeout(() => reject(new Error('Firestore write timeout')), WRITE_TIMEOUT_MS),
    );

    await Promise.race([writePromise, timeout]);
    console.log(`[FirestoreSync] Synced ${date}: ${events.length} events`);
    return true;
  }

  async backfillRecentDays(logger, days = 7) {
    const { DateTime } = require('luxon');
    const now = DateTime.now().setZone(this._timezone);
    let syncedCount = 0;
    for (let i = 0; i < days; i++) {
      const date = now.minus({ days: i }).toISODate();
      try {
        const synced = await this.syncDate(logger, date, { updateLatest: false });
        if (synced) syncedCount++;
      } catch (e) {
        console.error(`[FirestoreSync] Backfill failed for ${date}: ${e.message}`);
      }
    }
    console.log(`[FirestoreSync] Backfill complete: ${syncedCount}/${days} days synced`);
  }

  /**
   * End-of-day full sync. Bypasses debounce.
   */
  async forceSync(playbackLogger) {
    this._lastWriteMs = 0; // Reset debounce
    if (this._pendingTimer) {
      clearTimeout(this._pendingTimer);
      this._pendingTimer = null;
      this._pendingPayload = null;
    }
    await this._doSync(playbackLogger);
  }

  /**
   * Publish a privacy-gated build record to meta/build. Whitelist of allowed
   * keys is enforced here so a future refactor of BuildManager can never leak
   * commit messages, .env values, or device-identifying strings.
   */
  async publishBuildInfo(record) {
    const db = this._initFirestore();
    if (!db || !record) return false;
    const ALLOWED = [
      'currentVersion', 'currentShortSha', 'currentDeployedAt', 'currentChangePriority',
      'previousVersion', 'previousShortSha',
      'lastSuccessfulSmoke', 'lastFailure',
    ];
    const safe = {};
    for (const k of ALLOWED) {
      if (record[k] === undefined) continue;
      safe[k] = record[k];
    }
    safe.updatedAt = new Date().toISOString();
    try {
      await db.collection('meta').doc('build').set(safe, { merge: true });
      return true;
    } catch (e) {
      console.error(`[FirestoreSync] publishBuildInfo failed: ${e.message}`);
      return false;
    }
  }

  /**
   * Publish canonical prayer clock times for a calendar day (Pi timezone).
   * Lets the operations dashboard show HH:mm before any playback events exist.
   */
  async publishPrayerSchedule(date, prayerTimesHHmm) {
    const db = this._initFirestore();
    if (!db || !date) return false;
    try {
      await db.collection('meta').doc('prayerSchedule').set({
        date,
        times: prayerTimesHHmm || {},
        timezone: this._timezone,
        updatedAt: new Date().toISOString(),
      });
      return true;
    } catch (e) {
      console.error(`[FirestoreSync] publishPrayerSchedule failed: ${e.message}`);
      return false;
    }
  }

  /**
   * Publish host + Adhan health (PrayerVerifier) to meta/health so the
   * dashboard can show a failure banner. Allow-listed like publishBuildInfo,
   * and limited to codes and numbers: no hostnames, IPs or env values.
   */
  async publishHealth(record) {
    const db = this._initFirestore();
    if (!db || !record) return false;
    const ALLOWED = ['status', 'checkedAt', 'diskFreeMb', 'issues', 'lastIncident'];
    const safe = {};
    for (const k of ALLOWED) {
      if (record[k] === undefined) continue;
      safe[k] = record[k];
    }
    safe.updatedAt = new Date().toISOString();
    try {
      // Full overwrite, not merge: a merge would deep-merge lastIncident and
      // carry an earlier incident's resolvedAt into a new, unresolved one.
      await db.collection('meta').doc('health').set(stripUndefined(safe));
      return true;
    } catch (e) {
      console.error(`[FirestoreSync] publishHealth failed: ${e.message}`);
      return false;
    }
  }

  /**
   * Playback events of the last `days` days from dailyEvents, oldest first.
   * Used to rebuild a local playback log that was lost (see PlaybackLogger).
   */
  async fetchRecentEvents(days = 60) {
    const db = this._initFirestore();
    if (!db) return [];
    const { DateTime } = require('luxon');
    const since = DateTime.now().setZone(this._timezone).minus({ days }).toISODate();
    const snap = await db.collection('dailyEvents').get();
    const out = [];
    snap.forEach((doc) => {
      if (String(doc.id) < since) return;
      const data = doc.data() || {};
      for (const e of Array.isArray(data.events) ? data.events : []) {
        if (e && e.prayer) out.push({ ...e, date: e.date || doc.id });
      }
    });
    out.sort((a, b) => String(a.date).localeCompare(String(b.date)));
    return out;
  }

  /**
   * Publish the nightly dependency auto-fix outcome. Same allow-listed shape as
   * publishBuildInfo: a failed security run needs somewhere to surface other
   * than a pm2 log line nobody reads.
   */
  async publishSecurityInfo(record) {
    const db = this._initFirestore();
    if (!db || !record) return false;
    const ALLOWED = [
      'lastRunAt',
      'ok',
      'mode',
      'pushBlocked',
      'committed',
      'pushed',
      'failureReason',
      'remainingHighCritical',
      'needsHuman',
    ];
    const safe = {};
    for (const k of ALLOWED) {
      if (record[k] === undefined) continue;
      safe[k] = record[k];
    }
    safe.updatedAt = new Date().toISOString();
    try {
      await db.collection('meta').doc('security').set(safe, { merge: true });
      return true;
    } catch (e) {
      console.error(`[FirestoreSync] publishSecurityInfo failed: ${e.message}`);
      return false;
    }
  }
}

module.exports = FirestoreSync;
