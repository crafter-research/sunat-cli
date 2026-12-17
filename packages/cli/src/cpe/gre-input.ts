import type {
	GreCodTraslado,
	GreDestinatario,
	GreDireccion,
	GreEnvio,
	GreInput,
	GreItem,
	GreModTraslado,
	GrePersonaTipoDoc,
} from "./ubl/gre.ts";

/**
 * Turns the parsed `--params` payload into the exact `GreInput` the UBL builder
 * walks.
 *
 * The builder reads `items.map`, `envio.partida.ubigeo` and friends directly, so
 * a payload that is only half-shaped used to fail with a TypeError from inside
 * the XML renderer, after the certificate was already loaded. Checking the shape
 * here names the field that is wrong and stops before any signing work.
 */

const SCHEMA_HINT = "Run: sunat-cli schema cpe-gre";

const TIPO_DOC: readonly GrePersonaTipoDoc[] = ["1", "4", "6", "7", "0"];
const COD_TRASLADO: readonly GreCodTraslado[] = ["01", "02", "04", "08", "09", "13", "14", "18", "19"];
const MOD_TRASLADO: readonly GreModTraslado[] = ["01", "02"];

function fail(field: string, detail?: string): never {
	throw new Error(`GRE field "${field}" ${detail ?? "is required"}. ${SCHEMA_HINT}`);
}

function asRecord(value: unknown, field: string): Record<string, unknown> {
	if (typeof value !== "object" || value === null || Array.isArray(value)) fail(field, "must be an object");
	return value as Record<string, unknown>;
}

function asText(value: unknown, field: string): string {
	if (typeof value !== "string" || value.trim() === "") fail(field);
	return value.trim();
}

function optionalText(value: unknown): string | undefined {
	return typeof value === "string" && value.trim() !== "" ? value.trim() : undefined;
}

function asNumber(value: unknown, field: string, opts: { min?: number; integer?: boolean } = {}): number {
	const parsed =
		typeof value === "number" ? value : typeof value === "string" && value.trim() !== "" ? Number(value) : Number.NaN;
	if (!Number.isFinite(parsed)) fail(field, "must be a number");
	if (opts.integer && !Number.isInteger(parsed)) fail(field, "must be an integer");
	if (opts.min !== undefined && parsed < opts.min) fail(field, `must be at least ${opts.min}`);
	return parsed;
}

function asDate(value: unknown, field: string): string {
	const text = asText(value, field);
	if (!/^\d{4}-\d{2}-\d{2}$/.test(text)) fail(field, "must be YYYY-MM-DD");
	return text;
}

function asEnum<T extends string>(value: unknown, field: string, allowed: readonly T[]): T {
	const text = asText(value, field);
	if (!allowed.includes(text as T)) fail(field, `must be one of ${allowed.join(", ")}`);
	return text as T;
}

function address(value: unknown, field: string): GreDireccion {
	const raw = asRecord(value, field);
	return {
		ubigeo: asText(raw.ubigeo, `${field}.ubigeo`),
		direccion: asText(raw.direccion, `${field}.direccion`),
		...(optionalText(raw.codLocal) === undefined ? {} : { codLocal: optionalText(raw.codLocal) }),
		...(optionalText(raw.ruc) === undefined ? {} : { ruc: optionalText(raw.ruc) }),
	};
}

function recipiente(value: unknown): GreDestinatario {
	const raw = asRecord(value, "destinatario");
	return {
		tipoDoc: asEnum(raw.tipoDoc, "destinatario.tipoDoc", TIPO_DOC),
		numDoc: asText(raw.numDoc, "destinatario.numDoc"),
		rznSocial: asText(raw.rznSocial, "destinatario.rznSocial"),
	};
}

function item(value: unknown, index: number): GreItem {
	const field = `items[${index}]`;
	const raw = asRecord(value, field);
	const codigoProductoSunat = optionalText(raw.codigoProductoSunat);
	return {
		codigo: asText(raw.codigo, `${field}.codigo`),
		descripcion: asText(raw.descripcion, `${field}.descripcion`),
		cantidad: asNumber(raw.cantidad, `${field}.cantidad`, { min: 0 }),

		unidad: asText(raw.unidad, `${field}.unidad`),
		...(codigoProductoSunat === undefined ? {} : { codigoProductoSunat }),
	};
}

function envio(value: unknown): GreEnvio {
	const raw = asRecord(value, "envio");
	const modTraslado = asEnum(raw.modTraslado, "envio.modTraslado", MOD_TRASLADO);
	const numBultos =
		raw.numBultos === undefined ? undefined : asNumber(raw.numBultos, "envio.numBultos", { integer: true, min: 0 });
	const indicadores = Array.isArray(raw.indicadores)
		? raw.indicadores.map((entry, index) => asText(entry, `envio.indicadores[${index}]`))
		: undefined;

	const chofer =
		raw.chofer === undefined
			? undefined
			: (() => {
					const driver = asRecord(raw.chofer, "envio.chofer");
					return {
						tipoDoc: asEnum(driver.tipoDoc, "envio.chofer.tipoDoc", TIPO_DOC),
						nroDoc: asText(driver.nroDoc, "envio.chofer.nroDoc"),
						nombres: asText(driver.nombres, "envio.chofer.nombres"),
						apellidos: asText(driver.apellidos, "envio.chofer.apellidos"),
						licencia: asText(driver.licencia, "envio.chofer.licencia"),
					};
				})();

	const vehiculo =
		raw.vehiculo === undefined
			? undefined
			: { placa: asText(asRecord(raw.vehiculo, "envio.vehiculo").placa, "envio.vehiculo.placa") };

	// SUNAT rejects a private transfer without a driver and a plate, so failing
	// here beats producing a signed document SUNAT will refuse.
	if (modTraslado === "02" && !chofer) fail("envio.chofer", "is required when envio.modTraslado is 02");
	if (modTraslado === "02" && !vehiculo) fail("envio.vehiculo", "is required when envio.modTraslado is 02");

	return {
		codTraslado: asEnum(raw.codTraslado, "envio.codTraslado", COD_TRASLADO),
		modTraslado,
		fecTraslado: asDate(raw.fecTraslado, "envio.fecTraslado"),
		pesoTotal: asNumber(raw.pesoTotal, "envio.pesoTotal", { min: 0 }),
		undPesoTotal: asText(raw.undPesoTotal, "envio.undPesoTotal"),
		...(numBultos === undefined ? {} : { numBultos }),
		...(indicadores === undefined ? {} : { indicadores }),
		...(chofer === undefined ? {} : { chofer }),
		...(vehiculo === undefined ? {} : { vehiculo }),
		partida: address(raw.partida, "envio.partida"),
		llegada: address(raw.llegada, "envio.llegada"),
		...(optionalText(raw.desTraslado) === undefined ? {} : { desTraslado: optionalText(raw.desTraslado) }),
	};
}

export function validateGreInput(value: unknown): GreInput {
	const raw = asRecord(value, "params");
	const tipoDoc = raw.tipoDoc === undefined ? "09" : asText(raw.tipoDoc, "tipoDoc");
	if (tipoDoc !== "09") fail("tipoDoc", "must be 09 (guía de remisión remitente)");

	const serie = raw.serie === undefined ? "T001" : asText(raw.serie, "serie");
	if (!/^[A-Za-z0-9]{4}$/.test(serie)) fail("serie", "must be four alphanumeric characters such as T001");

	if (!Array.isArray(raw.items) || raw.items.length === 0) fail("items", "must have at least one line");
	const horaEmision = optionalText(raw.horaEmision);
	const observacion = optionalText(raw.observacion);

	return {
		tipoDoc: "09",
		serie,
		numero: asNumber(raw.numero, "numero", { integer: true, min: 1 }),
		fechaEmision: asDate(raw.fechaEmision, "fechaEmision"),
		...(horaEmision === undefined ? {} : { horaEmision }),
		...(observacion === undefined ? {} : { observacion }),
		destinatario: recipiente(raw.destinatario),
		envio: envio(raw.envio),
		items: raw.items.map(item),
	};
}
