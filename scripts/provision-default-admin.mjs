#!/usr/bin/env node
// Compatibility entry: tenant-only, including the original --data / --out options.
import { existsSync } from 'node:fs'
const compiled = new URL('../dist/admin-cli.js', import.meta.url)
const { runAdminCli } = existsSync(compiled) ? await import(compiled.href)
  : await (await import('tsx/esm/api')).tsImport('../src/admin-cli.ts', import.meta.url)
process.exitCode = await runAdminCli(['tenant', 'init', ...process.argv.slice(2)])
