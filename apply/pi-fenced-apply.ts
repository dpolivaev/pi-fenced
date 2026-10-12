import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline/promises";
import { stdin as input, stdout as output } from "node:process";
import { pathToFileURL } from "node:url";
import { resolvePiFencedRoot } from "../runtime-root.ts";
import { validateFenceConfig, validateFenceConfigContent } from "../launcher/config-guard.ts";
import { ApplyArtifacts, type ArtifactCleanupResult } from "./apply-artifacts.ts";
import { ArtifactAccessError } from "./artifact-directory.ts";
import { applyReplaceWithRollback } from "./atomic-apply.ts";
import { assertGlobalTargetPolicy } from "./global-path-policy.ts";
import { isSuccessfulOutcome, type ApplyOutcome } from "./outcome.ts";
import { isValidRequestId, parseFenceConfigApplyRequest, type FenceConfigApplyRequest } from "./request-contract.ts";

export type ApplyDecision = "apply" | "reject";

export interface ApplyWorkflowPaths {
	controlDir: string;
	proposalsDir: string;
	backupsDir: string;
}

export interface ApplyWorkflowDependencies {
	openArtifacts(paths: ApplyWorkflowPaths): Promise<ApplyArtifacts>;
	validateFenceConfig(configPath: string): void;
	validateProposalContent(content: string, sourcePath: string): void;
	promptDecision(input: { request: FenceConfigApplyRequest; diff: string }): Promise<ApplyDecision>;
	print(message: string): void;
	warn(message: string): void;
}

export interface RunPiFencedApplyInput {
	env?: NodeJS.ProcessEnv;
	homeDir?: string;
	paths?: Partial<ApplyWorkflowPaths>;
	dependencies?: Partial<ApplyWorkflowDependencies>;
}

export interface ApplyMainDependencies {
	env: NodeJS.ProcessEnv;
	runApply(): Promise<ApplyOutcome>;
	writeOutput(text: string): void;
}

const DEFAULT_RUNTIME_ROOT = resolvePiFencedRoot();
export const APPLY_CALLER_ENV_KEY = "PI_FENCED_APPLY_CALLER";
export const APPLY_CALLER_ENV_VALUE = "pi-fenced";

function toErrorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}
function sha256(content: string): string {
	return createHash("sha256").update(content, "utf8").digest("hex");
}
function buildDefaultPaths(): ApplyWorkflowPaths {
	return {
		controlDir: join(DEFAULT_RUNTIME_ROOT, "control"),
		proposalsDir: join(DEFAULT_RUNTIME_ROOT, "proposals"),
		backupsDir: join(DEFAULT_RUNTIME_ROOT, "backups"),
	};
}

export function isAuthorizedApplyCaller(env: NodeJS.ProcessEnv = process.env): boolean {
	return env[APPLY_CALLER_ENV_KEY] === APPLY_CALLER_ENV_VALUE;
}

function buildFullReplaceUnifiedDiff(
	beforeContent: string,
	afterContent: string,
	beforeLabel: string,
	afterLabel: string,
): string {
	if (beforeContent === afterContent) {
		return [
			`--- ${beforeLabel}`,
			`+++ ${afterLabel}`,
			"@@ -1,0 +1,0 @@",
			"(no content changes)",
		].join("\n");
	}

	const beforeLines = beforeContent.length > 0 ? beforeContent.replace(/\n$/, "").split("\n") : [];
	const afterLines = afterContent.length > 0 ? afterContent.replace(/\n$/, "").split("\n") : [];

	return [
		`--- ${beforeLabel}`,
		`+++ ${afterLabel}`,
		`@@ -1,${beforeLines.length} +1,${afterLines.length} @@`,
		...beforeLines.map((line) => `-${line}`),
		...afterLines.map((line) => `+${line}`),
	].join("\n");
}

export function parseApplyDecisionAnswer(answer: string): ApplyDecision | undefined {
	const normalized = answer.trim().toLowerCase();
	if (
		normalized === "y" ||
		normalized === "yes" ||
		normalized === "a" ||
		normalized === "apply"
	) {
		return "apply";
	}
	if (
		normalized === "n" ||
		normalized === "no" ||
		normalized === "r" ||
		normalized === "reject"
	) {
		return "reject";
	}
	return undefined;
}

async function defaultPromptDecision(inputValue: {
	request: FenceConfigApplyRequest;
	diff: string;
}): Promise<ApplyDecision> {
	const rl = createInterface({ input, output });
	try {
		while (true) {
			const answer = await rl.question(
				`Apply request ${inputValue.request.requestId} ` +
					`to ${inputValue.request.targetPath}? [y]es/[n]o: `,
			);
			const decision = parseApplyDecisionAnswer(answer);
			if (decision) {
				return decision;
			}
			output.write("Please answer yes/y or no/n.\n");
		}
	} finally {
		rl.close();
	}
}

export async function runPiFencedApply(inputValue: RunPiFencedApplyInput = {}): Promise<ApplyOutcome> {
	const paths = { ...buildDefaultPaths(), ...(inputValue.paths ?? {}) };
	const env = { ...(inputValue.env ?? process.env) };
	const dependencies: ApplyWorkflowDependencies = {
		openArtifacts: (paths) => ApplyArtifacts.open(paths),
		validateFenceConfig: (path) => validateFenceConfig(path, env),
		validateProposalContent: (content, path) => validateFenceConfigContent(content, path, env),
		promptDecision: defaultPromptDecision,
		print: (message) => output.write(`${message}\n`),
		warn: (message) => output.write(`pi-fenced-apply: ${message}\n`),
		...(inputValue.dependencies ?? {}),
	};
	let artifacts: ApplyArtifacts | undefined;
	let outcome: ApplyOutcome | undefined;
	let unexpected: unknown;
	const removedRequestPaths: string[] = [];
	const removedProposalPaths: string[] = [];
	let requestId: string | undefined;

	function failure(message: string): ApplyOutcome {
		return { type: "artifact-failed", requestId, message, removedRequestPaths: [...removedRequestPaths], removedProposalPaths: [...removedProposalPaths] };
	}
	function recordCleanup(result: ArtifactCleanupResult): void {
		removedRequestPaths.push(...result.removedRequestPaths);
		removedProposalPaths.push(...result.removedProposalPaths);
	}
	async function clean(result: ApplyOutcome, names: string[]): Promise<ApplyOutcome> {
		const cleanup = await artifacts!.cleanup(names);
		recordCleanup(cleanup);
		if (cleanup.error) return failure(`${result.message} Cleanup failed: ${cleanup.error}`);
		return { ...result, removedRequestPaths: [...removedRequestPaths], removedProposalPaths: [...removedProposalPaths] };
	}

	async function processRequests(): Promise<ApplyOutcome> {
		const names = await artifacts!.listRequests();
		const orphans = await artifacts!.pruneOrphans(names);
		recordCleanup(orphans);
		if (orphans.error) return failure(`Orphan cleanup failed before configuration replacement: ${orphans.error}`);
		if (orphans.removedProposalPaths.length) dependencies.warn(`Pruned ${orphans.removedProposalPaths.length} orphan proposals from ${paths.proposalsDir}.`);
		if (!names.length) return { type: "no-request", message: "No pending apply requests." };
		if (names.length > 1) {
			const cleanup = await artifacts!.cleanup(names);
			recordCleanup(cleanup);
			if (cleanup.error) return failure(`Conflict cleanup failed before configuration replacement: ${cleanup.error}`);
			const message = `Detected ${names.length} pending requests. Dropped ${cleanup.removedRequestPaths.length} requests and ${cleanup.removedProposalPaths.length} linked proposals.`;
			dependencies.warn(message);
			return { type: "conflict-cleanup", message, removedRequestPaths: [...removedRequestPaths], removedProposalPaths: [...removedProposalPaths] };
		}
		const name = names[0];
		const filenameId = name.slice("request-".length, -".json".length);
		requestId = isValidRequestId(filenameId) ? filenameId : undefined;
		if (!requestId) return clean({ type: "invalid-request", message: `Invalid request filename: ${name}` }, names);
		const requestPath = join(paths.controlDir, name);
		const proposalPath = join(paths.proposalsDir, `${requestId}.json`);
		// Artifact errors must escape schema handling, not authorize speculative cleanup.
		const raw = await artifacts!.readRequest(name);
		let request: FenceConfigApplyRequest;
		try {
			if (raw === undefined) throw new Error("Request file is missing");
			request = parseFenceConfigApplyRequest(raw);
			if (request.requestId !== requestId || request.proposalPath !== proposalPath) throw new Error("Request ID or proposal path does not match its queue filename");
			assertGlobalTargetPolicy({ request, env, homeDir: inputValue.homeDir });
		} catch (error) {
			return clean({ type: "invalid-request", requestId, message: `Invalid request file ${requestPath}: ${toErrorMessage(error)}` }, names);
		}
		const proposalContent = await artifacts!.readProposal(requestId);
		if (proposalContent === undefined) return clean({ type: "invalid-request", requestId, message: `Missing proposal file: ${proposalPath}` }, names);
		try { dependencies.validateProposalContent(proposalContent, proposalPath); }
		catch (error) { return clean({ type: "invalid-request", requestId, message: `Proposal validation failed: ${toErrorMessage(error)}` }, names); }
		const currentContent = existsSync(request.targetPath) ? readFileSync(request.targetPath, "utf8") : "";
		const currentSha = sha256(currentContent);
		if (currentSha !== request.baseSha256) {
			return clean({ type: "base-hash-mismatch", requestId,
				message: `Base hash mismatch for ${request.targetPath}. expected=${request.baseSha256} actual=${currentSha}` }, names);
		}
		const diff = buildFullReplaceUnifiedDiff(currentContent, proposalContent, `${request.targetPath} (current)`, `${proposalPath} (proposal)`);
		dependencies.print(diff);
		if (await dependencies.promptDecision({ request, diff }) === "reject") {
			return clean({ type: "rejected", requestId, message: `Request ${requestId} rejected by user.` }, names);
		}
		try {
			await applyReplaceWithRollback({ targetPath: request.targetPath, proposalContent,
				createBackup: (original) => artifacts!.createBackup(requestId!, original), validateFenceConfig: dependencies.validateFenceConfig });
		} catch (error) {
			if (error instanceof ArtifactAccessError) return failure(`Backup failed before configuration replacement: ${error.message}`);
			return clean({ type: "apply-failed", requestId,
				message: `${toErrorMessage(error)} Final target bytes and rollback success are not independently confirmed.` }, names);
		}
		return clean({ type: "applied", requestId, message: `Applied request ${requestId}.` }, names);
	}

	try {
		artifacts = await dependencies.openArtifacts(paths);
		outcome = await processRequests();
	} catch (error) {
		if (error instanceof ArtifactAccessError) outcome = failure(`Artifact access failed before configuration replacement: ${error.message}`);
		else unexpected = error;
	} finally {
		if (artifacts) {
			try { await artifacts.close(); }
			catch (error) {
				outcome = failure(`${outcome?.message ?? "Apply workflow did not return; configuration results are uncertain."} Artifact shutdown failed: ${toErrorMessage(error)}`);
			}
		}
	}
	if (outcome?.type === "artifact-failed") return outcome;
	if (unexpected !== undefined) throw unexpected;
	return outcome!;
}

export async function main(argv: string[] = process.argv.slice(2), overrides: Partial<ApplyMainDependencies> = {}): Promise<number> {
	const dependencies: ApplyMainDependencies = {
		env: process.env,
		runApply: () => runPiFencedApply({ env: dependencies.env }),
		writeOutput: (text) => output.write(text),
		...overrides,
	};
	if (!isAuthorizedApplyCaller(dependencies.env)) {
		dependencies.writeOutput("pi-fenced-apply: direct invocation is disabled; run pi-fenced instead.\n");
		return 1;
	}
	if (argv.length) {
		dependencies.writeOutput(`pi-fenced-apply: unexpected arguments: ${argv.join(" ")}\n`);
		return 1;
	}
	const outcome = await dependencies.runApply();
	dependencies.writeOutput(`pi-fenced-apply: ${outcome.message}\n`);
	return isSuccessfulOutcome(outcome.type) ? 0 : 1;
}

function isMainModule(metaUrl: string, argv1: string | undefined): boolean {
	if (!argv1) {
		return false;
	}
	return pathToFileURL(resolve(argv1)).href === metaUrl;
}
if (isMainModule(import.meta.url, process.argv[1])) {
	main().then((exitCode) => { process.exitCode = exitCode; }, (error) => {
		output.write(`pi-fenced-apply: ${toErrorMessage(error)}\n`);
		process.exitCode = 1;
	});
}
