import { spawnSync } from "node:child_process";
import { dirname, isAbsolute, resolve } from "node:path";
import { getFenceExecutableCommand } from "./fence-executable.ts";

export interface FenceValidationResult {
	exitCode: number;
	stderr: string;
	stdout: string;
}

export type FenceValidator = (args: string[]) => FenceValidationResult;

export function validateFenceConfig(
	configPath: string,
	env: NodeJS.ProcessEnv = process.env,
	validator: FenceValidator = (args) => {
		const result = spawnSync(getFenceExecutableCommand(env), args, {
			encoding: "utf8",
			stdio: "pipe",
			env,
		});
		if (result.error) {
			throw result.error;
		}
		return {
			exitCode: result.status ?? 1,
			stderr: result.stderr ?? "",
			stdout: result.stdout ?? "",
		};
	},
): void {
	const result = validator(["config", "show", "--settings", configPath]);
	if (result.exitCode === 0) {
		return;
	}

	const stderr = result.stderr.trim();
	const message = stderr.length > 0 ? stderr : `Fence config validation failed for ${configPath}`;
	throw new Error(message);
}

// Preserve Go JSON decoding semantics by editing only the effective string token.
// JSON.parse is used for syntax/shape and individual strings, never serialization
// of the configuration object (which would lose duplicates and numeric precision).
function validationContent(content: string, sourcePath: string): string {
	const parsed: unknown = JSON.parse(content);
	if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("Proposal must be a JSON object");
	let position = 0;
	let selected: { start: number; end: number; value: string } | undefined;
	let invalidReferenceType = false;
	const whitespace = () => { while (/\s/.test(content[position] ?? "") && position < content.length) position++; };
	const stringEnd = (start: number) => {
		let end = start + 1;
		while (content[end] !== '"') end += content[end] === "\\" ? 2 : 1;
		return end + 1;
	};
	function valueEnd(start: number): number {
		if (content[start] === '"') return stringEnd(start);
		if (content[start] !== "{" && content[start] !== "[") {
			let end = start;
			while (end < content.length && !/[\s,}\]]/.test(content[end])) end++;
			return end;
		}
		let depth = 0;
		let end = start;
		do {
			const character = content[end];
			if (character === '"') { end = stringEnd(end); continue; }
			if (character === "{" || character === "[") depth++;
			if (character === "}" || character === "]") depth--;
			end++;
		} while (depth > 0);
		return end;
	}
	whitespace();
	position++; // opening object brace
	for (;;) {
		whitespace();
		if (content[position] === "}") break;
		const keyEnd = stringEnd(position);
		const key: string = JSON.parse(content.slice(position, keyEnd));
		position = keyEnd;
		whitespace();
		position++; // colon
		whitespace();
		const start = position;
		const end = valueEnd(start);
		// Unicode simple case folding also recognizes the long-s alias, as Go does.
		if (key.length === 7 && /^extends$/iu.test(key)) {
			if (content[start] === '"') selected = { start, end, value: JSON.parse(content.slice(start, end)) };
			else if (content.slice(start, end) !== "null") invalidReferenceType = true;
		}
		position = end;
		whitespace();
		if (content[position] === "}") break;
		position++; // comma
	}
	if (!selected || invalidReferenceType) return content;
	const reference = selected.value;
	if (isAbsolute(reference) || !(reference.includes("/") || reference.includes("\\") || reference.startsWith("."))) return content;
	return content.slice(0, selected.start) + JSON.stringify(resolve(dirname(sourcePath), reference)) + content.slice(selected.end);
}

export function validateFenceConfigContent(content: string, sourcePath: string,
	env: NodeJS.ProcessEnv = process.env): void {
	const input = validationContent(content, sourcePath);
	validateFenceConfig("/dev/stdin", env, (args) => {
		const result = spawnSync(getFenceExecutableCommand(env), args, { input, encoding: "utf8", stdio: "pipe", env });
		if (result.error) throw result.error;
		return { exitCode: result.status ?? 1, stderr: result.stderr ?? "", stdout: result.stdout ?? "" };
	});
}
