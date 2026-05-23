import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolvePiFencedRoot } from "../runtime-root.ts";

export const TEST_TMPDIR = tmpdir();
export const TEST_PI_ROOT = join(TEST_TMPDIR, "pi");
export const TEST_SHARED_RUNTIME_ROOT = resolvePiFencedRoot({
	tmpParentDir: "/tmp",
});

export function piTmpPath(...parts: string[]): string {
	return join(TEST_PI_ROOT, ...parts);
}

export function sharedRuntimePath(...parts: string[]): string {
	return join(TEST_SHARED_RUNTIME_ROOT, ...parts);
}

export function createPiTempRoot(prefix: string): string {
	mkdirSync(TEST_PI_ROOT, { recursive: true });
	return mkdtempSync(join(TEST_PI_ROOT, prefix));
}
