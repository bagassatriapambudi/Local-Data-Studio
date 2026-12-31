import initSqlJs, { type Database, type SqlJsStatic, type SqlValue } from 'sql.js';
import Papa from 'papaparse';
import * as XLSX from 'xlsx';
import type {
	CellValue,
	CleanAction,
	ColumnInfo,
	ColumnNumericStats,
	ColumnProfile,
	ColumnTextStats,
	ExportFormat,
	SqliteImportMode,
	TableProfile,
	TableSchema,
	TopValueItem,
	UndoSummary,
	WorkerRequest,
	WorkerResponse
} from '../types/data';

interface UndoSnapshot {
	snapTableName: string;
	tableName: string;
	originalCreateSql: string | null;
	columns: { name: string; type: string; notNull: boolean }[];
	label: string;
}

const MAX_UNDO_PER_TABLE = 10;
const MAX_UNDO_CELLS = 500_000;
const MAX_NUMERIC_ARRAY_SAMPLES = 100_000;

let SQL: SqlJsStatic | null = null;
let db: Database | null = null;
let undoDb: Database | null = null;
let snapSeq = 0;
const undoStacks: Record<string, UndoSnapshot[]> = Object.create(null);

const workerScope = self as unknown as Worker;

function send(message: WorkerResponse, transfer?: Transferable[]) {
	if (transfer && transfer.length > 0) {
		workerScope.postMessage(message, transfer);
	} else {
		workerScope.postMessage(message);
	}
}

function escapeIdent(name: string): string {
	return `"${name.replace(/"/g, '""')}"`;
}

function roundStat(value: number, decimals = 4): number {
	return Number(value.toFixed(decimals));
}

function formatDate(date: Date): string {
	const pad = (n: number) => String(n).padStart(2, '0');
	const datePart = `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
	const hasTime = date.getHours() !== 0 || date.getMinutes() !== 0 || date.getSeconds() !== 0;
	if (!hasTime) return datePart;
	return `${datePart} ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

function normalizeCell(value: unknown): SqlValue {
	if (value === null || value === undefined) return null;
	if (value instanceof Date) return formatDate(value);
	if (typeof value === 'boolean') return value ? 1 : 0;
	if (typeof value === 'number') return Number.isFinite(value) ? value : null;
	if (typeof value === 'string') {
		return value === '' ? null : value;
	}
	return String(value);
}

function toDisplayCell(value: SqlValue): CellValue {
	if (value === null || value === undefined) return null;
	if (value instanceof Uint8Array) return `[BLOB ${value.byteLength} B]`;
	return value;
}

function parseStrictNumber(value: SqlValue): number | null {
	if (typeof value === 'number') return Number.isFinite(value) ? value : null;
	if (typeof value === 'string') {
		const s = value.trim();
		if (s === '') return null;
		// Keep leading-zero strings (phone numbers, SKUs, postal codes) as text
		if (/^-?0\d+$/.test(s)) return null;
		if (!/^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?$/.test(s)) return null;
		const num = Number(s);
		return Number.isFinite(num) ? num : null;
	}
	return null;
}

function inferColumnType(values: SqlValue[]): 'INTEGER' | 'REAL' | 'TEXT' {
	let checked = 0;
	let hasReal = false;

	for (const raw of values) {
		if (raw === null || raw === undefined) continue;

		if (typeof raw === 'number') {
			if (!Number.isFinite(raw)) continue;
			if (!Number.isInteger(raw)) hasReal = true;
			checked++;
		} else if (typeof raw === 'string') {
			const s = raw.trim();
			if (s === '') continue;

			// Preserve leading zeros (phone numbers / postal codes / SKUs) as TEXT
			if (/^-?0\d+$/.test(s)) return 'TEXT';

			if (/^-?(?:0|[1-9]\d*)$/.test(s)) {
				const num = Number(s);
				// Retain long IDs beyond safe integer range as TEXT to prevent precision loss
				if (!Number.isSafeInteger(num)) return 'TEXT';
			} else if (/^-?(?:0|[1-9]\d*)\.\d+$/.test(s)) {
				const num = Number(s);
				if (!Number.isFinite(num)) return 'TEXT';
				hasReal = true;
			} else {
				return 'TEXT';
			}
			checked++;
		} else {
			return 'TEXT';
		}
	}

	if (checked === 0) return 'TEXT';
	return hasReal ? 'REAL' : 'INTEGER';
}

function castValueForType(value: SqlValue, colType: 'INTEGER' | 'REAL' | 'TEXT'): SqlValue {
	if (value === null || value === undefined) return null;
	if (colType === 'TEXT') return typeof value === 'string' ? value : String(value);
	if (typeof value === 'number') return Number.isFinite(value) ? value : null;
	if (typeof value === 'string') {
		const trimmed = value.trim();
		// Prevent whitespace-only cells from being coerced into 0
		if (trimmed === '') return null;
		const num = Number(trimmed);
		return Number.isFinite(num) ? num : value;
	}
	return String(value);
}

function sanitizeTableName(rawName: string, existingNames: string[]): string {
	let base = rawName
		.replace(/\.[^/.]+$/, '')
		.trim()
		.replace(/[^a-zA-Z0-9_]+/g, '_')
		.replace(/^_+|_+$/g, '')
		.toLowerCase();

	if (!base) base = 'table_data';
	if (/^\d/.test(base)) base = `t_${base}`;

	let candidate = base;
	let counter = 2;
	while (existingNames.some((n) => n.toLowerCase() === candidate.toLowerCase())) {
		candidate = `${base}_${counter}`;
		counter++;
	}
	return candidate;
}

function sanitizeColumnNames(rawHeaders: string[], reservedNames: string[] = []): string[] {
	const result: string[] = [];
	const usedLower = reservedNames.map((n) => n.toLowerCase());

	rawHeaders.forEach((raw, idx) => {
		const base = String(raw ?? '').trim() || `column_${idx + 1}`;
		let candidate = base;
		let counter = 2;
		while (usedLower.includes(candidate.toLowerCase())) {
			candidate = `${base}_${counter}`;
			counter++;
		}
		usedLower.push(candidate.toLowerCase());
		result.push(candidate);
	});

	return result;
}

function getCreateTableSql(database: Database, tableName: string): string | null {
	const stmt = database.prepare(`SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?;`);
	try {
		stmt.bind([tableName]);
		if (stmt.step()) {
			const val = stmt.get()[0];
			return typeof val === 'string' ? val : null;
		}
		return null;
	} finally {
		stmt.free();
	}
}

function isWithoutRowIdTable(database: Database, tableName: string): boolean {
	const createSql = getCreateTableSql(database, tableName);
	return createSql ? /\bWITHOUT\s+ROWID\b/i.test(createSql) : false;
}

function getSchemaFor(database: Database | null): TableSchema[] {
	if (!database) return [];

	const tablesRes = database.exec(
		`SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name;`
	);
	if (tablesRes.length === 0) return [];

	const schemas: TableSchema[] = [];

	for (const row of tablesRes[0].values) {
		const tableName = String(row[0]);
		const quoted = escapeIdent(tableName);

		const infoRes = database.exec(`PRAGMA table_info(${quoted});`);
		const columns: ColumnInfo[] =
			infoRes.length > 0
				? infoRes[0].values.map((colRow) => ({
						name: String(colRow[1]),
						type: String(colRow[2] || 'TEXT').toUpperCase(),
						notNull: Number(colRow[3]) === 1,
						isPrimaryKey: Number(colRow[5]) > 0
					}))
				: [];

		const countRes = database.exec(`SELECT COUNT(*) FROM ${quoted};`);
		const rowCount = countRes.length > 0 ? Number(countRes[0].values[0][0]) : 0;

		schemas.push({
			name: tableName,
			rowCount,
			columns,
			withoutRowId: isWithoutRowIdTable(database, tableName)
		});
	}

	return schemas;
}

function getSchema(): TableSchema[] {
	return getSchemaFor(db);
}

function ensureDb(): Database {
	if (!SQL) {
		throw new Error('SQLite engine is not initialized yet.');
	}
	if (!db) {
		db = new SQL.Database();
	}
	return db;
}

function ensureUndoDb(): Database {
	if (!SQL) {
		throw new Error('SQLite engine is not initialized yet.');
	}
	if (!undoDb) {
		undoDb = new SQL.Database();
	}
	return undoDb;
}

function getUndoSummary(): UndoSummary {
	const summary: UndoSummary = {};
	for (const tableName of Object.keys(undoStacks)) {
		const stack = undoStacks[tableName];
		if (stack && stack.length > 0) {
			summary[tableName] = {
				count: stack.length,
				latestLabel: stack[stack.length - 1].label
			};
		}
	}
	return summary;
}

function dropSnapshotTable(snap: UndoSnapshot) {
	if (!undoDb) return;
	try {
		undoDb.run(`DROP TABLE IF EXISTS ${escapeIdent(snap.snapTableName)};`);
	} catch {
		// Ignore cleanup errors for transient snapshots
	}
}

function clearUndoForTable(tableName: string) {
	const stack = undoStacks[tableName];
	if (!stack) return;
	for (const snap of stack) {
		dropSnapshotTable(snap);
	}
	delete undoStacks[tableName];
}

function clearAllUndo() {
	for (const tableName of Object.keys(undoStacks)) {
		delete undoStacks[tableName];
	}
	if (undoDb) {
		undoDb.close();
		undoDb = null;
	}
}

function pushUndoSnapshot(database: Database, table: TableSchema, label: string): UndoSnapshot | null {
	const totalCells = table.rowCount * table.columns.length;
	if (totalCells > MAX_UNDO_CELLS) {
		return null;
	}

	const store = ensureUndoDb();
	const snapTableName = `__lds_snap_${++snapSeq}`;
	const quotedSrc = escapeIdent(table.name);
	const quotedSnap = escapeIdent(snapTableName);

	const colDefs = table.columns
		.map((c) => `${escapeIdent(c.name)} ${c.type || 'TEXT'}`)
		.join(', ');

	const originalCreateSql = getCreateTableSql(database, table.name);
	store.run(`CREATE TABLE ${quotedSnap} (${colDefs});`);

	if (table.rowCount > 0) {
		const quotedCols = table.columns.map((c) => escapeIdent(c.name)).join(', ');
		const placeholders = table.columns.map(() => '?').join(', ');

		const readStmt = database.prepare(`SELECT ${quotedCols} FROM ${quotedSrc};`);
		const writeStmt = store.prepare(
			`INSERT INTO ${quotedSnap} (${quotedCols}) VALUES (${placeholders});`
		);

		store.run('BEGIN TRANSACTION;');
		try {
			while (readStmt.step()) {
				writeStmt.run(readStmt.get());
			}
			writeStmt.free();
			readStmt.free();
			store.run('COMMIT;');
		} catch (err) {
			writeStmt.free();
			readStmt.free();
			store.run('ROLLBACK;');
			store.run(`DROP TABLE IF EXISTS ${quotedSnap};`);
			throw err;
		}
	}

	const snapshot: UndoSnapshot = {
		snapTableName,
		tableName: table.name,
		originalCreateSql,
		columns: table.columns.map((c) => ({ name: c.name, type: c.type, notNull: c.notNull })),
		label
	};

	if (!undoStacks[table.name]) {
		undoStacks[table.name] = [];
	}
	undoStacks[table.name].push(snapshot);

	while (undoStacks[table.name].length > MAX_UNDO_PER_TABLE) {
		const evicted = undoStacks[table.name].shift();
		if (evicted) dropSnapshotTable(evicted);
	}

	return snapshot;
}

function discardLatestUndoSnapshot(tableName: string, expected: UndoSnapshot | null) {
	if (!expected) return;
	const stack = undoStacks[tableName];
	if (!stack || stack.length === 0) return;
	if (stack[stack.length - 1].snapTableName === expected.snapTableName) {
		const popped = stack.pop();
		if (popped) dropSnapshotTable(popped);
		if (stack.length === 0) {
			delete undoStacks[tableName];
		}
	}
}

function restoreUndoSnapshot(database: Database, tableName: string): string {
	const stack = undoStacks[tableName];
	if (!stack || stack.length === 0) {
		throw new Error(`No undo history available for "${tableName}".`);
	}
	if (!undoDb) {
		throw new Error('Undo storage is unavailable.');
	}

	const snap = stack[stack.length - 1];
	const quotedTable = escapeIdent(tableName);
	const quotedSnap = escapeIdent(snap.snapTableName);
	const quotedCols = snap.columns.map((c) => escapeIdent(c.name)).join(', ');
	const placeholders = snap.columns.map(() => '?').join(', ');

	const fallbackCreate = `CREATE TABLE ${quotedTable} (${snap.columns
		.map((c) => `${escapeIdent(c.name)} ${c.type || 'TEXT'}${c.notNull ? ' NOT NULL' : ''}`)
		.join(', ')});`;

	database.run('BEGIN TRANSACTION;');
	try {
		database.run(`DROP TABLE IF EXISTS ${quotedTable};`);
		database.run(snap.originalCreateSql ?? fallbackCreate);

		const readStmt = undoDb.prepare(`SELECT ${quotedCols} FROM ${quotedSnap};`);
		const writeStmt = database.prepare(
			`INSERT INTO ${quotedTable} (${quotedCols}) VALUES (${placeholders});`
		);
		try {
			while (readStmt.step()) {
				writeStmt.run(readStmt.get());
			}
			writeStmt.free();
			readStmt.free();
		} catch (innerErr) {
			writeStmt.free();
			readStmt.free();
			throw innerErr;
		}

		database.run('COMMIT;');
	} catch (err) {
		database.run('ROLLBACK;');
		throw err;
	}

	stack.pop();
	dropSnapshotTable(snap);
	if (stack.length === 0) {
		delete undoStacks[tableName];
	}

	return snap.label;
}

function insertTabularData(
	rawTableName: string,
	rawHeaders: string[],
	rawRows: Record<string, unknown>[]
): string {
	const database = ensureDb();
	const existingNames = getSchemaFor(database).map((t) => t.name);
	const tableName = sanitizeTableName(rawTableName, existingNames);
	const columns = sanitizeColumnNames(rawHeaders);

	if (columns.length === 0) {
		throw new Error(`No columns detected in "${rawTableName}".`);
	}

	const normalizedRows: SqlValue[][] = rawRows.map((row) =>
		rawHeaders.map((header) => normalizeCell(row[header]))
	);

	const columnTypes = columns.map((_, colIdx) => {
		const colValues = normalizedRows.map((r) => r[colIdx]);
		return inferColumnType(colValues);
	});

	const colDefs = columns.map((col, idx) => `${escapeIdent(col)} ${columnTypes[idx]}`).join(', ');
	const quotedTable = escapeIdent(tableName);
	const quotedCols = columns.map(escapeIdent).join(', ');
	const placeholders = columns.map(() => '?').join(', ');

	database.run(`CREATE TABLE ${quotedTable} (${colDefs});`);

	if (normalizedRows.length > 0) {
		database.run('BEGIN TRANSACTION;');
		const stmt = database.prepare(
			`INSERT INTO ${quotedTable} (${quotedCols}) VALUES (${placeholders});`
		);
		try {
			for (const row of normalizedRows) {
				const typedRow = row.map((val, colIdx) => castValueForType(val, columnTypes[colIdx]));
				stmt.run(typedRow);
			}
			stmt.free();
			database.run('COMMIT;');
		} catch (err) {
			stmt.free();
			database.run('ROLLBACK;');
			database.run(`DROP TABLE IF EXISTS ${quotedTable};`);
			throw err;
		}
	}

	return tableName;
}

function mergeSqliteDatabase(buffer: ArrayBuffer): string[] {
	if (!SQL) throw new Error('SQLite engine is not initialized yet.');
	const targetDb = ensureDb();
	const incomingDb = new SQL.Database(new Uint8Array(buffer));
	const importedTables: string[] = [];

	try {
		const tablesRes = incomingDb.exec(
			`SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name;`
		);
		if (tablesRes.length === 0) {
			return importedTables;
		}

		const existingNames = getSchemaFor(targetDb).map((t) => t.name);

		for (const tableRow of tablesRes[0].values) {
			const sourceName = String(tableRow[0]);
			const quotedSource = escapeIdent(sourceName);
			const infoRes = incomingDb.exec(`PRAGMA table_info(${quotedSource});`);
			if (infoRes.length === 0 || infoRes[0].values.length === 0) continue;

			const colInfos = infoRes[0].values.map((c) => ({
				name: String(c[1]),
				type: String(c[2] || 'TEXT').trim() || 'TEXT',
				notNull: Number(c[3]) === 1,
				pk: Number(c[5])
			}));

			const hasCollision = existingNames.some(
				(name) => name.toLowerCase() === sourceName.toLowerCase()
			);
			const targetName = hasCollision ? sanitizeTableName(sourceName, existingNames) : sourceName;
			const quotedTarget = escapeIdent(targetName);

			const pkCols = colInfos
				.filter((c) => c.pk > 0)
				.sort((a, b) => a.pk - b.pk)
				.map((c) => escapeIdent(c.name));

			const colDefs = colInfos.map((c) => {
				const notNullClause = c.notNull ? ' NOT NULL' : '';
				return `${escapeIdent(c.name)} ${c.type}${notNullClause}`;
			});
			if (pkCols.length > 0) {
				colDefs.push(`PRIMARY KEY (${pkCols.join(', ')})`);
			}

			targetDb.run(`CREATE TABLE ${quotedTarget} (${colDefs.join(', ')});`);

			const dataRes = incomingDb.exec(`SELECT * FROM ${quotedSource};`);
			if (dataRes.length > 0 && dataRes[0].values.length > 0) {
				const quotedCols = colInfos.map((c) => escapeIdent(c.name)).join(', ');
				const placeholders = colInfos.map(() => '?').join(', ');
				targetDb.run('BEGIN TRANSACTION;');
				const stmt = targetDb.prepare(
					`INSERT INTO ${quotedTarget} (${quotedCols}) VALUES (${placeholders});`
				);
				try {
					for (const row of dataRes[0].values) {
						stmt.run(row);
					}
					stmt.free();
					targetDb.run('COMMIT;');
				} catch (err) {
					stmt.free();
					targetDb.run('ROLLBACK;');
					targetDb.run(`DROP TABLE IF EXISTS ${quotedTarget};`);
					throw err;
				}
			}

			importedTables.push(targetName);
			existingNames.push(targetName);
		}

		return importedTables;
	} finally {
		incomingDb.close();
	}
}

async function handleLoadFile(
	id: string,
	file: File,
	sqliteMode?: SqliteImportMode,
	replaceDb?: boolean
) {
	if (!SQL) throw new Error('SQLite engine is not initialized yet.');

	const ext = file.name.split('.').pop()?.toLowerCase() ?? '';
	const importedTables: string[] = [];

	if (ext === 'sqlite' || ext === 'db' || ext === 'sqlite3') {
		const buffer = await file.arrayBuffer();
		const effectiveMode: SqliteImportMode =
			sqliteMode ?? (replaceDb === false ? 'merge' : 'replace');

		if (effectiveMode === 'merge' && db && getSchemaFor(db).length > 0) {
			const merged = mergeSqliteDatabase(buffer);
			const schema = getSchema();
			send({
				id,
				type: 'FILE_LOADED',
				fileName: file.name,
				importedTables: merged,
				schema,
				message:
					merged.length > 0
						? `Merged ${merged.length} table(s) from ${file.name}.`
						: `No user tables found in ${file.name}.`,
				undoSummary: getUndoSummary()
			});
			return;
		}

		// Validate candidate database before closing the active in-memory DB
		const nextDb = new SQL.Database(new Uint8Array(buffer));
		try {
			const nextSchema = getSchemaFor(nextDb);
			if (db) db.close();
			db = nextDb;
			clearAllUndo();
			send({
				id,
				type: 'FILE_LOADED',
				fileName: file.name,
				importedTables: nextSchema.map((t) => t.name),
				schema: nextSchema,
				message: `Loaded SQLite database with ${nextSchema.length} table(s).`,
				undoSummary: getUndoSummary()
			});
		} catch (err) {
			nextDb.close();
			throw new Error(
				err instanceof Error
					? `Invalid or unreadable SQLite file: ${err.message}`
					: 'Invalid or unreadable SQLite file.'
			);
		}
		return;
	}

	if (replaceDb && db) {
		db.close();
		db = new SQL.Database();
		clearAllUndo();
	}

	if (ext === 'csv' || ext === 'tsv' || ext === 'txt') {
		const text = (await file.text()).replace(/^\uFEFF/, '');
		const parsed = Papa.parse<Record<string, unknown>>(text, {
			header: true,
			skipEmptyLines: 'greedy',
			dynamicTyping: false
		});

		const headers =
			parsed.meta.fields && parsed.meta.fields.length > 0
				? parsed.meta.fields
				: parsed.data.length > 0
					? Object.keys(parsed.data[0])
					: [];

		const tableName = insertTabularData(file.name, headers, parsed.data);
		importedTables.push(tableName);
	} else if (ext === 'xlsx' || ext === 'xls') {
		const buffer = await file.arrayBuffer();
		const workbook = XLSX.read(buffer, { type: 'array', cellDates: true });

		if (workbook.SheetNames.length === 0) {
			throw new Error('The Excel file does not contain any sheets.');
		}

		for (const sheetName of workbook.SheetNames) {
			const sheet = workbook.Sheets[sheetName];
			if (!sheet) continue;

			const matrix = XLSX.utils.sheet_to_json<unknown[]>(sheet, {
				header: 1,
				defval: null,
				raw: true,
				blankrows: false
			});

			if (matrix.length === 0) continue;

			const rawHeaders = (matrix[0] ?? []).map((h, i) =>
				h !== null && h !== undefined && String(h).trim() !== ''
					? String(h)
					: `column_${i + 1}`
			);

			const objectRows: Record<string, unknown>[] = [];
			for (let r = 1; r < matrix.length; r++) {
				const arrRow = matrix[r] ?? [];
				const obj: Record<string, unknown> = {};
				rawHeaders.forEach((header, cIdx) => {
					obj[header] = arrRow[cIdx] ?? null;
				});
				objectRows.push(obj);
			}

			const baseName =
				workbook.SheetNames.length === 1
					? file.name
					: `${file.name.replace(/\.[^/.]+$/, '')}_${sheetName}`;

			const tableName = insertTabularData(baseName, rawHeaders, objectRows);
			importedTables.push(tableName);
		}
	} else {
		throw new Error(`Unsupported file format ".${ext}". Please upload CSV, Excel, or SQLite files.`);
	}

	const schema = getSchema();
	send({
		id,
		type: 'FILE_LOADED',
		fileName: file.name,
		importedTables,
		schema,
		message: `Imported ${importedTables.length} table(s) from ${file.name}.`,
		undoSummary: getUndoSummary()
	});
}

function getLeadingKeyword(sql: string): string {
	return (
		sql
			.replace(/\/\*[\s\S]*?\*\//g, ' ')
			.replace(/^--.*$/gm, ' ')
			.trim()
			.split(/\s+/)[0]
			?.toUpperCase() ?? ''
	);
}

function handleQuery(id: string, sql: string) {
	const database = ensureDb();
	const trimmed = sql.trim();
	if (!trimmed) {
		throw new Error('SQL query cannot be empty.');
	}

	const start = performance.now();
	const results = database.exec(trimmed);
	const executionMs = Number((performance.now() - start).toFixed(2));

	const upperFirstWord = getLeadingKeyword(trimmed);
	const isPureRead =
		upperFirstWord === 'SELECT' || upperFirstWord === 'WITH' || upperFirstWord === 'EXPLAIN';
	const isReadLike = isPureRead || upperFirstWord === 'PRAGMA' || results.length > 0;

	if (isReadLike && results.length > 0) {
		const lastResult = results[results.length - 1];
		const rows: CellValue[][] = lastResult.values.map((row) => row.map(toDisplayCell));
		send({
			id,
			type: 'QUERY_RESULT',
			result: {
				columns: lastResult.columns,
				rows,
				rowCount: rows.length,
				executionMs,
				statementType: 'select'
			},
			schema: isPureRead ? undefined : getSchema()
		});
		return;
	}

	if (isReadLike && results.length === 0) {
		send({
			id,
			type: 'QUERY_RESULT',
			result: {
				columns: [],
				rows: [],
				rowCount: 0,
				executionMs,
				statementType: 'select'
			},
			schema: isPureRead ? undefined : getSchema()
		});
		return;
	}

	const affectedRows = database.getRowsModified();
	send({
		id,
		type: 'QUERY_RESULT',
		result: {
			columns: [],
			rows: [],
			rowCount: 0,
			executionMs,
			statementType: 'modify',
			affectedRows
		},
		schema: getSchema()
	});
}

function toTitleCase(input: string): string {
	return input
		.toLowerCase()
		.replace(/(^|[\s\-_/([{"'])(\p{L})/gu, (_m, sep: string, letter: string) => sep + letter.toUpperCase());
}

function getActionLabel(action: CleanAction): string {
	switch (action.type) {
		case 'trim_whitespace':
			return action.column ? `Trim "${action.column}"` : 'Trim whitespace';
		case 'remove_empty_rows':
			return 'Remove empty rows';
		case 'deduplicate':
			return 'Remove duplicates';
		case 'deduplicate_by_keys':
			return `Deduplicate by (${action.columns.join(', ')})`;
		case 'fill_nulls':
			return action.column ? `Fill empty in "${action.column}"` : 'Fill empty cells';
		case 'find_replace':
			return `Replace "${action.find}" → "${action.replace}"`;
		case 'change_case':
			return `Case (${action.mode})${action.column ? ` on "${action.column}"` : ''}`;
		case 'rename_column':
			return `Rename "${action.column}" → "${action.newName}"`;
		case 'drop_column':
			return `Drop column "${action.column}"`;
		case 'cast_column':
			return `Cast "${action.column}" to ${action.targetType}`;
		case 'split_column':
			return `Split column "${action.column}"`;
		case 'merge_columns':
			return `Merge into "${action.newName}"`;
	}
}

function getDetailedPkOrder(database: Database, tableName: string): string[] {
	const infoRes = database.exec(`PRAGMA table_info(${escapeIdent(tableName)});`);
	if (infoRes.length === 0) return [];
	return infoRes[0].values
		.filter((c) => Number(c[5]) > 0)
		.sort((a, b) => Number(a[5]) - Number(b[5]))
		.map((c) => String(c[1]));
}

function rebuildTable(
	database: Database,
	table: TableSchema,
	newCols: { name: string; type: string; notNull: boolean }[],
	pkCols: string[],
	transformRow: (row: SqlValue[], colIndexMap: Record<string, number>) => SqlValue[]
): number {
	if (newCols.length === 0) {
		throw new Error('Cannot leave a table with zero columns.');
	}

	const quotedTable = escapeIdent(table.name);
	const oldCols = table.columns.map((c) => c.name);
	const quotedOldCols = oldCols.map(escapeIdent).join(', ');
	const colIndexMap: Record<string, number> = Object.create(null);
	oldCols.forEach((name, idx) => {
		colIndexMap[name] = idx;
	});

	const tempName = `__lds_rebuild_${Date.now()}_${Math.floor(Math.random() * 10000)}`;
	const quotedTemp = escapeIdent(tempName);

	const colDefs = newCols.map(
		(c) => `${escapeIdent(c.name)} ${c.type || 'TEXT'}${c.notNull ? ' NOT NULL' : ''}`
	);
	const validPkCols = pkCols.filter((pk) => newCols.some((c) => c.name === pk));
	if (validPkCols.length > 0) {
		colDefs.push(`PRIMARY KEY (${validPkCols.map(escapeIdent).join(', ')})`);
	}

	const quotedNewCols = newCols.map((c) => escapeIdent(c.name)).join(', ');
	const placeholders = newCols.map(() => '?').join(', ');

	let written = 0;

	database.run('BEGIN TRANSACTION;');
	try {
		database.run(`CREATE TABLE ${quotedTemp} (${colDefs.join(', ')});`);

		const readStmt = database.prepare(`SELECT ${quotedOldCols} FROM ${quotedTable};`);
		const writeStmt = database.prepare(
			`INSERT INTO ${quotedTemp} (${quotedNewCols}) VALUES (${placeholders});`
		);
		try {
			while (readStmt.step()) {
				const oldRow = readStmt.get();
				const newRow = transformRow(oldRow, colIndexMap);
				writeStmt.run(newRow);
				written++;
			}
			writeStmt.free();
			readStmt.free();
		} catch (innerErr) {
			writeStmt.free();
			readStmt.free();
			throw innerErr;
		}

		database.run(`DROP TABLE ${quotedTable};`);
		database.run(`ALTER TABLE ${quotedTemp} RENAME TO ${quotedTable};`);
		database.run('COMMIT;');
	} catch (err) {
		database.run('ROLLBACK;');
		throw err;
	}

	return written;
}

function handleCleanTable(id: string, tableName: string, action: CleanAction) {
	const database = ensureDb();
	const schema = getSchema();
	const table = schema.find((t) => t.name === tableName);
	if (!table) {
		throw new Error(`Table "${tableName}" not found.`);
	}

	const quotedTable = escapeIdent(tableName);
	const columns = table.columns.map((c) => c.name);
	if (columns.length === 0) {
		throw new Error(`Table "${tableName}" has no columns to clean.`);
	}

	// Pre-validate arguments before creating an undo snapshot
	let compiledRegex: RegExp | null = null;
	if (action.type === 'find_replace') {
		if (!action.find) {
			throw new Error('Find pattern cannot be empty.');
		}
		if (action.column && !columns.includes(action.column)) {
			throw new Error(`Column "${action.column}" not found.`);
		}
		if (action.useRegex) {
			try {
				const pattern = action.wholeCell ? `^(?:${action.find})$` : action.find;
				const flags = `${action.caseSensitive ? '' : 'i'}${action.wholeCell ? '' : 'g'}`;
				compiledRegex = new RegExp(pattern, flags);
			} catch (err) {
				throw new Error(
					err instanceof Error ? `Invalid regular expression: ${err.message}` : 'Invalid regex.'
				);
			}
		}
	} else if (action.type === 'deduplicate_by_keys') {
		if (action.columns.length === 0) {
			throw new Error('Select at least one key column to deduplicate by.');
		}
		for (const c of action.columns) {
			if (!columns.includes(c)) throw new Error(`Column "${c}" not found.`);
		}
		if (table.withoutRowId) {
			throw new Error(
				`"${tableName}" is a WITHOUT ROWID table, so key-based deduplication is not supported.`
			);
		}
	} else if (action.type === 'deduplicate' && table.withoutRowId) {
		send({
			id,
			type: 'TABLE_CLEANED',
			tableName,
			affectedRows: 0,
			message: `Skipped deduplication: "${tableName}" is a WITHOUT ROWID table, so rows are already unique by primary key.`,
			schema,
			undoSummary: getUndoSummary()
		});
		return;
	} else if (action.type === 'rename_column') {
		const trimmedNew = action.newName.trim();
		if (!columns.includes(action.column)) {
			throw new Error(`Column "${action.column}" not found.`);
		}
		if (!trimmedNew) {
			throw new Error('New column name cannot be empty.');
		}
		if (
			trimmedNew.toLowerCase() !== action.column.toLowerCase() &&
			columns.some((c) => c.toLowerCase() === trimmedNew.toLowerCase())
		) {
			throw new Error(`Column "${trimmedNew}" already exists.`);
		}
	} else if (action.type === 'drop_column') {
		if (!columns.includes(action.column)) {
			throw new Error(`Column "${action.column}" not found.`);
		}
		if (columns.length <= 1) {
			throw new Error('Cannot drop the only remaining column in the table.');
		}
	} else if (action.type === 'cast_column') {
		if (!columns.includes(action.column)) {
			throw new Error(`Column "${action.column}" not found.`);
		}
	} else if (action.type === 'split_column') {
		if (!columns.includes(action.column)) {
			throw new Error(`Column "${action.column}" not found.`);
		}
		if (!action.delimiter) {
			throw new Error('Split delimiter cannot be empty.');
		}
	} else if (action.type === 'merge_columns') {
		const trimmedNew = action.newName.trim();
		if (action.columns.length < 2) {
			throw new Error('Select at least two columns to merge.');
		}
		for (const c of action.columns) {
			if (!columns.includes(c)) throw new Error(`Column "${c}" not found.`);
		}
		if (!trimmedNew) {
			throw new Error('New column name cannot be empty.');
		}
		const remaining = action.dropSources
			? columns.filter((c) => !action.columns.includes(c))
			: columns;
		if (remaining.some((c) => c.toLowerCase() === trimmedNew.toLowerCase())) {
			throw new Error(`Column "${trimmedNew}" already exists.`);
		}
	} else if (action.type === 'trim_whitespace' && action.column && !columns.includes(action.column)) {
		throw new Error(`Column "${action.column}" not found.`);
	} else if (action.type === 'change_case' && action.column && !columns.includes(action.column)) {
		throw new Error(`Column "${action.column}" not found.`);
	} else if (action.type === 'fill_nulls' && action.column && !columns.includes(action.column)) {
		throw new Error(`Column "${action.column}" not found.`);
	}

	const label = getActionLabel(action);
	const snapshot = pushUndoSnapshot(database, table, label);
	const undoSkipped = snapshot === null;

	let affectedRows = 0;
	let isSchemaChange = false;
	let message = '';

	try {
		if (action.type === 'trim_whitespace') {
			const targetCols = action.column ? [action.column] : columns;
			database.run('BEGIN TRANSACTION;');
			try {
				for (const col of targetCols) {
					const qCol = escapeIdent(col);
					database.run(
						`UPDATE ${quotedTable} SET ${qCol} = TRIM(${qCol}) WHERE typeof(${qCol}) = 'text' AND ${qCol} != TRIM(${qCol});`
					);
					affectedRows += database.getRowsModified();
				}
				database.run('COMMIT;');
			} catch (err) {
				database.run('ROLLBACK;');
				throw err;
			}
			message = `Trimmed whitespace in ${affectedRows} cell(s).`;
		} else if (action.type === 'remove_empty_rows') {
			const condition = columns
				.map((col) => {
					const qCol = escapeIdent(col);
					return `(${qCol} IS NULL OR TRIM(CAST(${qCol} AS TEXT)) = '')`;
				})
				.join(' AND ');

			database.run(`DELETE FROM ${quotedTable} WHERE ${condition};`);
			affectedRows = database.getRowsModified();
			message = `Removed ${affectedRows} empty row(s).`;
		} else if (action.type === 'deduplicate') {
			const groupCols = columns.map(escapeIdent).join(', ');
			database.run(
				`DELETE FROM ${quotedTable} WHERE rowid NOT IN (SELECT MIN(rowid) FROM ${quotedTable} GROUP BY ${groupCols});`
			);
			affectedRows = database.getRowsModified();
			message = `Removed ${affectedRows} duplicate row(s).`;
		} else if (action.type === 'deduplicate_by_keys') {
			const groupCols = action.columns.map(escapeIdent).join(', ');
			const aggFn = action.keep === 'last' ? 'MAX' : 'MIN';
			database.run(
				`DELETE FROM ${quotedTable} WHERE rowid NOT IN (SELECT ${aggFn}(rowid) FROM ${quotedTable} GROUP BY ${groupCols});`
			);
			affectedRows = database.getRowsModified();
			message = `Removed ${affectedRows} duplicate row(s) by key (${action.columns.join(', ')}, kept ${action.keep}).`;
		} else if (action.type === 'fill_nulls') {
			const targetCols = action.column ? [action.column] : columns;
			database.run('BEGIN TRANSACTION;');
			try {
				for (const col of targetCols) {
					const qCol = escapeIdent(col);
					database.run(
						`UPDATE ${quotedTable} SET ${qCol} = ? WHERE ${qCol} IS NULL OR TRIM(CAST(${qCol} AS TEXT)) = '';`,
						[action.value]
					);
					affectedRows += database.getRowsModified();
				}
				database.run('COMMIT;');
			} catch (err) {
				database.run('ROLLBACK;');
				throw err;
			}
			message = `Filled ${affectedRows} empty cell(s) with "${action.value}".`;
		} else if (action.type === 'find_replace') {
			if (table.withoutRowId) {
				throw new Error(
					`Find & Replace requires rowid; "${tableName}" is a WITHOUT ROWID table.`
				);
			}
			const targetCols = action.column ? [action.column] : columns;
			const findLower = action.caseSensitive ? action.find : action.find.toLowerCase();

			const applyReplace = (raw: string): string => {
				if (action.useRegex && compiledRegex) {
					compiledRegex.lastIndex = 0;
					return raw.replace(compiledRegex, action.replace);
				}
				if (action.wholeCell) {
					const cmp = action.caseSensitive ? raw : raw.toLowerCase();
					return cmp === findLower ? action.replace : raw;
				}
				if (action.caseSensitive) {
					return raw.split(action.find).join(action.replace);
				}
				const escaped = action.find.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
				return raw.replace(new RegExp(escaped, 'gi'), () => action.replace);
			};

			database.run('BEGIN TRANSACTION;');
			try {
				for (const col of targetCols) {
					const qCol = escapeIdent(col);
					const readStmt = database.prepare(
						`SELECT rowid, ${qCol} FROM ${quotedTable} WHERE ${qCol} IS NOT NULL;`
					);
					const updates: { rowid: SqlValue; value: string }[] = [];
					try {
						while (readStmt.step()) {
							const row = readStmt.get();
							const originalVal = row[1];
							if (originalVal instanceof Uint8Array || originalVal === null) continue;
							const asStr = String(originalVal);
							const replaced = applyReplace(asStr);
							if (replaced !== asStr) {
								updates.push({ rowid: row[0], value: replaced });
							}
						}
					} finally {
						readStmt.free();
					}

					if (updates.length > 0) {
						const updStmt = database.prepare(
							`UPDATE ${quotedTable} SET ${qCol} = ? WHERE rowid = ?;`
						);
						try {
							for (const u of updates) {
								updStmt.run([u.value, u.rowid]);
								affectedRows++;
							}
						} finally {
							updStmt.free();
						}
					}
				}
				database.run('COMMIT;');
			} catch (err) {
				database.run('ROLLBACK;');
				throw err;
			}
			message = `Replaced text in ${affectedRows} cell(s).`;
		} else if (action.type === 'change_case') {
			if (table.withoutRowId) {
				throw new Error(
					`Case standardization requires rowid; "${tableName}" is a WITHOUT ROWID table.`
				);
			}
			const targetCols = action.column ? [action.column] : columns;

			database.run('BEGIN TRANSACTION;');
			try {
				for (const col of targetCols) {
					const qCol = escapeIdent(col);
					const readStmt = database.prepare(
						`SELECT rowid, ${qCol} FROM ${quotedTable} WHERE typeof(${qCol}) = 'text';`
					);
					const updates: { rowid: SqlValue; value: string }[] = [];
					try {
						while (readStmt.step()) {
							const row = readStmt.get();
							const text = String(row[1]);
							const converted =
								action.mode === 'upper'
									? text.toUpperCase()
									: action.mode === 'lower'
										? text.toLowerCase()
										: toTitleCase(text);
							if (converted !== text) {
								updates.push({ rowid: row[0], value: converted });
							}
						}
					} finally {
						readStmt.free();
					}

					if (updates.length > 0) {
						const updStmt = database.prepare(
							`UPDATE ${quotedTable} SET ${qCol} = ? WHERE rowid = ?;`
						);
						try {
							for (const u of updates) {
								updStmt.run([u.value, u.rowid]);
								affectedRows++;
							}
						} finally {
							updStmt.free();
						}
					}
				}
				database.run('COMMIT;');
			} catch (err) {
				database.run('ROLLBACK;');
				throw err;
			}
			const modeLabel =
				action.mode === 'upper' ? 'UPPERCASE' : action.mode === 'lower' ? 'lowercase' : 'Title Case';
			message = `Converted ${affectedRows} cell(s) to ${modeLabel}.`;
		} else if (action.type === 'rename_column') {
			isSchemaChange = true;
			const newName = action.newName.trim();
			database.run(
				`ALTER TABLE ${quotedTable} RENAME COLUMN ${escapeIdent(action.column)} TO ${escapeIdent(newName)};`
			);
			affectedRows = Math.max(1, table.rowCount);
			message = `Renamed column "${action.column}" to "${newName}".`;
		} else if (action.type === 'drop_column') {
			isSchemaChange = true;
			const pkCols = getDetailedPkOrder(database, tableName);
			const remainingCols = table.columns
				.filter((c) => c.name !== action.column)
				.map((c) => ({ name: c.name, type: c.type, notNull: c.notNull }));
			const keepPks = pkCols.filter((p) => p !== action.column);
			const keepFullPk = keepPks.length === pkCols.length ? pkCols : [];

			const rebuilt = rebuildTable(
				database,
				table,
				remainingCols,
				keepFullPk,
				(row, idxMap) => remainingCols.map((c) => row[idxMap[c.name]])
			);
			affectedRows = Math.max(1, rebuilt);
			message = `Dropped column "${action.column}".`;
		} else if (action.type === 'cast_column') {
			isSchemaChange = true;
			const pkCols = getDetailedPkOrder(database, tableName);
			const newCols = table.columns.map((c) => ({
				name: c.name,
				type: c.name === action.column ? action.targetType : c.type,
				notNull: c.name === action.column && action.invalidToNull ? false : c.notNull
			}));

			let nullifiedCount = 0;
			let keptCount = 0;

			const rebuilt = rebuildTable(database, table, newCols, pkCols, (row, idxMap) => {
				const out = row.slice();
				const cIdx = idxMap[action.column];
				const val = out[cIdx];

				if (val === null || val === undefined) {
					out[cIdx] = null;
				} else if (action.targetType === 'TEXT') {
					out[cIdx] = val instanceof Uint8Array ? `[BLOB ${val.byteLength} B]` : String(val);
				} else if (typeof val === 'number') {
					if (!Number.isFinite(val)) {
						out[cIdx] = null;
					} else {
						out[cIdx] = action.targetType === 'INTEGER' ? Math.trunc(val) : val;
					}
				} else if (typeof val === 'string') {
					const trimmed = val.trim();
					if (trimmed === '') {
						out[cIdx] = null;
					} else {
						const parsed = Number(trimmed);
						if (Number.isFinite(parsed)) {
							out[cIdx] = action.targetType === 'INTEGER' ? Math.trunc(parsed) : parsed;
						} else if (action.invalidToNull) {
							out[cIdx] = null;
							nullifiedCount++;
						} else {
							keptCount++;
						}
					}
				} else if (action.invalidToNull) {
					out[cIdx] = null;
					nullifiedCount++;
				} else {
					keptCount++;
				}

				return out;
			});

			affectedRows = Math.max(1, rebuilt);
			const extra =
				nullifiedCount > 0
					? ` (${nullifiedCount} unconvertible value(s) set to NULL)`
					: keptCount > 0
						? ` (${keptCount} unconvertible value(s) kept as text)`
						: '';
			message = `Cast "${action.column}" to ${action.targetType}${extra}.`;
		} else if (action.type === 'split_column') {
			isSchemaChange = true;
			const pkCols = getDetailedPkOrder(database, tableName);
			const clampedMax = Math.max(2, Math.min(20, Math.floor(action.maxParts || 2)));
			const srcIdx = columns.indexOf(action.column);

			// Scan actual max parts needed (at least 2, capped at clampedMax)
			let actualParts = 2;
			const scanStmt = database.prepare(
				`SELECT ${escapeIdent(action.column)} FROM ${quotedTable} WHERE ${escapeIdent(action.column)} IS NOT NULL;`
			);
			try {
				while (scanStmt.step()) {
					const raw = scanStmt.get()[0];
					if (raw === null || raw instanceof Uint8Array) continue;
					const pieces = String(raw).split(action.delimiter);
					if (pieces.length > actualParts) {
						actualParts = Math.min(clampedMax, pieces.length);
					}
					if (actualParts >= clampedMax) break;
				}
			} finally {
				scanStmt.free();
			}

			const reserved = action.keepOriginal
				? columns
				: columns.filter((c) => c !== action.column);
			const generatedHeaders = sanitizeColumnNames(
				Array.from({ length: actualParts }, (_, i) => `${action.column}_${i + 1}`),
				reserved
			);

			const newCols: { name: string; type: string; notNull: boolean }[] = [];
			table.columns.forEach((c) => {
				if (c.name === action.column) {
					if (action.keepOriginal) {
						newCols.push({ name: c.name, type: c.type, notNull: c.notNull });
					}
					generatedHeaders.forEach((gh) => {
						newCols.push({ name: gh, type: 'TEXT', notNull: false });
					});
				} else {
					newCols.push({ name: c.name, type: c.type, notNull: c.notNull });
				}
			});

			const keepPks = action.keepOriginal ? pkCols : pkCols.filter((p) => p !== action.column);
			const keepFullPk = keepPks.length === pkCols.length ? pkCols : [];

			const rebuilt = rebuildTable(database, table, newCols, keepFullPk, (row, idxMap) => {
				const rawVal = row[srcIdx];
				const parts: SqlValue[] = Array.from({ length: actualParts }, () => null);
				if (rawVal !== null && rawVal !== undefined && !(rawVal instanceof Uint8Array)) {
					const splitAll = String(rawVal).split(action.delimiter);
					for (let i = 0; i < actualParts; i++) {
						if (i === actualParts - 1) {
							parts[i] =
								i < splitAll.length ? splitAll.slice(i).join(action.delimiter) : null;
						} else {
							parts[i] = i < splitAll.length ? splitAll[i] : null;
						}
					}
				}

				const out: SqlValue[] = [];
				table.columns.forEach((c) => {
					if (c.name === action.column) {
						if (action.keepOriginal) out.push(row[idxMap[c.name]]);
						out.push(...parts);
					} else {
						out.push(row[idxMap[c.name]]);
					}
				});
				return out;
			});

			affectedRows = Math.max(1, rebuilt);
			message = `Split "${action.column}" into ${generatedHeaders.length} column(s): ${generatedHeaders.join(', ')}.`;
		} else if (action.type === 'merge_columns') {
			isSchemaChange = true;
			const pkCols = getDetailedPkOrder(database, tableName);
			const newName = action.newName.trim();
			const dropSet = action.dropSources ? action.columns : [];

			const newCols = table.columns
				.filter((c) => !dropSet.includes(c.name))
				.map((c) => ({ name: c.name, type: c.type, notNull: c.notNull }));
			newCols.push({ name: newName, type: 'TEXT', notNull: false });

			const keepPks = pkCols.filter((p) => !dropSet.includes(p));
			const keepFullPk = keepPks.length === pkCols.length ? pkCols : [];

			const rebuilt = rebuildTable(database, table, newCols, keepFullPk, (row, idxMap) => {
				const out: SqlValue[] = table.columns
					.filter((c) => !dropSet.includes(c.name))
					.map((c) => row[idxMap[c.name]]);

				const parts: string[] = [];
				for (const srcCol of action.columns) {
					const val = row[idxMap[srcCol]];
					if (val !== null && val !== undefined && !(val instanceof Uint8Array)) {
						const str = String(val);
						if (str !== '') parts.push(str);
					}
				}
				out.push(parts.length > 0 ? parts.join(action.separator) : null);
				return out;
			});

			affectedRows = Math.max(1, rebuilt);
			message = `Merged ${action.columns.length} columns into "${newName}".`;
		}
	} catch (err) {
		discardLatestUndoSnapshot(tableName, snapshot);
		throw err;
	}

	if (!isSchemaChange && affectedRows === 0) {
		discardLatestUndoSnapshot(tableName, snapshot);
	} else if (undoSkipped) {
		message += ' (Table exceeded undo snapshot limit.)';
	}

	send({
		id,
		type: 'TABLE_CLEANED',
		tableName,
		affectedRows,
		message,
		schema: getSchema(),
		undoSummary: getUndoSummary()
	});
}

function handleProfileTable(id: string, tableName: string) {
	const database = ensureDb();
	const schema = getSchema();
	const table = schema.find((t) => t.name === tableName);
	if (!table) {
		throw new Error(`Table "${tableName}" not found.`);
	}

	const start = performance.now();
	const quotedTable = escapeIdent(tableName);
	const totalRows = table.rowCount;
	const totalColumns = table.columns.length;
	const totalCells = totalRows * totalColumns;

	if (totalRows === 0 || totalColumns === 0) {
		const emptyCols: ColumnProfile[] = table.columns.map((c) => ({
			name: c.name,
			type: c.type,
			isPrimaryKey: c.isPrimaryKey,
			totalRows: 0,
			nullCount: 0,
			emptyStringCount: 0,
			missingCount: 0,
			missingPercent: 0,
			nonEmptyCount: 0,
			distinctCount: 0,
			uniquePercent: 0,
			numericStats: null,
			textStats: null,
			topValues: [],
			isConstant: false,
			isAllUnique: false
		}));

		send({
			id,
			type: 'TABLE_PROFILED',
			profile: {
				tableName,
				totalRows,
				totalColumns,
				duplicateRowCount: table.withoutRowId ? null : 0,
				emptyRowCount: 0,
				totalCells,
				totalMissingCells: 0,
				completenessPercent: 100,
				totalUntrimmedCells: 0,
				withoutRowId: Boolean(table.withoutRowId),
				computedMs: Number((performance.now() - start).toFixed(2)),
				columns: emptyCols
			}
		});
		return;
	}

	// Table-level empty rows count
	const allEmptyCond = table.columns
		.map((c) => `(${escapeIdent(c.name)} IS NULL OR TRIM(CAST(${escapeIdent(c.name)} AS TEXT)) = '')`)
		.join(' AND ');
	const emptyRowRes = database.exec(`SELECT COUNT(*) FROM ${quotedTable} WHERE ${allEmptyCond};`);
	const emptyRowCount = emptyRowRes.length > 0 ? Number(emptyRowRes[0].values[0][0]) : 0;

	// Table-level exact duplicate rows count
	let duplicateRowCount: number | null = null;
	if (!table.withoutRowId) {
		const groupCols = table.columns.map((c) => escapeIdent(c.name)).join(', ');
		const dupRes = database.exec(
			`SELECT COUNT(*) FROM (SELECT 1 FROM ${quotedTable} GROUP BY ${groupCols});`
		);
		const distinctRows = dupRes.length > 0 ? Number(dupRes[0].values[0][0]) : totalRows;
		duplicateRowCount = Math.max(0, totalRows - distinctRows);
	}

	let totalMissingCells = 0;
	let totalUntrimmedCells = 0;
	const columnProfiles: ColumnProfile[] = [];

	for (const col of table.columns) {
		const qCol = escapeIdent(col.name);

		const statsRes = database.exec(`
			SELECT
				SUM(CASE WHEN ${qCol} IS NULL THEN 1 ELSE 0 END),
				SUM(CASE WHEN ${qCol} IS NOT NULL AND TRIM(CAST(${qCol} AS TEXT)) = '' THEN 1 ELSE 0 END),
				COUNT(DISTINCT CASE WHEN ${qCol} IS NOT NULL AND TRIM(CAST(${qCol} AS TEXT)) != '' THEN ${qCol} END),
				SUM(CASE WHEN typeof(${qCol}) = 'text' AND ${qCol} != TRIM(${qCol}) THEN 1 ELSE 0 END),
				MIN(CASE WHEN typeof(${qCol}) = 'text' AND TRIM(${qCol}) != '' THEN LENGTH(${qCol}) END),
				MAX(CASE WHEN typeof(${qCol}) = 'text' AND TRIM(${qCol}) != '' THEN LENGTH(${qCol}) END),
				AVG(CASE WHEN typeof(${qCol}) = 'text' AND TRIM(${qCol}) != '' THEN LENGTH(${qCol}) END)
			FROM ${quotedTable};
		`);

		const row = statsRes[0]?.values[0] ?? [0, 0, 0, 0, null, null, null];
		const nullCount = Number(row[0] ?? 0);
		const emptyStringCount = Number(row[1] ?? 0);
		const distinctCount = Number(row[2] ?? 0);
		const untrimmedCount = Number(row[3] ?? 0);
		const minLenRaw = row[4];
		const maxLenRaw = row[5];
		const avgLenRaw = row[6];

		const missingCount = nullCount + emptyStringCount;
		const nonEmptyCount = Math.max(0, totalRows - missingCount);
		const missingPercent = roundStat((missingCount / totalRows) * 100, 1);
		const uniquePercent =
			nonEmptyCount > 0 ? roundStat((distinctCount / nonEmptyCount) * 100, 1) : 0;

		totalMissingCells += missingCount;
		totalUntrimmedCells += untrimmedCount;

		// Top 5 non-empty values
		const topRes = database.exec(`
			SELECT CAST(${qCol} AS TEXT) AS val, COUNT(*) AS cnt
			FROM ${quotedTable}
			WHERE ${qCol} IS NOT NULL AND TRIM(CAST(${qCol} AS TEXT)) != ''
			GROUP BY CAST(${qCol} AS TEXT)
			ORDER BY cnt DESC, val ASC
			LIMIT 5;
		`);

		const topValues: TopValueItem[] =
			topRes.length > 0
				? topRes[0].values.map((tRow) => {
						const cnt = Number(tRow[1] ?? 0);
						return {
							value: String(tRow[0] ?? ''),
							count: cnt,
							percent: nonEmptyCount > 0 ? roundStat((cnt / nonEmptyCount) * 100, 1) : 0
						};
					})
				: [];

		const textStats: ColumnTextStats | null =
			minLenRaw !== null && maxLenRaw !== null && avgLenRaw !== null
				? {
						minLength: Number(minLenRaw),
						maxLength: Number(maxLenRaw),
						avgLength: roundStat(Number(avgLenRaw), 1),
						untrimmedCount
					}
				: untrimmedCount > 0
					? { minLength: 0, maxLength: 0, avgLength: 0, untrimmedCount }
					: null;

		// Numeric stats using Welford's online algorithm + exact median (leading-zero safe)
		let numericStats: ColumnNumericStats | null = null;
		if (nonEmptyCount > 0) {
			const collectArray = nonEmptyCount <= MAX_NUMERIC_ARRAY_SAMPLES;
			const nums: number[] = [];
			let validCount = 0;
			let min = Infinity;
			let max = -Infinity;
			let mean = 0;
			let m2 = 0;

			const numStmt = database.prepare(
				`SELECT ${qCol} FROM ${quotedTable} WHERE ${qCol} IS NOT NULL AND TRIM(CAST(${qCol} AS TEXT)) != '';`
			);
			try {
				while (numStmt.step()) {
					const rawVal = numStmt.get()[0];
					const num = parseStrictNumber(rawVal);
					if (num === null) continue;
					validCount++;
					if (num < min) min = num;
					if (num > max) max = num;
					const delta = num - mean;
					mean += delta / validCount;
					const delta2 = num - mean;
					m2 += delta * delta2;
					if (collectArray) nums.push(num);
				}
			} finally {
				numStmt.free();
			}

			if (validCount > 0 && validCount / nonEmptyCount >= 0.7) {
				let median = mean;
				if (collectArray && nums.length > 0) {
					nums.sort((a, b) => a - b);
					const mid = Math.floor(nums.length / 2);
					median = nums.length % 2 === 0 ? (nums[mid - 1] + nums[mid]) / 2 : nums[mid];
				} else {
					const offset = Math.floor((validCount - 1) / 2);
					const limit = validCount % 2 === 0 ? 2 : 1;
					const medRes = database.exec(`
						SELECT CAST(${qCol} AS REAL) AS v
						FROM ${quotedTable}
						WHERE ${qCol} IS NOT NULL AND TRIM(CAST(${qCol} AS TEXT)) != ''
						ORDER BY v ASC
						LIMIT ${limit} OFFSET ${offset};
					`);
					if (medRes.length > 0 && medRes[0].values.length > 0) {
						const vals = medRes[0].values.map((r) => Number(r[0]));
						median = vals.reduce((a, b) => a + b, 0) / vals.length;
					}
				}

				const variance = validCount > 1 ? m2 / validCount : 0;
				numericStats = {
					count: validCount,
					min: roundStat(min, 4),
					max: roundStat(max, 4),
					mean: roundStat(mean, 4),
					median: roundStat(median, 4),
					stdDev: roundStat(Math.sqrt(Math.max(0, variance)), 4)
				};
			}
		}

		columnProfiles.push({
			name: col.name,
			type: col.type,
			isPrimaryKey: col.isPrimaryKey,
			totalRows,
			nullCount,
			emptyStringCount,
			missingCount,
			missingPercent,
			nonEmptyCount,
			distinctCount,
			uniquePercent,
			numericStats,
			textStats,
			topValues,
			isConstant: nonEmptyCount > 1 && distinctCount === 1,
			isAllUnique: nonEmptyCount > 1 && distinctCount === nonEmptyCount
		});
	}

	const completenessPercent =
		totalCells > 0 ? roundStat(((totalCells - totalMissingCells) / totalCells) * 100, 1) : 100;

	send({
		id,
		type: 'TABLE_PROFILED',
		profile: {
			tableName,
			totalRows,
			totalColumns,
			duplicateRowCount,
			emptyRowCount,
			totalCells,
			totalMissingCells,
			completenessPercent,
			totalUntrimmedCells,
			withoutRowId: Boolean(table.withoutRowId),
			computedMs: Number((performance.now() - start).toFixed(2)),
			columns: columnProfiles
		}
	});
}

function handleExport(
	id: string,
	format: ExportFormat,
	tableName?: string,
	sql?: string,
	directColumns?: string[],
	directRows?: CellValue[][],
	customName?: string
) {
	const database = ensureDb();
	const baseName = (customName ?? tableName ?? 'export').replace(/\.[^/.]+$/, '');

	if (format === 'sqlite') {
		const exported = database.export();
		const copy = exported.slice();
		send(
			{
				id,
				type: 'EXPORT_READY',
				buffer: copy.buffer,
				mimeType: 'application/x-sqlite3',
				fileName: `${baseName}.sqlite`
			},
			[copy.buffer]
		);
		return;
	}

	let columns: string[] = [];
	let rows: CellValue[][] = [];

	if (directColumns && directRows) {
		columns = directColumns;
		rows = directRows;
	} else {
		const query = sql?.trim() || (tableName ? `SELECT * FROM ${escapeIdent(tableName)};` : '');
		if (!query) {
			throw new Error('Specify a table or SQL query to export.');
		}
		const res = database.exec(query);
		columns = res.length > 0 ? res[res.length - 1].columns : [];
		rows = res.length > 0 ? res[res.length - 1].values.map((r) => r.map(toDisplayCell)) : [];
	}

	const encoder = new TextEncoder();

	if (format === 'csv') {
		const csv = Papa.unparse({ fields: columns, data: rows });
		const bytes = encoder.encode('\uFEFF' + csv);
		send(
			{
				id,
				type: 'EXPORT_READY',
				buffer: bytes.buffer,
				mimeType: 'text/csv;charset=utf-8',
				fileName: `${baseName}.csv`
			},
			[bytes.buffer]
		);
	} else if (format === 'json') {
		const objects = rows.map((row) => {
			const obj: Record<string, CellValue> = {};
			columns.forEach((col, i) => {
				obj[col] = row[i] ?? null;
			});
			return obj;
		});
		const bytes = encoder.encode(JSON.stringify(objects, null, 2));
		send(
			{
				id,
				type: 'EXPORT_READY',
				buffer: bytes.buffer,
				mimeType: 'application/json;charset=utf-8',
				fileName: `${baseName}.json`
			},
			[bytes.buffer]
		);
	} else if (format === 'xlsx') {
		const aoa: (string | number | null)[][] = [columns, ...rows];
		const ws = XLSX.utils.aoa_to_sheet(aoa);
		const wb = XLSX.utils.book_new();
		XLSX.utils.book_append_sheet(wb, ws, 'Data');
		const arrayOut = XLSX.write(wb, { bookType: 'xlsx', type: 'array' }) as ArrayBuffer;
		const copy = new Uint8Array(arrayOut).slice();
		send(
			{
				id,
				type: 'EXPORT_READY',
				buffer: copy.buffer,
				mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
				fileName: `${baseName}.xlsx`
			},
			[copy.buffer]
		);
	}
}

workerScope.onmessage = async (e: MessageEvent<WorkerRequest>) => {
	const req = e.data;

	try {
		switch (req.type) {
			case 'INIT': {
				SQL = await initSqlJs({
					locateFile: () => req.wasmUrl
				});
				if (!db) {
					db = new SQL.Database();
				}
				send({ id: req.id, type: 'READY' });
				break;
			}
			case 'LOAD_FILE': {
				await handleLoadFile(req.id, req.file, req.sqliteMode, req.replaceDb);
				break;
			}
			case 'QUERY': {
				handleQuery(req.id, req.sql);
				break;
			}
			case 'CLEAN_TABLE': {
				handleCleanTable(req.id, req.tableName, req.action);
				break;
			}
			case 'UNDO_CLEAN': {
				const database = ensureDb();
				const restoredLabel = restoreUndoSnapshot(database, req.tableName);
				send({
					id: req.id,
					type: 'CLEAN_UNDONE',
					tableName: req.tableName,
					restoredLabel,
					schema: getSchema(),
					undoSummary: getUndoSummary(),
					message: `Undid: ${restoredLabel}`
				});
				break;
			}
			case 'PROFILE_TABLE': {
				handleProfileTable(req.id, req.tableName);
				break;
			}
			case 'DROP_TABLE': {
				const database = ensureDb();
				database.run(`DROP TABLE IF EXISTS ${escapeIdent(req.tableName)};`);
				clearUndoForTable(req.tableName);
				send({
					id: req.id,
					type: 'SCHEMA_UPDATED',
					schema: getSchema(),
					undoSummary: getUndoSummary(),
					message: `Dropped table "${req.tableName}".`
				});
				break;
			}
			case 'RESET_DB': {
				if (db) db.close();
				if (SQL) db = new SQL.Database();
				clearAllUndo();
				send({
					id: req.id,
					type: 'SCHEMA_UPDATED',
					schema: [],
					undoSummary: getUndoSummary(),
					message: 'Workspace cleared.'
				});
				break;
			}
			case 'EXPORT_DATA': {
				handleExport(
					req.id,
					req.format,
					req.tableName,
					req.sql,
					req.columns,
					req.rows,
					req.fileName
				);
				break;
			}
		}
	} catch (err) {
		send({
			id: req.id,
			type: 'ERROR',
			error: err instanceof Error ? err.message : 'Unexpected worker error.'
		});
	}
};
