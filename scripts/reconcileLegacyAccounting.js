#!/usr/bin/env node
// Dry-run only: inspect historical accounting exceptions and print a JSON
// baseline proposal. This script NEVER writes to MongoDB.
const fs = require('fs');
const path = require('path');
const mongoose = require('mongoose');
const { reconcileSnapshot, reconcileCooperative } = require('../services/migrationReconciliationService');

const argValue = (name) => {
  const idx = process.argv.indexOf(name);
  return idx >= 0 ? process.argv[idx + 1] : null;
};

(async () => {
  const fixture = argValue('--fixture');
  const cooperativeId = argValue('--cooperativeId');
  let result;
  if (fixture) {
    const raw = fs.readFileSync(path.resolve(fixture), 'utf8');
    result = reconcileSnapshot(JSON.parse(raw));
  } else if (cooperativeId) {
    const uri = process.env.MONGO_URI || process.env.MONGODB_URI;
    if (!uri) throw new Error('MONGO_URI is required for live dry-run');
    await mongoose.connect(uri);
    result = await reconcileCooperative(cooperativeId);
  } else {
    console.error('Usage: node scripts/reconcileLegacyAccounting.js --fixture <file.json> | --cooperativeId <id>');
    process.exit(2);
  }
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
})().catch(async (error) => {
  console.error(error.message);
  try { await mongoose.disconnect(); } catch (_) {}
  process.exit(1);
});
