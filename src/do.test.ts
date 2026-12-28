/// <reference types="node" />
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { describe, expect, it, vi } from "vitest";
vi.mock("cloudflare:workers", () => ({
	RpcTarget: class {},
	DurableObject: class {
		constructor(
			public ctx: unknown,
			public env: unknown,
		) {}
	},
}));
import { McpServer } from "@bio-mcp/shared/mcp";
import { createApiProxyTool } from "@bio-mcp/shared/tools/api-proxy";
import { CellosaurusDataDO } from "./do";
import { cellosaurusCatalog } from "./spec/catalog";
import { registerGetSchema } from "./tools/get-schema";
import { registerQueryData } from "./tools/query-data";

function createTestHarness() {
	const db = new DatabaseSync(":memory:");
	let ready = Promise.resolve();
	const sql = {
		exec: (query: string, ...values: SQLInputValue[]) => {
			const stmt = db.prepare(query);
			const rows =
				(stmt as unknown as { columns(): unknown[] }).columns().length > 0
					? stmt.all(...values)
					: (stmt.run(...values), []);
			const iterator = rows[Symbol.iterator]();
			return {
				toArray: () => rows,
				one: () => rows[0],
				next: () => iterator.next(),
				[Symbol.iterator]: () => iterator,
			};
		},
	};
	const transactionSync = <T>(run: () => T): T => {
		db.exec("BEGIN");
		try {
			const value = run();
			db.exec("COMMIT");
			return value;
		} catch (error) {
			db.exec("ROLLBACK");
			throw error;
		}
	};
	const ctx = {
		storage: { sql, transactionSync },
		blockConcurrencyWhile: (run: () => Promise<void>) => {
			ready = run();
			return ready;
		},
	};
	const instance = new CellosaurusDataDO(
		ctx as unknown as DurableObjectState,
		{} as Cloudflare.Env,
	);
	const namespace = {
		idFromName: (name: string) => name,
		get: () => ({
			fetch: async (request: Request) => {
				await ready;
				return instance.fetch(request);
			},
		}),
	} as unknown as Env["CELLOSAURUS_DATA_DO"];

	const server = new McpServer({ name: "cellosaurus-do-test", version: "1" });
	registerQueryData(server, { CELLOSAURUS_DATA_DO: namespace });
	registerGetSchema(server, { CELLOSAURUS_DATA_DO: namespace });
	const tools = (
		server as unknown as {
			_registeredTools: Record<
				string,
				{
					handler: (
						args: unknown,
						extra: unknown,
					) => Promise<{
						isError?: boolean;
						structuredContent: Record<string, any>;
					}>;
				}
			>;
		}
	)._registeredTools;

	return { db, namespace, tools };
}

function makeFieldsDrPayload(xrefCount: number) {
	const xrefs = Array.from({ length: xrefCount }, (_, i) => ({
		accession: `CLO_${String(i + 1).padStart(7, "0")}`,
		category:
			i % 3 === 0
				? "Cell line ontologies"
				: i % 3 === 1
					? "Cell line databases/resources"
					: "Anatomy/cell type resources",
		database: i % 3 === 0 ? "CLO" : i % 3 === 1 ? "DepMap" : "BTO",
		iri: `http://purl.obolibrary.org/obo/CLO_${String(i + 1).padStart(7, "0")}`,
		url: `https://www.ebi.ac.uk/ols4/ontologies/clo/classes/CLO_${String(i + 1).padStart(7, "0")}`,
	}));
	return {
		Cellosaurus: {
			"cell-line-list": [{ "xref-list": xrefs }],
		},
	};
}

describe("CellosaurusDataDO — nested-only fields=dr staging", () => {
	it("auto-stages >30KB fields=dr response (0 scalar parent columns) with zero dropped rows", async () => {
		const { db, namespace, tools } = createTestHarness();
		const payload = makeFieldsDrPayload(500);
		expect(Buffer.byteLength(JSON.stringify(payload), "utf8")).toBeGreaterThan(
			30 * 1024,
		);

		const proxy = createApiProxyTool({
			apiFetch: async () => ({ status: 200, data: payload }),
			catalog: cellosaurusCatalog,
			doNamespace: namespace,
			stagingPrefix: "cellosaurus",
			maxInlineBytes: 30 * 1024,
		});

		try {
			const staged = (await proxy.handler(
				{
					method: "GET",
					path: "/cell-line/CVCL_0291",
					params: { fields: "dr" },
				},
				{ sql: () => [] },
			)) as Record<string, any>;

			expect(staged.__staged).toBe(true);
			expect(staged.staging_warnings).toBeUndefined();
			expect(staged.tables_created).toEqual([
				"cell_lines",
				"cell_lines_xref-list",
			]);
			expect(staged.total_rows).toBe(501);
			expect(staged._staging).toMatchObject({
				staged: true,
				primary_table: "cell_lines",
				primary_table_rows: 1,
				total_rows: 501,
				table_row_counts: {
					cell_lines: 1,
					"cell_lines_xref-list": 500,
				},
				completeness: { complete: true, returned: 1 },
			});
			expect(staged._staging.relationships).toEqual([
				{
					child_table: "cell_lines_xref-list",
					parent_table: "cell_lines",
					fk_column: "parent_id",
					source_column: "xref-list",
				},
			]);

			const dataAccessId = staged.data_access_id as string;
			for (const prefix of ["", "mcp_"]) {
				const schemaRes = await tools[
					`${prefix}cellosaurus_get_schema`
				].handler({ data_access_id: dataAccessId }, {});
				expect(schemaRes.isError, JSON.stringify(schemaRes)).not.toBe(true);
				const schema = schemaRes.structuredContent.data.schema;
				expect(schema.tables.cell_lines).toEqual({
					row_count: 1,
					columns: [
						{
							name: "_rowid",
							type: "INTEGER",
							not_null: false,
							primary_key: true,
						},
					],
				});
				expect(schema.tables["cell_lines_xref-list"].row_count).toBe(500);
				expect(schema.relationships).toHaveLength(1);
				expect(schema.relationships[0].join_sql).toContain(
					'FROM "cell_lines" p JOIN "cell_lines_xref-list" c ON c.parent_id = p._rowid',
				);

				const runQuery = async (sql: string) => {
					const res = await tools[`${prefix}cellosaurus_query_data`].handler(
						{ data_access_id: dataAccessId, sql, limit: 100 },
						{},
					);
					expect(res.isError, JSON.stringify(res)).not.toBe(true);
					return res.structuredContent.data.rows;
				};

				expect(await runQuery("SELECT _rowid FROM cell_lines")).toEqual([
					{ _rowid: 1 },
				]);
				expect(
					await runQuery('SELECT COUNT(*) AS n FROM "cell_lines_xref-list"'),
				).toEqual([{ n: 500 }]);
				expect(
					await runQuery(
						'SELECT p._rowid AS parent_rowid, c.parent_id, c.database, c.accession FROM cell_lines p JOIN "cell_lines_xref-list" c ON c.parent_id = p._rowid ORDER BY c._rowid LIMIT 2',
					),
				).toEqual([
					{
						parent_rowid: 1,
						parent_id: 1,
						database: "CLO",
						accession: "CLO_0000001",
					},
					{
						parent_rowid: 1,
						parent_id: 1,
						database: "DepMap",
						accession: "CLO_0000002",
					},
				]);

				// Execute the exact join_sql surfaced by get_schema.
				const joinedFromSchema = await runQuery(
					`${schema.relationships[0].join_sql} ORDER BY c._rowid LIMIT 2`,
				);
				expect(joinedFromSchema).toHaveLength(2);
				expect(joinedFromSchema[0].accession).toBe("CLO_0000001");
			}
		} finally {
			db.close();
		}
	});

	it("preserves parent_id alignment across multiple 0-scalar-column cell lines including empty rows", async () => {
		const { db, namespace, tools } = createTestHarness();
		const payload = {
			Cellosaurus: {
				"cell-line-list": [
					{
						"xref-list": Array.from({ length: 120 }, (_, i) => ({
							database: "CLO",
							accession: `LINE1_${i}`,
							url: "https://example.org/cellosaurus/line1/" + "x".repeat(120),
						})),
					},
					{},
					{
						"xref-list": Array.from({ length: 120 }, (_, i) => ({
							database: "DepMap",
							accession: `LINE3_${i}`,
							url: "https://example.org/cellosaurus/line3/" + "y".repeat(120),
						})),
					},
				],
			},
		};
		expect(Buffer.byteLength(JSON.stringify(payload), "utf8")).toBeGreaterThan(
			30 * 1024,
		);

		const proxy = createApiProxyTool({
			apiFetch: async () => ({ status: 200, data: payload }),
			catalog: cellosaurusCatalog,
			doNamespace: namespace,
			stagingPrefix: "cellosaurus",
			maxInlineBytes: 30 * 1024,
		});

		try {
			const staged = (await proxy.handler(
				{
					method: "GET",
					path: "/search/cell-line",
					params: { q: "ox:9606", fields: "dr", rows: 3 },
				},
				{ sql: () => [] },
			)) as Record<string, any>;

			expect(staged.__staged).toBe(true);
			expect(staged.staging_warnings).toBeUndefined();
			expect(staged._staging.table_row_counts).toEqual({
				cell_lines: 3,
				"cell_lines_xref-list": 240,
			});

			const res = await tools.cellosaurus_query_data.handler(
				{
					data_access_id: staged.data_access_id,
					sql: 'SELECT parent_id, database, COUNT(*) AS cnt FROM "cell_lines_xref-list" GROUP BY parent_id, database ORDER BY parent_id',
					limit: 10,
				},
				{},
			);
			expect(res.isError, JSON.stringify(res)).not.toBe(true);
			expect(res.structuredContent.data.rows).toEqual([
				{ parent_id: 1, database: "CLO", cnt: 120 },
				{ parent_id: 3, database: "DepMap", cnt: 120 },
			]);
		} finally {
			db.close();
		}
	});
});
