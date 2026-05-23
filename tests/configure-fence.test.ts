import assert from "node:assert/strict";
import test from "node:test";
import { validateToolArguments, type ToolCall } from "@earendil-works/pi-ai";
import {
	applyExactEdits,
	buildEditProposalPreview,
	buildMutationProposalPrompt,
	buildScopeAnalysisPrompt,
	buildWriteProposalPreview,
	createMutationProposalTool,
	createScopeDecisionTool,
	ensureValidFenceConfigContent,
	isTargetConfigPath,
	normalizeRequestValidity,
	normalizeScopeDecision,
	toMutationProposal,
	toScopeAnalysis,
	type MutationProposalToolArguments,
} from "../configure-fence.ts";
import { sharedRuntimePath } from "./tmp-paths.ts";

function makeToolCall(name: string, args: Record<string, unknown>): ToolCall {
	return {
		type: "toolCall",
		id: "tool-call-1",
		name,
		arguments: args,
	};
}

test("normalizeScopeDecision accepts session/workspace/global/unknown", () => {
	assert.equal(normalizeScopeDecision("session"), "session");
	assert.equal(normalizeScopeDecision(" WORKSPACE "), "workspace");
	assert.equal(normalizeScopeDecision("global"), "global");
	assert.equal(normalizeScopeDecision("unknown"), "unknown");
});

test("normalizeScopeDecision rejects invalid values", () => {
	assert.equal(normalizeScopeDecision("project"), undefined);
	assert.equal(normalizeScopeDecision(""), undefined);
});

test("normalizeRequestValidity accepts valid/invalid", () => {
	assert.equal(normalizeRequestValidity("valid"), "valid");
	assert.equal(normalizeRequestValidity(" INVALID "), "invalid");
});

test("normalizeRequestValidity rejects invalid values", () => {
	assert.equal(normalizeRequestValidity("maybe"), undefined);
	assert.equal(normalizeRequestValidity(""), undefined);
});

test("buildScopeAnalysisPrompt includes no-merge precedence", () => {
	const sessionConfigPath = sharedRuntimePath("sessions", "abc", "fence.json");
	const prompt = buildScopeAnalysisPrompt({
		requestText: "allow github.com",
		sessionConfigPath,
		workspaceConfigPath: "/workspace/app/fence.json",
		globalConfigPath: "/Users/test/.config/fence/fence.json",
	});

	assert.match(prompt, /Call the provided tool exactly once/);
	assert.match(prompt, /allow github\.com/);
	assert.ok(prompt.includes(`session: ${sessionConfigPath}`));
	assert.match(prompt, /workspace: \/workspace\/app\/fence\.json/);
	assert.match(prompt, /global: \/Users\/test\/.config\/fence\/fence\.json/);
	assert.match(prompt, /exactly one scope file is active/);
});

test("buildMutationProposalPrompt documents extends support", () => {
	const prompt = buildMutationProposalPrompt({
		requestText: "deny git push",
		resolvedScope: "workspace",
		targetPath: "/workspace/app/fence.json",
		scopeReasoning: "repo specific",
		scopeEffectSummary: "restrict push",
		scopeConflictSummary: "none",
		existingContent: '{"command":{"deny":[]}}',
	});

	assert.match(prompt, /Call the provided tool exactly once/);
	assert.match(prompt, /Resolved scope: workspace/);
	assert.match(prompt, /Current target file content:/);
	assert.match(prompt, /requestValidity: valid or invalid/);
	assert.match(prompt, /Top-level extends values are allowed when needed/);
});

test("scope tool schema validates correct arguments", () => {
	const tool = createScopeDecisionTool();
	const validated = validateToolArguments(
		tool,
		makeToolCall(tool.name, {
			scopeDecision: "session",
			reasoning: "temporary",
			changeMode: "append-array-value",
			effectSummary: "add one deny command",
			conflictSummary: "none",
		}),
	) as Record<string, unknown>;

	assert.equal(validated.scopeDecision, "session");
	assert.equal(validated.changeMode, "append-array-value");
});

test("scope tool schema rejects invalid scopeDecision", () => {
	const tool = createScopeDecisionTool();
	assert.throws(
		() =>
			validateToolArguments(
				tool,
				makeToolCall(tool.name, {
					scopeDecision: "team",
					reasoning: "x",
					changeMode: "x",
					effectSummary: "x",
				}),
			),
		/Validation failed/,
	);
});

test("toScopeAnalysis normalizes optional conflict summary", () => {
	const parsed = toScopeAnalysis({
		scopeDecision: "global",
		reasoning: "shared",
		changeMode: "set-scalar",
		effectSummary: "enable localhost",
	});
	assert.equal(parsed.scopeDecision, "global");
	assert.equal(parsed.conflictSummary, "none");
});

test("toScopeAnalysis rejects invalid scopeDecision", () => {
	assert.throws(
		() =>
			toScopeAnalysis({
				scopeDecision: "team",
				reasoning: "x",
				changeMode: "x",
				effectSummary: "x",
			}),
		/Invalid scopeDecision/,
	);
});

test("mutation tool schema validates write arguments", () => {
	const tool = createMutationProposalTool();
	const validated = validateToolArguments(
		tool,
		makeToolCall(tool.name, {
			requestValidity: "valid",
			mutationType: "write",
			reasoning: "create file",
			changeMode: "set-scalar",
			effectSummary: "sets allowWrite",
			conflictSummary: "none",
			writeContent: '{"filesystem":{"allowWrite":["."]}}',
		}),
	) as Record<string, unknown>;

	assert.equal(validated.requestValidity, "valid");
	assert.equal(validated.mutationType, "write");
	assert.equal(validated.writeContent, '{"filesystem":{"allowWrite":["."]}}');
});

test("mutation tool schema validates edit arguments", () => {
	const tool = createMutationProposalTool();
	const validated = validateToolArguments(
		tool,
		makeToolCall(tool.name, {
			requestValidity: "valid",
			mutationType: "edit",
			reasoning: "minimal change",
			changeMode: "append-array-value",
			effectSummary: "adds one deny command",
			edits: [{ oldText: '"deny": []', newText: '"deny": ["git push"]' }],
		}),
	) as Record<string, unknown>;

	assert.equal(validated.requestValidity, "valid");
	assert.equal(validated.mutationType, "edit");
	assert.equal(Array.isArray(validated.edits), true);
});

test("toMutationProposal rejects write proposal without writeContent", () => {
	const tool = createMutationProposalTool();
	const validated = validateToolArguments(
		tool,
		makeToolCall(tool.name, {
			requestValidity: "valid",
			mutationType: "write",
			reasoning: "x",
			changeMode: "x",
			effectSummary: "x",
		}),
	) as MutationProposalToolArguments;

	assert.throws(() => toMutationProposal(validated), /writeContent/);
});

test("toMutationProposal converts validated write proposal", () => {
	const parsed = toMutationProposal({
		requestValidity: "valid",
		mutationType: "write",
		reasoning: "rewrite",
		changeMode: "replace-array",
		effectSummary: "replace domains",
		writeContent: "{}",
	});
	assert.equal(parsed.requestValidity, "valid");
	if (parsed.requestValidity === "valid" && parsed.mutationType === "write") {
		assert.equal(parsed.writeContent, "{}");
	}
});

test("toMutationProposal converts validated edit proposal", () => {
	const parsed = toMutationProposal({
		requestValidity: "valid",
		mutationType: "edit",
		reasoning: "patch",
		changeMode: "append-array-value",
		effectSummary: "add one entry",
		edits: [{ oldText: "old", newText: "new" }],
	});
	assert.equal(parsed.requestValidity, "valid");
	if (parsed.requestValidity === "valid" && parsed.mutationType === "edit") {
		assert.equal(parsed.edits.length, 1);
	}
});

test("toMutationProposal converts invalid request classification", () => {
	const parsed = toMutationProposal({
		requestValidity: "invalid",
		reasoning: "request is too vague",
		changeMode: "none",
		effectSummary: "none",
		invalidReason: "Request must describe a concrete policy change.",
	});
	assert.equal(parsed.requestValidity, "invalid");
	if (parsed.requestValidity === "invalid") {
		assert.match(parsed.invalidReason, /concrete policy change/);
	}
});

test("toMutationProposal rejects invalid classification without invalidReason", () => {
	assert.throws(
		() =>
			toMutationProposal({
				requestValidity: "invalid",
				reasoning: "too vague",
				changeMode: "none",
				effectSummary: "none",
			}),
		/invalidReason/,
	);
});

test("target config path matcher handles relative and absolute paths", () => {
	const cwd = "/workspace/app";
	const target = "/workspace/app/fence.json";
	assert.equal(isTargetConfigPath("fence.json", cwd, target), true);
	assert.equal(isTargetConfigPath("/workspace/app/fence.json", cwd, target), true);
	assert.equal(isTargetConfigPath(".pi/sandbox.json", cwd, target), false);
});

test("write proposal preview truncates long content", () => {
	const content = "a".repeat(1400);
	const preview = buildWriteProposalPreview("fence.json", content);
	assert.match(preview, /Tool proposal: write/);
	assert.match(preview, /truncated/);
});

test("edit proposal preview includes block count", () => {
	const preview = buildEditProposalPreview("fence.json", [
		{ oldText: "old", newText: "new" },
		{ oldText: "a", newText: "b" },
	]);
	assert.match(preview, /Proposed edit blocks: 2/);
	assert.match(preview, /Edit #1/);
	assert.match(preview, /Edit #2/);
});

test("applyExactEdits applies non-overlapping unique edits", () => {
	const input = "{\n  \"enabled\": false,\n  \"network\": {}\n}\n";
	const output = applyExactEdits(input, [
		{ oldText: '"enabled": false', newText: '"enabled": true' },
		{ oldText: '"network": {}', newText: '"network": {"allow":[]}' },
	]);
	assert.match(output, /"enabled": true/);
	assert.match(output, /"allow"/);
});

test("applyExactEdits rejects non-unique match", () => {
	const input = "x x";
	assert.throws(
		() => applyExactEdits(input, [{ oldText: "x", newText: "y" }]),
		/expected unique match/,
	);
});

test("applyExactEdits rejects overlapping edits", () => {
	const input = "abcdef";
	assert.throws(
		() =>
			applyExactEdits(input, [
				{ oldText: "abc", newText: "x" },
				{ oldText: "bcd", newText: "y" },
			]),
		/overlaps/,
	);
});

test("ensureValidFenceConfigContent pretty prints object json with trailing newline", () => {
	const normalized = ensureValidFenceConfigContent('{"network":{}}');
	assert.equal(normalized, '{\n  "network": {}\n}\n');
});

test("ensureValidFenceConfigContent pretty prints top-level extends", () => {
	const normalized = ensureValidFenceConfigContent('{"extends":"@base"}');
	assert.equal(normalized, '{\n  "extends": "@base"\n}\n');
});
