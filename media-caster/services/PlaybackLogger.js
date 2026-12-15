const fs = require('fs');
const path = require('path');
const { DateTime } = require('luxon');

const MAX_FILE_SIZE = 1024 * 1024; // 1 MB rotation threshold

/**
 * Writes `content` to `filePath` via a temp file and rename, so a failed write
 * (ENOSPC, crash) leaves the previous file intact. A plain writeFileSync
 * truncates first: on 2026-12-14 a full disk turned playback_log.json and
 * build-info.json into 0-byte files and wiped 129 days of local history.
 */
function atomicWriteFileSync(filePath, content) {
  const tmp = `${filePath}.${process.pid}.tmp`;
  try {
    fs.writeFileSync(tmp, content);
    fs.renameSync(tmp, filePath);
  } catch (e) {
    try { fs.unlinkSync(tmp); } catch (_) { /* tmp may not exist */ }
    throw e;
  }
}

class PlaybackLogger {
  constructor(dataDir, timezone = 'America/Los_Angeles') {
    this.dataDir = dataDir;
    this.timezone = timezone;
    this.logFilePath = path.join(dataDir, 'playback_log.json');
    this.pendingEvents = new Map(); // key: "YYYY-MM-DD:Prayer" -> partial event
    // Finalized records not yet on disk (a write failed), keyed "date:prayer"
    // (prayer lower-cased). Queries include them, so the verifier and the
    // Firestore sync still see a failure that the disk could not take.
    this._unflushed = new Map();
    // { code, message, at } of the last failed write, null once a write succeeds.
    this.lastWriteError = null;

    // Never throw from the constructor: boot.js builds this at module load, so
    // a full disk here would crash-loop the whole caster before any prayer.
    try {
      fs.mkdirSync(dataDir, { recursive: true });
      this._ensureFile();
    } catch (e) {
      this._noteWriteError(e);
      console.error(`[PlaybackLogger] Could not initialise ${this.logFilePath}: ${e.message}`);
    }
  }

  _ensureFile() {
    if (!fs.existsSync(this.logFilePath)) {
      atomicWriteFileSync(this.logFilePath, JSON.stringify({ version: 1, events: [] }, null, 2));
    }
  }

  /**
   * Reads the persisted log. An unreadable file is set aside (when it has
   * content) rather than overwritten, and the caller gets an empty log; the
   * next successful write replaces it.
   */
  _readLog() {
    let raw;
    try {
      raw = fs.readFileSync(this.logFilePath, 'utf8');
    } catch {
      return { version: 1, events: [] };
    }
    try {
      const parsed = JSON.parse(raw);
      if (parsed && Array.isArray(parsed.events)) return parsed;
    } catch { /* fall through */ }
    if (raw && raw.length > 0) {
      const aside = `${this.logFilePath}.corrupt-${Date.now()}`;
      try {
        fs.renameSync(this.logFilePath, aside);
        console.error(`[PlaybackLogger] Unreadable playback log moved aside to ${path.basename(aside)}.`);
      } catch (_) { /* leave it; the next atomic write replaces it */ }
    }
    return { version: 1, events: [] };
  }

  _writeLog(data) {
    this._rotateIfNeeded();
    atomicWriteFileSync(this.logFilePath, JSON.stringify(data, null, 2));
  }

  _noteWriteError(e) {
    this.lastWriteError = {
      code: (e && e.code) || null,
      message: (e && e.message) || String(e),
      at: new Date().toISOString(),
    };
  }

  /** True when the log is empty on disk and in memory (fresh install or data loss). */
  isEmpty() {
    return this._readLog().events.length === 0 && this._unflushed.size === 0;
  }

  _rotateIfNeeded() {
    try {
      if (!fs.existsSync(this.logFilePath)) return;
      const stat = fs.statSync(this.logFilePath);
      if (stat.size < MAX_FILE_SIZE) return;

      const now = DateTime.now().setZone(this.timezone);
      const archiveName = `playback_log_${now.toFormat('yyyy-MM')}.json`;
      const archivePath = path.join(this.dataDir, archiveName);

      if (fs.existsSync(archivePath)) {
        const existing = JSON.parse(fs.readFileSync(archivePath, 'utf8'));
        const current = this._readLog();
        existing.events = existing.events.concat(current.events);
        atomicWriteFileSync(archivePath, JSON.stringify(existing, null, 2));
      } else {
        fs.copyFileSync(this.logFilePath, archivePath);
      }

      atomicWriteFileSync(this.logFilePath, JSON.stringify({ version: 1, events: [] }, null, 2));
    } catch (e) {
      console.error(`[PlaybackLogger] Rotation error: ${e.message}`);
    }
  }

  _eventKey(date, prayer) {
    return `${date}:${prayer}`;
  }

  _now() {
    return DateTime.now().setZone(this.timezone);
  }

  // --- Event Lifecycle ---

  startEvent(prayer, scheduledTime) {
    const now = this._now();
    const date = now.toISODate();
    const key = this._eventKey(date, prayer);

    this.pendingEvents.set(key, {
      date,
      prayer,
      scheduledTime: scheduledTime || null,
      triggerTime: now.toISO(),
      playbackStartTime: null,
      completedTime: null,
      status: 'PENDING',
      triggerLatencyMs: null,
      encodingDurationMs: null,
      discoveryDurationMs: null,
      prePlayDurationMs: null,
      castConnectDurationMs: null,
      castToPlayingMs: null,
      recoveryAttempts: 0,
      auditResult: null,
      failureReason: null,
      usedFallback: false,
      deviceName: null,
      cacheHit: null,
      _encodingStart: now.toMillis(),
      _discoveryStart: null,
      _prePlayStart: null,
      _castConnectStart: null,
    });

    return key;
  }

  recordEncodingComplete(prayer) {
    const key = this._eventKey(this._now().toISODate(), prayer);
    const ev = this.pendingEvents.get(key);
    if (!ev) return;
    ev.encodingDurationMs = this._now().toMillis() - ev._encodingStart;
  }

  recordEncodingFailed(prayer, reason) {
    const key = this._eventKey(this._now().toISODate(), prayer);
    const ev = this.pendingEvents.get(key);
    if (!ev) return;
    ev.encodingDurationMs = this._now().toMillis() - ev._encodingStart;
    ev.failureReason = reason;
  }

  recordDiscoveryStart(prayer) {
    const key = this._eventKey(this._now().toISODate(), prayer);
    const ev = this.pendingEvents.get(key);
    if (!ev) return;
    ev._discoveryStart = this._now().toMillis();
  }

  recordDeviceDiscovered(prayer, deviceName, { cacheHit = false } = {}) {
    const key = this._eventKey(this._now().toISODate(), prayer);
    const ev = this.pendingEvents.get(key);
    if (!ev) return;
    ev.deviceName = deviceName;
    ev.cacheHit = cacheHit;
    if (ev._discoveryStart) {
      ev.discoveryDurationMs = this._now().toMillis() - ev._discoveryStart;
    }
  }

  // Marks that the cast cache was hit but the receiver did not respond on the
  // 3s probe. Distinct from cacheHit=false (which only says "mDNS was needed").
  // Drives the adaptive skip-cache bias when staleness piles up.
  recordCacheStale(prayer, deviceName) {
    const key = this._eventKey(this._now().toISODate(), prayer);
    const ev = this.pendingEvents.get(key);
    if (!ev) return;
    ev.cacheStale = true;
    if (deviceName && !ev.deviceName) ev.deviceName = deviceName;
  }

  /**
   * Returns the count of *consecutive* recent discoveries where the cast
   * cache was tried but stale, scanning the persisted log from newest
   * backward. Resets to 0 as soon as a non-stale event is seen.
   * Used by CoreScheduler to bias toward mDNS when the cached hostname
   * has been silently unreachable for several prayers in a row.
   */
  getConsecutiveCacheStaleCount(deviceName) {
    const all = this.getAllEvents()
      .filter(e => !deviceName || e.deviceName === deviceName)
      .filter(e => e.cacheStale === true || e.cacheHit === true || e.cacheHit === false);
    let count = 0;
    for (let i = all.length - 1; i >= 0; i--) {
      const e = all[i];
      if (e.cacheStale === true) {
        count += 1;
        continue;
      }
      // Any successful cache hit, or any successful mDNS where cache wasn't even tried, breaks the streak.
      break;
    }
    return count;
  }

  recordPrePlayStart(prayer) {
    const key = this._eventKey(this._now().toISODate(), prayer);
    const ev = this.pendingEvents.get(key);
    if (!ev) return;
    ev._prePlayStart = this._now().toMillis();
  }

  recordPrePlayComplete(prayer) {
    const key = this._eventKey(this._now().toISODate(), prayer);
    const ev = this.pendingEvents.get(key);
    if (!ev || !ev._prePlayStart) return;
    ev.prePlayDurationMs = this._now().toMillis() - ev._prePlayStart;
  }

  recordCastConnectStart(prayer) {
    const key = this._eventKey(this._now().toISODate(), prayer);
    const ev = this.pendingEvents.get(key);
    if (!ev) return;
    ev._castConnectStart = this._now().toMillis();
  }

  recordCastConnectComplete(prayer) {
    const key = this._eventKey(this._now().toISODate(), prayer);
    const ev = this.pendingEvents.get(key);
    if (!ev || !ev._castConnectStart) return;
    ev.castConnectDurationMs = this._now().toMillis() - ev._castConnectStart;
  }

  // Records the observed latency from "Checkpoint 3 fired" to the cast
  // play() success callback. This is the signal the adaptive cast-lead
  // controller learns from — it approximates how far before prayer time we
  // must issue the cast for audio to land at ~T+0.
  recordCastToPlaying(prayer, ms) {
    const key = this._eventKey(this._now().toISODate(), prayer);
    const ev = this.pendingEvents.get(key);
    if (ev && typeof ms === 'number' && ms > 0) ev.castToPlayingMs = ms;
  }

  /**
   * Recommends how many ms before prayer time to fire Checkpoint 3, based on
   * the rolling p75 of recently observed cast-to-playing latencies. Falls back
   * to `defaultMs` until enough samples exist, and clamps to [min, max] so a
   * pathological outlier (e.g. a 9s triple-probe day) can't make us fire
   * absurdly early or late.
   */
  getRecommendedCastLeadMs(defaultMs = 2000, { min = 1200, max = 6000, minSamples = 3, window = 20 } = {}) {
    const samples = this.getAllEvents()
      .filter(e => typeof e.castToPlayingMs === 'number' && e.castToPlayingMs > 0)
      .slice(-window)
      .map(e => e.castToPlayingMs)
      .sort((a, b) => a - b);
    if (samples.length < minSamples) return defaultMs;
    const idx = Math.min(samples.length - 1, Math.floor(samples.length * 0.75));
    const p75 = samples[idx];
    return Math.max(min, Math.min(max, p75));
  }

  recordPlaybackStarted(prayer, scheduledTimeObj) {
    const key = this._eventKey(this._now().toISODate(), prayer);
    const ev = this.pendingEvents.get(key);
    if (!ev) return;
    const now = this._now();
    ev.playbackStartTime = now.toISO();
    if (scheduledTimeObj) {
      ev.triggerLatencyMs = now.toMillis() - scheduledTimeObj.toMillis();
    }
  }

  recordUsedFallback(prayer) {
    const key = this._eventKey(this._now().toISODate(), prayer);
    const ev = this.pendingEvents.get(key);
    if (!ev) return;
    ev.usedFallback = true;
  }

  recordCompleted(prayer) {
    const key = this._eventKey(this._now().toISODate(), prayer);
    const ev = this.pendingEvents.get(key);
    if (!ev) return;
    ev.completedTime = this._now().toISO();
    ev.status = ev.recoveryAttempts > 0 ? 'RECOVERED' : 'PLAYED';
    this._finalizeEvent(key);
  }

  recordFailed(prayer, reason) {
    const key = this._eventKey(this._now().toISODate(), prayer);
    const ev = this.pendingEvents.get(key);
    if (!ev) return;
    ev.status = 'FAILED';
    ev.failureReason = reason || ev.failureReason;
    this._finalizeEvent(key);
  }

  recordAuditResult(prayer, passed) {
    const key = this._eventKey(this._now().toISODate(), prayer);
    const ev = this.pendingEvents.get(key);
    if (ev) {
      ev.auditResult = passed ? 'PASS' : 'FAIL';
      if (!passed) ev.recoveryAttempts = (ev.recoveryAttempts || 0) + 1;
      return;
    }
    // Audit for an event already finalized: update that row (in memory or on disk).
    const today = this._now().toISODate();
    const unflushed = this._unflushed.get(this._rowKey(today, prayer));
    if (unflushed) {
      unflushed.auditResult = passed ? 'PASS' : 'FAIL';
      if (!passed) unflushed.recoveryAttempts = (unflushed.recoveryAttempts || 0) + 1;
      this.flushPending();
      return;
    }
    try {
      const log = this._readLog();
      for (let i = log.events.length - 1; i >= 0; i--) {
        if (log.events[i].date === today && log.events[i].prayer === prayer) {
          log.events[i].auditResult = passed ? 'PASS' : 'FAIL';
          if (!passed) log.events[i].recoveryAttempts = (log.events[i].recoveryAttempts || 0) + 1;
          this._writeLog(log);
          break;
        }
      }
    } catch (e) {
      this._noteWriteError(e);
      console.error(`[PlaybackLogger] Could not record the ${prayer} audit result: ${e.message}`);
    }
  }

  /**
   * Marks today's in-flight event for `prayer` as a recovery attempt, so its
   * completion is recorded as RECOVERED rather than PLAYED.
   */
  markRecoveryAttempt(prayer) {
    const ev = this.pendingEvents.get(this._eventKey(this._now().toISODate(), prayer));
    if (ev) ev.recoveryAttempts = Math.max(1, (ev.recoveryAttempts || 0) + 1);
  }

  /**
   * Records `prayer` as FAILED for today when nothing at all exists for it
   * (no in-flight event and no finalized row): a trigger that never ran, or a
   * run that died before it could log. Never overwrites an existing row.
   * Returns true when a row was written (or queued, if the disk refused it).
   */
  recordMissed(prayer, scheduledTime, reason) {
    const date = this._now().toISODate();
    if (this.pendingEvents.has(this._eventKey(date, prayer))) return false;
    if (this.getEvent(prayer, date)) return false;
    this._unflushed.set(this._rowKey(date, prayer), {
      date,
      prayer,
      scheduledTime: scheduledTime || null,
      triggerTime: null,
      playbackStartTime: null,
      completedTime: null,
      status: 'FAILED',
      triggerLatencyMs: null,
      recoveryAttempts: 0,
      auditResult: 'FAIL',
      failureReason: reason || 'MISSED',
      usedFallback: false,
      deviceName: null,
    });
    this.flushPending();
    return true;
  }

  _rowKey(date, prayer) {
    return `${date}:${String(prayer).toLowerCase()}`;
  }

  _finalizeEvent(key) {
    const ev = this.pendingEvents.get(key);
    if (!ev) return;

    // Strip internal timing fields
    const record = { ...ev };
    delete record._encodingStart;
    delete record._discoveryStart;
    delete record._prePlayStart;
    delete record._castConnectStart;

    this.pendingEvents.delete(key);
    this._unflushed.set(this._rowKey(record.date, record.prayer), record);
    // Never throws: this runs inside the cast flow, and a throw here is what
    // left today's runs stuck (activeRuns never released) on 2026-12-14.
    this.flushPending();
  }

  /**
   * Writes every finalized-but-unwritten record to disk, one canonical row per
   * (date, prayer) so duplicate triggers never create duplicate dashboard rows.
   * Returns true when nothing is left in memory. On a failed write the records
   * stay queued (queries still see them) and the error is kept in
   * lastWriteError; call again once the disk has room.
   */
  flushPending() {
    if (this._unflushed.size === 0) return true;
    try {
      const log = this._readLog();
      for (const record of this._unflushed.values()) {
        const pKey = String(record.prayer).toLowerCase();
        log.events = log.events.filter(
          e => !(e.date === record.date && String(e.prayer).toLowerCase() === pKey),
        );
        log.events.push(record);
      }
      this._writeLog(log);
      this._unflushed.clear();
      this.lastWriteError = null;
      return true;
    } catch (e) {
      this._noteWriteError(e);
      console.error(
        `[PlaybackLogger] Could not write ${this._unflushed.size} event(s) (${e.code || e.message}); kept in memory, will retry.`,
      );
      return false;
    }
  }

  /**
   * Merges `events` (e.g. restored from Firestore) into the log, skipping any
   * (date, prayer) that already has a row here or in a monthly archive.
   * Idempotent. Returns the number added.
   */
  importEvents(events) {
    if (!Array.isArray(events) || events.length === 0) return 0;
    const log = this._readLog();
    const have = new Set(this.getAllEvents().map((e) => this._rowKey(e.date, e.prayer)));
    let added = 0;
    for (const e of events) {
      if (!e || !e.date || !e.prayer) continue;
      const k = this._rowKey(e.date, e.prayer);
      if (have.has(k)) continue;
      have.add(k);
      log.events.push(e);
      added++;
    }
    if (added === 0) return 0;
    log.events.sort((a, b) => String(a.date).localeCompare(String(b.date)));
    this._writeLog(log);
    return added;
  }

  // --- Query Methods ---

  logEvent(eventData) {
    const log = this._readLog();
    log.events.push(eventData);
    this._writeLog(log);
  }

  /** Persisted rows with any unwritten records overlaid (same date + prayer replaced). */
  _currentEvents() {
    const events = this._readLog().events;
    if (this._unflushed.size === 0) return [...events];
    const merged = events.filter((e) => !this._unflushed.has(this._rowKey(e.date, e.prayer)));
    return merged.concat([...this._unflushed.values()]);
  }

  getAllEvents() {
    // Also include events from archives
    const allEvents = this._currentEvents();
    try {
      const files = fs.readdirSync(this.dataDir)
        .filter(f => f.startsWith('playback_log_') && f.endsWith('.json'))
        .sort();
      for (const file of files) {
        const archive = JSON.parse(fs.readFileSync(path.join(this.dataDir, file), 'utf8'));
        allEvents.unshift(...archive.events);
      }
    } catch { /* ignore archive read errors */ }
    return allEvents;
  }

  getTodayEvents() {
    const today = this._now().toISODate();
    return this._currentEvents().filter(e => e.date === today);
  }

  /** The finalized row for `prayer` on `date` (default today), or null. */
  getEvent(prayer, date = this._now().toISODate()) {
    const unflushed = this._unflushed.get(this._rowKey(date, prayer));
    if (unflushed) return unflushed;
    const p = String(prayer).toLowerCase();
    const rows = this._readLog().events.filter(
      (e) => e.date === date && String(e.prayer).toLowerCase() === p,
    );
    return rows.length ? rows[rows.length - 1] : null;
  }

  /** Today's in-flight (not yet finalized) event for `prayer`, or null. */
  getPendingEvent(prayer) {
    return this.pendingEvents.get(this._eventKey(this._now().toISODate(), prayer)) || null;
  }

  getDateRange(startDate, endDate) {
    const all = this.getAllEvents();
    return all.filter(e => e.date >= startDate && e.date <= endDate);
  }

  /**
   * Collapse duplicate rows for one calendar day (same prayer name case-insensitive).
   * Keeps the entry with the latest completedTime, else latest triggerTime, else last in file.
   */
  dedupeDayForDate(date) {
    const log = this._readLog();
    const others = log.events.filter(e => e.date !== date);
    const day = log.events.filter(e => e.date === date);
    const best = new Map();
    const better = (a, b) => {
      const ac = !!a.completedTime;
      const bc = !!b.completedTime;
      if (ac !== bc) return ac ? a : b;
      const al = a.triggerLatencyMs != null;
      const bl = b.triggerLatencyMs != null;
      if (al !== bl) return al ? a : b;
      const as = a.scheduledTime || '';
      const bs = b.scheduledTime || '';
      if (as.length !== bs.length) return as.length > bs.length ? a : b;
      const at = a.triggerTime || '';
      const bt = b.triggerTime || '';
      return at >= bt ? a : b;
    };
    for (const e of day) {
      const k = String(e.prayer).toLowerCase();
      const cur = best.get(k);
      if (!cur) best.set(k, e);
      else best.set(k, better(e, cur));
    }
    log.events = others.concat([...best.values()]);
    this._writeLog(log);
    return best.size;
  }

  upsertHistoricalEvent(eventData) {
    if (!eventData || !eventData.date || !eventData.prayer) {
      throw new Error('date and prayer are required');
    }
    const log = this._readLog();
    const idx = log.events.findIndex(
      e => e.date === eventData.date && String(e.prayer).toLowerCase() === String(eventData.prayer).toLowerCase(),
    );
    if (idx >= 0) {
      log.events[idx] = { ...log.events[idx], ...eventData };
    } else {
      log.events.push(eventData);
    }
    this._writeLog(log);
  }

  getDailyStats(date) {
    const events = this.getAllEvents().filter(e => e.date === date);
    return this._computeStats(events, date);
  }

  _computeStats(events, label) {
    const total = events.length;
    const played = events.filter(e => e.status === 'PLAYED').length;
    const recovered = events.filter(e => e.status === 'RECOVERED').length;
    const failed = events.filter(e => e.status === 'FAILED').length;
    const pending = events.filter(e => e.status === 'PENDING').length;

    const successCount = played + recovered;
    const successRate = total > 0 ? Math.round((successCount / total) * 10000) / 100 : null;
    const recoveryRate = (recovered + failed) > 0
      ? Math.round((recovered / (recovered + failed)) * 10000) / 100
      : null;

    const latencies = events
      .filter(e => e.triggerLatencyMs != null)
      .map(e => e.triggerLatencyMs)
      .sort((a, b) => a - b);
    const avgLatency = latencies.length > 0
      ? Math.round(latencies.reduce((s, v) => s + v, 0) / latencies.length)
      : null;
    const p95Latency = latencies.length > 0
      ? latencies[Math.floor(latencies.length * 0.95)]
      : null;

    const encodingDurations = events
      .filter(e => e.encodingDurationMs != null)
      .map(e => e.encodingDurationMs);
    const avgEncoding = encodingDurations.length > 0
      ? Math.round(encodingDurations.reduce((s, v) => s + v, 0) / encodingDurations.length)
      : null;

    const discoveryDurations = events
      .filter(e => e.discoveryDurationMs != null)
      .map(e => e.discoveryDurationMs);
    const avgDiscovery = discoveryDurations.length > 0
      ? Math.round(discoveryDurations.reduce((s, v) => s + v, 0) / discoveryDurations.length)
      : null;

    const prePlayDurations = events
      .filter(e => e.prePlayDurationMs != null)
      .map(e => e.prePlayDurationMs);
    const avgPrePlay = prePlayDurations.length > 0
      ? Math.round(prePlayDurations.reduce((s, v) => s + v, 0) / prePlayDurations.length)
      : null;

    const castConnectDurations = events
      .filter(e => e.castConnectDurationMs != null)
      .map(e => e.castConnectDurationMs);
    const avgCastConnect = castConnectDurations.length > 0
      ? Math.round(castConnectDurations.reduce((s, v) => s + v, 0) / castConnectDurations.length)
      : null;

    const fallbackCount = events.filter(e => e.usedFallback).length;

    const failureBreakdown = {};
    events.filter(e => e.failureReason).forEach(e => {
      failureBreakdown[e.failureReason] = (failureBreakdown[e.failureReason] || 0) + 1;
    });

    const prayers = {};
    for (const e of events) {
      prayers[e.prayer] = {
        status: e.status,
        scheduledTime: e.scheduledTime,
        playbackStartTime: e.playbackStartTime,
        triggerLatencyMs: e.triggerLatencyMs,
        discoveryDurationMs: e.discoveryDurationMs,
        prePlayDurationMs: e.prePlayDurationMs,
        castConnectDurationMs: e.castConnectDurationMs,
        cacheHit: e.cacheHit,
        auditResult: e.auditResult,
        usedFallback: e.usedFallback,
        // The dashboard's failed cell prints this (e.g. DISK_FULL); without it
        // a failed prayer showed only a red ✗ with no cause.
        failureReason: e.failureReason || null,
      };
    }

    return {
      label,
      total,
      played,
      recovered,
      failed,
      pending,
      successRate,
      recoveryRate,
      avgLatencyMs: avgLatency,
      p95LatencyMs: p95Latency,
      avgEncodingMs: avgEncoding,
      avgDiscoveryMs: avgDiscovery,
      avgPrePlayMs: avgPrePlay,
      avgCastConnectMs: avgCastConnect,
      fallbackCount,
      failureBreakdown,
      prayers,
    };
  }

  getDailySummary() {
    const today = this._now().toISODate();
    const stats = this.getDailyStats(today);
    stats.uploadedAt = this._now().toISO();
    return stats;
  }

  getMultiDaySummary(days) {
    const now = this._now();
    const endDate = now.toISODate();
    const startDate = now.minus({ days: days - 1 }).toISODate();
    const events = this.getDateRange(startDate, endDate);

    const byDate = {};
    for (const e of events) {
      if (!byDate[e.date]) byDate[e.date] = [];
      byDate[e.date].push(e);
    }

    const dailyStats = [];
    for (let i = 0; i < days; i++) {
      const date = now.minus({ days: i }).toISODate();
      const dayEvents = byDate[date] || [];
      dailyStats.unshift(this._computeStats(dayEvents, date));
    }

    // Compute streak: consecutive days with 100% success
    let streak = 0;
    for (let i = dailyStats.length - 1; i >= 0; i--) {
      if (dailyStats[i].total > 0 && dailyStats[i].successRate === 100) streak++;
      else if (dailyStats[i].total > 0) break;
    }

    const allInRange = this._computeStats(events, `${startDate} to ${endDate}`);
    allInRange.dailyStats = dailyStats;
    allInRange.streak = streak;
    allInRange.startDate = startDate;
    allInRange.endDate = endDate;

    return allInRange;
  }
}

module.exports = PlaybackLogger;
