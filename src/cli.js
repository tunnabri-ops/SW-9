#!/usr/bin/env node
'use strict';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const core = require('./sweep');
const { startServer } = require('./server');

const { formatBytes } = core;

function parseArgs(argv) {
  const positional = [];
  const flags = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg.startsWith('--')) {
      const [key, inline] = arg.slice(2).split('=', 2);
      if (inline !== undefined) flags[key] = inline;
      else if (argv[i + 1] && !argv[i + 1].startsWith('--')) { flags[key] = argv[i + 1]; i += 1; }
      else flags[key] = true;
    } else positional.push(arg);
  }
  return { positional, flags };
}

function loadRules(flags) {
  if (!flags.rules) return undefined;
  const parsed = JSON.parse(fs.readFileSync(flags.rules, 'utf8'));
  if (!Array.isArray(parsed)) throw new Error('rules file must be a JSON array');
  return parsed;
}

function scanFromFlags(target, flags) {
  return core.scan(target, {
    hashDuplicates: Boolean(flags.duplicates),
    followSymlinks: Boolean(flags['follow-symlinks']),
    maxDepth: flags['max-depth'] ? Number(flags['max-depth']) : undefined,
    exclude: flags.exclude ? String(flags.exclude).split(',') : undefined,
    rules: loadRules(flags),
  });
}

function printScan(result, flags) {
  const s = result.summary;
  console.log(`Scanned ${result.root}`);
  console.log(`${s.fileCount} files, ${formatBytes(s.totalBytes)} total` +
    (result.truncated ? ' (truncated at file cap)' : '') +
    (result.symlinkCount ? `, ${result.symlinkCount} symlinks skipped` : '') +
    (result.errors.length ? `, ${result.errors.length} unreadable entries` : ''));
  console.log(`Reclaimable: ${formatBytes(s.bySafety.safe.bytes)} safe + ${formatBytes(s.bySafety.review.bytes)} review`);
  console.log('\nBy category:');
  for (const row of s.byCategory) {
    console.log(`  ${row.name.padEnd(18)} ${formatBytes(row.bytes).padStart(10)}  ${row.files} files`);
  }
  console.log('\nLargest folders:');
  for (const row of core.topFolders(result.files, 10)) {
    console.log(`  ${formatBytes(row.bytes).padStart(10)}  ${row.dir}/ (${row.files} files)`);
  }
  console.log('\nLargest files:');
  for (const f of result.files.slice(0, Number(flags.top || 15))) {
    console.log(`  ${formatBytes(f.size).padStart(10)}  [${f.safety}] ${f.rel} — ${f.reason}`);
  }
  if (result.duplicates.length) {
    console.log('\nExact duplicates (wasted space first):');
    for (const g of result.duplicates.slice(0, 15)) {
      console.log(`  ${formatBytes(g.wastedBytes).padStart(10)} wasted  keep ${g.keep}; copies: ${g.copies.join(', ')}`);
    }
  }
  if (result.emptyDirs.length) console.log(`\nEmpty folders: ${result.emptyDirs.length} (e.g. ${result.emptyDirs.slice(0, 5).join(', ')})`);
}

function planFromFlags(result, flags) {
  const categories = flags.categories ? String(flags.categories).split(',').map((x) => x.trim()) : undefined;
  if (categories && flags.duplicates && !categories.includes('duplicate')) categories.push('duplicate');
  return core.buildPlan(result, {
    categories,
    safety: flags.safety ? String(flags.safety).split(',').map((x) => x.trim()) : undefined,
    minSize: flags['min-size'] ? core.parseSize(flags['min-size']) ?? undefined : undefined,
    minAgeMs: flags['min-age'] ? core.parseAge(flags['min-age']) ?? undefined : undefined,
    includeDuplicates: Boolean(flags.duplicates),
    limit: flags.limit ? Number(flags.limit) : undefined,
  });
}

function printPlan(plan) {
  console.log(`Cleanup plan for ${plan.root} (dry-run — nothing has moved)`);
  console.log(`${plan.fileCount} files, ${formatBytes(plan.totalBytes)} reclaimable\n`);
  for (const item of plan.items.slice(0, 40)) {
    console.log(`  ${formatBytes(item.size).padStart(10)}  [${item.safety}/${item.category}] ${item.rel} — ${item.reason}`);
  }
  if (plan.items.length > 40) console.log(`  … and ${plan.items.length - 40} more (use --out plan.json for the full list)`);
}

function demo() {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'sw9-demo-'));
  const root = path.join(base, 'messy-project');
  const old = new Date(Date.now() - 90 * core.DAY_MS);
  const write = (rel, bytes, mtime) => {
    const file = path.join(root, rel);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, Buffer.alloc(bytes, 65));
    if (mtime) fs.utimesSync(file, mtime, mtime);
  };
  write('src/app.js', 4200);
  write('README.md', 1800);
  write('node_modules/left-pad/index.js', 900000);
  write('node_modules/big-lib/bundle.js', 2400000);
  write('.cache/thumbnails/a.bin', 1500000, old);
  write('dist/bundle.min.js', 800000);
  write('logs/server.log', 600000, old);
  write('Downloads/setup.dmg', 5000000, old);
  write('photos/trip.jpg', 3000000);
  write('photos/trip-copy.jpg', 3000000);
  write('notes.tmp', 12000);
  console.log(`Demo folder: ${root}\n`);
  const result = core.scan(root, { hashDuplicates: true });
  printScan(result, {});
  console.log('');
  printPlan(planFromFlags(result, { duplicates: true }));
  console.log(`\nTry it for real:  node src/cli.js scan <folder>   (demo files left in ${base})`);
}

const HELP = `SW-9 — find where your disk space went, plan a cleanup, quarantine safely.

Usage:
  sw9 scan <folder> [--duplicates] [--top N] [--rules rules.json] [--json]
  sw9 plan <folder> [--categories cache,log] [--safety safe] [--min-size 10MB]
                    [--min-age 30d] [--duplicates] [--out plan.json] [--json]
  sw9 apply <plan.json> --quarantine <folder>     move planned files to quarantine
  sw9 restore <sw9-manifest.json>                 move quarantined files back
  sw9 snapshot <folder> --out snap.json
  sw9 diff <before.json> <after.json>
  sw9 disk [folder] [--history history.jsonl]     capacity + fill-up forecast
  sw9 serve [--port 4179]                         local web studio (127.0.0.1)
  sw9 demo                                        throwaway messy folder

Scanning and planning never change anything. Apply only moves files into a
quarantine folder with a manifest — SW-9 never permanently deletes.`;

function main(argv) {
  const { positional, flags } = parseArgs(argv);
  const [command, ...rest] = positional;
  try {
    switch (command) {
      case 'scan': {
        const result = scanFromFlags(rest[0] || '.', flags);
        if (flags.json) {
          console.log(JSON.stringify({ ...result, files: result.files.slice(0, 200) }, null, 2));
        } else printScan(result, flags);
        break;
      }
      case 'plan': {
        const plan = planFromFlags(scanFromFlags(rest[0] || '.', flags), flags);
        if (flags.out) fs.writeFileSync(flags.out, `${JSON.stringify(plan, null, 2)}\n`);
        if (flags.json) console.log(JSON.stringify(plan, null, 2));
        else { printPlan(plan); if (flags.out) console.log(`\nPlan written to ${flags.out}`); }
        break;
      }
      case 'apply': {
        if (!rest[0]) throw new Error('usage: sw9 apply <plan.json> --quarantine <folder>');
        if (!flags.quarantine) throw new Error('--quarantine <folder> is required (files are moved, never deleted)');
        const plan = JSON.parse(fs.readFileSync(rest[0], 'utf8'));
        const result = core.applyPlan(plan, flags.quarantine);
        console.log(`Moved ${result.moved.length} files (${formatBytes(result.totalBytes)}) to ${result.batchDir}`);
        for (const s of result.skipped) console.log(`  skipped ${s.rel}: ${s.why}`);
        console.log(`Manifest: ${result.manifestPath}`);
        console.log(`Undo any time:  sw9 restore ${result.manifestPath}`);
        break;
      }
      case 'restore': {
        if (!rest[0]) throw new Error('usage: sw9 restore <sw9-manifest.json>');
        const result = core.restoreManifest(rest[0]);
        console.log(`Restored ${result.restored.length} files.`);
        for (const s of result.skipped) console.log(`  skipped ${s.rel}: ${s.why}`);
        break;
      }
      case 'snapshot': {
        const snap = core.makeSnapshot(scanFromFlags(rest[0] || '.', flags));
        if (flags.out) { fs.writeFileSync(flags.out, `${JSON.stringify(snap, null, 2)}\n`); console.log(`Snapshot of ${snap.root}: ${snap.fileCount} files, ${formatBytes(snap.totalBytes)} -> ${flags.out}`); }
        else console.log(JSON.stringify(snap, null, 2));
        break;
      }
      case 'diff': {
        if (!rest[0] || !rest[1]) throw new Error('usage: sw9 diff <before.json> <after.json>');
        const diff = core.diffSnapshots(
          JSON.parse(fs.readFileSync(rest[0], 'utf8')),
          JSON.parse(fs.readFileSync(rest[1], 'utf8')),
        );
        if (flags.json) { console.log(JSON.stringify(diff, null, 2)); break; }
        console.log(`${diff.from} -> ${diff.to}`);
        console.log(`Net change: ${diff.netBytes >= 0 ? '+' : '-'}${formatBytes(Math.abs(diff.netBytes))}`);
        const show = (label, rows, fmt) => {
          if (!rows.length) return;
          console.log(`\n${label} (${rows.length}):`);
          for (const r of rows.slice(0, 15)) console.log(`  ${fmt(r)}`);
        };
        show('Grown', diff.grown, (r) => `+${formatBytes(r.delta)}  ${r.rel}`);
        show('Added', diff.added, (r) => `${formatBytes(r.size)}  ${r.rel}`);
        show('Removed', diff.removed, (r) => `${formatBytes(r.size)}  ${r.rel}`);
        show('Shrunk', diff.shrunk, (r) => `-${formatBytes(Math.abs(r.delta))}  ${r.rel}`);
        console.log(`\nUnchanged: ${diff.unchanged} files`);
        break;
      }
      case 'disk': {
        const usage = core.diskUsage(rest[0] || '.');
        console.log(`${usage.path}: ${formatBytes(usage.usedBytes)} used of ${formatBytes(usage.totalBytes)} (${usage.usedPercent}%), ${formatBytes(usage.freeBytes)} free`);
        if (flags.history) {
          const point = { t: Date.now(), usedBytes: usage.usedBytes, totalBytes: usage.totalBytes };
          fs.appendFileSync(flags.history, `${JSON.stringify(point)}\n`);
          const points = fs.readFileSync(flags.history, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
          const fc = core.forecast(points);
          if (fc.bytesPerDay !== null) {
            console.log(`Trend over ${fc.points} readings: ${fc.bytesPerDay >= 0 ? '+' : '-'}${formatBytes(Math.abs(fc.bytesPerDay))}/day` +
              (fc.daysUntilFull !== null ? ` — full in about ${fc.daysUntilFull} days at this rate` : ''));
          } else console.log(`History recorded (${fc.points} reading${fc.points === 1 ? '' : 's'}); run again later for a trend.`);
        }
        break;
      }
      case 'serve': {
        const port = Number(flags.port || 4179);
        startServer(port).then((server) => {
          console.log(`SW-9 studio at http://127.0.0.1:${server.address().port}/  (local only, read-only + planning)`);
        });
        break;
      }
      case 'demo': demo(); break;
      case undefined:
      case 'help': console.log(HELP); break;
      default: console.error(`unknown command: ${command}\n\n${HELP}`); process.exitCode = 2;
    }
  } catch (err) {
    console.error(`error: ${err.message}`);
    process.exitCode = 1;
  }
}

if (require.main === module) main(process.argv.slice(2));
module.exports = { parseArgs, HELP };
