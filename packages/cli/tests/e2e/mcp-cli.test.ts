import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { CliResult } from "../../src/mcp/run-cli.ts";
import { createMcpServer } from "../../src/mcp/server.ts";

const CLI = join(import.meta.dir, "..", "..", "bin", "sunat.ts");
const PKG = join(import.meta.dir, "..", "..");

/**
 * Drives `sunat-cli mcp` with a real MCP client over stdio.
 *
 * A successful handshake is itself the stdout-hygiene test: the transport
 * parses every stdout line as JSON-RPC, so a banner or a stray log on that
 * stream fails `connect` before any assertion runs.
 *
 * Only offline tools are called. Nothing here reaches SUNAT or opens a
 * browser, and HOME points at a scratch directory so the audit entries the
 * dry runs write do not land in a real ~/.sunat.
 */
describe("sunat-cli mcp", () => {
	let home: string;
	let client: Client;

	const text = (result: unknown): string =>
		(result as { content: Array<{ type: string; text: string }> }).content[0]?.text ?? "";

	beforeAll(async () => {
		home = mkdtempSync(join(tmpdir(), "sunat-mcp-e2e-"));
		const env = Object.fromEntries(
			Object.entries({ ...process.env, HOME: home, SUNAT_HOME: join(home, ".sunat") }).filter(
				(entry): entry is [string, string] => typeof entry[1] === "string",
			),
		);
		client = new Client({ name: "sunat-cli-e2e", version: "0.0.0" });
		await client.connect(
			new StdioClientTransport({ command: "bun", args: ["run", CLI, "mcp"], env, stderr: "ignore" }),
		);
	});

	afterAll(async () => {
		await client.close();
		rmSync(home, { recursive: true, force: true });
	});

	test("announces itself and tells the model where it stops", () => {
		expect(client.getServerVersion()?.name).toBe("sunat-cli");
		const instructions = client.getInstructions() ?? "";
		expect(instructions).toContain("cannot perform a live SUNAT write");
		expect(instructions).toContain("Never ask for it in chat");
	});

	test("lists the curated tools with JSON schemas and hints", async () => {
		const { tools } = await client.listTools();
		const names = tools.map((t) => t.name);
		expect(names).toContain("sunat_doctor");
		expect(names).toContain("rhe_emit_preview");
		expect(names.length).toBeLessThanOrEqual(25);
		for (const t of tools) {
			expect(t.inputSchema.type).toBe("object");
			expect(t.annotations?.destructiveHint).toBe(false);
		}
		const emit = tools.find((t) => t.name === "rhe_emit_preview");
		expect(JSON.stringify(emit?.inputSchema)).toContain("dry_run");
	});

	test("a read tool returns the CLI's JSON", async () => {
		const result = await client.callTool({ name: "sunat_schema", arguments: { resource: "rhe" } });
		expect(result.isError).toBeFalsy();
		const doc = JSON.parse(text(result));
		expect(doc.command).toBe("rhe emit");
		expect(typeof doc.version).toBe("string");
	});

	test("the manual comes back as markdown, not a JSON string", async () => {
		const result = await client.callTool({ name: "sunat_guide", arguments: { topic: "core" } });
		expect(result.isError).toBeFalsy();
		expect(text(result).startsWith("# sunat-cli")).toBe(true);
	});

	test("an RHE dry run validates without emitting", async () => {
		const result = await client.callTool({
			name: "rhe_emit_preview",
			arguments: { params: { empresa: "Cliente Ejemplo", descripcion: "Servicio de prueba", monto: 100 } },
		});
		expect(result.isError).toBeFalsy();
		const doc = JSON.parse(text(result));
		expect(doc.dryRun).toBe(true);
		expect(doc.status).toBe("would-emit");
	});

	test("a failing command is a tool error and the server survives it", async () => {
		const failed = await client.callTool({
			name: "rhe_emit_preview",
			arguments: { params: { empresa: "Cliente Ejemplo", descripcion: "", monto: 100 } },
		});
		expect(failed.isError).toBe(true);
		// The CLI's own message stays in the operator's terminal; the model gets a
		// fixed sentence plus the code it can act on.
		const failure = JSON.parse(text(failed)) as { success: boolean; code: string };
		expect(failure.success).toBe(false);
		expect(failure.code).toBe("UNKNOWN_ERROR");

		const after = await client.callTool({ name: "sunat_whoami", arguments: {} });
		expect(after.isError).toBeFalsy();
		expect(JSON.parse(text(after))).toHaveProperty("sessions");
	});

	test("arguments that fail the schema never reach the CLI", async () => {
		const result = await client.callTool({ name: "padron_ruc", arguments: { ruc: "--help" } });
		expect(result.isError).toBe(true);
		expect(text(result)).toContain("RUC must be exactly 11 digits");
	});
});

/**
 * The server's own contract, driven in memory with a stand-in `run`.
 *
 * These cases need a child that misbehaves in a specific way (prints a stack
 * trace, returns a signed document, emits half a JSON object), which no real
 * command does on demand.
 */
describe("sunat-cli mcp response contract", () => {
	const withServer = async (run: () => Promise<CliResult>) => {
		const { server } = await createMcpServer("0.0.0", run as never);
		const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
		await server.connect(serverTransport);
		const client = new Client({ name: "sunat-cli-contract", version: "0.0.0" });
		await client.connect(clientTransport);
		return {
			client,
			close: async () => {
				await client.close();
				await server.close();
			},
		};
	};
	const body = (result: unknown): string =>
		(result as { content: Array<{ type: string; text: string }> }).content[0]?.text ?? "";

	test("output that is not a JSON envelope is a tool error, not an answer", async () => {
		const { client, close } = await withServer(async () => ({ ok: true, text: '{"truncated": ' }));
		try {
			const result = await client.callTool({ name: "sunat_schema", arguments: { resource: "rhe" } });
			expect(result.isError).toBe(true);
			expect(body(result)).toContain("not a JSON envelope");
		} finally {
			await close();
		}
	});

	test("a signed document never survives the response", async () => {
		const { client, close } = await withServer(async () => ({
			ok: true,
			text: JSON.stringify({
				dryRun: true,
				xml: "<Invoice><firma>secret</firma></Invoice>",
				hash: "abc123",
				wouldSend: true,
				validacion: { ok: true, errors: [] },
			}),
		}));
		try {
			const result = await client.callTool({
				name: "cpe_preview",
				arguments: { tipo: "factura", params: { receptor: {}, items: [], totales: {} } },
			});
			expect(result.isError).toBeFalsy();
			expect(body(result)).not.toContain("Invoice");
			expect(body(result)).not.toContain("<firma>");
			expect(JSON.parse(body(result))).toEqual({
				dryRun: true,
				hash: "abc123",
				wouldSend: true,
				validacion: { ok: true, errors: [] },
			});
		} finally {
			await close();
		}
	});

	test("a failure carries only the diagnostic fields", async () => {
		const { client, close } = await withServer(async () => ({
			ok: false,
			text: [
				"  reCAPTCHA at (12, 34)",
				"Error [INVALID_PARAMS_JSON]  Invalid JSON in --params.",
				'{"success":false,"error":"Invalid JSON in --params.","code":"INVALID_PARAMS_JSON","hint":"Run: sunat-cli schema rhe"}',
			].join("\n"),
		}));
		try {
			const result = await client.callTool({ name: "rhe_emit_preview", arguments: { params: { empresa: "x" } } });
			expect(result.isError).toBe(true);
			expect(JSON.parse(body(result))).toEqual({
				success: false,
				code: "INVALID_PARAMS_JSON",
				error: "The --params payload is not valid JSON. The operator can see the parsing detail in the terminal.",
			});
			expect(body(result)).not.toContain("reCAPTCHA");
		} finally {
			await close();
		}
	});

	test("a payload with no allowlisted field comes back redacted", async () => {
		const { client, close } = await withServer(async () => ({
			ok: true,
			text: JSON.stringify({ unexpected: "value", xml: "<Invoice>secret</Invoice>" }),
		}));
		try {
			const result = await client.callTool({
				name: "cpe_preview",
				arguments: { tipo: "factura", params: { receptor: {}, items: [], totales: {} } },
			});
			expect(result.isError).toBeFalsy();
			expect(JSON.parse(body(result))).toMatchObject({ redacted: true, fields: [] });
			expect(body(result)).not.toContain("Invoice");
			expect(body(result)).not.toContain("unexpected");
		} finally {
			await close();
		}
	});

	test("a raw stderr sentinel never reaches the client", async () => {
		const sentinel = "SENTINEL-do-not-echo-9f3a";
		const { client, close } = await withServer(async () => ({
			ok: false,
			text: `  reCAPTCHA at (12, 34)\nError: ${sentinel}\n    at somewhere`,
		}));
		try {
			const result = await client.callTool({ name: "sunat_doctor", arguments: {} });
			expect(result.isError).toBe(true);
			expect(body(result)).not.toContain(sentinel);
			expect(JSON.parse(body(result))).toMatchObject({ success: false, code: "NO_DIAGNOSTIC" });
		} finally {
			await close();
		}
	});

	test("markdown tools pass through unchanged", async () => {
		const { client, close } = await withServer(async () => ({ ok: true, text: "# sunat-cli\n\nmanual" }));
		try {
			const result = await client.callTool({ name: "sunat_guide", arguments: { topic: "core" } });
			expect(result.isError).toBeFalsy();
			expect(body(result).startsWith("# sunat-cli")).toBe(true);
		} finally {
			await close();
		}
	});
});

/**
 * The artifact npm installs, not the source tree: the bundle re-shebangs to
 * Node and the MCP entry has to survive that path too.
 */
describe("sunat-cli mcp from the built bundle", () => {
	const node = Bun.which("node");
	const run = node ? test : test.skip;

	run("speaks MCP when started with node from dist", async () => {
		const build = Bun.spawnSync(["bun", "run", "scripts/build.ts"], { cwd: PKG });
		expect(build.exitCode).toBe(0);
		const home = mkdtempSync(join(tmpdir(), "sunat-mcp-dist-"));
		const client = new Client({ name: "sunat-cli-dist", version: "0.0.0" });
		try {
			await client.connect(
				new StdioClientTransport({
					command: node as string,
					args: [join(PKG, "dist", "sunat.js"), "mcp"],
					env: { ...(process.env as Record<string, string>), HOME: home, SUNAT_HOME: join(home, ".sunat") },
					stderr: "ignore",
				}),
			);
			expect(client.getServerVersion()?.name).toBe("sunat-cli");
			const result = await client.callTool({ name: "sunat_whoami", arguments: {} });
			expect(result.isError).toBeFalsy();
			const payload = (result as { content: Array<{ type: string; text: string }> }).content[0]?.text ?? "";
			expect(JSON.parse(payload)).toHaveProperty("sessions");
		} finally {
			await client.close();
			rmSync(home, { recursive: true, force: true });
		}
	});
});
