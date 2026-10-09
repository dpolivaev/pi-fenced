import { accessSync, constants, realpathSync, statSync } from "node:fs";
import { delimiter, isAbsolute, sep } from "node:path";

export const PI_FENCED_FENCE_BIN = "PI_FENCED_FENCE_BIN";

export function getFenceExecutableCommand(env: NodeJS.ProcessEnv = process.env): string {
	const override = env[PI_FENCED_FENCE_BIN];
	if (override === undefined) {
		return "fence";
	}
	if (!isAbsolute(override) || override.includes("\0")) {
		throw new Error(
			`${PI_FENCED_FENCE_BIN} must be an absolute executable path, without arguments`,
		);
	}
	return override;
}

function resolveExecutableFile(path: string): string {
	// Native realpath preserves filesystem traversal through symlinks followed by "..".
	const resolvedPath = realpathSync.native(path);
	if (!statSync(resolvedPath).isFile()) {
		throw new Error("not a regular file");
	}
	accessSync(resolvedPath, constants.X_OK);
	return resolvedPath;
}

export function resolveFenceExecutablePath(env: NodeJS.ProcessEnv = process.env): string {
	const command = getFenceExecutableCommand(env);
	if (env[PI_FENCED_FENCE_BIN] !== undefined) {
		try {
			return resolveExecutableFile(command);
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			throw new Error(`Cannot use ${PI_FENCED_FENCE_BIN}=${JSON.stringify(command)}: ${message}`, {
				cause: error,
			});
		}
	}

	// Match Node's POSIX executable search default when the supplied environment omits PATH.
	for (const directory of (env.PATH ?? "/usr/bin:/bin").split(delimiter)) {
		try {
			return resolveExecutableFile(`${directory || "."}${sep}${command}`);
		} catch {
			// A later PATH entry may contain an executable Fence.
		}
	}
	throw new Error(
		`Cannot find an executable fence on PATH; set ${PI_FENCED_FENCE_BIN} to an absolute executable path`,
	);
}
