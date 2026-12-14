#!/usr/bin/env node
'use strict';
/*
 * Minimal MCP stdio server (JSON-RPC 2.0, newline-delimited).
 * All tools are read-only: an agent can scan and plan, but applying a plan
 * (moving files to quarantine) stays a deliberate human CLI action.
 */
const fs = require('node:fs');
const readline = require('node:readline');
const core = require('./sweep');
const { scanPayload } = require('./server');

const TOOLS = [
  {
    name: 'sw9_scan',
    description: 'Scan a folder read-only: total size, category breakdown, largest files/folders, reclaimable safe vs review bytes, optional exact duplicates.',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Folder to scan' },
        duplicates: { type: 'boolean', description: 'Hash same-size files to find exact duplicates' },
      },
      required: ['path'],
    },
  },
  {
    name: 'sw9_plan',
    description: 'Build a dry-run cleanup plan for a folder. Nothing is moved or deleted.',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string' },
        categories: { type: 'array', items: { type: 'string' } },
        safety: { type: 'array', items: { type: 'string', enum: ['safe', 'review'] } },
        minSize: { type: 'string', description: 'e.g. 10MB' },
        minAge: { type: 'string', description: 'e.g. 30d' },
        duplicates: { type: 'boolean' },
      },
      required: ['path'],
    },
  },
  {
    name: 'sw9_disk',
    description: 'Capacity of the volume holding a path: total, used, free, percent used.',
    inputSchema: { type: 'object', properties: { path: { type: 'string' } } },
  },
  {
    name: 'sw9_classify',
    description: 'Classify one relative path: category, safety (safe/review/keep) and the reason.',
    inputSchema: {
      type: 'object',
      properties: { relPath: { type: 'string' }, ageDays: { type: 'number' } },
      required: ['relPath'],
    },
  },
  {
    name: 'sw9_diff',
    description: 'Diff two SW-9 snapshot JSON files: added, removed, grown, shrunk, net change.',
    inputSchema: {
      type: 'object',
      properties: { before: { type: 'string' }, after: { type: 'string' } },
      required: ['before', 'after'],
    },
  },
];

function callTool(name, args = {}) {
  switch (name) {
    case 'sw9_scan':
      return scanPayload(core.scan(args.path, { hashDuplicates: Boolean(args.duplicates) }));
    case 'sw9_plan': {
      const result = core.scan(args.path, { hashDuplicates: Boolean(args.duplicates) });
      const categories = Array.isArray(args.categories) ? [...args.categories] : args.categories;
      if (categories && args.duplicates && !categories.includes('duplicate')) categories.push('duplicate');
      return core.buildPlan(result, {
        categories, safety: args.safety,
        minSize: args.minSize ? core.parseSize(args.minSize) ?? undefined : undefined,
        minAgeMs: args.minAge ? core.parseAge(args.minAge) ?? undefined : undefined,
        includeDuplicates: Boolean(args.duplicates), limit: 500,
      });
    }
    case 'sw9_disk': return core.diskUsage(args.path || '.');
    case 'sw9_classify':
      return core.classify(args.relPath, { ageMs: (args.ageDays || 0) * core.DAY_MS });
    case 'sw9_diff':
      return core.diffSnapshots(
        JSON.parse(fs.readFileSync(args.before, 'utf8')),
        JSON.parse(fs.readFileSync(args.after, 'utf8')),
      );
    default: throw new Error(`unknown tool: ${name}`);
  }
}

function handle(message) {
  const { id, method, params } = message;
  if (method === 'initialize') {
    return {
      jsonrpc: '2.0', id,
      result: {
        protocolVersion: params?.protocolVersion || '2024-11-05',
        capabilities: { tools: {} },
        serverInfo: { name: 'sw9', version: '1.0.0' },
      },
    };
  }
  if (method === 'tools/list') return { jsonrpc: '2.0', id, result: { tools: TOOLS } };
  if (method === 'tools/call') {
    try {
      const result = callTool(params.name, params.arguments);
      return { jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] } };
    } catch (err) {
      return { jsonrpc: '2.0', id, result: { isError: true, content: [{ type: 'text', text: err.message }] } };
    }
  }
  if (method === 'ping') return { jsonrpc: '2.0', id, result: {} };
  if (id === undefined) return null; // notification
  return { jsonrpc: '2.0', id, error: { code: -32601, message: `method not found: ${method}` } };
}

if (require.main === module) {
  const rl = readline.createInterface({ input: process.stdin });
  rl.on('line', (line) => {
    if (!line.trim()) return;
    let message;
    try { message = JSON.parse(line); } catch { return; }
    const response = handle(message);
    if (response) process.stdout.write(`${JSON.stringify(response)}\n`);
  });
}

module.exports = { TOOLS, callTool, handle };
