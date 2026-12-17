import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runCli } from "../../src/mcp/run-cli.ts";

/**
 * Runs a stand-in entry with the real child-process contract.
 *
 * The point is everything around the child: which environment reaches it, how
 * much of its output is kept, and what happens when it stops answering. None of
 * that can be observed through the CLI itself without network access.
 */
let dir: string;
let entry: string;

const SCRIPT = `
const mode = process.argv.at(-1);
if (mode === "env") {
	const picked = Object.fromEntries(
		["HOME", "SUNAT_HOME", "CPE_DRIVER", "SECRET_TOKEN", "AWS_SECRET_ACCESS_KEY", "OP_SERVICE_ACCOUNT_TOKEN"].map((k) => [k, process.env[k] ?? null]),
	);
	process.stdout.write(JSON.stringify(picked));
} else if (mode === "flood") {
	const block = "x".repeat(10_000);
	for (let i = 0; i < 40; i++) process.stdout.write(block);
} else if (mode === "stubborn") {
	process.on("SIGTERM", () => {});
	setInterval(() => {}, 1000);
}
`;

beforeAll(() => {
	dir = mkdtempSync(join(tmpdir(), "sunat-mcp-runcli-"));
	entry = join(dir, "stand-in.ts");
	writeFileSync(entry, SCRIPT);
});

afterAll(() => {
	rmSync(dir, { recursive: true, force: true });
});

const self = () => ({ command: process.execPath, entry });

describe("MCP child process contract", () => {
	test("only the CLI's own settings reach the child", async () => {
		process.env.SECRET_TOKEN = "should-not-travel";
		process.env.AWS_SECRET_ACCESS_KEY = "should-not-travel";
		process.env.OP_SERVICE_ACCOUNT_TOKEN = "should-not-travel";
		process.env.SUNAT_HOME = "/tmp/sunat-home-synthetic";
		process.env.CPE_DRIVER = "mock";
		try {
			const result = await runCli(["env"], { self: self(), timeoutMs: 20_000 });
			expect(result.ok).toBe(true);
			const seen = JSON.parse(result.text) as Record<string, string | null>;
			expect(seen.SUNAT_HOME).toBe("/tmp/sunat-home-synthetic");
			expect(seen.CPE_DRIVER).toBe("mock");
			expect(seen.HOME).toBe(process.env.HOME ?? null);
			expect(seen.SECRET_TOKEN).toBeNull();
			expect(seen.AWS_SECRET_ACCESS_KEY).toBeNull();
			expect(seen.OP_SERVICE_ACCOUNT_TOKEN).toBeNull();
		} finally {
			process.env.SECRET_TOKEN = undefined;
			process.env.AWS_SECRET_ACCESS_KEY = undefined;
			process.env.OP_SERVICE_ACCOUNT_TOKEN = undefined;
			process.env.CPE_DRIVER = undefined;
		}
	});

	test("output is capped while it is read, not after", async () => {
		const result = await runCli(["flood"], { self: self(), timeoutMs: 30_000 });
		expect(result.ok).toBe(true);
		expect(result.text.length).toBeLessThan(101_000);
		expect(result.text).toContain("output truncated at 100000 characters");
		expect(result.text).not.toContain("x".repeat(100_001));
	});

	test("a child that ignores SIGTERM is killed so the queue cannot deadlock", async () => {
		const started = Date.now();
		const result = await runCli(["stubborn"], { self: self(), timeoutMs: 200, killGraceMs: 100 });
		const elapsed = Date.now() - started;
		expect(result.ok).toBe(false);
		expect(result.text).toContain("Timed out after 0s");
		expect(elapsed).toBeLessThan(10_000);
	});

	test("markdown tools skip the JSON output flag", async () => {
		const result = await runCli(["env"], { self: self(), plainText: true, timeoutMs: 20_000 });
		expect(JSON.parse(result.text)).toHaveProperty("HOME");
	});
});
