import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	writeFileSync,
	linkSync,
	renameSync,
	symlinkSync,
	unlinkSync,
} from "node:fs";
import { spawnSync } from "node:child_process";
import { ApplyArtifacts } from "../apply/apply-artifacts.ts";
import { controlledArtifactWorker } from "./artifact-worker-fixture.ts";
import { dirname, join } from "node:path";
import test from "node:test";
import { createPiTempRoot } from "./tmp-paths.ts";
import { writeRecordingFence } from "./fence-executable-fixture.ts";
import {
	APPLY_CALLER_ENV_KEY,
	APPLY_CALLER_ENV_VALUE,
	isAuthorizedApplyCaller,
	main,
	parseApplyDecisionAnswer,
	runPiFencedApply,
} from "../apply/pi-fenced-apply.ts";

interface TestPaths {
	rootDir: string;
	runtimeDir: string;
	controlDir: string;
	proposalsDir: string;
	backupsDir: string;
	agentDir: string;
	targetPath: string;
}

function sha256(content: string): string {
	return createHash("sha256").update(content, "utf8").digest("hex");
}

function createTestPaths(): TestPaths {
	const rootDir = createPiTempRoot("pi-fenced-apply-");
	const runtimeDir = join(rootDir, "runtime");
	const controlDir = join(runtimeDir, "control");
	const proposalsDir = join(runtimeDir, "proposals");
	const backupsDir = join(runtimeDir, "backups");
	const agentDir = join(rootDir, "agent");
	const targetPath = join(agentDir, "fence", "presets", "default-configuration.json");

	mkdirSync(controlDir, { recursive: true });
	mkdirSync(proposalsDir, { recursive: true });
	mkdirSync(backupsDir, { recursive: true });
	mkdirSync(dirname(targetPath), { recursive: true });

	return {
		rootDir,
		runtimeDir,
		controlDir,
		proposalsDir,
		backupsDir,
		agentDir,
		targetPath,
	};
}

function writeValidRequest(input: {
	requestPath: string;
	requestId: string;
	targetPath: string;
	proposalPath: string;
	baseSha256: string;
}): void {
	const request = {
		version: 1,
		requestId: input.requestId,
		createdAt: "2026-04-22T00:00:00.000Z",
		scope: "global",
		targetPath: input.targetPath,
		proposalPath: input.proposalPath,
		mutationType: "replace",
		baseSha256: input.baseSha256,
		requestedBy: "pi-fenced-extension",
		summary: "test summary",
	};
	writeFileSync(input.requestPath, `${JSON.stringify(request, null, 2)}\n`, "utf-8");
}

function cleanup(paths: TestPaths): void {
	rmSync(paths.rootDir, { recursive: true, force: true });
}

test("uses the selected Fence for proposal and post-apply validation", async (t) => {
	const paths = createTestPaths();
	t.after(() => cleanup(paths));
	const executable = join(paths.rootDir, "local build", "fence");
	const logPath = join(paths.rootDir, "validation.jsonl");
	writeRecordingFence(executable, logPath);
	const selected = realpathSync(executable);
	const requestId = randomUUID();
	const requestPath = join(paths.controlDir, `request-${requestId}.json`);
	const proposalPath = join(paths.proposalsDir, `${requestId}.json`);
	const before = '{"network":{"allowedDomains":[]}}\n';
	const after = '{"network":{"allowedDomains":["example.com"]}}\n';
	writeFileSync(paths.targetPath, before);
	writeFileSync(proposalPath, after);
	writeValidRequest({ requestPath, requestId, targetPath: paths.targetPath, proposalPath, baseSha256: sha256(before) });
	const env = {
		PI_CODING_AGENT_DIR: paths.agentDir,
		PI_FENCED_FENCE_BIN: selected,
		PATH: dirname(process.execPath),
		TEST_FENCE_MARKER: "external apply",
	};

	const outcome = await runPiFencedApply({
		env,
		paths,
		dependencies: {
			promptDecision: async () => {
				env.PI_FENCED_FENCE_BIN = "";
				return "apply";
			},
			print: () => {},
			warn: () => {},
		},
	});

	assert.equal(outcome.type, "applied", outcome.message);
	assert.equal(readFileSync(paths.targetPath, "utf8"), after);
	const calls = readFileSync(logPath, "utf8").trim().split("\n").map((line) => JSON.parse(line));
	assert.deepEqual(calls, [
		{ args: ["config", "show", "--settings", "/dev/stdin"], selected, marker: "external apply", stdin: after },
		{ args: ["config", "show", "--settings", paths.targetPath], selected, marker: "external apply" },
	]);
});

test("runPiFencedApply rejects invalid request schema and cleans linked files", async () => {
	const paths = createTestPaths();
	try {
		const requestPath = join(paths.controlDir, "request-bad.json");
		const linkedProposalPath = join(paths.proposalsDir, "bad.json");

		writeFileSync(requestPath, '{"version":1}\n', "utf-8");
		writeFileSync(linkedProposalPath, '{"network":{}}\n', "utf-8");

		let promptCalls = 0;
		const outcome = await runPiFencedApply({
			env: { PI_CODING_AGENT_DIR: paths.agentDir },
			paths,
			dependencies: {
				validateFenceConfig: () => {},
				promptDecision: async () => {
					promptCalls += 1;
					return "reject";
				},
				print: () => {},
				warn: () => {},
			},
		});

		assert.equal(outcome.type, "invalid-request");
		assert.equal(promptCalls, 0);
		assert.equal(existsSync(requestPath), false);
		assert.equal(existsSync(linkedProposalPath), false);
	} finally {
		cleanup(paths);
	}
});

test("runPiFencedApply rejects selection metadata target for global scope", async () => {
	const paths = createTestPaths();
	try {
		const requestId = randomUUID();
		const requestPath = join(paths.controlDir, `request-${requestId}.json`);
		const proposalPath = join(paths.proposalsDir, `${requestId}.json`);
		const selectionTargetPath = join(paths.agentDir, "fence", "selection.json");

		writeFileSync(proposalPath, '{"selectedPreset":"travel"}\n', "utf-8");
		writeValidRequest({
			requestPath,
			requestId,
			targetPath: selectionTargetPath,
			proposalPath,
			baseSha256: sha256(""),
		});

		const outcome = await runPiFencedApply({
			env: { PI_CODING_AGENT_DIR: paths.agentDir },
			paths,
			dependencies: {
				validateFenceConfig: () => {},
				promptDecision: async () => "apply",
				print: () => {},
				warn: () => {},
			},
		});

		assert.equal(outcome.type, "invalid-request");
		assert.match(outcome.message, /selection\.json/);
		assert.equal(existsSync(requestPath), false);
		assert.equal(existsSync(proposalPath), false);
	} finally {
		cleanup(paths);
	}
});

test("runPiFencedApply rejects stale base hash before prompting", async () => {
	const paths = createTestPaths();
	try {
		const currentContent = '{"network":{"allow":["localhost"]}}\n';
		const proposalContent = '{"network":{"allow":["localhost","api.example.com"]}}\n';
		const requestId = randomUUID();
		const requestPath = join(paths.controlDir, `request-${requestId}.json`);
		const proposalPath = join(paths.proposalsDir, `${requestId}.json`);

		writeFileSync(paths.targetPath, currentContent, "utf-8");
		writeFileSync(proposalPath, proposalContent, "utf-8");
		writeValidRequest({
			requestPath,
			requestId,
			targetPath: paths.targetPath,
			proposalPath,
			baseSha256: sha256('{"different":true}\n'),
		});

		let promptCalls = 0;
		const outcome = await runPiFencedApply({
			env: { PI_CODING_AGENT_DIR: paths.agentDir },
			paths,
			dependencies: {
				validateProposalContent: () => {},
				validateFenceConfig: () => {},
				promptDecision: async () => {
					promptCalls += 1;
					return "apply";
				},
				print: () => {},
				warn: () => {},
			},
		});

		assert.equal(outcome.type, "base-hash-mismatch");
		assert.equal(promptCalls, 0);
		assert.equal(readFileSync(paths.targetPath, "utf-8"), currentContent);
		assert.equal(existsSync(requestPath), false);
		assert.equal(existsSync(proposalPath), false);
	} finally {
		cleanup(paths);
	}
});

test("runPiFencedApply applies request, validates, and writes backup", async () => {
	const paths = createTestPaths();
	try {
		const currentContent = '{"network":{"allow":["localhost"]}}\n';
		const proposalContent = '{"network":{"allow":["localhost","api.example.com"]}}\n';
		const requestId = randomUUID();
		const requestPath = join(paths.controlDir, `request-${requestId}.json`);
		const proposalPath = join(paths.proposalsDir, `${requestId}.json`);

		writeFileSync(paths.targetPath, currentContent, "utf-8");
		writeFileSync(proposalPath, proposalContent, "utf-8");
		writeValidRequest({
			requestPath,
			requestId,
			targetPath: paths.targetPath,
			proposalPath,
			baseSha256: sha256(currentContent),
		});

		const printed: string[] = [];
		const validated: string[] = [];
		const outcome = await runPiFencedApply({
			env: { PI_CODING_AGENT_DIR: paths.agentDir },
			paths,
			dependencies: {
				validateProposalContent: (content, sourcePath) => {
					assert.equal(content, proposalContent);
					assert.equal(sourcePath, proposalPath);
					validated.push(sourcePath);
				},
				validateFenceConfig: (pathValue) => {
					validated.push(pathValue);
				},
				promptDecision: async () => "apply",
				print: (message) => {
					printed.push(message);
				},
				warn: () => {},
			},
		});

		assert.equal(outcome.type, "applied");
		assert.equal(readFileSync(paths.targetPath, "utf-8"), proposalContent);
		assert.deepEqual(validated, [proposalPath, paths.targetPath]);
		assert.equal(printed.length, 1);
		assert.match(printed[0], /^--- /);
		assert.match(printed[0], /^\+\+\+ /m);
		const backupPath = join(paths.backupsDir, requestId, "target.before.json");
		assert.equal(readFileSync(backupPath, "utf-8"), currentContent);
		assert.equal(existsSync(requestPath), false);
		assert.equal(existsSync(proposalPath), false);
	} finally {
		cleanup(paths);
	}
});

test("runPiFencedApply rolls back target when apply validation fails", async () => {
	const paths = createTestPaths();
	try {
		const currentContent = '{"network":{"allow":["localhost"]}}\n';
		const proposalContent = '{"network":{"allow":["invalid"]}}\n';
		const requestId = randomUUID();
		const requestPath = join(paths.controlDir, `request-${requestId}.json`);
		const proposalPath = join(paths.proposalsDir, `${requestId}.json`);

		writeFileSync(paths.targetPath, currentContent, "utf-8");
		writeFileSync(proposalPath, proposalContent, "utf-8");
		writeValidRequest({
			requestPath,
			requestId,
			targetPath: paths.targetPath,
			proposalPath,
			baseSha256: sha256(currentContent),
		});

		const outcome = await runPiFencedApply({
			env: { PI_CODING_AGENT_DIR: paths.agentDir },
			paths,
			dependencies: {
				validateProposalContent: () => {},
				validateFenceConfig: (pathValue) => {
					if (pathValue === paths.targetPath) {
						throw new Error("target validation failed");
					}
				},
				promptDecision: async () => "apply",
				print: () => {},
				warn: () => {},
			},
		});

		assert.equal(outcome.type, "apply-failed");
		assert.equal(readFileSync(paths.targetPath, "utf-8"), currentContent);
		const backupPath = join(paths.backupsDir, requestId, "target.before.json");
		assert.equal(readFileSync(backupPath, "utf-8"), currentContent);
		assert.equal(existsSync(requestPath), false);
		assert.equal(existsSync(proposalPath), false);
	} finally {
		cleanup(paths);
	}
});

test("runPiFencedApply drops all pending requests and linked proposals on conflict", async () => {
	const paths = createTestPaths();
	try {
		const requestIdA = "a";
		const requestIdB = "b";
		const requestAPath = join(paths.controlDir, `request-${requestIdA}.json`);
		const requestBPath = join(paths.controlDir, `request-${requestIdB}.json`);
		const derivedProposalA = join(paths.proposalsDir, `${requestIdA}.json`);
		const derivedProposalB = join(paths.proposalsDir, `${requestIdB}.json`);
		const customProposalA = join(paths.rootDir, "custom-a.json");

		writeFileSync(derivedProposalA, '{"allow":["a"]}\n', "utf-8");
		writeFileSync(derivedProposalB, '{"allow":["b"]}\n', "utf-8");
		writeFileSync(customProposalA, '{"allow":["custom-a"]}\n', "utf-8");

		writeValidRequest({
			requestPath: requestAPath,
			requestId: requestIdA,
			targetPath: paths.targetPath,
			proposalPath: customProposalA,
			baseSha256: sha256(""),
		});
		writeFileSync(requestBPath, "{this-is-not-json}\n", "utf-8");

		let promptCalls = 0;
		const warnings: string[] = [];
		const outcome = await runPiFencedApply({
			env: { PI_CODING_AGENT_DIR: paths.agentDir },
			paths,
			dependencies: {
				validateProposalContent: () => assert.fail("conflicts must not validate proposals"),
				validateFenceConfig: () => assert.fail("conflicts must not validate targets"),
				promptDecision: async () => {
					promptCalls += 1;
					return "apply";
				},
				print: () => {},
				warn: (message) => warnings.push(message),
			},
		});

		assert.equal(outcome.type, "conflict-cleanup");
		assert.equal(promptCalls, 0);
		assert.equal(existsSync(requestAPath), false);
		assert.equal(existsSync(requestBPath), false);
		assert.equal(existsSync(derivedProposalA), false);
		assert.equal(existsSync(derivedProposalB), false);
		assert.equal(readFileSync(customProposalA, "utf8"), '{"allow":["custom-a"]}\n');
		assert.deepEqual(outcome.removedRequestPaths, [requestAPath, requestBPath]);
		assert.deepEqual(outcome.removedProposalPaths, [derivedProposalA, derivedProposalB]);
		assert.equal(warnings.length, 1);
		assert.match(warnings[0], /Detected 2 pending requests/);
	} finally {
		cleanup(paths);
	}
});

test("runPiFencedApply prunes orphan proposals when no requests are pending", async () => {
	const paths = createTestPaths();
	try {
		const orphanProposalPath = join(paths.proposalsDir, "orphan.json");
		writeFileSync(orphanProposalPath, '{"network":{"allow":["localhost"]}}\n', "utf-8");

		const warnings: string[] = [];
		const outcome = await runPiFencedApply({
			paths,
			dependencies: {
				warn: (message) => warnings.push(message),
				print: () => {},
				promptDecision: async () => "reject",
				validateFenceConfig: () => {},
			},
		});

		assert.equal(outcome.type, "no-request");
		assert.equal(existsSync(orphanProposalPath), false);
		assert.equal(warnings.length, 1);
		assert.match(warnings[0], /Pruned 1 orphan proposals/);
	} finally {
		cleanup(paths);
	}
});

test("parseApplyDecisionAnswer supports yes/no with legacy aliases", () => {
	assert.equal(parseApplyDecisionAnswer("yes"), "apply");
	assert.equal(parseApplyDecisionAnswer("Y"), "apply");
	assert.equal(parseApplyDecisionAnswer("no"), "reject");
	assert.equal(parseApplyDecisionAnswer("N"), "reject");
	assert.equal(parseApplyDecisionAnswer("apply"), "apply");
	assert.equal(parseApplyDecisionAnswer("reject"), "reject");
	assert.equal(parseApplyDecisionAnswer("maybe"), undefined);
});

test("isAuthorizedApplyCaller returns true only for launcher marker", () => {
	assert.equal(isAuthorizedApplyCaller({}), false);
	assert.equal(
		isAuthorizedApplyCaller({ [APPLY_CALLER_ENV_KEY]: "manual" } as NodeJS.ProcessEnv),
		false,
	);
	assert.equal(
		isAuthorizedApplyCaller({
			[APPLY_CALLER_ENV_KEY]: APPLY_CALLER_ENV_VALUE,
		} as NodeJS.ProcessEnv),
		true,
	);
});

test("pi-fenced-apply main rejects direct invocation without launcher marker", async () => {
	const previous = process.env[APPLY_CALLER_ENV_KEY];
	delete process.env[APPLY_CALLER_ENV_KEY];
	try {
		const exitCode = await main([]);
		assert.equal(exitCode, 1);
	} finally {
		if (previous === undefined) {
			delete process.env[APPLY_CALLER_ENV_KEY];
		} else {
			process.env[APPLY_CALLER_ENV_KEY] = previous;
		}
	}
});

function queuedRequest(t: test.TestContext) {
	const paths = createTestPaths();
	t.after(() => cleanup(paths));
	const requestId = "secure-test";
	const requestPath = join(paths.controlDir, `request-${requestId}.json`);
	const proposalPath = join(paths.proposalsDir, `${requestId}.json`);
	const before = '{"network":{"allowedDomains":[]}}\n';
	const after = '{"network":{"allowedDomains":["after.invalid"]}}\n';
	writeFileSync(paths.targetPath, before);
	writeFileSync(proposalPath, after);
	writeValidRequest({ requestPath, requestId, targetPath: paths.targetPath, proposalPath, baseSha256: sha256(before) });
	const dependencies = { validateProposalContent: () => {}, validateFenceConfig: () => {}, promptDecision: async () => "apply" as const, print: () => {}, warn: () => {} };
	const options = { paths, env: { PI_CODING_AGENT_DIR: paths.agentDir }, dependencies };
	return { paths, requestId, requestPath, proposalPath, before, after, options };
}

function changeRequest(requestPath: string, fields: Record<string, unknown>) {
	writeFileSync(requestPath, JSON.stringify({ ...JSON.parse(readFileSync(requestPath, "utf8")), ...fields }));
}

test("keeps an unrelated file named by an invalid request", async (t) => {
	for (const spelling of ["absolute", "relative"]) {
		const { paths, requestPath, proposalPath, before, options } = queuedRequest(t);
		const external = join(paths.rootDir, "external.json");
		writeFileSync(external, "sentinel");
		changeRequest(requestPath, { version: 999, proposalPath: spelling === "absolute" ? external : "external.json" });
		let approved = false; let validated = false;
		const outcome = await runPiFencedApply({ ...options, dependencies: { ...options.dependencies,
			promptDecision: async () => { approved = true; return "apply"; }, validateProposalContent: () => { validated = true; } } });
		assert.equal(outcome.type, "invalid-request");
		assert.equal(readFileSync(external, "utf8"), "sentinel");
		assert.equal(readFileSync(paths.targetPath, "utf8"), before);
		assert.equal(existsSync(requestPath), false); assert.equal(existsSync(proposalPath), false);
		assert.equal(approved, false); assert.equal(validated, false);
	}
});

test("rejects a proposal path outside its request pairing", async (t) => {
	for (const fields of [{ proposalPath: "external" }, { proposalPath: "other" }, { proposalPath: "traversal" }, { requestId: "other" }]) {
		const { paths, requestPath, proposalPath, options, before } = queuedRequest(t);
		const external = join(paths.rootDir, "external.json");
		writeFileSync(external, "sentinel");
		const supplied = fields.proposalPath === "external" ? external : fields.proposalPath === "other"
			? join(paths.proposalsDir, "another.json") : `${paths.proposalsDir}/../proposals/secure-test.json`;
		changeRequest(requestPath, fields.requestId ? fields : { proposalPath: supplied });
		let validations = 0; let approvals = 0;
		const outcome = await runPiFencedApply({ ...options, dependencies: { ...options.dependencies,
			validateProposalContent: () => { validations++; }, promptDecision: async () => { approvals++; return "apply"; } } });
		assert.equal(outcome.type, "invalid-request");
		assert.equal(validations, 0); assert.equal(approvals, 0);
		assert.equal(readFileSync(paths.targetPath, "utf8"), before);
		assert.equal(readFileSync(external, "utf8"), "sentinel");
		assert.equal(existsSync(proposalPath), false);
	}
});

test("rejects unsafe request identifiers without creating backups", async (t) => {
	for (const id of ["", " x", "x ", "x\n", "x\r", "a/b", "a\\b", "\0", ".", "..", "../outside", "é"]) {
		const { paths, requestPath, options, before } = queuedRequest(t);
		changeRequest(requestPath, { requestId: id });
		const outcome = await runPiFencedApply(options);
		assert.equal(outcome.type, "invalid-request", JSON.stringify(id));
		assert.equal(readFileSync(paths.targetPath, "utf8"), before);
		assert.deepEqual(outcome.removedRequestPaths, [requestPath]);
		assert.equal(existsSync(join(paths.backupsDir, "secure-test")), false);
	}
	for (const name of ["request-.json", "request-x\n.json", "request-..json"]) {
		const { paths, requestPath, options } = queuedRequest(t);
		const malformed = join(paths.controlDir, name);
		renameSync(requestPath, malformed);
		const outcome = await runPiFencedApply(options);
		assert.equal(outcome.type, "invalid-request");
		assert.equal(existsSync(malformed), false);
		assert.equal(existsSync(join(paths.backupsDir, "secure-test")), false);
	}
});

test("cleans a request whose proposal is missing", async (t) => {
	const { paths, requestPath, proposalPath, before, options } = queuedRequest(t);
	unlinkSync(proposalPath);
	const outcome = await runPiFencedApply({ ...options, dependencies: { ...options.dependencies, promptDecision: async () => { assert.fail("must not prompt"); } } });
	assert.equal(outcome.type, "invalid-request");
	assert.equal(existsSync(requestPath), false);
	assert.equal(readFileSync(paths.targetPath, "utf8"), before);
});

test("keeps unrecognized files during orphan cleanup", async (t) => {
	const paths = createTestPaths(); t.after(() => cleanup(paths));
	const external = join(paths.rootDir, "external"); writeFileSync(external, "sentinel");
	const linked = join(paths.proposalsDir, "linked.json"); symlinkSync(external, linked);
	writeFileSync(join(paths.proposalsDir, "orphan.json"), "owned");
	writeFileSync(join(paths.proposalsDir, "not-managed.txt"), "unmanaged");
	mkdirSync(join(paths.proposalsDir, "nested"));
	writeFileSync(join(paths.proposalsDir, "nested", "inside.json"), "nested");
	const outcome = await runPiFencedApply({ paths, dependencies: { print: () => {}, warn: () => {} } });
	assert.equal(outcome.type, "no-request");
	assert.equal(existsSync(linked), false);
	assert.equal(existsSync(join(paths.proposalsDir, "orphan.json")), false);
	assert.equal(readFileSync(external, "utf8"), "sentinel");
	assert.equal(readFileSync(join(paths.proposalsDir, "not-managed.txt"), "utf8"), "unmanaged");
	assert.equal(readFileSync(join(paths.proposalsDir, "nested", "inside.json"), "utf8"), "nested");
});

test("reports an orphan cleanup failure with completed removals", async (t) => {
	const paths = createTestPaths(); t.after(() => cleanup(paths));
	writeFileSync(join(paths.proposalsDir, "a.json"), "a"); writeFileSync(join(paths.proposalsDir, "b.json"), "b");
	const operations = controlledArtifactWorker(paths.rootDir, `
fileOps.unlinkSync = (name) => { if (name === 'b.json') throw new Error('forced orphan failure'); return fs.unlinkSync(name); };`);
	const outcome = await runPiFencedApply({ paths, dependencies: { openArtifacts: (p) => ApplyArtifacts.open(p, operations), print: () => {}, warn: () => {}, promptDecision: async () => { assert.fail("no approval"); } } });
	assert.equal(outcome.type, "artifact-failed");
	assert.deepEqual(outcome.removedProposalPaths, [join(paths.proposalsDir, "a.json")]);
	assert.equal(readFileSync(join(paths.proposalsDir, "b.json"), "utf8"), "b");
	assert.equal(existsSync(paths.targetPath), false);
});

test("fails before approval when a queued file cannot be read safely", async (t) => {
	for (const entry of ["request", "proposal"]) for (const kind of ["symlink", "fifo", "directory", "hardlink"]) {
		const { paths, requestPath, proposalPath, before, options } = queuedRequest(t);
		const path = entry === "request" ? requestPath : proposalPath;
		const external = join(paths.rootDir, "external.json"); writeFileSync(external, "sentinel"); unlinkSync(path);
		if (kind === "symlink") symlinkSync(external, path);
		if (kind === "hardlink") linkSync(external, path);
		if (kind === "directory") mkdirSync(path);
		if (kind === "fifo") assert.equal(spawnSync("mkfifo", [path]).status, 0);
		const outcome = await runPiFencedApply({ ...options, dependencies: { ...options.dependencies, promptDecision: async () => { assert.fail("no approval"); } } });
		assert.equal(outcome.type, "artifact-failed", `${entry} ${kind}: ${outcome.message}`);
		assert.equal(readFileSync(external, "utf8"), "sentinel");
		assert.equal(readFileSync(paths.targetPath, "utf8"), before);
		assert.equal(existsSync(requestPath), true); assert.equal(existsSync(proposalPath), true);
	}
});

test("fails without touching a redirected artifact directory", async (t) => {
	for (const key of ["runtimeDir", "controlDir", "proposalsDir", "backupsDir"] as const) {
		const { paths, options, before } = queuedRequest(t);
		const external = join(paths.rootDir, "external"); mkdirSync(external);
		writeFileSync(join(external, "secure-test.json"), "sentinel");
		renameSync(paths[key], `${paths[key]}.original`); symlinkSync(external, paths[key]);
		const outcome = await runPiFencedApply(options);
		assert.equal(outcome.type, "artifact-failed");
		assert.equal(readFileSync(join(external, "secure-test.json"), "utf8"), "sentinel");
		assert.equal(readFileSync(paths.targetPath, "utf8"), before);
	}
});

test("does not redirect cleanup after a directory is replaced", async (t) => {
	const { paths, requestPath, before, options } = queuedRequest(t);
	const external = join(paths.rootDir, "external"); mkdirSync(external);
	const sentinel = join(external, "request-secure-test.json"); writeFileSync(sentinel, "sentinel");
	const outcome = await runPiFencedApply({ ...options, dependencies: { ...options.dependencies,
		promptDecision: async () => { renameSync(paths.controlDir, `${paths.controlDir}.original`); symlinkSync(external, paths.controlDir); return "reject"; } } });
	assert.equal(outcome.type, "artifact-failed");
	assert.equal(readFileSync(sentinel, "utf8"), "sentinel");
	assert.equal(readFileSync(paths.targetPath, "utf8"), before);
	assert.equal(existsSync(join(`${paths.controlDir}.original`, "request-secure-test.json")), true);
	assert.deepEqual(outcome.removedRequestPaths, []);
});

test("does not overwrite an existing backup directory", async (t) => {
	for (const kind of ["directory", "child symlink", "backup file symlink"]) {
		const { paths, options, before, requestId } = queuedRequest(t);
		const external = join(paths.rootDir, "external"); mkdirSync(external);
		const sentinel = join(external, "target.before.json"); writeFileSync(sentinel, "sentinel");
		const backup = join(paths.backupsDir, requestId);
		if (kind === "directory") { mkdirSync(backup); writeFileSync(join(backup, "target.before.json"), "existing"); }
		if (kind === "child symlink") symlinkSync(external, backup);
		const operations = controlledArtifactWorker(paths.rootDir, `
fileOps.mkdirSync = (name, options) => {
  const result = fs.mkdirSync(name, options);
  if (name === ${JSON.stringify(requestId)}) fs.symlinkSync(${JSON.stringify(sentinel)}, name + '/target.before.json');
  return result;
};`);
		const outcome = await runPiFencedApply({ ...options, dependencies: { ...options.dependencies,
			...(kind === "backup file symlink" ? { openArtifacts: (p) => ApplyArtifacts.open(p, operations) } : {}) } });
		assert.equal(outcome.type, "artifact-failed", outcome.message);
		assert.equal(readFileSync(paths.targetPath, "utf8"), before);
		assert.equal(readFileSync(sentinel, "utf8"), "sentinel");
		if (kind === "directory") assert.equal(readFileSync(join(backup, "target.before.json"), "utf8"), "existing");
	}
});

function failingCleanup(paths: TestPaths) {
	const operations = controlledArtifactWorker(paths.rootDir, `
fileOps.unlinkSync = (name) => { if (name.startsWith('request-')) throw new Error('forced cleanup failure'); return fs.unlinkSync(name); };`);
	return (p: { controlDir: string; proposalsDir: string; backupsDir: string }) => ApplyArtifacts.open(p, operations);
}

test("reports cleanup failure after successful application", async (t) => {
	const { paths, before, after, requestPath, proposalPath, requestId, options } = queuedRequest(t);
	const outcome = await runPiFencedApply({ ...options, dependencies: { ...options.dependencies, openArtifacts: failingCleanup(paths) } });
	assert.equal(outcome.type, "artifact-failed");
	assert.equal(readFileSync(paths.targetPath, "utf8"), after);
	assert.equal(readFileSync(join(paths.backupsDir, requestId, "target.before.json"), "utf8"), before);
	assert.equal(existsSync(requestPath), true); assert.equal(existsSync(proposalPath), true);
	assert.deepEqual(outcome.removedRequestPaths, []);
	assert.match(outcome.message, /Applied request.*Cleanup failed/);
	assert.doesNotMatch(outcome.message, /unchanged|before configuration replacement/);
});

test("retains confirmed partial cleanup after a proposal removal fails", async (t) => {
	const { paths, requestPath, proposalPath, before, after, requestId, options } = queuedRequest(t);
	const operations = controlledArtifactWorker(paths.rootDir, `
fileOps.unlinkSync = (name) => {
  if (name === 'secure-test.json') throw new Error('forced proposal cleanup failure');
  return fs.unlinkSync(name);
};`);
	const outcome = await runPiFencedApply({
		...options,
		dependencies: { ...options.dependencies, openArtifacts: (p) => ApplyArtifacts.open(p, operations) },
	});
	assert.equal(outcome.type, "artifact-failed");
	assert.match(outcome.message, /Applied request.*forced proposal cleanup failure/);
	assert.deepEqual(outcome.removedRequestPaths, [requestPath]);
	assert.deepEqual(outcome.removedProposalPaths, []);
	assert.equal(existsSync(requestPath), false);
	assert.equal(existsSync(proposalPath), true);
	assert.equal(readFileSync(paths.targetPath, "utf8"), after);
	assert.equal(readFileSync(join(paths.backupsDir, requestId, "target.before.json"), "utf8"), before);
});

test("rejects a backup child replaced before worker acquisition", async (t) => {
	const { paths, requestId, before, options } = queuedRequest(t);
	const backup = join(paths.backupsDir, requestId);
	const operations = controlledArtifactWorker(paths.rootDir, `
let ready = false;
processOps.send = (reply, callback) => {
  if (reply.ready) ready = true;
  process.send(reply, callback);
};
fileOps.openSync = (...args) => {
  if (!ready && args[0] === ${JSON.stringify(requestId)}) {
    fs.renameSync(${JSON.stringify(backup)}, ${JSON.stringify(`${backup}.original`)});
    fs.mkdirSync(${JSON.stringify(backup)});
    fs.writeFileSync(${JSON.stringify(join(backup, "target.before.json"))}, 'sentinel');
  }
  return fs.openSync(...args);
};`);
	const outcome = await runPiFencedApply({
		...options,
		dependencies: { ...options.dependencies, openArtifacts: (p) => ApplyArtifacts.open(p, operations) },
	});
	assert.equal(outcome.type, "artifact-failed");
	assert.match(outcome.message, /Backup failed before configuration replacement.*Directory identity changed/);
	assert.equal(readFileSync(paths.targetPath, "utf8"), before);
	assert.equal(readFileSync(join(backup, "target.before.json"), "utf8"), "sentinel");
	assert.equal(existsSync(join(`${backup}.original`, "target.before.json")), false);
});

test("reports cleanup failure after rollback", async (t) => {
	const { paths, before, requestId, options } = queuedRequest(t);
	const outcome = await runPiFencedApply({ ...options, dependencies: { ...options.dependencies,
		openArtifacts: failingCleanup(paths), validateFenceConfig: () => { throw new Error("post-apply validation failed"); } } });
	assert.equal(outcome.type, "artifact-failed");
	assert.equal(readFileSync(paths.targetPath, "utf8"), before);
	assert.equal(readFileSync(join(paths.backupsDir, requestId, "target.before.json"), "utf8"), before);
	assert.match(outcome.message, /post-apply validation failed.*not independently confirmed.*Cleanup failed/);
	assert.doesNotMatch(outcome.message, /configuration stayed unchanged/);
});

test("reports cleanup failure when rollback also fails", async (t) => {
	const { paths, before, requestId, options } = queuedRequest(t);
	const outcome = await runPiFencedApply({ ...options, dependencies: { ...options.dependencies,
		openArtifacts: failingCleanup(paths), validateFenceConfig: () => {
			renameSync(paths.targetPath, `${paths.targetPath}.applied`); mkdirSync(paths.targetPath);
			throw new Error("post-apply validation failed");
		} } });
	assert.equal(outcome.type, "artifact-failed");
	assert.equal(readFileSync(join(paths.backupsDir, requestId, "target.before.json"), "utf8"), before);
	assert.match(outcome.message, /rollback also failed.*applyError=.*rollbackError=.*not independently confirmed.*Cleanup failed/);
	assert.doesNotMatch(outcome.message, /configuration stayed unchanged|rollback succeeded/);
});

test("cleans a rejected request without changing its target", async (t) => {
	const { paths, before, requestId, requestPath, proposalPath, options } = queuedRequest(t);
	const outcome = await runPiFencedApply({ ...options, dependencies: { ...options.dependencies, promptDecision: async () => "reject" } });
	assert.equal(outcome.type, "rejected");
	assert.equal(readFileSync(paths.targetPath, "utf8"), before);
	assert.equal(existsSync(join(paths.backupsDir, requestId)), false);
	assert.equal(existsSync(requestPath), false); assert.equal(existsSync(proposalPath), false);
});

test("records a missing target before applying its first configuration", async (t) => {
	const successful = queuedRequest(t);
	unlinkSync(successful.paths.targetPath); changeRequest(successful.requestPath, { baseSha256: sha256("") });
	const order = join(successful.paths.rootDir, "backup-order");
	const operations = controlledArtifactWorker(successful.paths.rootDir, `
fileOps.writeFileSync = (fd, content, ...rest) => {
  if (content === 'missing\\n') fs.writeFileSync(${JSON.stringify(order)}, String(fs.existsSync(${JSON.stringify(successful.paths.targetPath)})));
  return fs.writeFileSync(fd, content, ...rest);
};`);
	const applied = await runPiFencedApply({ ...successful.options, dependencies: { ...successful.options.dependencies, openArtifacts: (p) => ApplyArtifacts.open(p, operations) } });
	assert.equal(applied.type, "applied");
	assert.equal(readFileSync(order, "utf8"), "false");
	assert.equal(readFileSync(join(successful.paths.backupsDir, successful.requestId, "target.missing"), "utf8"), "missing\n");
	assert.equal(readFileSync(successful.paths.targetPath, "utf8"), successful.after);

	const failed = queuedRequest(t);
	unlinkSync(failed.paths.targetPath); changeRequest(failed.requestPath, { baseSha256: sha256("") });
	const rolledBack = await runPiFencedApply({ ...failed.options, dependencies: { ...failed.options.dependencies, validateFenceConfig: () => { throw new Error("invalid applied configuration"); } } });
	assert.equal(rolledBack.type, "apply-failed");
	assert.equal(existsSync(failed.paths.targetPath), false);
	assert.equal(readFileSync(join(failed.paths.backupsDir, failed.requestId, "target.missing"), "utf8"), "missing\n");
});

test("returns a CLI error for unsafe access or failed cleanup", async (t) => {
	const unsafe = queuedRequest(t);
	const external = join(unsafe.paths.rootDir, "external");
	mkdirSync(external);
	renameSync(unsafe.paths.controlDir, `${unsafe.paths.controlDir}.original`);
	symlinkSync(external, unsafe.paths.controlDir);
	let accessMessage = "";
	const accessCode = await main([], {
		env: { [APPLY_CALLER_ENV_KEY]: APPLY_CALLER_ENV_VALUE },
		runApply: () => runPiFencedApply(unsafe.options),
		writeOutput: (text) => { accessMessage += text; },
	});
	assert.equal(accessCode, 1);
	assert.match(accessMessage, /Artifact access failed/);
	assert.equal(readFileSync(unsafe.paths.targetPath, "utf8"), unsafe.before);

	const failedCleanup = queuedRequest(t);
	let cleanupMessage = "";
	const cleanupCode = await main([], {
		env: { [APPLY_CALLER_ENV_KEY]: APPLY_CALLER_ENV_VALUE },
		runApply: () => runPiFencedApply({
			...failedCleanup.options,
			dependencies: {
				...failedCleanup.options.dependencies,
				openArtifacts: failingCleanup(failedCleanup.paths),
			},
		}),
		writeOutput: (text) => { cleanupMessage += text; },
	});
	assert.equal(cleanupCode, 1);
	assert.match(cleanupMessage, /Applied request.*Cleanup failed/);
	assert.equal(readFileSync(failedCleanup.paths.targetPath, "utf8"), failedCleanup.after);
});

test("cleans the remaining proposal when the listed request disappears", async (t) => {
	const { paths, requestPath, proposalPath, before, options } = queuedRequest(t);
	const operations = controlledArtifactWorker(paths.rootDir, `
fileOps.openSync = (...args) => {
  if (args[0] === 'request-secure-test.json') fs.unlinkSync(args[0]);
  return fs.openSync(...args);
};`);
	const outcome = await runPiFencedApply({ ...options, dependencies: { ...options.dependencies,
		openArtifacts: (p) => ApplyArtifacts.open(p, operations), promptDecision: async () => { assert.fail("no approval"); } } });
	assert.equal(outcome.type, "invalid-request");
	assert.equal(existsSync(requestPath), false); assert.equal(existsSync(proposalPath), false);
	assert.deepEqual(outcome.removedRequestPaths, []);
	assert.deepEqual(outcome.removedProposalPaths, [proposalPath]);
	assert.equal(readFileSync(paths.targetPath, "utf8"), before);
});

test("reports an unconfirmed cleanup after its reply is lost", async (t) => {
	const { paths, requestPath, proposalPath, before, options } = queuedRequest(t);
	const log = join(paths.rootDir, "unlink-log");
	const operations = controlledArtifactWorker(paths.rootDir, `
fileOps.unlinkSync = (name) => { fs.appendFileSync(${JSON.stringify(log)}, name + '\\n'); return fs.unlinkSync(name); };
processOps.send = (reply, callback) => {
  if (reply.id && reply.value === true) { process.disconnect(); return; }
  process.send(reply, callback);
};`);
	const outcome = await runPiFencedApply({ ...options, dependencies: { ...options.dependencies,
		openArtifacts: (p) => ApplyArtifacts.open(p, operations), promptDecision: async () => "reject" } });
	assert.equal(outcome.type, "artifact-failed");
	assert.match(outcome.message, /uncertain.*not.*replayed/);
	assert.deepEqual(outcome.removedRequestPaths, []);
	assert.equal(existsSync(requestPath), false); assert.equal(existsSync(proposalPath), true);
	assert.equal(readFileSync(log, "utf8"), "request-secure-test.json\n");
	assert.equal(readFileSync(paths.targetPath, "utf8"), before);
});

test("reports shutdown failure without losing successful application", async (t) => {
	const { paths, before, after, requestId, options } = queuedRequest(t);
	const operations = controlledArtifactWorker(paths.rootDir, `
const retained = new Set(); let first = true;
fileOps.openSync = (...args) => {
  const fd = fs.openSync(...args);
  if (first || (args[0] !== '.' && (args[1] & fs.constants.O_DIRECTORY))) retained.add(fd);
  first = false; return fd;
};
fileOps.closeSync = (fd) => {
  if (retained.has(fd)) throw new Error('forced shutdown failure');
  return fs.closeSync(fd);
};`);
	const outcome = await runPiFencedApply({ ...options, dependencies: { ...options.dependencies, openArtifacts: (p) => ApplyArtifacts.open(p, operations) } });
	assert.equal(outcome.type, "artifact-failed");
	assert.match(outcome.message, /Applied request.*Artifact shutdown failed/);
	assert.equal(readFileSync(paths.targetPath, "utf8"), after);
	assert.equal(readFileSync(join(paths.backupsDir, requestId, "target.before.json"), "utf8"), before);
	assert.deepEqual(outcome.removedRequestPaths, [join(paths.controlDir, "request-secure-test.json")]);
	assert.deepEqual(outcome.removedProposalPaths, [join(paths.proposalsDir, "secure-test.json")]);
});
