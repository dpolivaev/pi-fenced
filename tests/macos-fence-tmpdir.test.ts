import assert from "node:assert/strict";
import type { Stats } from "node:fs";
import test from "node:test";
import {
	MACOS_FENCE_TMPDIR_MODE,
	prepareMacosFenceTmpDir,
} from "../launcher/macos-fence-tmpdir.ts";

function createStats(input: {
	uid: number;
	mode: number;
	isDirectory?: boolean;
	isSymbolicLink?: boolean;
}): Stats {
	return {
		uid: input.uid,
		mode: input.mode,
		isDirectory: () => input.isDirectory ?? true,
		isSymbolicLink: () => input.isSymbolicLink ?? false,
	} as Stats;
}

test("prepareMacosFenceTmpDir creates missing directory and adjusts permissions", () => {
	const statsByPath = new Map<string, Stats>();
	const mkdirCalls: Array<{ pathValue: string; mode: number }> = [];
	const chmodCalls: Array<{ pathValue: string; mode: number }> = [];

	const result = prepareMacosFenceTmpDir(
		{
			path: "/tmp/fence-test",
			currentUid: 501,
		},
		{
			chmodSync: (pathValue, mode) => {
				chmodCalls.push({ pathValue, mode });
				statsByPath.set(pathValue, createStats({ uid: 501, mode }));
			},
			lstatSync: (pathValue) => {
				const stats = statsByPath.get(pathValue);
				if (!stats) {
					const error = new Error("missing") as NodeJS.ErrnoException;
					error.code = "ENOENT";
					throw error;
				}
				return stats;
			},
			mkdirSync: (pathValue, mode) => {
				mkdirCalls.push({ pathValue, mode });
				statsByPath.set(pathValue, createStats({ uid: 501, mode: 0o700 }));
			},
		},
	);

	assert.deepEqual(mkdirCalls, [{ pathValue: "/tmp/fence-test", mode: 0o777 }]);
	assert.deepEqual(chmodCalls, [{ pathValue: "/tmp/fence-test", mode: MACOS_FENCE_TMPDIR_MODE }]);
	assert.deepEqual(result, {
		path: "/tmp/fence-test",
		created: true,
		permissionsAdjusted: true,
	});
});

test("prepareMacosFenceTmpDir adjusts permissions for owned directory", () => {
	const chmodCalls: Array<{ pathValue: string; mode: number }> = [];

	const result = prepareMacosFenceTmpDir(
		{
			path: "/tmp/fence-test",
			currentUid: 501,
		},
		{
			chmodSync: (pathValue, mode) => {
				chmodCalls.push({ pathValue, mode });
			},
			lstatSync: () => createStats({ uid: 501, mode: 0o755 }),
			mkdirSync: () => {
				const error = new Error("exists") as NodeJS.ErrnoException;
				error.code = "EEXIST";
				throw error;
			},
		},
	);

	assert.deepEqual(chmodCalls, [{ pathValue: "/tmp/fence-test", mode: MACOS_FENCE_TMPDIR_MODE }]);
	assert.deepEqual(result, {
		path: "/tmp/fence-test",
		created: false,
		permissionsAdjusted: true,
	});
});

test("prepareMacosFenceTmpDir warns when another user owns a restrictive directory", () => {
	const chmodCalls: Array<{ pathValue: string; mode: number }> = [];

	const result = prepareMacosFenceTmpDir(
		{
			path: "/tmp/fence-test",
			currentUid: 501,
		},
		{
			chmodSync: (pathValue, mode) => {
				chmodCalls.push({ pathValue, mode });
			},
			lstatSync: () => createStats({ uid: 777, mode: 0o700 }),
			mkdirSync: () => {
				const error = new Error("exists") as NodeJS.ErrnoException;
				error.code = "EEXIST";
				throw error;
			},
		},
	);

	assert.deepEqual(chmodCalls, []);
	assert.deepEqual(result, {
		path: "/tmp/fence-test",
		created: false,
		permissionsAdjusted: false,
		warningMessage:
			"/tmp/fence-test is owned by uid 777 with mode 700; launcher cannot adjust it for current uid 501.",
	});
});

test("prepareMacosFenceTmpDir rejects symlink paths", () => {
	assert.throws(
		() =>
			prepareMacosFenceTmpDir(
				{
					path: "/tmp/fence-test",
					currentUid: 501,
				},
				{
					chmodSync: () => {},
					lstatSync: () =>
						createStats({ uid: 501, mode: MACOS_FENCE_TMPDIR_MODE, isSymbolicLink: true }),
					mkdirSync: () => {
						const error = new Error("exists") as NodeJS.ErrnoException;
						error.code = "EEXIST";
						throw error;
					},
				},
			),
		/must not be a symlink/,
	);
});
