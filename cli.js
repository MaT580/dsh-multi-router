#!/usr/bin/env node
import { runCli } from './lib/cli.js'

const code = runCli(process.argv.slice(2))
process.exitCode = code
