import { describe, expect, test } from "bun:test";
import { validateGreInput } from "../../src/cpe/gre-input.ts";

const valid = {
	tipoDoc: "09",
	serie: "T001",
	numero: 12,
	fechaEmision: "2026-11-13",
	destinatario: { tipoDoc: "6", numDoc: "20100070970", rznSocial: "Cliente Ejemplo" },
	envio: {
		codTraslado: "01",
		modTraslado: "01",
		fecTraslado: "2026-11-13",
		pesoTotal: 12.5,
		undPesoTotal: "KGM",
		partida: { ubigeo: "150101", direccion: "Av. Partida 100" },
		llegada: { ubigeo: "150102", direccion: "Av. Llegada 200" },
	},
	items: [{ codigo: "SKU-1", descripcion: "Caja", cantidad: 2, unidad: "NIU" }],
};

describe("validateGreInput", () => {
	test("returns a complete GreInput and fills the documented defaults", () => {
		const input = validateGreInput({ ...valid, tipoDoc: undefined, serie: undefined });
		expect(input.tipoDoc).toBe("09");
		expect(input.serie).toBe("T001");
		expect(input.items).toHaveLength(1);
		expect(input.envio.partida.ubigeo).toBe("150101");
	});

	test("names the missing field instead of failing inside the XML builder", () => {
		const { destinatario: _destinatario, ...sinDestinatario } = valid;
		expect(() => validateGreInput(sinDestinatario)).toThrow('GRE field "destinatario" must be an object');
	});

	test("rejects a payload with half a shipment address", () => {
		const broken = { ...valid, envio: { ...valid.envio, partida: { direccion: "sin ubigeo" } } };
		expect(() => validateGreInput(broken)).toThrow('GRE field "envio.partida.ubigeo" is required');
	});

	test("rejects an empty item list", () => {
		expect(() => validateGreInput({ ...valid, items: [] })).toThrow('GRE field "items" must have at least one line');
	});

	test("a private transfer without driver or plate fails before signing", () => {
		const privado = { ...valid, envio: { ...valid.envio, modTraslado: "02" } };
		expect(() => validateGreInput(privado)).toThrow(
			'GRE field "envio.chofer" is required when envio.modTraslado is 02',
		);
		const conChofer = {
			...privado,
			envio: {
				...privado.envio,
				chofer: { tipoDoc: "1", nroDoc: "12345678", nombres: "Ana", apellidos: "Perez", licencia: "Q12345678" },
			},
		};
		expect(() => validateGreInput(conChofer)).toThrow(
			'GRE field "envio.vehiculo" is required when envio.modTraslado is 02',
		);
	});

	test("rejects values SUNAT would reject, with the field named", () => {
		expect(() => validateGreInput({ ...valid, serie: "T01" })).toThrow('GRE field "serie"');
		expect(() => validateGreInput({ ...valid, numero: 0 })).toThrow('GRE field "numero" must be at least 1');
		expect(() => validateGreInput({ ...valid, fechaEmision: "13/11/2026" })).toThrow('GRE field "fechaEmision"');
		expect(() => validateGreInput({ ...valid, envio: { ...valid.envio, codTraslado: "99" } })).toThrow(
			'GRE field "envio.codTraslado"',
		);
		expect(() => validateGreInput({ ...valid, tipoDoc: "31" })).toThrow('GRE field "tipoDoc"');
		expect(() => validateGreInput({ ...valid, items: [{ codigo: "x" }] })).toThrow('GRE field "items[0].descripcion"');
	});
});
