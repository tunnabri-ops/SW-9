'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const core = require('../src/sweep');
const { handle, TOOLS } = require('../src/mcp');
const { startServer } = require('../src/server');

function fixture(t) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'sw9-test-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const root = path.join(base, 'project');
  const now = Date.now();
  const old = new Date(now - 90 * core.DAY_MS);
  const write = (rel, content, mtime) => {
    const file = path.join(root, rel);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content);
    if (mtime) fs.utimesSync(file, mtime, mtime);
    return file;
  };
  write('src/app.js', 'console.log(1);\n');
  write('README.md', '# hi\n');
  write('node_modules/lib/index.js', Buffer.alloc(5000, 65));
  write('.cache/blob.bin', Buffer.alloc(3000, 66), old);
  write('dist/bundle.js', Buffer.alloc(2000, 67));
  write('logs/old.log', Buffer.alloc(1000, 68), old);
  write('logs/fresh.log', Buffer.alloc(500, 69));
  write('Downloads/setup.dmg', Buffer.alloc(8000, 70), old);
  write('photos/a.jpg', Buffer.alloc(4000, 71));
  write('photos/b.jpg', Buffer.alloc(4000, 71)); // exact duplicate of a.jpg
  write('photos/c.jpg', Buffer.alloc(4000, 72)); // same size, different bytes
  write('.git/objects/pack.bin', Buffer.alloc(9000, 73));
  write('junk.tmp', 'x');
  write('.DS_Store', 'xx');
  fs.mkdirSync(path.join(root, 'empty-dir'), { recursive: true });
  return { base, root, now };
}

test('formatBytes and parsers', () => {
  assert.equal(core.formatBytes(0), '0 B');
  assert.equal(core.formatBytes(1536), '1.5 KB');
  assert.equal(core.formatBytes(5 * 1024 ** 3), '5.0 GB');
  assert.equal(core.parseSize('10MB'), 10 * 1024 ** 2);
  assert.equal(core.parseSize('1.5g'), Math.round(1.5 * 1024 ** 3));
  assert.equal(core.parseSize('nonsense'), null);
  assert.equal(core.parseAge('30d'), 30 * core.DAY_MS);
  assert.equal(core.parseAge('2w'), 14 * core.DAY_MS);
  assert.equal(core.parseAge('x'), null);
});

test('classify: cache safe, dependencies review, .git keep, code keep', () => {
  assert.equal(core.classify('.cache/blob.bin').safety, 'safe');
  assert.equal(core.classify('node_modules/lib/index.js').category, 'dependencies');
  assert.equal(core.classify('node_modules/lib/index.js').safety, 'review');
  assert.equal(core.classify('.git/objects/pack.bin').safety, 'keep');
  assert.equal(core.classify('src/app.js').safety, 'keep');
  assert.equal(core.classify('dist/bundle.js').category, 'build-output');
  assert.equal(core.classify('Downloads/setup.dmg').category, 'installer');
});

test('classify: log safety depends on age, temp junk is safe', () => {
  assert.equal(core.classify('a.log', { ageMs: 90 * core.DAY_MS }).safety, 'safe');
  assert.equal(core.classify('a.log', { ageMs: 1 * core.DAY_MS }).safety, 'review');
  assert.equal(core.classify('.DS_Store').safety, 'safe');
  assert.equal(core.classify('movie.mp4').category, 'media');
});

test('classify: custom rules win over built-ins', () => {
  const rules = [{ pattern: 'exports/**', category: 'export', safety: 'review', reason: 'old exports' }];
  const hit = core.classify('exports/report.pdf', { rules });
  assert.equal(hit.category, 'export');
  assert.equal(hit.safety, 'review');
  assert.equal(core.classify('docs/report.pdf', { rules }).category, 'document');
});

test('scan summarises categories, safety and empty dirs', (t) => {
  const { root, now } = fixture(t);
  const result = core.scan(root, { now });
  assert.equal(result.summary.fileCount, 14);
  assert.ok(result.summary.bySafety.safe.bytes >= 3000);
  assert.ok(result.summary.bySafety.review.bytes >= 5000);
  assert.ok(result.emptyDirs.includes('empty-dir'));
  const categories = result.summary.byCategory.map((c) => c.name);
  assert.ok(categories.includes('cache'));
  assert.ok(categories.includes('dependencies'));
  assert.equal(result.files[0].rel, path.join('.git', 'objects', 'pack.bin')); // largest first
});

test('scan rejects missing folders and files', (t) => {
  const { root } = fixture(t);
  assert.throws(() => core.scan(path.join(root, 'nope')), /not found/);
  assert.throws(() => core.scan(path.join(root, 'README.md')), /not a folder/);
});

test('scan skips symlinks by default and counts them', (t) => {
  const { root } = fixture(t);
  try { fs.symlinkSync(path.join(root, 'photos'), path.join(root, 'link-photos')); }
  catch { t.skip('symlinks not permitted here'); return; }
  const result = core.scan(root);
  assert.equal(result.symlinkCount, 1);
  assert.ok(!result.files.some((f) => f.rel.startsWith('link-photos')));
});

test('topFolders aggregates nested sizes', (t) => {
  const { root } = fixture(t);
  const folders = core.topFolders(core.scan(root).files, 5);
  assert.equal(folders[0].dir, 'photos'); // 3 x 4000
  assert.equal(folders[0].bytes, 12000);
});

test('findDuplicates hashes only same-size files and picks a keeper', (t) => {
  const { root } = fixture(t);
  const result = core.scan(root, { hashDuplicates: true });
  assert.equal(result.duplicates.length, 1);
  const group = result.duplicates[0];
  assert.equal(group.count, 2);
  assert.equal(group.wastedBytes, 4000);
  assert.ok([group.keep, ...group.copies].every((rel) => rel.includes('photos')));
});

test('buildPlan filters by safety, category, size and age', (t) => {
  const { root, now } = fixture(t);
  const result = core.scan(root, { now });
  const safeOnly = core.buildPlan(result, { safety: ['safe'] });
  assert.ok(safeOnly.items.every((i) => i.safety === 'safe'));
  assert.ok(safeOnly.items.some((i) => i.rel.includes('.cache')));
  assert.ok(!safeOnly.items.some((i) => i.rel.includes('node_modules')));

  const cacheOnly = core.buildPlan(result, { categories: ['cache'] });
  assert.equal(cacheOnly.fileCount, 1);

  const bigOld = core.buildPlan(result, { minSize: 2500, minAgeMs: 30 * core.DAY_MS });
  assert.ok(bigOld.items.every((i) => i.size >= 2500 && i.ageDays >= 30));
  assert.ok(bigOld.items.some((i) => i.rel.includes('setup.dmg')));
});

test('buildPlan never includes .git or keep files, duplicates are review', (t) => {
  const { root, now } = fixture(t);
  const result = core.scan(root, { now, hashDuplicates: true });
  const plan = core.buildPlan(result, { includeDuplicates: true });
  assert.ok(!plan.items.some((i) => i.rel.includes('.git')));
  assert.ok(!plan.items.some((i) => i.rel.endsWith('app.js')));
  const dupe = plan.items.find((i) => i.category === 'duplicate');
  assert.ok(dupe);
  assert.equal(dupe.safety, 'review');
  assert.match(dupe.reason, /exact duplicate of/);
});

test('applyPlan moves to quarantine with a manifest, restore brings it back', (t) => {
  const { base, root, now } = fixture(t);
  const plan = core.buildPlan(core.scan(root, { now }), { categories: ['cache', 'temp'] });
  const quarantine = path.join(base, 'quarantine');
  const applied = core.applyPlan(plan, quarantine, { now });
  assert.ok(applied.moved.length >= 2);
  assert.ok(!fs.existsSync(path.join(root, '.cache', 'blob.bin')));
  assert.ok(fs.existsSync(applied.manifestPath));
  for (const moved of applied.moved) {
    assert.equal(core.sha256File(moved.to), moved.sha256);
  }
  const restored = core.restoreManifest(applied.manifestPath);
  assert.equal(restored.restored.length, applied.moved.length);
  assert.ok(fs.existsSync(path.join(root, '.cache', 'blob.bin')));
});

test('applyPlan refuses unsafe roots and quarantine inside the scan', (t) => {
  const { root, now } = fixture(t);
  const plan = core.buildPlan(core.scan(root, { now }));
  assert.throws(() => core.applyPlan(plan, path.join(root, 'q')), /outside the scanned folder/);
  assert.throws(() => core.applyPlan({ root: '/', items: [] }, '/tmp/q'), /filesystem root/);
  assert.throws(() => core.applyPlan({ root: os.homedir(), items: [] }, '/tmp/q'), /home folder/);
  assert.throws(() => core.applyPlan(plan, ''), /quarantine folder is required/);
});

test('applyPlan skips items outside the root or already gone', (t) => {
  const { base, root, now } = fixture(t);
  const plan = core.buildPlan(core.scan(root, { now }), { categories: ['cache'] });
  plan.items.push({ path: '/etc/hosts', rel: '../hosts', size: 1, category: 'cache' });
  plan.items.push({ path: path.join(root, 'ghost.bin'), rel: 'ghost.bin', size: 1, category: 'cache' });
  const applied = core.applyPlan(plan, path.join(base, 'q'), { now });
  assert.equal(applied.moved.length, 1);
  assert.equal(applied.skipped.length, 2);
});

test('restore refuses to overwrite an existing file', (t) => {
  const { base, root, now } = fixture(t);
  const plan = core.buildPlan(core.scan(root, { now }), { categories: ['cache'] });
  const applied = core.applyPlan(plan, path.join(base, 'q'), { now });
  fs.mkdirSync(path.join(root, '.cache'), { recursive: true });
  fs.writeFileSync(path.join(root, '.cache', 'blob.bin'), 'new content');
  const restored = core.restoreManifest(applied.manifestPath);
  assert.equal(restored.restored.length, 0);
  assert.equal(restored.skipped.length, 1);
  assert.equal(fs.readFileSync(path.join(root, '.cache', 'blob.bin'), 'utf8'), 'new content');
});

test('snapshot diff reports added, removed, grown and net change', (t) => {
  const { root } = fixture(t);
  const before = core.makeSnapshot(core.scan(root));
  fs.writeFileSync(path.join(root, 'new.bin'), Buffer.alloc(777));
  fs.rmSync(path.join(root, 'junk.tmp'));
  fs.appendFileSync(path.join(root, 'README.md'), 'more text here');
  const after = core.makeSnapshot(core.scan(root));
  const diff = core.diffSnapshots(before, after);
  assert.ok(diff.added.some((r) => r.rel === 'new.bin' && r.size === 777));
  assert.ok(diff.removed.some((r) => r.rel === 'junk.tmp'));
  assert.ok(diff.grown.some((r) => r.rel === 'README.md'));
  assert.equal(diff.netBytes, after.totalBytes - before.totalBytes);
});

test('diskUsage returns sane numbers for a real folder', (t) => {
  const { root } = fixture(t);
  const usage = core.diskUsage(root);
  assert.ok(usage.totalBytes > 0);
  assert.ok(usage.freeBytes >= 0);
  assert.ok(usage.usedPercent >= 0 && usage.usedPercent <= 100);
});

test('forecast fits a slope and estimates days until full', () => {
  const day = core.DAY_MS;
  const points = [0, 1, 2, 3].map((d) => ({
    t: d * day, usedBytes: 1000 + d * 100, totalBytes: 2000,
  }));
  const fc = core.forecast(points);
  assert.equal(fc.bytesPerDay, 100);
  assert.equal(fc.daysUntilFull, 7); // (2000 - 1300) / 100
  assert.equal(core.forecast(points.slice(0, 1)).bytesPerDay, null);
  const falling = core.forecast(points.map((p, i) => ({ ...p, usedBytes: 1000 - i * 50 })));
  assert.equal(falling.daysUntilFull, null);
});

test('MCP handler lists tools and answers read-only calls', (t) => {
  const { root } = fixture(t);
  assert.equal(TOOLS.length, 5);
  const list = handle({ jsonrpc: '2.0', id: 1, method: 'tools/list' });
  assert.equal(list.result.tools.length, 5);
  const call = handle({
    jsonrpc: '2.0', id: 2, method: 'tools/call',
    params: { name: 'sw9_classify', arguments: { relPath: '.cache/x.bin' } },
  });
  assert.match(call.result.content[0].text, /"safe"/);
  const scan = handle({
    jsonrpc: '2.0', id: 3, method: 'tools/call',
    params: { name: 'sw9_scan', arguments: { path: root } },
  });
  assert.match(scan.result.content[0].text, /fileCount/);
  const bad = handle({
    jsonrpc: '2.0', id: 4, method: 'tools/call',
    params: { name: 'sw9_nope', arguments: {} },
  });
  assert.equal(bad.result.isError, true);
});

test('web studio serves the page and scan/plan/disk APIs', async (t) => {
  const { root } = fixture(t);
  const server = await startServer(0);
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.address().port}`;
  const page = await (await fetch(`${base}/`)).text();
  assert.match(page, /SW-9/);
  const scan = await (await fetch(`${base}/api/scan`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ path: root, duplicates: true }),
  })).json();
  assert.equal(scan.summary.fileCount, 14);
  assert.equal(scan.duplicates.length, 1);
  const plan = await (await fetch(`${base}/api/plan`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ path: root, categories: ['cache'] }),
  })).json();
  assert.equal(plan.fileCount, 1);
  const disk = await (await fetch(`${base}/api/disk?path=${encodeURIComponent(root)}`)).json();
  assert.ok(disk.totalBytes > 0);
  const missing = await fetch(`${base}/api/scan`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ path: path.join(root, 'nope') }),
  });
  assert.equal(missing.status, 400);
});
