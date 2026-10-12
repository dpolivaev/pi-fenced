import { spawn } from "node:child_process";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { writeFileSync } from "node:fs";
import type { ArtifactDirectoryDependencies } from "../apply/artifact-directory.ts";

/** Runs the actual packaged worker with test-controlled syscall interleavings. */
export function controlledArtifactWorker(root: string, operations: string): ArtifactDirectoryDependencies {
	let sequence = 0;
	return {
		spawnWorker(workerPath) {
			const fixturePath = join(root, `artifact-worker-${sequence++}.mjs`);
			writeFileSync(fixturePath, `
import * as fs from 'node:fs';
import { runArtifactDirectoryWorker } from ${JSON.stringify(pathToFileURL(workerPath).href)};
const fileOps = { ...fs };
const processOps = {
  platform: process.platform,
  chdir: process.chdir.bind(process),
  on: process.on.bind(process),
  send: process.send.bind(process),
  exit: process.exit.bind(process),
};
${operations}
runArtifactDirectoryWorker(fileOps, processOps);
`, { mode: 0o600 });
			return spawn(process.execPath, [fixturePath], { stdio: ["ignore", "ignore", "ignore", "ipc"] });
		},
	};
}
