#!/usr/bin/env node
import { runCli } from '../dist/index.js'

const code = await runCli(process.argv.slice(2))
if (typeof code === 'number' && code !== 0) process.exit(code)
