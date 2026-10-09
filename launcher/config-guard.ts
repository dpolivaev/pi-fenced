import { spawnSync } from "node:child_process";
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
