import { statSync as fileStat, readFileSync as readFile } from "node:fs";
import { basename } from "node:path";
import { Command } from "commander";
import { audit } from "../../data/audit.ts";
import { getApiCredentials, getCredentials } from "../../data/config.ts";
import { writePrivateOutputFile } from "../../data/private-storage.ts";
import {
	aceptarPropuestaRvie,
	archivoDeTicket,
	COD_LIBRO,
	type CodLibro,
	consultarTicket,
	descargarArchivo,
	descargarPropuesta,
	descargarRvie,
	listarPeriodos,
	pollTicket,
	type SireUploadKind,
	sireCredentials,
	sireUpload,
} from "../../sunat-rest/sire.ts";
import { TusUnknownOutcomeError } from "../../sunat-rest/tus.ts";
import { emitNextSteps } from "../../utils/next-steps.ts";
import { isHumanFormat, output, outputError } from "../../utils/output.ts";
import { bold, dim, muted, padVisible, visibleWidth, warn } from "../../utils/style.ts";

type Format = "json" | "table" | "auto";

/**
 * A lost final acknowledgement is not a failure yet: SUNAT may already hold the
 * whole file. Report only safe correlation fields, never the bearer token or the
 * raw upload URL, and tell the operator to check the ticket before retrying.
 */
function outputUnknownOutcome(err: TusUnknownOutcomeError, format: Format): void {
	const hint = [
		err.ticket ? `SUNAT ticket ${err.ticket}` : undefined,
		err.uploadRef ? `upload ref ${err.uploadRef}` : undefined,
		`${err.uploadedBytes} of ${err.totalBytes} bytes acknowledged`,
		"Check the ticket before retrying; a second upload can duplicate the filing.",
	]
		.filter(Boolean)
		.join(" · ");
	if (format === "json") {
		console.error(
			JSON.stringify(
				{
					success: false,
					error: err.message,
					code: err.code,
					outcome: err.outcome,
					...(err.status === undefined ? {} : { httpStatus: err.status }),
					uploadedBytes: err.uploadedBytes,
					totalBytes: err.totalBytes,
					uploadRef: err.uploadRef ?? null,
					numTicket: err.ticket ?? null,
					hint,
				},
				null,
				2,
			),
		);
		process.exit(1);
	}
	outputError(err.message, format, { code: err.code, hint });
}

function getFormat(cmd: Command): Format {
	let parent: Command | null = cmd;
	while (parent) {
		const opts = parent.opts();
		if (opts.output) return opts.output as Format;
		parent = parent.parent;
	}
	return "auto";
}

/**
 * True when the human branch should render. The root normalizes `auto` to
 * `table` or `json` before an action runs, so `auto` only survives here when a
 * subcommand is invoked outside that hook.
 */
function isHuman(format: Format): boolean {
	return isHumanFormat(format);
}

/**
 * `202504` is a key, not a date. A reader scanning a column of six-digit blobs
 * has to segment each one; the separator does it once, here.
 */
export function fmtPeriodo(perTributario: string): string {
	return /^\d{6}$/.test(perTributario) ? `${perTributario.slice(0, 4)}-${perTributario.slice(4, 6)}` : perTributario;
}

/**
 * SUNAT sends `desEstado` as its own human description, and the `codEstado`
 * catalogue is not documented in this repo: the type comment says "01
 * presentado" while the captured fixture pairs "01" with "Pendiente". Printing
 * the server's word avoids inventing a mapping that would read backwards, and
 * the machine contract still carries `codEstado` for a caller that has the
 * catalogue.
 */
export function fmtEstado(desEstado: string | undefined): string {
	return desEstado?.trim() ? desEstado.trim() : muted("sin estado");
}

function resolveSireCreds(): ReturnType<typeof sireCredentials> {
	// Public identifiers resolve from env or config. Secrets resolve from env or
	// the OS keychain and are never stored in config.
	const { clientId, clientSecret } = getApiCredentials();
	const { ruc, usuario: solUsuario, password: solPassword } = getCredentials();
	return sireCredentials({ clientId, clientSecret, ruc, solUsuario, solPassword });
}

function bookCommand(libroAlias: "ventas" | "compras", codLibro: CodLibro): Command {
	const longName = libroAlias === "ventas" ? "Registro de Ventas e Ingresos (RVIE)" : "Registro de Compras (RCE)";
	const sub = new Command(libroAlias).description(`SIRE ${longName} — codLibro=${codLibro}`);

	sub
		.command("periodos")
		.description("Listar ejercicios y periodos disponibles. T0.")
		.action(async (_, cmd) => {
			const format = getFormat(cmd);
			try {
				const creds = resolveSireCreds();
				const ejercicios = await listarPeriodos(codLibro, creds);

				if (!isHuman(format)) {
					output(format, { json: { codLibro, ejercicios } });
					return;
				}

				const total = ejercicios.reduce((n, e) => n + (e.lisPeriodos?.length ?? 0), 0);

				// An empty list is an answer, and the raw `[]` was not one: SIRE is
				// only assigned to taxpayers obligated to keep the book, so nothing
				// here usually means "not enrolled" rather than "nothing happened".
				if (total === 0) {
					console.log(`${warn("○")} No ${bold(longName)} periods available`);
					console.log(
						dim("  SUNAT lists no periodos for this RUC, which normally means the book is not assigned to it."),
					);
					return;
				}

				console.log(
					`${bold(String(total))} periodo${total === 1 ? "" : "s"} ${muted(
						`· ${longName} · ${ejercicios.length} ejercicio${ejercicios.length === 1 ? "" : "s"}`,
					)}`,
				);

				// The ejercicio is a heading, not a column: repeating "2025" down
				// twelve rows is twelve chances to read it and no information after
				// the first.
				for (const ej of ejercicios) {
					const periodos = ej.lisPeriodos ?? [];
					console.log();
					console.log(`${bold(ej.numEjercicio)}  ${muted(fmtEstado(ej.desEstado))}`);
					const width = Math.max(0, ...periodos.map((p) => visibleWidth(fmtPeriodo(p.perTributario))));
					for (const p of periodos) {
						console.log(`  ${padVisible(fmtPeriodo(p.perTributario), width)}  ${fmtEstado(p.desEstado)}`);
					}
				}

				const latest = ejercicios.flatMap((e) => e.lisPeriodos ?? []).map((p) => p.perTributario);
				const target = latest.sort().at(-1);
				emitNextSteps(
					target
						? [
								{
									command: `sunat-cli sire ${libroAlias} propuesta --periodo ${target}`,
									description: "download SUNAT's proposal for the most recent periodo",
								},
							]
						: [],
					format,
				);
			} catch (err) {
				outputError(err instanceof Error ? err.message : String(err), format);
			}
		});

	sub
		.command("propuesta")
		.description("Descargar la propuesta SUNAT del periodo (async — returns ticket). T1.")
		.requiredOption("--periodo <YYYYMM>", "Periodo tributario, e.g. 202404")
		.option("--wait", "Poll ticket until completed/error")
		.option("--timeout <ms>", "Polling timeout (default 300000 = 5min)", "300000")
		.option("--out <path>", "When --wait + completed, download the resulting file to this path")
		.action(async (opts, cmd) => {
			const format = getFormat(cmd);
			try {
				const creds = resolveSireCreds();
				const numTicket = await descargarPropuesta({ codLibro, perTributario: opts.periodo }, creds);

				if (!opts.wait) {
					audit({
						command: `sire ${libroAlias} propuesta`,
						args: { periodo: opts.periodo },
						result: "success",
						details: { numTicket },
					});
					output(format, {
						json: {
							numTicket,
							hint: `Poll status with: sunat-cli sire ${libroAlias} ticket --num ${numTicket} --periodo ${opts.periodo}`,
						},
					});
					return;
				}

				const result = await pollTicket({
					creds,
					numTicket,
					perTributario: opts.periodo,
					timeoutMs: Number.parseInt(opts.timeout, 10),
				});

				if (result.state !== "completed") {
					output(format, {
						json: { numTicket, state: result.state, statusCode: result.statusCode, statusDesc: result.statusDesc },
					});
					return;
				}

				const archivos = result.archivoReporte || [];
				const archivo = archivoDeTicket(result, codLibro, opts.periodo);
				if (opts.out && archivo) {
					const buf = await descargarArchivo(archivo, creds);
					writePrivateOutputFile(opts.out, buf);
					output(format, {
						json: {
							numTicket,
							state: result.state,
							statusDesc: result.statusDesc,
							file: opts.out,
							bytes: buf.length,
							archivoReporte: archivos[0].nomArchivoReporte,
						},
					});
					return;
				}

				output(format, {
					json: {
						numTicket,
						state: result.state,
						statusDesc: result.statusDesc,
						archivoReporte: archivos,
						hint: archivo
							? `Download with: sunat-cli sire ${libroAlias} archivo --nombre ${archivo.nomArchivoReporte} --periodo ${opts.periodo} --ticket ${numTicket} --proceso ${archivo.codProceso} --tipo ${archivo.codTipoArchivoReporte} --out path`
							: undefined,
					},
				});
			} catch (err) {
				outputError(err instanceof Error ? err.message : String(err), format);
			}
		});

	sub
		.command("ticket")
		.description("Consultar estado de un ticket SIRE. T0.")
		.requiredOption("--num <ticket>", "Número de ticket")
		.requiredOption("--periodo <YYYYMM>", "Periodo del ticket (SUNAT lista tickets por periodo, no por número)")
		.option("--wait", "Poll until completed/error")
		.option("--timeout <ms>", "Polling timeout", "300000")
		.action(async (opts, cmd) => {
			const format = getFormat(cmd);
			try {
				const creds = resolveSireCreds();
				if (opts.wait) {
					const result = await pollTicket({
						creds,
						numTicket: opts.num,
						perTributario: opts.periodo,
						timeoutMs: Number.parseInt(opts.timeout, 10),
					});
					output(format, { json: result });
				} else {
					const status = await consultarTicket(opts.num, creds, opts.periodo);
					output(format, { json: status });
				}
			} catch (err) {
				outputError(err instanceof Error ? err.message : String(err), format);
			}
		});

	sub
		.command("archivo")
		.description("Descargar un archivo previamente generado por un ticket Terminado. T0.")
		.requiredOption("--nombre <name>", "nomArchivoReporte from a completed ticket")
		.requiredOption("--periodo <YYYYMM>")
		.requiredOption("--ticket <num>", "The ticket that produced the file")
		.requiredOption("--out <path>", "Path to write the file")
		.option("--proceso <code>", "codProceso of that ticket (10 = exportar propuesta)", "10")
		.option("--tipo <code>", "codTipoArchivoReporte as listed on the ticket", "00")
		.action(async (opts, cmd) => {
			const format = getFormat(cmd);
			try {
				const creds = resolveSireCreds();
				const buf = await descargarArchivo(
					{
						nomArchivoReporte: opts.nombre,
						codTipoArchivoReporte: opts.tipo,
						codLibro,
						perTributario: opts.periodo,
						codProceso: opts.proceso,
						numTicket: opts.ticket,
					},
					creds,
				);
				writePrivateOutputFile(opts.out, buf);
				output(format, { json: { file: opts.out, bytes: buf.length } });
			} catch (err) {
				outputError(err instanceof Error ? err.message : String(err), format);
			}
		});

	const uploadCommand = sub
		.command("reemplazar")
		.description("Reemplazar la propuesta SUNAT con un archivo .zip propio (TUS.IO upload, async). T2.")
		.requiredOption("--periodo <YYYYMM>", "Periodo tributario, e.g. 202404")
		.requiredOption("--file <path>", "Path to the .zip file to upload (must contain a .txt per SUNAT spec)")
		.option("--filename <name>", "Override filename announced to SUNAT (defaults to basename of --file)")
		.option("--yes", "Skip T2 confirmation prompt")
		.option("--wait", "After upload, poll the resulting ticket until completed/error")
		.option("--timeout <ms>", "Polling timeout (default 300000 = 5min)", "300000")
		.option("--chunk-size <bytes>", "TUS chunk size (default 8388608 = 8MB)", "8388608")
		.option("--upload-attempts <n>", "Maximum attempts per TUS chunk (including the first attempt)", "3")
		.option(
			"--upload-timeout <ms>",
			"Total TUS upload timeout, including retries (separate from ticket polling)",
			"600000",
		)
		.action(async (opts, cmd) => uploadAction(cmd, opts, "reemplazoPropuesta"));

	sub
		.command("importar")
		.description(
			"Importar nuevos comprobantes (TUS.IO upload, async). T2. " +
				"--tipo controls the destination: propuesta | preliminar | ajustes | ajustes-anteriores",
		)
		.requiredOption("--periodo <YYYYMM>")
		.requiredOption("--file <path>", "Path to the .zip file to upload")
		.requiredOption("--tipo <kind>", "propuesta | preliminar | ajustes | ajustes-anteriores")
		.option("--filename <name>")
		.option("--yes")
		.option("--wait")
		.option("--timeout <ms>", "Polling timeout", "300000")
		.option("--chunk-size <bytes>", "TUS chunk size", "8388608")
		.option("--upload-attempts <n>", "Maximum attempts per TUS chunk (including the first attempt)", "3")
		.option(
			"--upload-timeout <ms>",
			"Total TUS upload timeout, including retries (separate from ticket polling)",
			"600000",
		)
		.action(async (opts, cmd) => {
			const tipoMap: Record<string, SireUploadKind> = {
				propuesta: "importarPropuestaCp",
				preliminar: "importarPreliminarCp",
				ajustes: "ajustesPosteriores",
				"ajustes-anteriores": "ajustesPosterioresAnteriores",
			};
			const kind = tipoMap[opts.tipo];
			if (!kind) {
				outputError(`--tipo must be one of: ${Object.keys(tipoMap).join(", ")}`, getFormat(cmd));
				return;
			}
			await uploadAction(cmd, opts, kind);
		});

	async function uploadAction(
		cmd: Command,
		opts: {
			periodo: string;
			file: string;
			filename?: string;
			yes?: boolean;
			wait?: boolean;
			timeout: string;
			chunkSize: string;
			uploadAttempts: string;
			uploadTimeout: string;
		},
		kind: SireUploadKind,
	): Promise<void> {
		const format = getFormat(cmd);
		try {
			if (!opts.yes) {
				outputError("T2 — requires --yes. This uploads a .zip to SUNAT and modifies your SIRE state.", format);
				return;
			}

			const stat = fileStat(opts.file);
			if (!stat.isFile()) {
				outputError(`--file must be a regular file: ${opts.file}`, format);
				return;
			}
			if (stat.size === 0) {
				outputError(`--file is empty: ${opts.file}`, format);
				return;
			}
			if (stat.size > 6 * 1024 * 1024 * 1024) {
				outputError(`--file exceeds SUNAT 6GB limit: ${stat.size} bytes`, format);
				return;
			}

			const data = readFile(opts.file);
			const filename = opts.filename || basename(opts.file);
			const creds = resolveSireCreds();

			let lastLog = 0;
			const result = await sireUpload(
				{
					kind,
					codLibro,
					perTributario: opts.periodo,
					filename,
					data,
					chunkSize: Number(opts.chunkSize),
					maxAttempts: Number(opts.uploadAttempts),
					uploadTimeoutMs: Number(opts.uploadTimeout),
					onProgress: (uploaded, total, hint) => {
						if (format !== "json" && hint) process.stderr.write(`\n  ${hint}\n`);
						const now = Date.now();
						if (format !== "json" && now - lastLog > 1000) {
							const pct = Math.round((uploaded / total) * 100);
							const mb = (uploaded / 1024 / 1024).toFixed(1);
							const totalMb = (total / 1024 / 1024).toFixed(1);
							process.stderr.write(`\r  uploading: ${mb}/${totalMb} MB (${pct}%)`);
							lastLog = now;
						}
					},
				},
				creds,
			);
			if (format !== "json") process.stderr.write("\n");

			audit({
				command: `sire ${libroAlias} ${kind === "reemplazoPropuesta" ? "reemplazar" : "importar"}`,
				args: { periodo: opts.periodo, file: opts.file, kind },
				result: "success",
				details: { numTicket: result.numTicket, bytesSent: result.bytesSent },
			});

			if (!opts.wait || !result.numTicket) {
				output(format, {
					json: {
						uploaded: true,
						bytesSent: result.bytesSent,
						numTicket: result.numTicket || null,
						uploadUrl: result.uploadUrl,
						hint: result.numTicket
							? `Poll status with: sunat-cli sire ${libroAlias} ticket --num ${result.numTicket} --periodo ${opts.periodo}`
							: "No ticket extracted from upload location. Inspect uploadUrl + run consultaestadotickets manually.",
					},
				});
				return;
			}

			const polled = await pollTicket({
				creds,
				numTicket: result.numTicket,
				perTributario: opts.periodo,
				timeoutMs: Number.parseInt(opts.timeout, 10),
			});
			output(format, {
				json: {
					uploaded: true,
					bytesSent: result.bytesSent,
					numTicket: result.numTicket,
					uploadUrl: result.uploadUrl,
					...polled,
				},
			});
		} catch (err) {
			if (err instanceof TusUnknownOutcomeError) {
				outputUnknownOutcome(err, format);
				return;
			}
			outputError(err instanceof Error ? err : String(err), format);
		}
	}

	// Suppress unused-var warning for uploadCommand (commander chains side-effects).
	void uploadCommand;

	if (libroAlias === "ventas") {
		sub
			.command("aceptar")
			.description("Aceptar la propuesta SUNAT como preliminar (RVIE). T2.")
			.requiredOption("--periodo <YYYYMM>")
			.option("--yes", "Skip T2 confirmation")
			.action(async (opts, cmd) => {
				const format = getFormat(cmd);
				try {
					if (!opts.yes) {
						outputError("T2 — requires --yes. This commits the proposal to SUNAT as your preliminar registro.", format);
						return;
					}
					const creds = resolveSireCreds();
					const result = await aceptarPropuestaRvie(opts.periodo, creds);
					audit({
						command: "sire ventas aceptar",
						args: { periodo: opts.periodo },
						result: "success",
						details: result as unknown as Record<string, unknown>,
					});
					output(format, {
						json: {
							...result,
							hint: `Poll status with: sunat-cli sire ventas ticket --num ${result.numTicket} --periodo ${opts.periodo}`,
						},
					});
				} catch (err) {
					outputError(err instanceof Error ? err.message : String(err), format);
				}
			});

		sub
			.command("descargar")
			.description("Descargar el RVIE generado del periodo (async). T0.")
			.requiredOption("--periodo <YYYYMM>")
			.option("--wait")
			.option("--timeout <ms>", "Polling timeout", "300000")
			.option("--out <path>")
			.action(async (opts, cmd) => {
				const format = getFormat(cmd);
				try {
					const creds = resolveSireCreds();
					const numTicket = await descargarRvie(opts.periodo, creds);
					if (!opts.wait) {
						output(format, {
							json: {
								numTicket,
								hint: `Poll: sunat-cli sire ventas ticket --num ${numTicket} --periodo ${opts.periodo}`,
							},
						});
						return;
					}
					const result = await pollTicket({
						creds,
						numTicket,
						perTributario: opts.periodo,
						timeoutMs: Number.parseInt(opts.timeout, 10),
					});
					const archivo = result.state === "completed" ? archivoDeTicket(result, codLibro, opts.periodo) : null;
					if (archivo && opts.out) {
						const buf = await descargarArchivo(archivo, creds);
						writePrivateOutputFile(opts.out, buf);
						output(format, { json: { numTicket, ...result, file: opts.out, bytes: buf.length } });
						return;
					}
					output(format, { json: { numTicket, ...result } });
				} catch (err) {
					outputError(err instanceof Error ? err.message : String(err), format);
				}
			});
	}

	return sub;
}

export function createSireCommand(): Command {
	const sire = new Command("sire").description(
		"SUNAT SIRE — Registro de Ventas (RVIE) y Compras (RCE) electrónicos. T0/T1/T2.",
	);
	sire.addCommand(bookCommand("ventas", COD_LIBRO.rvie));
	sire.addCommand(bookCommand("compras", COD_LIBRO.rce));
	return sire;
}
