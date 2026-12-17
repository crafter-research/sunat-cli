import { spawn } from "node:child_process";
import { privateChildEnv } from "../data/child-process.ts";

export type CliResult = { ok: boolean; text: string };

/**
 * MCP clients cut long tool results on their own, usually without saying
 * where. Cutting here, with a sentence that says so, lets the model ask for a
 * narrower range instead of reasoning over a silently incomplete list.
 */
const MAX_OUTPUT_CHARS = 100_000;
const DEFAULT_TIMEOUT_MS = 2 * 60 * 1000;

/** How long a timed-out child gets to exit after SIGTERM before SIGKILL. */
const KILL_GRACE_MS = 5_000;

/**
 * The environment the child gets.
 *
 * Only the CLI's own `SUNAT_*` and `CPE_*` settings plus the base names a
 * process needs to run travel with it. Inheriting the whole environment would
 * hand the child every secret the MCP client's shell happened to export, which
 * is exactly the set a tool call has no business reading.
 */
function childEnv(): NodeJS.ProcessEnv {
	return privateChildEnv(process.env, ["NO_COLOR"], ["SUNAT_", "CPE_"]);
}

/**
 * How to start this same CLI again.
 *
 * `process.execPath` plus `process.argv[1]` is the runtime and entry file that
 * are running right now: `bun bin/sunat.ts` from source, `node dist/sunat.js`
 * from the published package. Resolving `sunat-cli` on PATH instead could pick
 * up a different installed version than the server the client connected to.
 */
function selfCommand(): { command: string; entry: string } {
	const entry = process.argv[1];
	if (!entry) throw new Error("Cannot locate the sunat-cli entry file to run commands");
	return { command: process.execPath, entry };
}

type Caps = { text: string; truncated: boolean };

/**
 * Collects a stream up to the output cap while it is still being read.
 *
 * Buffering first and truncating afterwards would hold a whole runaway command
 * (a 500 MB padrón dump, a browser log) in memory before dropping it, which is
 * the case the cap exists for.
 */
function collector(): { push: (chunk: string) => void; value: () => Caps } {
	let text = "";
	let truncated = false;
	return {
		push(chunk) {
			if (truncated) return;
			const room = MAX_OUTPUT_CHARS - text.length;
			if (chunk.length > room) {
				text += chunk.slice(0, Math.max(0, room));
				truncated = true;
				return;
			}
			text += chunk;
		},
		value: () => ({ text: text.trim(), truncated }),
	};
}

function notice(caps: Caps): string {
	return caps.truncated
		? `${caps.text}\n\n[output truncated at ${MAX_OUTPUT_CHARS} characters; narrow the request with a filter or a smaller range]`
		: caps.text;
}

/**
 * Runs one CLI command in a child process and returns its output as text.
 *
 * A child process, rather than calling the command's handler in this process,
 * for three reasons that are all load-bearing over stdio:
 *
 * - stdout of this process is the MCP protocol channel. Command handlers and
 *   the browser login print progress to stdout; in-process, one such line
 *   corrupts the stream and the client drops the connection.
 * - `outputError` ends the process with exit code 1. In-process, the first
 *   failed tool call would take the whole server down with it.
 * - the child is the real CLI, so a tool call passes through the same
 *   validation, confirmation gates and audit log as a shell invocation.
 *
 * stdin is closed so a command that would prompt fails fast with its
 * non-interactive error instead of waiting forever. A child that ignores
 * SIGTERM is killed after `KILL_GRACE_MS`: the queue is serial, so one stuck
 * command would otherwise block every later tool call.
 */
export type RunCliOpts = {
	plainText?: boolean;
	timeoutMs?: number;
	/** How long a timed-out child gets after SIGTERM before SIGKILL. */
	killGraceMs?: number;
	/** Runtime and entry to re-enter; defaults to the ones running right now. */
	self?: { command: string; entry: string };
};

export function runCli(argv: string[], opts: RunCliOpts = {}): Promise<CliResult> {
	const { command, entry } = opts.self ?? selfCommand();
	const args = opts.plainText ? [entry, ...argv] : [entry, "-o", "json", ...argv];
	const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
	const killGraceMs = opts.killGraceMs ?? KILL_GRACE_MS;

	return new Promise((resolve) => {
		const child = spawn(command, args, {
			stdio: ["ignore", "pipe", "pipe"],
			env: { ...childEnv(), NO_COLOR: "1" },
		});

		const stdout = collector();
		const stderr = collector();
		child.stdout.setEncoding("utf-8").on("data", (chunk: string) => stdout.push(chunk));
		child.stderr.setEncoding("utf-8").on("data", (chunk: string) => stderr.push(chunk));

		let timedOut = false;
		let killTimer: NodeJS.Timeout | undefined;
		const timer = setTimeout(() => {
			timedOut = true;
			child.kill("SIGTERM");
			killTimer = setTimeout(() => child.kill("SIGKILL"), killGraceMs);
		}, timeoutMs);

		const settle = (result: CliResult) => {
			clearTimeout(timer);
			if (killTimer) clearTimeout(killTimer);
			resolve(result);
		};

		child.on("error", (err) => {
			settle({ ok: false, text: `Could not start sunat-cli: ${err.message}` });
		});

		child.on("close", (code) => {
			const out = notice(stdout.value());
			const err = notice(stderr.value());
			if (timedOut) {
				settle({
					ok: false,
					text: [`Timed out after ${Math.round(timeoutMs / 1000)}s: sunat-cli ${argv[0] ?? ""}`, err, out]
						.filter(Boolean)
						.join("\n\n"),
				});
				return;
			}
			if (code === 0) {
				// stderr on success is `nextSteps` and deprecation notices written for
				// a person at a shell. They name CLI commands, not tools, so passing
				// them on would point the model at something it cannot call.
				settle({ ok: true, text: out || "(the command succeeded with no output)" });
				return;
			}
			// A failed command writes its error envelope to stderr and may have
			// written partial data to stdout first; the model needs both.
			settle({ ok: false, text: [err, out].filter(Boolean).join("\n\n") || `sunat-cli exited with code ${code}` });
		});
	});
}
