import assert from "node:assert/strict";
import test from "node:test";
import { createActiveLaunchStatePath } from "../launcher/active-launch-state.ts";
import {
	DEFAULT_PI_FENCED_TMP_PARENT,
	resolvePiFencedRoot,
} from "../runtime-root.ts";

test("resolvePiFencedRoot uses uid-based default path under /tmp", () => {
	const resolved = resolvePiFencedRoot({
		tmpParentDir: "/tmp",
		uid: 501,
		userName: "ignored-user",
	});

	assert.equal(resolved, "/tmp/pi-fenced-501");
});

test("resolvePiFencedRoot falls back to sanitized username when uid is unavailable", () => {
	const resolved = resolvePiFencedRoot({
		tmpParentDir: "/tmp",
		uid: undefined,
		userName: "bad user/name",
	});

	assert.equal(resolved, "/tmp/pi-fenced-bad-user-name");
});

test("resolvePiFencedRoot uses /tmp as the shared default parent", () => {
	const resolved = resolvePiFencedRoot();
	assert.equal(resolved.startsWith(`${DEFAULT_PI_FENCED_TMP_PARENT}/pi-fenced-`), true);
});

test("createActiveLaunchStatePath uses resolved per-user root by default", () => {
	assert.equal(
		createActiveLaunchStatePath({ runId: "test" }),
		`${resolvePiFencedRoot()}/runtime/active-launch.test.json`,
	);
});
