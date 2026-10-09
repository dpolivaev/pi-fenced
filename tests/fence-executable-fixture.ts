import { mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

export function writeExecutableScript(path: string, source: string): void {
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(path, `#!/usr/bin/env node\n${source}\n`, { mode: 0o755 });
}

export function writeRecordingFence(path: string, logPath: string): void {
	writeExecutableScript(path, `
const { appendFileSync } = require("node:fs");
appendFileSync(${JSON.stringify(logPath)}, JSON.stringify({
	args: process.argv.slice(2),
	selected: process.env.PI_FENCED_FENCE_BIN,
	marker: process.env.TEST_FENCE_MARKER,
}) + "\\n");
`);
}
