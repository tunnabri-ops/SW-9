'use strict';
/*
 * SW-9 core: scan a folder, explain where the space went, and build a
 * cleanup plan you can review before anything moves.
 *
 * Safety model, in one place:
 *  - scanning is read-only and never follows symlinks unless asked;
 *  - a plan is just data (dry-run by default);
 *  - applying a plan MOVES files into a quarantine folder with a manifest.
 *    Nothing in this file ever permanently deletes a user file;
 *  - restore moves quarantined files back and refuses to overwrite.
 */
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const os = require('node:os');

const DAY_MS = 24 * 60 * 60 * 1000;

const CACHE_DIRS = new Set([
  '.cache', '__pycache__', '.pytest_cache', '.mypy_cache', '.ruff_cache',
  '.next', '.nuxt', '.turbo', '.parcel-cache', '.gradle', '.npm', '.pnpm-store',
  '.yarn', '.tox', '.nox', 'DerivedData',
]);
const BUILD_DIRS = new Set([
  'dist', 'build', 'out', 'target', 'coverage', '.nyc_output', 'obj', 'bin',
]);
const DEP_DIRS = new Set(['node_modules', 'vendor', '.venv', 'venv', 'Pods']);
const TEMP_NAMES = new Set(['.DS_Store', 'Thumbs.db', 'desktop.ini', '.localized']);
const INSTALLER_EXT = new Set(['.dmg', '.msi', '.exe', '.deb', '.rpm', '.apk', '.iso', '.pkg', '.appimage']);
const ARCHIVE_EXT = new Set(['.zip', '.tar', '.gz', '.tgz', '.bz2', '.xz', '.7z', '.rar', '.zst']);
const MEDIA_EXT = new Set(['.mp4', '.mov', '.mkv', '.avi', '.webm', '.mp3', '.wav', '.flac', '.png', '.jpg', '.jpeg', '.gif', '.webp', '.heic', '.raw']);
const DOC_EXT = new Set(['.pdf', '.doc', '.docx', '.xls', '.xlsx', '.ppt', '.pptx', '.md', '.txt', '.csv', '.odt']);
const CODE_EXT = new Set(['.js', '.ts', '.tsx', '.jsx', '.py', '.go', '.rs', '.java', '.c', '.h', '.cpp', '.rb', '.php', '.swift', '.kt', '.sh']);

function formatBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes < 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB', 'PB'];
  let value = bytes;
  let i = 0;
  while (value >= 1024 && i < units.length - 1) { value /= 1024; i += 1; }
  const text = i === 0 ? String(Math.round(value)) : value.toFixed(value >= 100 ? 0 : 1);
  return `${text} ${units[i]}`;
}

/** Parse "500MB", "2GB", "1024", "1.5g" into bytes. Returns null if invalid. */
function parseSize(input) {
  if (typeof input === 'number') return Number.isFinite(input) && input >= 0 ? input : null;
  const m = String(input).trim().match(/^([\d.]+)\s*([kmgtp]?i?b?)?$/i);
  if (!m) return null;
  const n = Number(m[1]);
  if (!Number.isFinite(n)) return null;
  const unit = (m[2] || 'b').toLowerCase().replace(/i?b$/, '');
  const power = { '': 0, k: 1, m: 2, g: 3, t: 4, p: 5 }[unit];
  if (power === undefined) return null;
  return Math.round(n * (1024 ** power));
}

/** Parse "30d", "12w", "6m", "1y", "90" (days) into milliseconds. */
function parseAge(input) {
  if (typeof input === 'number') return input >= 0 ? input * DAY_MS : null;
  const m = String(input).trim().match(/^([\d.]+)\s*([dwmy])?$/i);
  if (!m) return null;
  const n = Number(m[1]);
  const days = { d: 1, w: 7, m: 30.44, y: 365.25 }[(m[2] || 'd').toLowerCase()];
  return Number.isFinite(n) && days ? n * days * DAY_MS : null;
}

function globToRegExp(glob) {
  const escaped = String(glob).replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replace(/\*\*/g, '\u0001').replace(/\*/g, '[^/]*').replace(/\?/g, '[^/]')
    .replace(/\u0001/g, '.*');
  return new RegExp(`^${escaped}$`, 'i');
}

/**
 * Classify one relative path.
 * Returns { category, safety: 'safe'|'review'|'keep', reason }.
 * "safe" = regenerable or junk by construction. "review" = probably
 * reclaimable but a human should glance first. "keep" = never planned.
 */
function classify(relPath, opts = {}) {
  const rel = String(relPath).split(path.sep).join('/');
  const segments = rel.split('/').filter(Boolean);
  const name = segments[segments.length - 1] || '';
  const lower = name.toLowerCase();
  const ext = path.posix.extname(lower);
  const ageMs = opts.ageMs ?? 0;

  for (const rule of opts.rules || []) {
    if (rule && rule.pattern && globToRegExp(rule.pattern).test(rel)) {
      return {
        category: rule.category || 'custom',
        safety: ['safe', 'review', 'keep'].includes(rule.safety) ? rule.safety : 'review',
        reason: rule.reason || `matches custom rule ${rule.pattern}`,
      };
    }
  }

  if (segments.includes('.git')) {
    return { category: 'version-control', safety: 'keep', reason: 'inside .git — repository data, never planned' };
  }
  for (const seg of segments.slice(0, -1)) {
    if (CACHE_DIRS.has(seg)) return { category: 'cache', safety: 'safe', reason: `inside cache folder ${seg}/ — regenerable` };
    if (DEP_DIRS.has(seg)) return { category: 'dependencies', safety: 'review', reason: `inside ${seg}/ — reinstallable, but check the project still builds` };
    if (BUILD_DIRS.has(seg)) return { category: 'build-output', safety: 'review', reason: `inside build folder ${seg}/ — usually regenerable` };
  }
  if (TEMP_NAMES.has(name)) return { category: 'temp', safety: 'safe', reason: 'operating-system junk file' };
  if (/\.(tmp|temp|crdownload|part|partial|swp|swo|bak|old)$/.test(lower) || lower.endsWith('~')) {
    return { category: 'temp', safety: 'safe', reason: 'temporary / partial-download file' };
  }
  if (ext === '.log') {
    return ageMs > 30 * DAY_MS
      ? { category: 'log', safety: 'safe', reason: 'log file older than 30 days' }
      : { category: 'log', safety: 'review', reason: 'recent log file — may still be wanted for debugging' };
  }
  if (INSTALLER_EXT.has(ext)) {
    const inDownloads = segments.some((s) => /^downloads?$/i.test(s));
    return {
      category: 'installer', safety: 'review',
      reason: inDownloads ? 'installer sitting in Downloads' : 'installer image — usually re-downloadable',
    };
  }
  if (ARCHIVE_EXT.has(ext)) return { category: 'archive', safety: 'review', reason: 'archive — check whether it is also extracted or backed up' };
  if (MEDIA_EXT.has(ext)) return { category: 'media', safety: 'keep', reason: 'media file' };
  if (DOC_EXT.has(ext)) return { category: 'document', safety: 'keep', reason: 'document' };
  if (CODE_EXT.has(ext)) return { category: 'code', safety: 'keep', reason: 'source code' };
  return { category: 'other', safety: 'keep', reason: 'not recognised as reclaimable' };
}

function sha256File(file) {
  const hash = crypto.createHash('sha256');
  const fd = fs.openSync(file, 'r');
  try {
    const buf = Buffer.alloc(1024 * 1024);
    let read;
    while ((read = fs.readSync(fd, buf, 0, buf.length, null)) > 0) hash.update(buf.subarray(0, read));
  } finally { fs.closeSync(fd); }
  return hash.digest('hex');
}

function assertScannableRoot(root) {
  const resolved = path.resolve(String(root || '.'));
  let stat;
  try { stat = fs.statSync(resolved); } catch { throw new Error(`folder not found: ${resolved}`); }
  if (!stat.isDirectory()) throw new Error(`not a folder: ${resolved}`);
  return resolved;
}

/**
 * Walk a folder read-only. Options: maxDepth, maxFiles, exclude (names),
 * followSymlinks, hashDuplicates, rules, now (ms, for tests).
 */
function scan(root, opts = {}) {
  const resolved = assertScannableRoot(root);
  const now = opts.now ?? Date.now();
  const maxDepth = opts.maxDepth ?? 40;
  const maxFiles = opts.maxFiles ?? 500000;
  const exclude = new Set(opts.exclude || []);
  const files = [];
  const emptyDirs = [];
  const errors = [];
  let truncated = false;
  let symlinkCount = 0;

  function walk(dir, depth) {
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); }
    catch (err) { errors.push({ path: dir, error: err.code || err.message }); return 0; }
    let seen = 0;
    for (const entry of entries) {
      if (files.length >= maxFiles) { truncated = true; return seen; }
      if (exclude.has(entry.name)) continue;
      const full = path.join(dir, entry.name);
      let stat;
      try { stat = fs.lstatSync(full); } catch (err) { errors.push({ path: full, error: err.code || err.message }); continue; }
      if (stat.isSymbolicLink()) {
        symlinkCount += 1;
        if (!opts.followSymlinks) continue;
        try { stat = fs.statSync(full); } catch { continue; }
      }
      if (stat.isDirectory()) {
        if (depth < maxDepth) {
          const before = files.length;
          walk(full, depth + 1);
          if (files.length === before && !truncated) emptyDirs.push(path.relative(resolved, full));
          seen += 1;
        }
      } else if (stat.isFile()) {
        seen += 1;
        const rel = path.relative(resolved, full);
        const ageMs = Math.max(0, now - stat.mtimeMs);
        const cls = classify(rel, { ageMs, rules: opts.rules });
        files.push({
          path: full, rel, size: stat.size, mtimeMs: stat.mtimeMs,
          ageDays: Math.floor(ageMs / DAY_MS),
          ext: path.extname(entry.name).toLowerCase() || '(none)',
          ...cls,
        });
      }
    }
    return seen;
  }
  walk(resolved, 0);
  files.sort((a, b) => b.size - a.size);

  const duplicates = opts.hashDuplicates ? findDuplicates(files) : [];
  return {
    root: resolved, scannedAt: new Date(now).toISOString(), now,
    files, emptyDirs, errors, truncated, symlinkCount, duplicates,
    summary: summarize(files),
  };
}

function summarize(files) {
  const byCategory = {};
  const byExt = {};
  const bySafety = { safe: { files: 0, bytes: 0 }, review: { files: 0, bytes: 0 }, keep: { files: 0, bytes: 0 } };
  let totalBytes = 0;
  let emptyFiles = 0;
  for (const f of files) {
    totalBytes += f.size;
    if (f.size === 0) emptyFiles += 1;
    for (const [bucket, key] of [[byCategory, f.category], [byExt, f.ext]]) {
      bucket[key] = bucket[key] || { files: 0, bytes: 0 };
      bucket[key].files += 1;
      bucket[key].bytes += f.size;
    }
    bySafety[f.safety].files += 1;
    bySafety[f.safety].bytes += f.size;
  }
  const rank = (obj) => Object.entries(obj)
    .map(([name, v]) => ({ name, ...v }))
    .sort((a, b) => b.bytes - a.bytes);
  return {
    fileCount: files.length, totalBytes, emptyFiles,
    byCategory: rank(byCategory), byExt: rank(byExt), bySafety,
    reclaimableBytes: bySafety.safe.bytes + bySafety.review.bytes,
  };
}

/** Top folders by total size (direct + nested), for a treemap-style list. */
function topFolders(files, limit = 15) {
  const totals = new Map();
  for (const f of files) {
    const parts = f.rel.split(path.sep);
    for (let i = 1; i < parts.length; i += 1) {
      const dir = parts.slice(0, i).join('/');
      const row = totals.get(dir) || { dir, bytes: 0, files: 0 };
      row.bytes += f.size; row.files += 1;
      totals.set(dir, row);
    }
  }
  return [...totals.values()].sort((a, b) => b.bytes - a.bytes).slice(0, limit);
}

/**
 * Exact duplicates: group by size first, hash only same-size candidates.
 * Zero-byte files are ignored (they reclaim nothing).
 */
function findDuplicates(files, opts = {}) {
  const bySize = new Map();
  for (const f of files) {
    if (f.size === 0) continue;
    if (!bySize.has(f.size)) bySize.set(f.size, []);
    bySize.get(f.size).push(f);
  }
  const groups = [];
  for (const [size, group] of bySize) {
    if (group.length < 2) continue;
    const byHash = new Map();
    for (const f of group) {
      let hash;
      try { hash = (opts.hashFile || sha256File)(f.path); } catch { continue; }
      if (!byHash.has(hash)) byHash.set(hash, []);
      byHash.get(hash).push(f);
    }
    for (const [hash, dupes] of byHash) {
      if (dupes.length < 2) continue;
      const sorted = [...dupes].sort((a, b) => a.rel.length - b.rel.length || a.rel.localeCompare(b.rel));
      groups.push({
        hash, size, count: sorted.length,
        keep: sorted[0].rel,
        copies: sorted.slice(1).map((f) => f.rel),
        wastedBytes: size * (sorted.length - 1),
      });
    }
  }
  return groups.sort((a, b) => b.wastedBytes - a.wastedBytes);
}

/**
 * Build a cleanup plan (pure data, nothing moves).
 * Options: categories (array; default all safe+review categories present),
 * safety (array, default ['safe','review']), minSize bytes, minAgeMs,
 * includeDuplicates (needs scan.duplicates), limit.
 */
function buildPlan(scanResult, opts = {}) {
  const safety = new Set(opts.safety || ['safe', 'review']);
  const categories = opts.categories ? new Set(opts.categories) : null;
  const minSize = opts.minSize ?? 0;
  const minAgeMs = opts.minAgeMs ?? 0;
  const items = [];
  const seen = new Set();
  for (const f of scanResult.files) {
    if (!safety.has(f.safety)) continue;
    if (categories && !categories.has(f.category)) continue;
    if (f.size < minSize) continue;
    if (Math.max(0, scanResult.now - f.mtimeMs) < minAgeMs) continue;
    seen.add(f.rel);
    items.push({
      path: f.path, rel: f.rel, size: f.size, category: f.category,
      safety: f.safety, reason: f.reason, ageDays: f.ageDays,
      priority: Math.round(f.size * (f.safety === 'safe' ? 1 : 0.6) * (1 + Math.min(f.ageDays, 365) / 365)),
    });
  }
  if (opts.includeDuplicates && (!categories || categories.has('duplicate'))) {
    const byRel = new Map(scanResult.files.map((f) => [f.rel, f]));
    for (const group of scanResult.duplicates || []) {
      for (const rel of group.copies) {
        if (seen.has(rel)) continue;
        const f = byRel.get(rel);
        if (!f || f.safety === 'keep' && !opts.duplicatesOverrideKeep) {
          // Duplicates of keep-category files are still reviewable: the
          // kept copy stays. Only .git internals are off limits.
          if (!f || f.category === 'version-control') continue;
        }
        if (f.size < minSize) continue;
        seen.add(rel);
        items.push({
          path: f.path, rel, size: f.size, category: 'duplicate', safety: 'review',
          reason: `exact duplicate of ${group.keep} (sha256 ${group.hash.slice(0, 12)}…)`,
          ageDays: f.ageDays, priority: Math.round(f.size * 0.5),
        });
      }
    }
  }
  items.sort((a, b) => b.priority - a.priority);
  const limited = opts.limit ? items.slice(0, opts.limit) : items;
  return {
    version: 1, root: scanResult.root, createdAt: new Date(scanResult.now).toISOString(),
    items: limited,
    totalBytes: limited.reduce((sum, i) => sum + i.size, 0),
    fileCount: limited.length,
    note: 'Dry-run plan. Applying moves files to quarantine; nothing is permanently deleted.',
  };
}

function isInside(parent, child) {
  const rel = path.relative(parent, child);
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
}

/**
 * Apply a plan: move each item into quarantineDir, preserving the relative
 * path, and write a manifest. Refuses unsafe targets instead of guessing.
 */
function applyPlan(plan, quarantineDir, opts = {}) {
  if (!plan || !Array.isArray(plan.items)) throw new Error('invalid plan');
  const root = assertScannableRoot(plan.root);
  if (root === path.parse(root).root) throw new Error('refusing to apply a plan rooted at the filesystem root');
  if (root === os.homedir()) throw new Error('refusing to apply a plan rooted at your home folder — scan a subfolder instead');
  const quarantine = path.resolve(String(quarantineDir || ''));
  if (!quarantineDir) throw new Error('a quarantine folder is required');
  if (isInside(root, quarantine) || quarantine === root) {
    throw new Error('quarantine folder must be outside the scanned folder');
  }
  fs.mkdirSync(quarantine, { recursive: true });
  const stamp = (opts.now ? new Date(opts.now) : new Date()).toISOString().replace(/[:.]/g, '-');
  const batchDir = path.join(quarantine, `sw9-${stamp}`);
  fs.mkdirSync(batchDir, { recursive: true });

  const moved = [];
  const skipped = [];
  for (const item of plan.items) {
    const source = path.resolve(item.path);
    if (!isInside(root, source)) { skipped.push({ rel: item.rel, why: 'outside scanned folder' }); continue; }
    let stat;
    try { stat = fs.lstatSync(source); } catch { skipped.push({ rel: item.rel, why: 'no longer exists' }); continue; }
    if (stat.isSymbolicLink() || !stat.isFile()) { skipped.push({ rel: item.rel, why: 'not a regular file' }); continue; }
    const dest = path.join(batchDir, item.rel);
    if (fs.existsSync(dest)) { skipped.push({ rel: item.rel, why: 'already in quarantine batch' }); continue; }
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    const hash = sha256File(source);
    try {
      fs.renameSync(source, dest);
    } catch (err) {
      if (err.code !== 'EXDEV') throw err;
      fs.copyFileSync(source, dest);
      if (sha256File(dest) !== hash) { fs.rmSync(dest, { force: true }); throw new Error(`copy verification failed for ${item.rel}`); }
      fs.rmSync(source);
    }
    moved.push({ rel: item.rel, from: source, to: dest, size: stat.size, sha256: hash, category: item.category });
  }
  const manifest = {
    version: 1, root, batchDir, appliedAt: new Date(opts.now ?? Date.now()).toISOString(),
    moved, skipped, totalBytes: moved.reduce((s, m) => s + m.size, 0),
  };
  const manifestPath = path.join(batchDir, 'sw9-manifest.json');
  fs.writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
  return { ...manifest, manifestPath };
}

/** Move everything in a quarantine manifest back. Never overwrites. */
function restoreManifest(manifestPath) {
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  const restored = [];
  const skipped = [];
  for (const item of manifest.moved || []) {
    if (!fs.existsSync(item.to)) { skipped.push({ rel: item.rel, why: 'quarantined file missing' }); continue; }
    if (fs.existsSync(item.from)) { skipped.push({ rel: item.rel, why: 'a file already exists at the original path' }); continue; }
    fs.mkdirSync(path.dirname(item.from), { recursive: true });
    try { fs.renameSync(item.to, item.from); }
    catch (err) {
      if (err.code !== 'EXDEV') throw err;
      fs.copyFileSync(item.to, item.from);
      fs.rmSync(item.to);
    }
    restored.push(item.rel);
  }
  return { restored, skipped };
}

function makeSnapshot(scanResult) {
  const files = {};
  for (const f of scanResult.files) files[f.rel] = { size: f.size, mtimeMs: f.mtimeMs, category: f.category };
  return {
    version: 1, root: scanResult.root, takenAt: scanResult.scannedAt,
    totalBytes: scanResult.summary.totalBytes, fileCount: scanResult.summary.fileCount, files,
  };
}

function diffSnapshots(before, after) {
  const added = []; const removed = []; const grown = []; const shrunk = [];
  let unchanged = 0;
  for (const [rel, f] of Object.entries(after.files)) {
    const old = before.files[rel];
    if (!old) added.push({ rel, size: f.size });
    else if (f.size > old.size) grown.push({ rel, from: old.size, to: f.size, delta: f.size - old.size });
    else if (f.size < old.size) shrunk.push({ rel, from: old.size, to: f.size, delta: f.size - old.size });
    else unchanged += 1;
  }
  for (const [rel, f] of Object.entries(before.files)) {
    if (!after.files[rel]) removed.push({ rel, size: f.size });
  }
  const byDelta = (a, b) => Math.abs(b.delta ?? b.size) - Math.abs(a.delta ?? a.size);
  return {
    from: before.takenAt, to: after.takenAt,
    netBytes: after.totalBytes - before.totalBytes,
    added: added.sort(byDelta), removed: removed.sort(byDelta),
    grown: grown.sort(byDelta), shrunk: shrunk.sort(byDelta), unchanged,
  };
}

/** Filesystem capacity for the volume holding `target` (Node fs.statfs). */
function diskUsage(target = '.') {
  const resolved = path.resolve(String(target));
  if (typeof fs.statfsSync !== 'function') throw new Error('fs.statfs is not available in this Node.js version');
  const s = fs.statfsSync(resolved);
  const totalBytes = s.blocks * s.bsize;
  const freeBytes = s.bavail * s.bsize;
  const usedBytes = totalBytes - s.bfree * s.bsize;
  return {
    path: resolved, totalBytes, freeBytes, usedBytes,
    usedPercent: totalBytes ? Math.round((usedBytes / totalBytes) * 1000) / 10 : 0,
  };
}

/**
 * Linear forecast from history points [{ t (ms), usedBytes, totalBytes }].
 * Returns bytes/day and estimated days until the volume is full, or nulls
 * when the trend is flat/falling or there is not enough history.
 */
function forecast(points) {
  const pts = (points || []).filter((p) => Number.isFinite(p.t) && Number.isFinite(p.usedBytes))
    .sort((a, b) => a.t - b.t);
  if (pts.length < 2) return { points: pts.length, bytesPerDay: null, daysUntilFull: null };
  const x0 = pts[0].t;
  const xs = pts.map((p) => (p.t - x0) / DAY_MS);
  const ys = pts.map((p) => p.usedBytes);
  const n = pts.length;
  const mx = xs.reduce((a, b) => a + b, 0) / n;
  const my = ys.reduce((a, b) => a + b, 0) / n;
  let num = 0; let den = 0;
  for (let i = 0; i < n; i += 1) { num += (xs[i] - mx) * (ys[i] - my); den += (xs[i] - mx) ** 2; }
  if (den === 0) return { points: n, bytesPerDay: null, daysUntilFull: null };
  const slope = num / den;
  const last = pts[pts.length - 1];
  const total = last.totalBytes;
  return {
    points: n,
    bytesPerDay: Math.round(slope),
    daysUntilFull: slope > 0 && total ? Math.max(0, Math.round((total - last.usedBytes) / slope)) : null,
  };
}

module.exports = {
  DAY_MS, formatBytes, parseSize, parseAge, globToRegExp, classify,
  sha256File, scan, summarize, topFolders, findDuplicates, buildPlan,
  applyPlan, restoreManifest, makeSnapshot, diffSnapshots, diskUsage, forecast,
};
