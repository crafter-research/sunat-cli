/**
 * TUS.IO 1.0.0 resumable upload client — minimal subset SUNAT SIRE needs.
 *
 * Protocol spec: https://tus.io/protocols/resumable-upload
 *
 * SUNAT's note: "los servicios API REST que impliquen el desarrollo de un
 * cliente TUS deben ser desarrollados en el lenguaje JAVA". This is an
 * implementation suggestion (SUNAT only ships Java samples), NOT a protocol
 * requirement. The TUS spec is HTTP-based and language-agnostic.
 *
 * What we implement (creation extension only):
 *  - POST {url} with Upload-Length + Upload-Metadata + Tus-Resumable: 1.0.0
 *    → 201 Created with Location header (the upload URL)
 *  - PATCH {locationUrl} with Upload-Offset + Content-Type: application/offset+octet-stream
 *    → 204 No Content + new Upload-Offset
 *  - HEAD {locationUrl} to read current offset (used for retry/resume)
 *
 * What we DON'T implement (not needed for SUNAT SIRE):
 *  - Termination extension (DELETE)
 *  - Concatenation extension (parallel uploads)
 *  - Expiration extension (cleanup of stale uploads)
 *  - Checksum extension
 */

import { createHash } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";

export const TUS_VERSION = "1.0.0";

class TusHttpError extends Error {
	constructor(
		message: string,
		readonly status: number,
	) {
		super(message);
	}
}

/**
 * The server accepted a write (204) without saying where it left off.
 *
 * The bytes may already be committed, so this is not a failure to report: it is
 * a write in doubt, and the only safe next question is a read-only HEAD.
 */
class TusUnconfirmedAckError extends Error {
	constructor() {
		super("TUS patch returned 204 without a usable Upload-Offset");
		this.name = "TusUnconfirmedAckError";
	}
}

/**
 * Why the outcome is unknown. Each one maps to a fixed sentence: the raw
 * exception text never reaches this error, because a socket error or a server
 * body can echo a URL, a token fragment or a payload back to whoever reads it.
 */
export type TusOutcome = "ack-lost" | "deadline-create" | "deadline-write" | "server-error";

const OUTCOME_MESSAGE: Record<TusOutcome, string> = {
	"ack-lost": "The server never confirmed the final write and a status check could not say whether it landed.",
	"deadline-create": "The upload deadline elapsed while the upload was being created, so it may or may not exist.",
	"deadline-write": "The upload deadline elapsed while a write was in flight, so the server may already hold the file.",
	"server-error": "The server answered the final write with an error, so the bytes may already be committed.",
};

/**
 * The server never confirmed the last write and a read-only HEAD could not say
 * whether it landed. The upload may already be complete at SUNAT, so retrying
 * blindly risks a duplicate filing. Safe correlation fields travel with it; the
 * bearer token, the raw upload URL and the raw exception text never do.
 */
export class TusUnknownOutcomeError extends Error {
	readonly code = "TUS_UPLOAD_UNKNOWN_OUTCOME";
	readonly outcome: TusOutcome;
	readonly status?: number;
	readonly uploadedBytes: number;
	readonly totalBytes: number;
	readonly uploadRef?: string;
	readonly ticket?: string;

	constructor(opts: {
		uploadedBytes: number;
		totalBytes: number;
		uploadUrl?: string;
		outcome: TusOutcome;
		status?: number;
		cause?: unknown;
	}) {
		super(
			`${OUTCOME_MESSAGE[opts.outcome]} SUNAT may hold ${opts.uploadedBytes} of ${opts.totalBytes} bytes, or the whole file. Check the ticket before retrying; a second upload could duplicate the filing.`,
		);
		this.name = "TusUnknownOutcomeError";
		this.outcome = opts.outcome;
		if (opts.status !== undefined) this.status = opts.status;
		this.uploadedBytes = opts.uploadedBytes;
		this.totalBytes = opts.totalBytes;
		this.uploadRef = opts.uploadUrl
			? createHash("sha256").update(opts.uploadUrl).digest("hex").slice(0, 12)
			: undefined;
		this.ticket = opts.uploadUrl?.match(/(\d{13,})/)?.[1];
		if (opts.cause !== undefined) this.cause = opts.cause;
	}
}

/**
 * Pins every credentialed request to the configured HTTPS origin. A creation
 * response may legally return any absolute URL, so an attacker who can answer
 * for SUNAT could hand back their own host and collect the bearer token and the
 * taxpayer's ZIP on the next PATCH.
 */
function assertPinnedOrigin(location: string, endpoint: string): string {
	const base = new URL(endpoint);
	if (base.protocol !== "https:") throw new Error("TUS endpoint must use HTTPS");
	const target = new URL(location, base);
	if (target.protocol !== "https:") throw new Error("TUS create returned a non-HTTPS upload URL");
	if (target.hostname !== base.hostname || target.port !== base.port)
		throw new Error("TUS create returned an upload URL on a different origin");
	return target.toString();
}

function isTransient(error: unknown): boolean {
	if (error instanceof TusUnconfirmedAckError) return true;
	if (error instanceof TusHttpError) return error.status >= 500 && error.status <= 599;
	if (!(error instanceof Error)) return false;
	const code = (error as Error & { code?: string }).code;
	return (
		[
			"ECONNRESET",
			"ETIMEDOUT",
			"ECONNREFUSED",
			"EPIPE",
			"EAI_AGAIN",
			"UND_ERR_SOCKET",
			"UND_ERR_CONNECT_TIMEOUT",
			"UND_ERR_HEADERS_TIMEOUT",
			"UND_ERR_BODY_TIMEOUT",
		].includes(code ?? "") ||
		(error instanceof TypeError && error.message === "fetch failed") ||
		(error.cause !== undefined && isTransient(error.cause))
	);
}

function readOffset(value: string | null, header: string): number {
	if (value === null) throw new Error(`TUS response missing ${header}`);
	const number = Number(value);
	if (!/^\d+$/.test(value) || !Number.isSafeInteger(number)) throw new Error(`TUS response invalid ${header}`);
	return number;
}

export interface TusMetadata {
	[key: string]: string;
}

/**
 * SUNAT-style metadata: all values are base64-encoded UTF-8.
 * The TUS spec format is "key1 base64Value1,key2 base64Value2,..." — that's what
 * SUNAT samples (and the spec) use.
 */
export function encodeMetadata(meta: TusMetadata): string {
	const pairs: string[] = [];
	for (const [key, value] of Object.entries(meta)) {
		const b64 = Buffer.from(value, "utf-8").toString("base64");
		pairs.push(`${key} ${b64}`);
	}
	return pairs.join(",");
}

export interface TusCreateOpts {
	endpoint: string; // e.g. https://api-sire.sunat.gob.pe/v1/.../upload
	uploadLength: number;
	metadata: TusMetadata;
	bearerToken: string;
	signal?: AbortSignal;
}

export interface TusCreateResult {
	uploadUrl: string; // The Location header from the POST response (used for PATCH)
}

export async function tusCreate(opts: TusCreateOpts): Promise<TusCreateResult> {
	const resp = await fetch(opts.endpoint, {
		method: "POST",
		signal: opts.signal,
		redirect: "error",
		headers: {
			"Tus-Resumable": TUS_VERSION,
			"Upload-Length": String(opts.uploadLength),
			"Upload-Metadata": encodeMetadata(opts.metadata),
			"Content-Type": "application/x-www-form-urlencoded",
			Authorization: `Bearer ${opts.bearerToken}`,
		},
	});

	if (resp.status !== 201) {
		throw new Error(`TUS create failed: HTTP ${resp.status}`);
	}

	const location = resp.headers.get("Location") || resp.headers.get("location");
	if (!location) {
		throw new Error("TUS create response missing Location header");
	}

	// Location may be relative; resolve it, then refuse anything that leaves the
	// configured HTTPS origin before a credentialed call can follow it.
	return { uploadUrl: assertPinnedOrigin(location, opts.endpoint) };
}

export interface TusHeadResult {
	uploadOffset: number;
	uploadLength?: number;
}

export async function tusHead(uploadUrl: string, bearerToken: string, signal?: AbortSignal): Promise<TusHeadResult> {
	const resp = await fetch(uploadUrl, {
		method: "HEAD",
		signal,
		redirect: "error",
		headers: {
			"Tus-Resumable": TUS_VERSION,
			Authorization: `Bearer ${bearerToken}`,
		},
	});
	if (!resp.ok && resp.status !== 200) {
		throw new TusHttpError(`TUS head failed: HTTP ${resp.status}`, resp.status);
	}
	const offsetHeader = resp.headers.get("Upload-Offset");
	const lengthHeader = resp.headers.get("Upload-Length");
	return {
		uploadOffset: readOffset(offsetHeader, "Upload-Offset"),
		uploadLength: lengthHeader === null ? undefined : readOffset(lengthHeader, "Upload-Length"),
	};
}

export interface TusPatchOpts {
	uploadUrl: string;
	chunk: Buffer;
	offset: number;
	bearerToken: string;
	signal?: AbortSignal;
}

export interface TusPatchResult {
	newOffset: number;
}

export async function tusPatch(opts: TusPatchOpts): Promise<TusPatchResult> {
	// Web fetch wants BodyInit; cast Buffer → Uint8Array for type compatibility.
	const body = new Uint8Array(opts.chunk.buffer, opts.chunk.byteOffset, opts.chunk.byteLength);
	const resp = await fetch(opts.uploadUrl, {
		method: "PATCH",
		signal: opts.signal,
		redirect: "error",
		headers: {
			"Tus-Resumable": TUS_VERSION,
			"Upload-Offset": String(opts.offset),
			"Content-Type": "application/offset+octet-stream",
			"Content-Length": String(opts.chunk.byteLength),
			Authorization: `Bearer ${opts.bearerToken}`,
		},
		body,
	});
	if (resp.status !== 204) {
		throw new TusHttpError(`TUS patch failed at offset ${opts.offset}: HTTP ${resp.status}`, resp.status);
	}
	const newOffsetHeader = resp.headers.get("Upload-Offset");
	let newOffset: number;
	try {
		newOffset = readOffset(newOffsetHeader, "Upload-Offset");
	} catch {
		// 204 means the server took the bytes; an unusable offset only means we
		// cannot know how many, which is a question for a HEAD, not an error.
		throw new TusUnconfirmedAckError();
	}
	if (newOffset !== opts.offset + opts.chunk.byteLength) {
		// A 204 says the server took the bytes; an offset that contradicts what we
		// sent means we cannot tell how many landed, which is a question for a HEAD.
		throw new TusUnconfirmedAckError();
	}
	return { newOffset };
}

export interface TusUploadOpts {
	endpoint: string;
	data: Buffer;
	metadata: TusMetadata;
	bearerToken: string;
	chunkSize?: number; // default 8 MB
	maxAttempts?: number;
	uploadTimeoutMs?: number;
	retryDelayMs?: number;
	onProgress?: (uploaded: number, total: number, hint?: string) => void;
}

/**
 * High-level: create + chunked PATCH until done.
 * Returns the uploadUrl (useful for retry / debugging) and total bytes sent.
 */
export async function tusUpload(opts: TusUploadOpts): Promise<{ uploadUrl: string; bytesSent: number }> {
	const total = opts.data.byteLength;
	const chunkSize = opts.chunkSize ?? 8 * 1024 * 1024;
	const maxAttempts = opts.maxAttempts ?? 3;
	const uploadTimeoutMs = opts.uploadTimeoutMs ?? 600_000;
	const retryDelayMs = opts.retryDelayMs ?? 1000;
	for (const [name, value] of Object.entries({ chunkSize, maxAttempts, uploadTimeoutMs, retryDelayMs })) {
		if (
			!Number.isSafeInteger(value) ||
			value < (name === "retryDelayMs" ? 0 : 1) ||
			(name === "uploadTimeoutMs" && value > 2_147_483_647)
		) {
			throw new Error(`TUS invalid ${name}`);
		}
	}
	// An explicit controller and a cleared timer: the deadline must not outlive
	// the call, and it must fire even when the only pending work is a fetch.
	const controller = new AbortController();
	const signal = controller.signal;
	const timer = setTimeout(() => controller.abort(), uploadTimeoutMs);

	let uploadUrl: string | undefined;
	let acknowledged = 0;
	let writeUnconfirmed = false;

	/**
	 * One read-only HEAD, bounded by the remaining upload budget. It never
	 * creates a second upload: the only safe question after a lost write is what
	 * the server already has.
	 */
	const reconcile = async (): Promise<number | null> => {
		if (!uploadUrl || signal.aborted) return null;
		try {
			const head = await tusHead(uploadUrl, opts.bearerToken, signal);
			if (head.uploadLength !== undefined && head.uploadLength !== total) return null;
			if (head.uploadOffset < 0 || head.uploadOffset > total) return null;
			return head.uploadOffset;
		} catch {
			return null;
		}
	};

	try {
		uploadUrl = (
			await tusCreate({
				endpoint: opts.endpoint,
				uploadLength: total,
				metadata: opts.metadata,
				bearerToken: opts.bearerToken,
				signal,
			})
		).uploadUrl;

		let offset = 0;
		let end = Math.min(chunkSize, total);
		let failures = 0;
		while (offset < total) {
			signal.throwIfAborted();
			let recovering = false;
			try {
				if (failures > 0) {
					recovering = true;
					const head = await tusHead(uploadUrl, opts.bearerToken, signal);
					if (
						head.uploadOffset < offset ||
						head.uploadOffset > end ||
						(head.uploadLength !== undefined && head.uploadLength !== total)
					) {
						throw new Error("TUS recovery returned inconsistent upload offset or length");
					}
					// Only a usable answer tells us what the server holds.
					writeUnconfirmed = false;
					recovering = false;
					offset = head.uploadOffset;
					acknowledged = offset;
					opts.onProgress?.(offset, total, `resumed from ${offset} bytes`);
				}
				if (offset < end) {
					writeUnconfirmed = true;
					const { newOffset } = await tusPatch({
						uploadUrl,
						chunk: opts.data.subarray(offset, end),
						offset,
						bearerToken: opts.bearerToken,
						signal,
					});
					writeUnconfirmed = false;
					offset = newOffset;
					acknowledged = newOffset;
					opts.onProgress?.(offset, total);
				}
			} catch (error) {
				signal.throwIfAborted();
				// A 5xx can arrive after the bytes were committed, so it leaves the write
				// in doubt exactly like a dropped connection. Only a 4xx from the write
				// itself is a refusal; a refused or unusable status check tells us
				// nothing about the write, so it must not clear the doubt either.
				if (error instanceof TusHttpError && error.status < 500 && !recovering) writeUnconfirmed = false;
				if (!isTransient(error)) {
					if (recovering && writeUnconfirmed && uploadUrl) {
						throw new TusUnknownOutcomeError({
							uploadedBytes: acknowledged,
							totalBytes: total,
							uploadUrl,
							outcome: "ack-lost",
							cause: error,
						});
					}
					throw error;
				}
				if (++failures >= maxAttempts) {
					if (writeUnconfirmed) {
						const status = error instanceof TusHttpError ? error.status : undefined;
						const reconciled = await reconcile();
						if (reconciled === total) return { uploadUrl, bytesSent: total };
						if (reconciled !== null)
							throw new Error(`TUS attempts exhausted (${maxAttempts}) at offset ${offset}`, { cause: error });
						throw new TusUnknownOutcomeError({
							uploadedBytes: acknowledged,
							totalBytes: total,
							uploadUrl,
							outcome: status === undefined ? "ack-lost" : "server-error",
							...(status === undefined ? {} : { status }),
							cause: error,
						});
					}
					throw new Error(`TUS attempts exhausted (${maxAttempts}) at offset ${offset}`, { cause: error });
				}
				await delay(Math.min(retryDelayMs * 2 ** (failures - 1), 30_000), undefined, { signal });
				continue;
			}
			failures = 0;
			end = Math.min(offset + chunkSize, total);
		}

		return { uploadUrl, bytesSent: offset };
	} catch (error) {
		if (error instanceof TusUnknownOutcomeError) throw error;
		if (signal.aborted) {
			if (!uploadUrl) {
				throw new TusUnknownOutcomeError({
					uploadedBytes: 0,
					totalBytes: total,
					outcome: "deadline-create",
					cause: error,
				});
			}
			if (writeUnconfirmed) {
				throw new TusUnknownOutcomeError({
					uploadedBytes: acknowledged,
					totalBytes: total,
					uploadUrl,
					outcome: "deadline-write",
					cause: error,
				});
			}
			throw new Error(`TUS upload timed out after ${uploadTimeoutMs} ms`);
		}
		throw error;
	} finally {
		clearTimeout(timer);
	}
}
