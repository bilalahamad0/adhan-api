/*
 * PrayerVerifier — confirms every Adhan actually played and, when it did not,
 * finds why, fixes what it can and re-casts inside the prayer window.
 *
 * Why it exists (2026-12-14): the disk filled overnight, Fajr failed to encode
 * with ENOSPC, and writing that failure threw too, so Fajr stayed "in progress"
 * all day. Dhuhr, Asr and Maghrib failed the same way. The T+30s audit saw
 * "at-risk" four times and then deferred to a retry path that never existed.
 * Nothing alerted and nothing recorded a failure, so the dashboard kept showing
 * 100% until a person noticed at the fourth miss.
 *
 * Two loops:
 *  - verify(prayer) at T+verifyAfterMs (armed by CoreScheduler._armToday):
 *      played            → done (a fallback play still gets diagnosed + fixed)
 *      in progress       → re-check later, until the window closes
 *      failed / missing / stuck → diagnose → remediate → re-cast (recovery)
 *                          → re-check; alert the phone at each step.
 *  - healthTick() every tickMs: disk headroom, writable data dir, unsaved
 *    playback rows, stuck runs, an unarmed schedule. Fixes what it can, records
 *    prayers that passed with no record at all, and alerts on what is left.
 *    This catches a filling disk days before it breaks a prayer.
 *
 * Every outcome is published to Firestore meta/health for the dashboard banner.
 */
'use strict';

const fsDefault = require('fs');
const path = require('path');
const jobScheduler = require('./JobScheduler');
const { DateTime } = require('luxon');

const PLAYING_STATES = new Set(['PLAYING', 'BUFFERING', 'DUA', 'COMPLETED']);
const SUCCESS_STATUSES = new Set(['PLAYED', 'RECOVERED']);
// A run's activeRuns slot counts as this prayer's when taken after T-40min.
const FRESH_RUN_BEFORE_MS = 40 * 60 * 1000;

const ISSUE_TEXT = {
  DISK_FULL: 'disk full',
  DISK_LOW: 'disk almost full',
  DATA_DIR_UNWRITABLE: 'data folder not writable',
  LOG_WRITE_FAILED: 'playback log could not be saved',
  STUCK_RUN: 'a cast run was stuck',
  SCHEDULE_NOT_ARMED: "today's schedule was not armed",
  AUDIO_MISSING: 'Adhan audio file missing',
  FALLBACK_MISSING: 'fallback video missing',
  DEVICE_UNREACHABLE: 'Google Display not reachable',
};

const REASON_TEXT = {
  DISK_FULL: 'disk full during encode',
  GENERATION_FAILED: 'video generation failed',
  ENCODING_TIMEOUT: 'video encode timed out',
  SHORT_VIDEO: 'encoded video too short',
  DISCOVERY_TIMEOUT: 'Google Display not found',
  CAST_ERROR: 'cast rejected by the display',
  SHORT_PLAYBACK: 'playback stopped early',
  INTERNAL_ERROR: 'cast sequence crashed',
  NOT_TRIGGERED: 'the cast never started',
  RUN_DIED: 'the cast run died',
  NO_PLAYBACK: 'playback never started',
};

const envMs = (raw, fallbackMs, unitMs = 1000) => {
  const n = parseFloat(raw);
  return Number.isFinite(n) && n > 0 ? Math.round(n * unitMs) : fallbackMs;
};

class PrayerVerifier {
  constructor({
    scheduler,
    playbackLogger = null,
    hostHealth,
    pushNotifier = null,
    firestoreSync = null,
    media = null,
    config,
    dataDir,
    repoRoot,
    audioDir,
    log = (m) => console.log(`[${new Date().toLocaleTimeString()}] ${m}`),
    exec = null,
    fs = fsDefault,
    schedule = jobScheduler,
    nowFn = null,
    verifyAfterMs = envMs(process.env.VERIFY_AFTER_SEC, 3 * 60 * 1000),
    recheckMs = envMs(process.env.VERIFY_RECHECK_SEC, 4 * 60 * 1000),
    windowMs = envMs(process.env.VERIFY_WINDOW_MIN, 20 * 60 * 1000, 60 * 1000),
    maxRecoveries = parseInt(process.env.VERIFY_MAX_RECOVERIES || '2', 10),
    stuckRunMs = envMs(process.env.VERIFY_STUCK_RUN_MIN, 25 * 60 * 1000, 60 * 1000),
    tickMs = envMs(process.env.HEALTH_TICK_MIN, 15 * 60 * 1000, 60 * 1000),
    alertCooldownMs = 6 * 60 * 60 * 1000,
  } = {}) {
    if (!scheduler) throw new Error('PrayerVerifier requires a scheduler');
    if (!hostHealth) throw new Error('PrayerVerifier requires hostHealth');
    this.scheduler = scheduler;
    this.playbackLogger = playbackLogger;
    this.hostHealth = hostHealth;
    this.pushNotifier = pushNotifier;
    this.firestoreSync = firestoreSync;
    this.media = media;
    this.config = config;
    this.dataDir = dataDir;
    this.repoRoot = repoRoot;
    this.audioDir = audioDir;
    this.log = log;
    this.exec = exec || hostHealth.exec;
    this.fs = fs;
    this.schedule = schedule;
    this.nowFn = nowFn || (() => DateTime.now().setZone(config.timezone));
    this.verifyAfterMs = verifyAfterMs;
    this.recheckMs = recheckMs;
    this.windowMs = windowMs;
    this.maxRecoveries = Number.isFinite(maxRecoveries) && maxRecoveries >= 0 ? maxRecoveries : 2;
    this.stuckRunMs = stuckRunMs;
    this.tickMs = tickMs;
    this.alertCooldownMs = alertCooldownMs;
    this.fallbackPath = path.join(repoRoot, 'images', 'fallback_adhan.mp4');

    this._statePath = path.join(dataDir, 'verifier-state.json');
    this._recoveries = new Map(); // "date:prayer" -> recovery casts fired
    this._chains = new Map(); // prayer -> pending re-check job
    this._jobs = [];
    this._tickTimer = null;
    this._ticking = false;
    this._state = this._loadState(); // { lastIncident, alertedAt: { key: iso } }
  }

  // ---------------------------------------------------------------- lifecycle

  /**
   * Restores missing playback history, runs one health tick now and then
   * every tickMs. Call once after the day's schedule is armed.
   */
  async start() {
    await this.restoreHistory();
    await this.healthTick().catch((e) => this.log(`⚠️ Health tick failed: ${e.message}`));
    if (!this._tickTimer && this.tickMs > 0) {
      this._tickTimer = setInterval(() => {
        this.healthTick().catch((e) => this.log(`⚠️ Health tick failed: ${e.message}`));
      }, this.tickMs);
      if (typeof this._tickTimer.unref === 'function') this._tickTimer.unref();
    }
  }

  stop() {
    if (this._tickTimer) clearInterval(this._tickTimer);
    this._tickTimer = null;
    this._jobs.forEach((j) => { try { j.cancel(); } catch (_) { /* ignore */ } });
    this._jobs = [];
    this._chains.clear();
  }

  /**
   * Re-imports rows Firestore has for the last `days` days that the local
   * playback log lacks (e.g. after the 2026-12-14 truncation). Idempotent:
   * existing (date, prayer) rows are never touched.
   */
  async restoreHistory(days = 90) {
    if (!this.playbackLogger || !this.firestoreSync || typeof this.firestoreSync.fetchRecentEvents !== 'function') return 0;
    try {
      const events = await this.firestoreSync.fetchRecentEvents(days);
      const added = this.playbackLogger.importEvents(events);
      if (added > 0) this.log(`♻️ Restored ${added} playback event(s) from Firestore that the local log was missing.`);
      return added;
    } catch (e) {
      this.log(`⚠️ Playback history restore failed: ${e.message}`);
      return 0;
    }
  }

  // ------------------------------------------------------------------- verify

  /**
   * Post-adhan check for `prayer`. ctx: { audioFile, scheduleTime (DateTime),
   * todayEntry }. Returns { kind, ... } for tests and logs; never throws.
   */
  async verify(prayer, ctx, attempt = 0) {
    this._chains.delete(prayer);
    const now = this.nowFn();
    const { scheduleTime } = ctx;
    const date = scheduleTime.toISODate();
    const windowEnd = scheduleTime.toMillis() + this.windowMs;
    const inWindow = now.toMillis() < windowEnd;
    const outcome = this.outcome(prayer, scheduleTime);
    this.log(`🔎 Verify ${prayer} (check ${attempt + 1}): ${outcome.kind}${outcome.reason ? ` — ${outcome.reason}` : ''}${outcome.state ? ` [${outcome.state}]` : ''}`);

    if (outcome.kind === 'played') {
      return this._onPlayed(prayer, date, outcome, ctx);
    }

    if (outcome.kind === 'in-progress' && inWindow) {
      this._scheduleRecheck(prayer, ctx, attempt + 1);
      return { kind: 'in-progress', rechecking: true };
    }

    // Failed, missing, stuck, or still not playing at the end of the window.
    const issues = await this.diagnose(prayer, outcome, { audioFile: ctx.audioFile, probeDevice: true });
    const fixes = await this.remediate(issues);
    const reason = outcome.reason || (outcome.kind === 'stuck' ? 'STUCK_RUN' : 'NO_PLAYBACK');
    this._recordFailure(prayer, scheduleTime, reason);

    const key = `${date}:${prayer}`;
    const used = this._recoveries.get(key) || 0;
    const canRetry = inWindow && used < this.maxRecoveries && !this.scheduler.activeRuns.has(prayer);
    const causeText = this._causeText(reason, issues);
    const fixText = this._fixText(fixes);

    if (canRetry) {
      this._recoveries.set(key, used + 1);
      this._openIncident({ date, prayer, outcome: 'recovering', reason, issues, fixes, recoveries: used + 1 });
      this.log(`🛠️ ${prayer} did not play (${causeText}). Auto-fix: ${fixText}. Re-casting (attempt ${used + 1}/${this.maxRecoveries}).`);
      await this._alert(`incident:${key}:attempt${used + 1}`, {
        title: `⚠️ ${prayer} Adhan did not play`,
        body: `Cause: ${causeText}. Auto-fix: ${fixText}. Re-casting now (attempt ${used + 1}/${this.maxRecoveries}).`,
        tag: `adhan-ops-${prayer.toLowerCase()}`,
      }, { once: true });
      Promise.resolve()
        .then(() => this.scheduler.executePreFlightAndCast(prayer, ctx.audioFile, scheduleTime, ctx.todayEntry || null, { recovery: true }))
        .catch((e) => this.log(`❌ Recovery cast for ${prayer} failed: ${e.message}`));
      this._scheduleRecheck(prayer, ctx, attempt + 1);
      await this._publish();
      return { kind: outcome.kind, recovering: true, issues, fixes };
    }

    // Out of window or out of attempts: final.
    if (this.scheduler.activeRuns.has(prayer)) {
      this.scheduler.releaseRun(prayer, 'FAILED');
      this._recordFailure(prayer, scheduleTime, reason);
    }
    this._openIncident({ date, prayer, outcome: 'failed', reason, issues, fixes, recoveries: used, final: true });
    this.log(`❌ ${prayer} Adhan could not be recovered (${causeText}). Fixes applied: ${fixText}.`);
    await this._alert(`incident:${key}:final`, {
      title: `❌ ${prayer} Adhan missed`,
      body: `Cause: ${causeText}. Auto-fix: ${fixText}.${used ? ` ${used} re-cast(s) did not play.` : ''}${this._hint(issues)}`,
      tag: `adhan-ops-${prayer.toLowerCase()}`,
    }, { once: true });
    await this._publish();
    return { kind: outcome.kind, final: true, issues, fixes };
  }

  async _onPlayed(prayer, date, outcome, ctx) {
    const key = `${date}:${prayer}`;
    const inc = this._state.lastIncident;
    const openForThis = inc && inc.date === date && inc.prayer === prayer && !inc.resolvedAt;
    let issues = [];
    let fixes = [];
    if (outcome.degraded) {
      issues = await this.diagnose(prayer, outcome, { audioFile: ctx.audioFile, probeDevice: false });
      fixes = await this.remediate(issues);
    }

    if (openForThis) {
      inc.outcome = 'recovered';
      inc.resolvedAt = this.nowFn().toISO();
      this._saveState();
      this.log(`✅ ${prayer} recovered after auto-fix.`);
      await this._alert(`incident:${key}:recovered`, {
        title: `✅ ${prayer} Adhan recovered`,
        body: `Played at ${this.nowFn().toFormat('h:mm a')} after auto-fix (${inc.causeText}).`,
        tag: `adhan-ops-${prayer.toLowerCase()}`,
      }, { once: true });
    } else if (outcome.degraded) {
      const reason = outcome.reason || 'GENERATION_FAILED';
      this._openIncident({ date, prayer, outcome: 'degraded', reason, issues, fixes, recoveries: 0 });
      this._state.lastIncident.resolvedAt = this.nowFn().toISO();
      this._saveState();
      this.log(`⚠️ ${prayer} played the fallback video (${this._causeText(reason, issues)}).`);
      await this._alert(`incident:${key}:degraded`, {
        title: `⚠️ ${prayer} played the backup video`,
        body: `Cause: ${this._causeText(reason, issues)}. Auto-fix: ${this._fixText(fixes)}.`,
        tag: `adhan-ops-${prayer.toLowerCase()}`,
      }, { once: true });
    } else {
      this.log(`✅ Verified: ${prayer} played.`);
    }
    await this._publish();
    return { kind: 'played', degraded: !!outcome.degraded, issues, fixes };
  }

  /**
   * What happened to `prayer` today, from the scheduler's live state and the
   * playback log. kind: played | in-progress | stuck | failed | missing.
   */
  outcome(prayer, scheduleTime) {
    const s = this.scheduler;
    const nowMs = this.nowFn().toMillis();
    const startedAt = s._runStartedAt ? s._runStartedAt.get(prayer) : null;
    const fresh = startedAt != null && startedAt >= scheduleTime.toMillis() - FRESH_RUN_BEFORE_MS;
    // sessionStatus is keyed by prayer name only, so yesterday's COMPLETED
    // would otherwise read as today's success.
    const state = fresh ? s.sessionStatus.get(prayer) : null;
    const active = s.activeRuns.has(prayer);
    const date = scheduleTime.toISODate();
    const pending = this.playbackLogger ? this.playbackLogger.getPendingEvent(prayer) : null;
    const row = this.playbackLogger ? this.playbackLogger.getEvent(prayer, date) : null;
    const current = pending || row;
    const reasonOf = (ev) => (ev && ev.failureReason) || null;

    if (state && PLAYING_STATES.has(state)) {
      return { kind: 'played', state, degraded: !!(current && current.usedFallback), reason: reasonOf(current) };
    }
    if (row && SUCCESS_STATUSES.has(row.status) && !active) {
      return { kind: 'played', state, degraded: !!row.usedFallback, reason: reasonOf(row) };
    }
    if (active) {
      const ageMs = startedAt != null ? nowMs - startedAt : Infinity;
      if (!fresh || this._runIsStuck(prayer, state, startedAt, scheduleTime, nowMs)) {
        return { kind: 'stuck', state: s.sessionStatus.get(prayer) || null, reason: 'STUCK_RUN', ageMs };
      }
      return { kind: 'in-progress', state };
    }
    if (s._pendingRetries && s._pendingRetries.has(prayer)) return { kind: 'in-progress', state: 'RETRY_PENDING' };
    if (row && row.status === 'FAILED') return { kind: 'failed', state, reason: reasonOf(row) || 'FAILED' };
    if (pending) return { kind: 'failed', state, reason: reasonOf(pending) || 'RUN_DIED' };
    if (fresh) return { kind: 'failed', state, reason: 'NO_PLAYBACK' };
    return { kind: 'missing', state: null, reason: 'NOT_TRIGGERED' };
  }

  /**
   * A run holding its slot past the point its current phase can legitimately
   * last. Each phase has a hard bound in CoreScheduler: an encode is aborted at
   * its timeout, discovery gives up after two 120s passes. A run past those
   * bounds is a zombie (a promise that never settled), not slow work.
   */
  _runIsStuck(prayer, state, startedAt, scheduleTime, nowMs) {
    if (startedAt == null) return true;
    const ageMs = nowMs - startedAt;
    if (ageMs > this.stuckRunMs) return true;
    if (state === 'GENERATING') {
      const MediaService = require('./MediaService');
      return ageMs > MediaService.getEncodingTimeoutMs(prayer) + 60 * 1000;
    }
    if (state === 'WAITING' || state === 'RECOVERING') {
      return nowMs > Math.max(scheduleTime.toMillis(), startedAt) + 7 * 60 * 1000;
    }
    return false;
  }

  // ---------------------------------------------------------------- diagnose

  /**
   * Host + pipeline checks. Each issue: { id, severity, detail, run? }.
   * probeDevice adds a short reachability probe of the Google Display.
   */
  async diagnose(prayer, outcome = {}, { audioFile = null, probeDevice = false } = {}) {
    const issues = [];
    const snap = await this.hostHealth.snapshot();
    this._lastSnapshot = snap;
    if (snap.level === 'critical') issues.push({ id: 'DISK_FULL', severity: 'critical', detail: `${snap.freeMb} MB free` });
    else if (snap.level === 'low') issues.push({ id: 'DISK_LOW', severity: 'warning', detail: `${snap.freeMb} MB free` });
    if (!snap.writable.ok && snap.writable.code !== 'ENOSPC') {
      issues.push({ id: 'DATA_DIR_UNWRITABLE', severity: 'critical', detail: snap.writable.code });
    }
    if (this.playbackLogger && this.playbackLogger.lastWriteError) {
      issues.push({ id: 'LOG_WRITE_FAILED', severity: 'warning', detail: this.playbackLogger.lastWriteError.code || 'write error' });
    }

    const nowMs = this.nowFn().toMillis();
    for (const run of this.scheduler.activeRuns) {
      const startedAt = this.scheduler._runStartedAt ? this.scheduler._runStartedAt.get(run) : null;
      const stuck = (run === prayer && outcome.kind === 'stuck')
        || startedAt == null
        || nowMs - startedAt > this.stuckRunMs;
      if (stuck) issues.push({ id: 'STUCK_RUN', severity: 'critical', detail: run, run });
    }

    const today = this.nowFn().toISODate();
    const armed = this.scheduler._armed;
    if (!this.scheduler._schedulingToday && (!armed || armed.date !== today) && this.nowFn().hour * 60 + this.nowFn().minute >= 10) {
      issues.push({ id: 'SCHEDULE_NOT_ARMED', severity: 'critical', detail: armed ? armed.date : 'none' });
    }

    if (!this.fs.existsSync(this.fallbackPath)) issues.push({ id: 'FALLBACK_MISSING', severity: 'warning', detail: 'fallback_adhan.mp4' });
    if (audioFile && this.audioDir && !this.fs.existsSync(path.join(this.audioDir, audioFile))) {
      issues.push({ id: 'AUDIO_MISSING', severity: 'critical', detail: audioFile });
    }

    if (probeDevice && !(await this._deviceReachable())) {
      issues.push({ id: 'DEVICE_UNREACHABLE', severity: 'critical', detail: this.config.device && this.config.device.name ? 'cast probe failed' : 'no device configured' });
    }
    return issues;
  }

  async _deviceReachable() {
    const s = this.scheduler;
    const name = this.config.device && this.config.device.name;
    if (!name || typeof s.discoverDeviceByName !== 'function') return true;
    const quiet = () => {};
    let device = null;
    try {
      device = await s.discoverDeviceByName(name, quiet, null, 20000);
      return !!device;
    } catch (_) {
      return false;
    } finally {
      try { if (device && typeof device.close === 'function') device.close(() => {}); } catch (_) { /* ignore */ }
    }
  }

  // --------------------------------------------------------------- remediate

  /** Applies a fix for each fixable issue; marks issue.fixed. Returns [{ id, ok, detail }]. */
  async remediate(issues) {
    const fixes = [];
    const has = (id) => issues.some((i) => i.id === id);
    const diskBound = has('DISK_FULL') || has('DISK_LOW')
      || (this.playbackLogger && this.playbackLogger.lastWriteError && this.playbackLogger.lastWriteError.code === 'ENOSPC');

    if (diskBound) {
      const r = await this.hostHealth.freeSpace({ targetMb: this.hostHealth.minFreeMb * 2 });
      const ok = r.freeMbAfter != null && r.freeMbAfter >= this.hostHealth.minFreeMb;
      fixes.push({ id: 'FREE_DISK', ok, detail: `freed ${r.freedMb ?? '?'} MB, ${r.freeMbAfter ?? '?'} MB free` });
      issues.filter((i) => i.id === 'DISK_FULL' || i.id === 'DISK_LOW').forEach((i) => { i.fixed = ok; });
    }

    if (has('LOG_WRITE_FAILED') && this.playbackLogger) {
      const ok = this.playbackLogger.flushPending();
      fixes.push({ id: 'FLUSH_PLAYBACK_LOG', ok, detail: ok ? 'saved' : 'still failing' });
      issues.filter((i) => i.id === 'LOG_WRITE_FAILED').forEach((i) => { i.fixed = ok; });
      if (ok) this._syncFirestore();
    }

    for (const issue of issues.filter((i) => i.id === 'STUCK_RUN')) {
      const ok = this.scheduler.releaseRun(issue.run, 'FAILED');
      fixes.push({ id: 'RELEASE_STUCK_RUN', ok, detail: issue.run });
      issue.fixed = ok;
    }

    if (has('SCHEDULE_NOT_ARMED')) {
      let ok = false;
      try { ok = !!(await this.scheduler.scheduleToday()); } catch (_) { ok = false; }
      fixes.push({ id: 'REARM_SCHEDULE', ok, detail: ok ? 'armed' : 'failed' });
      issues.filter((i) => i.id === 'SCHEDULE_NOT_ARMED').forEach((i) => { i.fixed = ok; });
    }

    if (has('AUDIO_MISSING') && this.media && typeof this.media.cacheAudioSources === 'function') {
      let ok = false;
      try {
        await this.media.cacheAudioSources(this.config, this.audioDir);
        ok = issues.filter((i) => i.id === 'AUDIO_MISSING').every((i) => this.fs.existsSync(path.join(this.audioDir, i.detail)));
      } catch (_) { ok = false; }
      fixes.push({ id: 'REDOWNLOAD_AUDIO', ok, detail: ok ? 'restored' : 'failed' });
      issues.filter((i) => i.id === 'AUDIO_MISSING').forEach((i) => { i.fixed = ok; });
    }

    if (has('FALLBACK_MISSING') && this.exec && this.repoRoot) {
      const r = await this.exec('git', ['-C', this.repoRoot, 'checkout', '--', 'images/fallback_adhan.mp4'], { timeoutMs: 30_000 });
      const ok = r.ok && this.fs.existsSync(this.fallbackPath);
      fixes.push({ id: 'RESTORE_FALLBACK', ok, detail: ok ? 'restored from git' : 'failed' });
      issues.filter((i) => i.id === 'FALLBACK_MISSING').forEach((i) => { i.fixed = ok; });
    }

    if (has('DEVICE_UNREACHABLE') && this.scheduler._castCachePath) {
      // Forces the next attempt onto fresh mDNS discovery in case the display
      // changed address. Power or Wi-Fi problems need a person.
      let ok = true;
      try { this.fs.unlinkSync(this.scheduler._castCachePath); } catch (e) { ok = e.code === 'ENOENT'; }
      fixes.push({ id: 'RESET_CAST_CACHE', ok, detail: 'forced rediscovery' });
    }

    return fixes;
  }

  // -------------------------------------------------------------- health tick

  /**
   * Periodic host check. Fixes what it can, records prayers that passed with
   * no record at all, alerts (rate-limited) on what remains, publishes health.
   */
  async healthTick() {
    if (this._ticking) return null;
    this._ticking = true;
    try {
      const issues = await this.diagnose(null, {}, { probeDevice: false });
      const fixes = issues.length ? await this.remediate(issues) : [];
      if (fixes.length) this.log(`🩺 Health: ${issues.map((i) => i.id).join(', ')} → ${this._fixText(fixes)}`);
      const missed = this.sweepMissed();

      const remaining = issues.filter((i) => !i.fixed);
      for (const i of remaining) {
        if (i.severity !== 'critical' && i.id !== 'DISK_LOW') continue;
        await this._alert(`host:${i.id}`, {
          title: `⚠️ Adhan Pi: ${ISSUE_TEXT[i.id] || i.id}`,
          body: `${i.detail ? `${i.detail}. ` : ''}Auto-fix tried: ${this._fixText(fixes)}. The next Adhan may fail until this is fixed.${this._hint([i])}`,
          tag: `adhan-ops-host-${i.id.toLowerCase()}`,
        });
      }
      await this._publish(remaining);
      return { issues, fixes, missed };
    } finally {
      this._ticking = false;
    }
  }

  /**
   * Records today's prayers whose verify window has fully passed with no row
   * and no run (the process was down, or a trigger never fired), so the
   * success rate counts them. Skipped on an empty log (fresh install).
   */
  sweepMissed() {
    const armed = this.scheduler._armed;
    if (!this.playbackLogger || !armed || !armed.times) return [];
    if (this.playbackLogger.isEmpty()) return [];
    const now = this.nowFn();
    if (armed.date !== now.toISODate()) return [];
    const missed = [];
    for (const [prayer, hhmm] of Object.entries(armed.times)) {
      if (prayer === 'Sunrise' || !/^\d{1,2}:\d{2}$/.test(String(hhmm))) continue;
      const [h, m] = String(hhmm).split(':').map((x) => parseInt(x, 10));
      const t = now.set({ hour: h, minute: m, second: 0, millisecond: 0 });
      const closesAt = t.toMillis() + this.verifyAfterMs + this.windowMs + 5 * 60 * 1000;
      if (now.toMillis() < closesAt) continue;
      if (this._chains.has(prayer) || this.scheduler.activeRuns.has(prayer)) continue;
      if (this.playbackLogger.recordMissed(prayer, String(hhmm).padStart(5, '0'), 'NOT_TRIGGERED')) {
        missed.push(prayer);
        this.log(`📝 ${prayer} passed with no playback record; recorded as missed.`);
      }
    }
    if (missed.length) {
      this._syncFirestore();
      const date = now.toISODate();
      this._alert(`missed:${date}:${missed.join(',')}`, {
        title: `❌ Adhan missed: ${missed.join(', ')}`,
        body: 'No playback was recorded for these prayers (the caster may have been down). Check the dashboard.',
        tag: 'adhan-ops-missed',
      }, { once: true });
    }
    return missed;
  }

  // ------------------------------------------------------------------ helpers

  /**
   * Makes sure today's row for `prayer` says FAILED: finalizes an in-flight
   * event (a run that died or got stuck), or writes a missed row when there is
   * none. A later recovery replaces it with RECOVERED.
   */
  _recordFailure(prayer, scheduleTime, reason) {
    if (!this.playbackLogger) return;
    let wrote = false;
    if (this.playbackLogger.getPendingEvent(prayer)) {
      this.playbackLogger.recordFailed(prayer, reason);
      wrote = true;
    } else if (!this.playbackLogger.getEvent(prayer, scheduleTime.toISODate())) {
      wrote = this.playbackLogger.recordMissed(prayer, scheduleTime.toFormat('HH:mm'), reason);
    }
    if (wrote) this._syncFirestore();
  }

  _scheduleRecheck(prayer, ctx, attempt) {
    const at = new Date(this.nowFn().toMillis() + this.recheckMs);
    const job = this.schedule.scheduleJob(at, () => {
      this.verify(prayer, ctx, attempt).catch((e) => this.log(`❌ Verifier recheck crashed for ${prayer}: ${e.message}`));
    });
    if (job) {
      this._jobs.push(job);
      this._chains.set(prayer, job);
    }
  }

  _causeText(reason, issues = []) {
    const parts = [];
    const r = REASON_TEXT[reason] || (reason ? reason.toLowerCase().replace(/_/g, ' ') : null);
    if (r) parts.push(r);
    for (const i of issues) {
      const t = ISSUE_TEXT[i.id];
      if (!t) continue;
      if (i.id === 'DEVICE_UNREACHABLE' && reason === 'DISCOVERY_TIMEOUT') continue; // same fact
      const withDetail = i.detail && /MB free/.test(i.detail) ? `${t} (${i.detail})` : t;
      // "disk full during encode" + DISK_FULL → "disk full during encode (0 MB free)".
      const same = parts.findIndex((p) => p === t || p.startsWith(`${t} `));
      if (same >= 0) {
        if (withDetail !== t && !parts[same].includes('MB free')) parts[same] = `${parts[same]} (${i.detail})`;
        continue;
      }
      parts.push(withDetail);
    }
    return parts.length ? parts.join('; ') : 'unknown';
  }

  _fixText(fixes = []) {
    if (!fixes.length) return 'nothing to fix automatically';
    const label = {
      FREE_DISK: 'freed disk space',
      FLUSH_PLAYBACK_LOG: 'saved the playback log',
      RELEASE_STUCK_RUN: 'released stuck run',
      REARM_SCHEDULE: 're-armed the schedule',
      REDOWNLOAD_AUDIO: 're-downloaded audio',
      RESTORE_FALLBACK: 'restored the fallback video',
      RESET_CAST_CACHE: 'reset the cast cache',
    };
    return fixes.map((f) => `${label[f.id] || f.id}${f.detail ? ` (${f.detail})` : ''}${f.ok ? '' : ' — failed'}`).join(', ');
  }

  _hint(issues) {
    const ids = new Set(issues.filter((i) => !i.fixed).map((i) => i.id));
    if (ids.has('DISK_FULL') || ids.has('DISK_LOW')) return ' Free space on the Pi (check Docker container logs).';
    if (ids.has('DEVICE_UNREACHABLE')) return ' Check that the Google Display is on and on Wi-Fi.';
    if (ids.has('DATA_DIR_UNWRITABLE')) return ' Check permissions on ~/.adhan-data.';
    return '';
  }

  _openIncident({ date, prayer, outcome, reason, issues, fixes, recoveries, final = false }) {
    const prev = this._state.lastIncident;
    const same = prev && prev.date === date && prev.prayer === prayer && !prev.resolvedAt;
    this._state.lastIncident = {
      date,
      prayer,
      outcome,
      reason,
      causes: issues.map((i) => i.id),
      causeText: this._causeText(reason, issues),
      fixes: fixes.map((f) => `${f.id}${f.ok ? '' : ':failed'}`),
      recoveries,
      openedAt: same ? prev.openedAt : this.nowFn().toISO(),
      resolvedAt: final ? this.nowFn().toISO() : null,
    };
    this._saveState();
  }

  /**
   * Pushes `message` to the phone unless `key` was alerted recently: once per
   * key when `once` (incident steps), else at most every alertCooldownMs
   * (host issues that persist across ticks). Returns true when sent.
   */
  async _alert(key, message, { once = false } = {}) {
    const alertedAt = this._state.alertedAt || (this._state.alertedAt = {});
    const last = alertedAt[key] ? Date.parse(alertedAt[key]) : 0;
    const nowMs = this.nowFn().toMillis();
    if (last && (once || nowMs - last < this.alertCooldownMs)) return false;
    alertedAt[key] = this.nowFn().toISO();
    // Keep the map small: drop entries older than two days.
    for (const [k, v] of Object.entries(alertedAt)) {
      if (nowMs - Date.parse(v) > 2 * 24 * 3600 * 1000) delete alertedAt[k];
    }
    this._saveState();
    if (!this.pushNotifier || typeof this.pushNotifier.notifyAlert !== 'function') return false;
    try {
      await this.pushNotifier.notifyAlert(message);
      return true;
    } catch (_) {
      return false;
    }
  }

  async _publish(remaining = null) {
    if (!this.firestoreSync || typeof this.firestoreSync.publishHealth !== 'function') return;
    const snap = this._lastSnapshot || null;
    const issues = (remaining || []).map((i) => ({ id: i.id, severity: i.severity, detail: i.detail || null }));
    const inc = this._state.lastIncident || null;
    const today = this.nowFn().toISODate();
    const incidentToday = inc && inc.date === today;
    let status = 'ok';
    if (issues.some((i) => i.severity === 'critical') || (incidentToday && (inc.outcome === 'failed' || inc.outcome === 'recovering'))) status = 'failing';
    else if (issues.length || (incidentToday && inc.outcome !== 'recovered')) status = 'degraded';
    try {
      await this.firestoreSync.publishHealth({
        status,
        checkedAt: this.nowFn().toISO(),
        diskFreeMb: snap ? snap.freeMb : null,
        issues,
        lastIncident: inc,
      });
    } catch (_) { /* publishHealth logs its own errors */ }
  }

  _syncFirestore() {
    if (this.firestoreSync && typeof this.firestoreSync.syncNow === 'function' && this.playbackLogger) {
      try { this.firestoreSync.syncNow(this.playbackLogger); } catch (_) { /* best effort */ }
    }
  }

  _loadState() {
    try {
      const s = JSON.parse(this.fs.readFileSync(this._statePath, 'utf8'));
      return { lastIncident: s.lastIncident || null, alertedAt: s.alertedAt || {} };
    } catch (_) {
      return { lastIncident: null, alertedAt: {} };
    }
  }

  _saveState() {
    const tmp = `${this._statePath}.${process.pid}.tmp`;
    try {
      this.fs.writeFileSync(tmp, JSON.stringify(this._state, null, 2));
      this.fs.renameSync(tmp, this._statePath);
    } catch (_) {
      try { this.fs.unlinkSync(tmp); } catch (__) { /* ignore */ }
    }
  }
}

PrayerVerifier.ISSUE_TEXT = ISSUE_TEXT;
module.exports = PrayerVerifier;
