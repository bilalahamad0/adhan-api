/*
 * HostHealth — disk headroom checks and safe, automatic space recovery.
 *
 * Why it exists: on 2026-12-14 the Pi's root disk filled (two Docker
 * containers' unrotated json logs had grown to 9 GB). Every Adhan that day
 * failed to encode with ENOSPC, the failure logger itself threw, and nothing
 * alerted. The auto-updater's smoke check had been failing "Disk free > 500MB"
 * for four days, but that only blocked deploys.
 *
 * freeSpace() runs ordered, idempotent steps and stops as soon as the target
 * headroom is reached:
 *   1. generated-media: yesterday's per-prayer videos in images/generated
 *      (regenerated at every trigger; never one an active run is casting).
 *   2. apt-cache: `sudo -n apt-get clean` (downloaded .deb files only).
 *   3. docker-logs, opt-in (DISK_GUARD_DOCKER_LOG_MAX_MB > 0): container json
 *      logs larger than the cap are cut down to their last few MB. Docker
 *      appends with O_APPEND, so truncating in place is safe for the daemon.
 * Nothing else on the host is touched.
 */
'use strict';

const fsDefault = require('fs');
const path = require('path');
const { execFile } = require('child_process');

const MB = 1024 * 1024;
const GENERATED_VIDEOS = ['fajr', 'dhuhr', 'asr', 'maghrib', 'isha', 'sunrise', 'ishraq'];

function defaultExec(cmd, args, { timeoutMs = 60_000 } = {}) {
  return new Promise((resolve) => {
    execFile(cmd, args, { timeout: timeoutMs, maxBuffer: 4 * MB }, (err, stdout, stderr) => {
      resolve({ ok: !err, code: err ? (err.code ?? 1) : 0, stdout: String(stdout || ''), stderr: String(stderr || '') });
    });
  });
}

const envInt = (raw, fallback) => {
  const n = parseInt(raw, 10);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
};

class HostHealth {
  constructor({
    dataDir,
    repoRoot,
    log = (m) => console.log(m),
    exec = defaultExec,
    fs = fsDefault,
    platform = process.platform,
    activeRuns = () => [],
    minFreeMb = envInt(process.env.DISK_MIN_FREE_MB, 500),
    criticalFreeMb = envInt(process.env.DISK_CRITICAL_FREE_MB, 150),
    dockerLogMaxMb = envInt(process.env.DISK_GUARD_DOCKER_LOG_MAX_MB, 0),
    dockerLogKeepMb = envInt(process.env.DISK_GUARD_DOCKER_LOG_KEEP_MB, 20),
    generatedMinAgeMs = 60 * 60 * 1000,
    nowFn = () => Date.now(),
  } = {}) {
    this.dataDir = dataDir;
    this.repoRoot = repoRoot;
    this.generatedDir = path.join(repoRoot, 'images', 'generated');
    this.log = log;
    this.exec = exec;
    this.fs = fs;
    this.platform = platform;
    this.activeRuns = activeRuns;
    this.minFreeMb = minFreeMb;
    this.criticalFreeMb = criticalFreeMb;
    this.dockerLogMaxMb = dockerLogMaxMb;
    this.dockerLogKeepMb = dockerLogKeepMb;
    this.generatedMinAgeMs = generatedMinAgeMs;
    this.nowFn = nowFn;
    this._freeing = null; // single-flight freeSpace()
  }

  /** Free MB on the filesystem holding `dir` (default: the data dir), or null if unknown. */
  async diskFreeMb(dir = this.dataDir) {
    try {
      if (typeof this.fs.statfsSync === 'function') {
        const s = this.fs.statfsSync(dir);
        return Math.floor((Number(s.bavail) * Number(s.bsize)) / MB);
      }
    } catch (_) { /* fall back to df */ }
    const r = await this.exec('df', ['-Pk', dir], { timeoutMs: 10_000 });
    if (!r.ok) return null;
    const line = r.stdout.trim().split('\n').pop() || '';
    const kb = parseInt(line.split(/\s+/)[3], 10);
    return Number.isFinite(kb) ? Math.floor(kb / 1024) : null;
  }

  /** Writes and removes a small probe file; { ok, code } (code e.g. 'ENOSPC'). */
  probeWritable(dir = this.dataDir) {
    const probe = path.join(dir, `.write-probe-${process.pid}`);
    try {
      this.fs.mkdirSync(dir, { recursive: true });
      this.fs.writeFileSync(probe, 'ok');
      this.fs.unlinkSync(probe);
      return { ok: true, code: null };
    } catch (e) {
      try { this.fs.unlinkSync(probe); } catch (_) { /* ignore */ }
      return { ok: false, code: e.code || 'EWRITE', message: e.message };
    }
  }

  /** { freeMb, writable, level: 'ok'|'low'|'critical'|'unknown' } */
  async snapshot() {
    const freeMb = await this.diskFreeMb();
    const writable = this.probeWritable();
    let level = 'ok';
    if (freeMb == null) level = 'unknown';
    else if (freeMb < this.criticalFreeMb || (!writable.ok && writable.code === 'ENOSPC')) level = 'critical';
    else if (freeMb < this.minFreeMb) level = 'low';
    return { freeMb, writable, level };
  }

  /**
   * Called before each encode. Frees space only when headroom is below
   * minFreeMb; otherwise a cheap no-op. Returns the snapshot after any action.
   */
  async ensureHeadroom({ reason = 'preflight', maxWaitMs = 45_000 } = {}) {
    const snap = await this.snapshot();
    if (snap.level === 'ok' || snap.level === 'unknown') return { ...snap, freed: null };
    this.log(`💾 Low disk before ${reason}: ${snap.freeMb} MB free (< ${this.minFreeMb} MB); freeing space…`);
    // The preflight has ~5 min before the prayer: never let cleanup eat it.
    // A slow cleanup keeps running (single-flight) and the encode proceeds;
    // if it still hits ENOSPC the cast falls back to the pre-rendered video.
    let timer;
    const freed = await Promise.race([
      this.freeSpace({ targetMb: this.minFreeMb * 2 }),
      new Promise((resolve) => { timer = setTimeout(() => resolve(null), maxWaitMs); }),
    ]);
    clearTimeout(timer);
    return { ...(await this.snapshot()), freed };
  }

  /** Single-flight wrapper: concurrent callers share one run. */
  freeSpace(opts = {}) {
    if (!this._freeing) {
      this._freeing = this._freeSpace(opts).finally(() => { this._freeing = null; });
    }
    return this._freeing;
  }

  async _freeSpace({ targetMb = this.minFreeMb * 2 } = {}) {
    const before = await this.diskFreeMb();
    const actions = [];
    const done = async () => {
      const now = await this.diskFreeMb();
      return now != null && now >= targetMb;
    };

    const steps = [
      ['generated-media', () => this._clearGeneratedMedia()],
      ['apt-cache', () => this._aptClean()],
      ['docker-logs', () => this._trimDockerLogs()],
    ];
    for (const [id, step] of steps) {
      if (await done()) break;
      const freeBefore = await this.diskFreeMb();
      let res;
      try {
        res = await step();
      } catch (e) {
        res = { ok: false, detail: e.message };
      }
      if (!res || res.skipped) continue;
      const freeAfter = await this.diskFreeMb();
      const freedMb = freeBefore != null && freeAfter != null ? Math.max(0, freeAfter - freeBefore) : null;
      actions.push({ id, ok: res.ok !== false, freedMb, detail: res.detail || null });
      this.log(`💾 ${id}: ${res.ok === false ? 'failed' : 'done'}${freedMb != null ? `, freed ${freedMb} MB` : ''}${res.detail ? ` (${res.detail})` : ''}`);
    }

    const after = await this.diskFreeMb();
    const freedMb = before != null && after != null ? Math.max(0, after - before) : null;
    return { freeMbBefore: before, freeMbAfter: after, freedMb, actions, reachedTarget: after != null && after >= targetMb };
  }

  /** Deletes per-prayer videos that no active run is using and that are older than an hour. */
  async _clearGeneratedMedia() {
    const active = new Set((this.activeRuns() || []).map((r) => String(r).toLowerCase()));
    let removed = 0;
    for (const name of GENERATED_VIDEOS) {
      if (active.has(name)) continue;
      const file = path.join(this.generatedDir, `${name}.mp4`);
      try {
        const st = this.fs.statSync(file);
        if (this.nowFn() - st.mtimeMs < this.generatedMinAgeMs) continue;
        this.fs.unlinkSync(file);
        removed++;
      } catch (_) { /* missing or busy: skip */ }
    }
    return removed ? { ok: true, detail: `${removed} stale video(s)` } : { skipped: true };
  }

  async _aptClean() {
    if (this.platform !== 'linux') return { skipped: true };
    const r = await this.exec('sudo', ['-n', 'apt-get', 'clean'], { timeoutMs: 120_000 });
    return { ok: r.ok, detail: r.ok ? null : (r.stderr.trim().split('\n').pop() || 'apt-get clean failed') };
  }

  /**
   * Opt-in. Cuts every Docker json log bigger than dockerLogMaxMb down to its
   * last dockerLogKeepMb. The kept tail is staged in /dev/shm (RAM), so this
   * works on a completely full disk.
   */
  async _trimDockerLogs() {
    if (this.platform !== 'linux' || !(this.dockerLogMaxMb > 0)) return { skipped: true };
    const limit = this.dockerLogMaxMb * MB;
    const keep = Math.min(this.dockerLogKeepMb, this.dockerLogMaxMb) * MB;
    const script = [
      'n=0',
      'for f in /var/lib/docker/containers/*/*-json.log; do',
      '  [ -f "$f" ] || continue',
      '  s=$(stat -c %s "$f")',
      `  if [ "$s" -gt ${limit} ]; then`,
      '    t=$(mktemp /dev/shm/adhan-dlog.XXXXXX) || continue',
      `    tail -c ${keep} "$f" > "$t" && cat "$t" > "$f"`,
      '    rm -f "$t"',
      '    n=$((n+1))',
      '  fi',
      'done',
      'echo "$n"',
    ].join('\n');
    const r = await this.exec('sudo', ['-n', 'sh', '-c', script], { timeoutMs: 120_000 });
    if (!r.ok) return { ok: false, detail: r.stderr.trim().split('\n').pop() || 'docker log trim failed' };
    const n = parseInt(r.stdout.trim(), 10) || 0;
    return n > 0 ? { ok: true, detail: `${n} container log(s) trimmed to ${this.dockerLogKeepMb} MB` } : { skipped: true };
  }
}

HostHealth.GENERATED_VIDEOS = GENERATED_VIDEOS;
module.exports = HostHealth;
