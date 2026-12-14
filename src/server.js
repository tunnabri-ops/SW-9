'use strict';
/*
 * Local web studio. Binds to 127.0.0.1 only and exposes read-only scan /
 * plan / disk endpoints — applying a plan stays a deliberate CLI action.
 */
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const core = require('./sweep');

function sendJson(res, status, body) {
  const text = JSON.stringify(body);
  res.writeHead(status, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(text) });
  res.end(text);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let data = '';
    req.on('data', (chunk) => {
      data += chunk;
      if (data.length > 1024 * 1024) { reject(new Error('request too large')); req.destroy(); }
    });
    req.on('end', () => {
      try { resolve(data ? JSON.parse(data) : {}); } catch { reject(new Error('invalid JSON body')); }
    });
    req.on('error', reject);
  });
}

function scanPayload(result) {
  return {
    root: result.root,
    scannedAt: result.scannedAt,
    truncated: result.truncated,
    symlinkCount: result.symlinkCount,
    errorCount: result.errors.length,
    emptyDirs: result.emptyDirs.slice(0, 50),
    summary: result.summary,
    topFolders: core.topFolders(result.files, 15),
    largest: result.files.slice(0, 50).map((f) => ({
      rel: f.rel, size: f.size, category: f.category, safety: f.safety,
      reason: f.reason, ageDays: f.ageDays,
    })),
    duplicates: result.duplicates.slice(0, 25),
  };
}

function createServer() {
  const indexHtml = path.join(__dirname, '..', 'public', 'index.html');
  return http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url, 'http://127.0.0.1');
      if (req.method === 'GET' && url.pathname === '/') {
        const html = fs.readFileSync(indexHtml);
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        res.end(html);
      } else if (req.method === 'GET' && url.pathname === '/api/disk') {
        sendJson(res, 200, core.diskUsage(url.searchParams.get('path') || '.'));
      } else if (req.method === 'POST' && url.pathname === '/api/scan') {
        const body = await readBody(req);
        const result = core.scan(body.path || '.', { hashDuplicates: Boolean(body.duplicates) });
        sendJson(res, 200, scanPayload(result));
      } else if (req.method === 'POST' && url.pathname === '/api/plan') {
        const body = await readBody(req);
        const result = core.scan(body.path || '.', { hashDuplicates: Boolean(body.duplicates) });
        const categories = Array.isArray(body.categories) && body.categories.length ? [...body.categories] : undefined;
        if (categories && body.duplicates && !categories.includes('duplicate')) categories.push('duplicate');
        const plan = core.buildPlan(result, {
          categories,
          safety: Array.isArray(body.safety) && body.safety.length ? body.safety : undefined,
          minSize: body.minSize ? core.parseSize(body.minSize) ?? undefined : undefined,
          minAgeMs: body.minAge ? core.parseAge(body.minAge) ?? undefined : undefined,
          includeDuplicates: Boolean(body.duplicates),
          limit: 500,
        });
        sendJson(res, 200, plan);
      } else {
        sendJson(res, 404, { error: 'not found' });
      }
    } catch (err) {
      sendJson(res, 400, { error: err.message });
    }
  });
}

function startServer(port = 4179) {
  const server = createServer();
  return new Promise((resolve) => {
    server.listen(port, '127.0.0.1', () => resolve(server));
  });
}

module.exports = { createServer, startServer, scanPayload };
