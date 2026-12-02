#!/usr/bin/env node
import { runDoctor } from "./doctor.ts"

const result = await runDoctor()
process.exitCode = result.ok ? 0 : 1
