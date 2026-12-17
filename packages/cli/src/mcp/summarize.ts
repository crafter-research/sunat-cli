import type { ToolDef } from "./tools.ts";

/**
 * Turns a CLI JSON envelope into what a tool may show the model.
 *
 * Two locks, because a JSON result is not automatically something an agent
 * should read. `tool.keep` names the top-level fields the tool is allowed to
 * return, so a field the CLI adds later stays out until someone decides it is
 * useful. Everything that survives is then bounded: whole documents (`xml`,
 * `cdr`, `pdf`, `html`, base64 payloads) collapse to a length marker, long
 * strings shorten, and long lists are cut with a sentence that says so.
 *
 * It fails closed. A payload that shares no field with the allowlist is not a
 * near miss to show anyway: the tool's contract changed, and forwarding an
 * unreviewed object is how a signed document ends up in a model's context.
 *
 * A model that needs a detail this summary drops asks the user to run the CLI
 * in a terminal, where the operator sees the whole thing.
 */

const DOCUMENT_KEY = /xml|cdr|pdf|base64|html|signed|firmado|^documento$|^content$|^zip$/i;

const DEFAULT_MAX_STRING = 1200;
const DEFAULT_MAX_ITEMS = 50;
const MAX_DEPTH = 4;

/** The only envelope a tool returns when its allowlist matched nothing. */
export const REDACTED_RESPONSE = {
	redacted: true,
	fields: [],
	note: "sunat-cli returned none of the fields this tool is allowed to show. Run the command in a terminal to see the output.",
} as const;

function isPlainObject(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function summarize(tool: ToolDef, data: unknown): unknown {
	const maxString = tool.maxString ?? DEFAULT_MAX_STRING;
	const maxItems = tool.maxItems ?? DEFAULT_MAX_ITEMS;

	const project = (value: unknown, depth: number): unknown => {
		if (typeof value === "string") {
			return value.length > maxString ? `${value.slice(0, maxString)}… [${value.length} characters, shortened]` : value;
		}
		if (value === null || typeof value !== "object") return value;
		if (depth >= MAX_DEPTH) return "[nested value omitted]";
		if (Array.isArray(value)) {
			const items = value.slice(0, maxItems).map((item) => project(item, depth + 1));
			const rest = value.length - items.length;
			if (rest > 0) items.push(`[${rest} more items omitted; narrow the request]`);
			return items;
		}
		const out: Record<string, unknown> = {};
		for (const [key, inner] of Object.entries(value)) {
			out[key] = DOCUMENT_KEY.test(key)
				? typeof inner === "string"
					? `[${inner.length} characters of ${key} omitted]`
					: `[${key} omitted]`
				: project(inner, depth + 1);
		}
		return out;
	};

	if (!tool.keep) return project(data, 0);
	// An allowlist only means something if it also constrains the shape: an
	// array or a bare string from a tool that promises an object is a contract
	// change, and forwarding it would skip every check below.
	if (!isPlainObject(data)) return { ...REDACTED_RESPONSE, fields: [...REDACTED_RESPONSE.fields], tool: tool.name };
	const kept = Object.fromEntries(tool.keep.filter((key) => key in data).map((key) => [key, data[key]]));
	if (Object.keys(kept).length === 0)
		return { ...REDACTED_RESPONSE, fields: [...REDACTED_RESPONSE.fields], tool: tool.name };
	return project(kept, 0);
}

/**
 * Fixed sentences for the failure codes this CLI emits.
 *
 * A failure reaches the model as one of these plus its code. The CLI's own
 * message text stays on the operator's terminal: stderr can echo a URL, a token
 * fragment or a payload back, and a model has no way to tell a diagnostic from a
 * secret it should not repeat.
 */
const SAFE_FAILURES: Record<string, string> = {
	INVALID_PARAMS_JSON:
		"The --params payload is not valid JSON. The operator can see the parsing detail in the terminal.",
	TUS_UPLOAD_UNKNOWN_OUTCOME:
		"The SIRE upload outcome is unknown. Check the ticket before retrying; a second upload could duplicate the filing.",
};

const UNKNOWN_FAILURE = "sunat-cli failed. The diagnostic stays in the operator's terminal.";
const NO_DIAGNOSTIC = "sunat-cli failed without a machine-readable diagnostic.";

function envelope(candidate: string): Record<string, unknown> | undefined {
	try {
		const parsed = JSON.parse(candidate) as unknown;
		return isPlainObject(parsed) && typeof parsed.error === "string" ? parsed : undefined;
	} catch {
		return undefined;
	}
}

/**
 * The failure envelope an MCP client gets.
 *
 * Only a recognizable code travels, in a fixed shape. Raw stderr, raw stack
 * traces and the CLI's own message strings never do.
 */
export function failureText(raw: string): string {
	const trimmed = raw.trim();
	// The envelope can be alone or preceded by browser noise and stack traces.
	const found =
		envelope(trimmed) ??
		trimmed
			.split("\n")
			.reverse()
			.map((line) => envelope(line.trim()))
			.find((value) => value !== undefined);
	if (!found) {
		return JSON.stringify({ success: false, code: "NO_DIAGNOSTIC", error: NO_DIAGNOSTIC }, null, 2);
	}
	const reported = typeof found.code === "string" && Object.hasOwn(SAFE_FAILURES, found.code) ? found.code : undefined;
	const code = reported ?? "UNKNOWN_ERROR";
	return JSON.stringify(
		{
			success: false,
			code,
			error: reported ? SAFE_FAILURES[reported] : UNKNOWN_FAILURE,
		},
		null,
		2,
	);
}
