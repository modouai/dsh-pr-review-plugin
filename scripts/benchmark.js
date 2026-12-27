#!/usr/bin/env node
/**
 * Review benchmark CLI.
 *
 *   node scripts/benchmark.js summarize [file...]
 *   node scripts/benchmark.js compare <baseline> <candidate>
 *   node scripts/benchmark.js extract [file...] [--out fixture.json]
 *
 * A file is a saved review cache (~/.dsh/pr-review/<slug>.json), a sanitized fixture from
 * `extract`, or a single review record. With no file argument, summarize/extract read every
 * cache file under ~/.dsh/pr-review (settings.json excluded).
 */

import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';

import {
  casesOf,
  compareSummaries,
  extractFixtures,
  summarizeAll,
} from '../benchmark.js';

function cacheDir() {
  return path.join(homedir(), '.dsh', 'pr-review');
}

function defaultFiles() {
  try {
    return readdirSync(cacheDir())
      .filter((name) => name.endsWith('.json') && name !== 'settings.json')
      .sort()
      .map((name) => path.join(cacheDir(), name));
  } catch {
    return [];
  }
}

function loadFile(file) {
  return JSON.parse(readFileSync(file, 'utf8'));
}

function loadMany(files) {
  const paths = files.length > 0 ? files : defaultFiles();
  if (paths.length === 0) {
    console.error('没有找到可读的审查缓存（~/.dsh/pr-review/*.json），请传入文件路径。');
    process.exitCode = 1;
    return [];
  }
  return paths.map(loadFile);
}

function printSummary(summary) {
  const pairs = [
    ['cases', summary.cases],
    ['rounds', summary.rounds],
    ['findings', summary.findings],
    ['blocks', summary.blocks],
    ['suggests', summary.suggests],
    ['dismissed', summary.dismissed],
    ['repeatedDismissed', summary.repeatedDismissed],
    ['precisionProxy', summary.precisionProxy === null ? '—' : summary.precisionProxy.toFixed(3)],
    ['coverageRate', summary.coverageRate === null ? '—' : summary.coverageRate.toFixed(3)],
    ['failureRate', summary.failureRate === null ? '—' : summary.failureRate.toFixed(3)],
    ['resolutionRate', summary.resolutionRate === null ? '—' : summary.resolutionRate.toFixed(3)],
    ['averageDurationMs', summary.averageDurationMs === null ? '—' : Math.round(summary.averageDurationMs)],
  ];
  for (const [key, value] of pairs) console.log(`${key}: ${value}`);
}

function main(argv) {
  const command = argv[0] ?? 'summarize';
  if (command === 'summarize') {
    const inputs = loadMany(argv.slice(1));
    if (inputs.length === 0) return;
    printSummary(summarizeAll(inputs));
    return;
  }
  if (command === 'compare') {
    const [baselinePath, candidatePath] = argv.slice(1);
    if (baselinePath === undefined || candidatePath === undefined) {
      console.error('用法: node scripts/benchmark.js compare <baseline> <candidate>');
      process.exitCode = 1;
      return;
    }
    const baseline = summarizeAll([loadFile(baselinePath)]);
    const candidate = summarizeAll([loadFile(candidatePath)]);
    console.log(compareSummaries(baseline, candidate).text);
    return;
  }
  if (command === 'extract') {
    const args = argv.slice(1);
    const outIndex = args.indexOf('--out');
    const outPath = outIndex === -1 ? null : args[outIndex + 1];
    const files = args.filter((arg, index) => arg !== '--out' && (outIndex === -1 || index !== outIndex + 1));
    const inputs = loadMany(files);
    if (inputs.length === 0) return;
    const merged = { schema: 1, cases: inputs.flatMap((input) => extractFixtures(input).cases) };
    if (casesOf(merged).length === 0) {
      console.error('输入里没有可提取的审查记录。');
      process.exitCode = 1;
      return;
    }
    const text = `${JSON.stringify(merged, null, 2)}\n`;
    if (outPath !== null) writeFileSync(outPath, text, 'utf8');
    else process.stdout.write(text);
    return;
  }
  console.error('用法: node scripts/benchmark.js summarize|compare|extract ...');
  process.exitCode = 1;
}

main(process.argv.slice(2));
