import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { failureText, summarize } from "../../src/mcp/summarize.ts";
import { buildArgv, buildTools, LIVE_FLAGS } from "../../src/mcp/tools.ts";

const tools = buildTools(z);
const tool = (name: string) => {
	const found = tools.find((t) => t.name === name);
	if (!found) throw new Error(`no tool named ${name}`);
	return found;
};

describe("MCP tool catalogue", () => {
	test("tool names are unique and snake_case", () => {
		const names = tools.map((t) => t.name);
		expect(new Set(names).size).toBe(names.length);
		for (const name of names) expect(name).toMatch(/^[a-z][a-z0-9_]*$/);
	});

	test("every tool describes itself", () => {
		for (const t of tools) {
			expect(t.title.length).toBeGreaterThan(0);
			expect(t.description.length).toBeGreaterThan(40);
		}
	});

	test("maps arguments to the CLI command line a person would type", () => {
		expect(buildArgv(z, tool("sunat_doctor"), {})).toEqual(["doctor"]);
		expect(buildArgv(z, tool("sunat_schema"), { resource: "cpe-factura" })).toEqual(["schema", "cpe-factura"]);
		expect(buildArgv(z, tool("tipo_cambio"), { fecha: "2026-11-13" })).toEqual(["tipo-cambio", "--fecha=2026-11-13"]);
		expect(buildArgv(z, tool("padron_ruc"), { ruc: "20100070970" })).toEqual(["padron", "ruc", "20100070970"]);
		expect(buildArgv(z, tool("padron_ruc"), { ruc: "20100070970", source: "online" })).toEqual([
			"padron",
			"ruc-online",
			"20100070970",
		]);
		expect(buildArgv(z, tool("sunat_login"), {})).toEqual(["login"]);
		expect(buildArgv(z, tool("sunat_login"), { portal: "nueva-plataforma" })).toEqual(["login", "--nueva-plataforma"]);
		expect(buildArgv(z, tool("sunat_login"), { portal: "renta" })).toEqual(["renta", "login"]);
	});

	test("the RHE tool can only validate or preview", () => {
		const params = { empresa: "Cliente", descripcion: "Servicio", monto: 100 };
		expect(buildArgv(z, tool("rhe_emit_preview"), { params })).toEqual([
			"rhe",
			"emit",
			`--params=${JSON.stringify(params)}`,
			"--dry-run",
		]);
		expect(buildArgv(z, tool("rhe_emit_preview"), { params, mode: "preview" }).at(-1)).toBe("--preview-only");
		expect(() => buildArgv(z, tool("rhe_emit_preview"), { params, mode: "live" })).toThrow();
	});

	test("the F616 tool always carries --dry-run", () => {
		const argv = buildArgv(z, tool("f616_declare_dry_run"), { params: { periodo: "2026-10" } });
		expect(argv).toContain("--dry-run");
	});

	// The server's whole write posture rests on this: whatever a model sends,
	// the command line that reaches the CLI never carries an acknowledgement
	// flag as its own argv entry, which is the only form Commander honours.
	test("no argument can inject a live-write flag", () => {
		const hostile = ["--yes", "--live-sunat", "-y", "--help", "--force", "x --yes", "--yes=true"];
		for (const t of tools) {
			const keys = Object.keys(t.inputSchema);
			for (const value of hostile) {
				const args = Object.fromEntries(keys.map((k) => [k, k === "params" ? { [value]: value } : value]));
				let argv: string[];
				try {
					argv = buildArgv(z, t, args);
				} catch {
					continue;
				}
				for (const flag of LIVE_FLAGS) expect(argv).not.toContain(flag);
				for (const entry of argv.slice(1)) {
					if (entry.startsWith("-")) expect(entry).toMatch(/^--[a-z-]+(=|$)/);
				}
			}
		}
	});

	test("positionals reject anything that could read as a flag", () => {
		expect(() => buildArgv(z, tool("padron_ruc"), { ruc: "--help" })).toThrow();
		expect(() => buildArgv(z, tool("f616_periodo"), { periodo: "--yes" })).toThrow();
		expect(() => buildArgv(z, tool("sunat_schema"), { resource: "--yes" })).toThrow();
		expect(() => buildArgv(z, tool("sunat_guide"), { topic: "../../etc/passwd" })).toThrow();
	});

	test("no tool accepts a password", () => {
		for (const t of tools) {
			for (const key of Object.keys(t.inputSchema)) expect(key.toLowerCase()).not.toMatch(/pass|clave|secret|token/);
		}
	});

	test("a tool that somehow built a live flag is refused", () => {
		const rogue = { ...tool("sunat_doctor"), argv: () => ["rhe", "emit", "--yes"] };
		expect(() => buildArgv(z, rogue, {})).toThrow(/not allowed over MCP/);
	});
});

describe("MCP response summaries", () => {
	test("cpe_preview never carries the signed XML", () => {
		const summary = summarize(tool("cpe_preview"), {
			dryRun: true,
			xml: "<Invoice>full signed document</Invoice>",
			hash: "abc123",
			wouldSend: true,
			validacion: { ok: true, errors: [] },
		}) as Record<string, unknown>;
		expect(summary).not.toHaveProperty("xml");
		expect(summary.hash).toBe("abc123");
		expect(JSON.stringify(summary)).not.toContain("Invoice");
	});

	test("document-shaped keys collapse even without an allowlist", () => {
		const summary = summarize(tool("sunat_doctor"), {
			ok: true,
			xml: "<a/>",
			cdr: { contenido: "zip" },
			pdfBase64: "JVBERi0=",
			nested: { signedXml: "<b/>", estado: "ACTIVO" },
		}) as { ok: boolean; xml: string; cdr: string; pdfBase64: string; nested: { signedXml: string; estado: string } };
		expect(summary.ok).toBe(true);
		expect(summary.xml).toContain("omitted");
		expect(summary.cdr).toContain("omitted");
		expect(summary.pdfBase64).toContain("omitted");
		expect(summary.nested.signedXml).toContain("omitted");
		expect(summary.nested.estado).toBe("ACTIVO");
	});

	test("long strings and long lists are capped with a note", () => {
		const summary = summarize(tool("audit_list"), {
			nota: "x".repeat(5000),
			items: Array.from({ length: 60 }, (_, i) => ({ n: i })),
		}) as { nota: string; items: unknown[] };
		expect(summary.nota).toContain("characters, shortened");
		expect(summary.nota.length).toBeLessThan(1400);
		expect(summary.items).toHaveLength(51);
		expect(String(summary.items.at(-1))).toContain("10 more items omitted");
	});

	test("an allowlist that matches nothing fails closed", () => {
		const summary = summarize(tool("declaraciones_list"), { unexpected: "value", xml: "<a/>" }) as Record<
			string,
			unknown
		>;
		expect(summary).toMatchObject({ redacted: true, fields: [], tool: "declaraciones_list" });
		expect(JSON.stringify(summary)).not.toContain("unexpected");
		expect(JSON.stringify(summary)).not.toContain("<a/>");
	});

	test("a raw stderr sentinel never reaches the model", () => {
		const sentinel = "SENTINEL-do-not-echo-9f3a";
		const text = failureText(`  reCAPTCHA at (12, 34)\nError: ${sentinel}\n    at somewhere`);
		expect(text).not.toContain(sentinel);
		const envelope = JSON.parse(text) as { code: string; error: string };
		expect(envelope.code).toBe("NO_DIAGNOSTIC");
		expect(envelope.error).toBe("sunat-cli failed without a machine-readable diagnostic.");
	});

	test("an envelope whose message carries a sentinel is replaced by a fixed sentence", () => {
		const sentinel = "SENTINEL-do-not-echo-9f3a";
		const text = failureText(JSON.stringify({ success: false, error: `read ${sentinel}`, code: "SOME_NEW_CODE" }));
		expect(text).not.toContain(sentinel);
		expect(JSON.parse(text)).toEqual({
			success: false,
			code: "UNKNOWN_ERROR",
			error: "sunat-cli failed. The diagnostic stays in the operator's terminal.",
		});
	});

	test("an upstream code outside the safe table is not echoed", () => {
		const upstream = "SENTINEL_CODE_ABC123";
		const text = failureText(JSON.stringify({ success: false, error: "boom", code: upstream }));
		expect(text).not.toContain(upstream);
		expect(JSON.parse(text)).toEqual({
			success: false,
			code: "UNKNOWN_ERROR",
			error: "sunat-cli failed. The diagnostic stays in the operator's terminal.",
		});
	});

	for (const [label, payload] of [
		["an array", ["SENTINEL-do-not-echo-9f3a"]],
		["a bare string", "SENTINEL-do-not-echo-9f3a"],
		["a number", 42],
		["a boolean", true],
		["null", null],
	] as const) {
		test(`a tool with an allowlist redacts ${label} instead of forwarding it`, () => {
			const summary = summarize(tool("cpe_preview"), payload) as Record<string, unknown>;
			expect(summary).toMatchObject({ redacted: true, fields: [], tool: "cpe_preview" });
			expect(JSON.stringify(summary)).not.toContain("SENTINEL");
		});
	}

	test("the annual return tool does not offer the full document", () => {
		const schema = JSON.stringify(tool("renta_declaracion").inputSchema);
		expect(schema).not.toContain("full");
		expect(tool("renta_declaracion").description).toContain("not returned over MCP");
	});

	test("the F616 tool says filing stays in the SUNAT portal", () => {
		const description = tool("f616_declare_dry_run").description;
		expect(description).toContain("cannot file yet");
		expect(description).toContain("files in the SUNAT portal");
	});

	test("declaraciones_list states the one-page limit", () => {
		expect(tool("declaraciones_list").description).toContain("one page");
	});

	test("the RHE preview tool asks for confirmation because it fills live SOL", () => {
		expect(tool("rhe_emit_preview").readOnly).toBe(false);
		expect(tool("cpe_preview").readOnly).toBe(true);
	});

	test("the f616 schema marks the fields the dry run rejects as required", () => {
		const path = join(import.meta.dir, "..", "..", "src", "schemas", "f616.json");
		const schema = JSON.parse(readFileSync(path, "utf-8")) as {
			fields: Record<string, { required?: boolean }>;
		};
		expect(schema.fields.telefono?.required).toBe(true);
		expect(schema.fields.profesion?.required).toBe(true);
	});

	test("failure envelopes keep the code and a fixed sentence, never the CLI text", () => {
		const envelope = failureText(
			[
				"SyntaxError: unexpected token",
				"    at JSON.parse (<anonymous>)",
				'{"success":false,"error":"Invalid JSON in --params.","code":"INVALID_PARAMS_JSON","hint":"Run: sunat-cli schema rhe"}',
			].join("\n"),
		);
		expect(JSON.parse(envelope)).toEqual({
			success: false,
			code: "INVALID_PARAMS_JSON",
			error: "The --params payload is not valid JSON. The operator can see the parsing detail in the terminal.",
		});
		expect(envelope).not.toContain("at JSON.parse");
		expect(JSON.parse(failureText("plain stderr line\nsecond line")).code).toBe("NO_DIAGNOSTIC");
	});
});
