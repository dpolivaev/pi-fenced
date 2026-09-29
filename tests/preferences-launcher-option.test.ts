import assert from "node:assert/strict";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { createPiTempRoot, piTmpPath } from "./tmp-paths.ts";
import {
	readLauncherPreferences,
	writeLauncherPreferences,
} from "../launcher/preferences.ts";

test("readLauncherPreferences defaults when file is missing", () => {
	assert.deepEqual(readLauncherPreferences(piTmpPath("nonexistent-preferences.json")), {
		allowMacosPasteboard: false,
		allowMacosTempUnixSockets: false,
	});
});

test("writeLauncherPreferences persists allowMacosPasteboard", () => {
	const root = createPiTempRoot("pi-fenced-preferences-");
	const preferencesPath = join(root, "preferences.json");

	try {
		writeLauncherPreferences(preferencesPath, {
			allowMacosPasteboard: true,
			allowMacosTempUnixSockets: false,
		});

		assert.deepEqual(readLauncherPreferences(preferencesPath), {
			allowMacosPasteboard: true,
			allowMacosTempUnixSockets: false,
		});
		assert.equal(
			readFileSync(preferencesPath, "utf-8"),
			'{\n  "allowMacosPasteboard": true,\n  "allowMacosTempUnixSockets": false\n}\n',
		);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("writeLauncherPreferences persists allowMacosTempUnixSockets", () => {
	const root = createPiTempRoot("pi-fenced-preferences-temp-unix-sockets-");
	const preferencesPath = join(root, "preferences.json");

	try {
		writeLauncherPreferences(preferencesPath, {
			allowMacosPasteboard: false,
			allowMacosTempUnixSockets: true,
		});

		assert.deepEqual(readLauncherPreferences(preferencesPath), {
			allowMacosPasteboard: false,
			allowMacosTempUnixSockets: true,
		});
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("writeLauncherPreferences persists explicit false value", () => {
	const root = createPiTempRoot("pi-fenced-preferences-false-");
	const preferencesPath = join(root, "preferences.json");

	try {
		writeLauncherPreferences(preferencesPath, {
			allowMacosPasteboard: false,
			allowMacosTempUnixSockets: false,
		});

		assert.deepEqual(readLauncherPreferences(preferencesPath), {
			allowMacosPasteboard: false,
			allowMacosTempUnixSockets: false,
		});
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("readLauncherPreferences rejects invalid json", () => {
	const root = createPiTempRoot("pi-fenced-preferences-invalid-");
	const preferencesPath = join(root, "preferences.json");

	try {
		writeFileSync(preferencesPath, "{not-json}\n", "utf-8");
		assert.throws(
			() => readLauncherPreferences(preferencesPath),
			/bad JSON/,
		);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("readLauncherPreferences rejects invalid allowMacosTempUnixSockets type", () => {
	const root = createPiTempRoot("pi-fenced-preferences-invalid-temp-unix-sockets-");
	const preferencesPath = join(root, "preferences.json");

	try {
		writeFileSync(
			preferencesPath,
			'{\n  "allowMacosPasteboard": false,\n  "allowMacosTempUnixSockets": "yes"\n}\n',
			"utf-8",
		);
		assert.throws(
			() => readLauncherPreferences(preferencesPath),
			/allowMacosTempUnixSockets must be boolean/,
		);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

