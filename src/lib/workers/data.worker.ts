import initSqlJs, { type Database, type SqlJsStatic, type SqlValue } from 'sql.js';
import Papa from 'papaparse';
import * as XLSX from 'xlsx';
import type {
	CaseMode,
	CellValue,
	CleanAction,
	ColumnInfo,
	ColumnNumericStats,
	ColumnProfile,
	ColumnTextStats,
	ExportFormat,
	PasteImportFormat,
	TableProfile,
	TableSchema,
	TargetColumnType,
	TopValueItem,
	UndoStatus,
	WorkerRequest,
	WorkerResponse
} from '../types/data';

let SQL: SqlJsStatic | null = null;
let db: Database | null = null;

const workerScope = self as unknown as Worker;

const MAX_UNDO_STEPS = 8;
const MAX_UNDO_DB_BYTES = 25 * 1024 * 1024;
const MAX_UNDO_TOTAL_BYTES = 60 * 1024 * 1024;

interface UndoEntry {
	label: string;
	snapshot: Uint8Array;
	byteSize: number;
}

let undoStack: UndoEntry[] = [];
let redoStack: UndoEntry[] = [];
let lastSkippedUndoReason: string | null = null;

function send(message: WorkerResponse, transfer?: Transferable[]) {
	if (transfer && transfer.length > 0) {
		workerScope.postMessage(message, transfer);
	} else {
		workerScope.postMessage(message);
	}
}

function getUndoStatus(): UndoStatus {
	return {
		canUndo: undoStack.length > 0,
		canRedo: redoStack.length > 0,
		undoCount: undoStack.length,
		redoCount: redoStack.length,
		undoLabel: undoStack.length > 0 ? undoStack[undoStack.length - 1].label : null,
		redoLabel: redoStack.length > 0 ? redoStack[redoStack.length - 1].label : null,
		skippedReason: lastSkippedUndoReason
	};
}

function clearUndoStacks() {
	undoStack = [];
	redoStack = [];
	lastSkippedUndoReason = null;
}

function captureSnapshot(label: string): UndoEntry | null {
	if (!db) return null;
	const exported = db.export();
	if (exported.byteLength > MAX_UNDO_DB_BYTES) {
		lastSkippedUndoReason = 'Database exceeds 25 MB; undo snapshot skipped to save memory.';
		return null;
	}
	lastSkippedUndoReason = null;
	const copy = exported.slice();
	return {
		label,
		snapshot: copy,
		byteSize: copy.byteLength
	};
}

function trimUndoStack(stack: UndoEntry[]) {
	let totalBytes = stack.reduce((acc, item) => acc + item.byteSize, 0);
	while (stack.length > MAX_UNDO_STEPS || (stack.length > 1 && totalBytes > MAX_UNDO_TOTAL_BYTES)) {
		const removed = stack.shift();
		if (removed) totalBytes -= removed.byteSize;
	}
}

function commitSnapshot(entry: UndoEntry | null) {
	if (!entry) return;
	undoStack.push(entry);
	redoStack = [];
	trimUndoStack(undoStack);
}

function pushUndoSnapshot(label: string) {
	const entry = captureSnapshot(label);
	commitSnapshot(entry);
}

function escapeIdent(name: string): string {
	return `"${name.replace(/"/g, '""')}"`;
}

function sanitizeFileName(raw: string): string {
	const cleaned = raw
		.replace(/\.[^/.]+$/, '')
		.replace(/[\\/:*?"<>|]+/g, '_')
		.trim();
	return cleaned || 'export';
}

function escapeRegExp(text: string): string {
	return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function toTitleCase(input: string): string {
	return input.toLowerCase().replace(/(^|[\s\-_/([{"'])(\p{L})/gu, (_m, sep: string, ch: string) => {
		return sep + ch.toLocaleUpperCase();
	});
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
	if (typeof value === 'object') {
		try {
			return JSON.stringify(value);
		} catch {
			return String(value);
		}
	}
	return String(value);
}

function toDisplayCell(value: SqlValue): CellValue {
	if (value === null || value === undefined) return null;
	if (value instanceof Uint8Array) return `[BLOB ${value.byteLength} B]`;
	return value;
}

function toSqlLiteral(value: SqlValue): string {
	if (value === null || value === undefined) return 'NULL';
	if (typeof value === 'number') {
		if (!Number.isFinite(value)) return 'NULL';
		return Object.is(value, -0) ? '0' : String(value);
	}
	if (value instanceof Uint8Array) {
		let hex = '';
		for (let i = 0; i < value.length; i++) {
			hex += value[i].toString(16).padStart(2, '0').toUpperCase();
		}
		return `X'${hex}'`;
	}
	return `'${String(value).replace(/'/g, "''")}'`;
}

function inferColumnType(values: SqlValue[], forceText = false): TargetColumnType {
	if (forceText) return 'TEXT';

	const sampleLimit = 500;
	let checked = 0;
	let hasReal = false;

	for (const raw of values) {
		if (raw === null || raw === undefined) continue;
		if (typeof raw === 'number') {
			if (!Number.isInteger(raw)) hasReal = true;
			checked++;
		} else if (typeof raw === 'string') {
			const s = raw.trim();
			if (s === '') continue;

			// Preserving leading zeros (phone numbers / postal codes / SKUs) by treating them as TEXT
			if (/^0\d+$/.test(s)) return 'TEXT';

			if (/^-?(?:0|[1-9]\d*)$/.test(s)) {
				const num = Number(s);
				// Retain long IDs to avoid loss of precision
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

		if (checked >= sampleLimit) break;
	}

	if (checked === 0) return 'TEXT';
	return hasReal ? 'REAL' : 'INTEGER';
}

function castValueForType(value: SqlValue, colType: TargetColumnType): SqlValue {
	if (value === null || value === undefined) return null;
	if (colType === 'TEXT') return typeof value === 'string' ? value : String(value);
	if (typeof value === 'number') return Number.isFinite(value) ? value : null;
	if (typeof value === 'string') {
		const trimmed = value.trim();
		if (trimmed === '') return null;
		const num = Number(trimmed);
		return Number.isFinite(num) ? num : value;
	}
	return String(value);
}

function parseFlexibleNumber(
	raw: SqlValue,
	targetType: 'INTEGER' | 'REAL',
	stripFormatting: boolean
): { value: SqlValue; converted: boolean } {
	if (raw === null || raw === undefined) return { value: null, converted: true };
	if (typeof raw === 'number') {
		if (!Number.isFinite(raw)) return { value: null, converted: false };
		return {
			value: targetType === 'INTEGER' ? Math.round(raw) : raw,
			converted: true
		};
	}

	let s = String(raw).trim();
	if (s === '') return { value: null, converted: true };

	if (!stripFormatting) {
		const num = Number(s);
		if (!Number.isFinite(num)) return { value: null, converted: false };
		return {
			value: targetType === 'INTEGER' ? Math.round(num) : num,
			converted: true
		};
	}

	const hadCurrencyPrefix = /^(?:rp|idr|usd|eur|gbp|sgd|jpy|[$€£¥])/i.test(s);
	// Check accounting negatives like (1,250.00)
	let isNegative = false;
	if (/^\(.*\)$/.test(s)) {
		isNegative = true;
		s = s.slice(1, -1).trim();
	}

	// Remove currency codes/symbols, percent sign, and spaces
	s = s.replace(/(?:rp\.?|idr|usd|eur|gbp|sgd|jpy|[$€£¥%])/gi, '').replace(/\s+/g, '');

	if (s.startsWith('-')) {
		isNegative = true;
		s = s.slice(1);
	} else if (s.startsWith('+')) {
		s = s.slice(1);
	}

	if (!/^[\d.,]+$/.test(s)) {
		return { value: null, converted: false };
	}

	const commaCount = (s.match(/,/g) ?? []).length;
	const dotCount = (s.match(/\./g) ?? []).length;

	if (commaCount > 0 && dotCount > 0) {
		const lastComma = s.lastIndexOf(',');
		const lastDot = s.lastIndexOf('.');
		if (lastComma > lastDot) {
			// European / Indonesian style: 1.250.000,50
			s = s.replace(/\./g, '').replace(',', '.');
		} else {
			// US style: 1,250,000.50
			s = s.replace(/,/g, '');
		}
	} else if (commaCount > 0) {
		if (commaCount > 1 || /^\d{1,3}(,\d{3})+$/.test(s)) {
			s = s.replace(/,/g, '');
		} else {
			s = s.replace(',', '.');
		}
	} else if (dotCount > 0) {
		if (dotCount > 1 || (hadCurrencyPrefix && /^\d{1,3}\.\d{3}$/.test(s))) {
			s = s.replace(/\./g, '');
		}
	}

	const num = Number(s);
	if (!Number.isFinite(num)) return { value: null, converted: false };
	const signed = isNegative ? -num : num;
	return {
		value: targetType === 'INTEGER' ? Math.round(signed) : signed,
		converted: true
	};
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

function sanitizeSingleTableName(rawName: string): string {
	let base = rawName
		.trim()
		.replace(/[^a-zA-Z0-9_]+/g, '_')
		.replace(/^_+|_+$/g, '');
	if (!base) {
		throw new Error('Table name cannot be empty.');
	}
	if (/^\d/.test(base)) base = `t_${base}`;
	return base;
}

function sanitizeColumnNames(rawHeaders: string[]): string[] {
	const result: string[] = [];

	rawHeaders.forEach((raw, idx) => {
		const base = String(raw ?? '').trim() || `column_${idx + 1}`;
		let candidate = base;
		let counter = 2;
		while (result.some((c) => c.toLowerCase() === candidate.toLowerCase())) {
			candidate = `${base}_${counter}`;
			counter++;
		}
		result.push(candidate);
	});

	return result;
}

function makeUniqueColumnName(base: string, existing: string[]): string {
	const cleanBase = base.trim() || 'column';
	let candidate = cleanBase;
	let counter = 2;
	while (existing.some((c) => c.toLowerCase() === candidate.toLowerCase())) {
		candidate = `${cleanBase}_${counter}`;
		counter++;
	}
	return candidate;
}

function getSchema(): TableSchema[] {
	if (!db) return [];

	const tablesRes = db.exec(
		`SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name;`
	);
	if (tablesRes.length === 0) return [];

	const schemas: TableSchema[] = [];

	for (const row of tablesRes[0].values) {
		const tableName = String(row[0]);
		const quoted = escapeIdent(tableName);

		const infoRes = db.exec(`PRAGMA table_info(${quoted});`);
		const columns: ColumnInfo[] =
			infoRes.length > 0
				? infoRes[0].values.map((colRow) => ({
						name: String(colRow[1]),
						type: String(colRow[2] || 'TEXT').toUpperCase(),
						notNull: Number(colRow[3]) === 1,
						isPrimaryKey: Number(colRow[5]) > 0
					}))
				: [];

		const countRes = db.exec(`SELECT COUNT(*) FROM ${quoted};`);
		const rowCount = countRes.length > 0 ? Number(countRes[0].values[0][0]) : 0;

		schemas.push({
			name: tableName,
			rowCount,
			columns
		});
	}

	return schemas;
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

function findTableOrThrow(tableName: string): TableSchema {
	const table = getSchema().find((t) => t.name === tableName);
	if (!table) {
		throw new Error(`Table "${tableName}" not found.`);
	}
	return table;
}

function insertTabularData(
	rawTableName: string,
	rawHeaders: string[],
	rawRows: Record<string, unknown>[],
	forceText = false
): string {
	const database = ensureDb();
	const existingNames = getSchema().map((t) => t.name);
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
		return inferColumnType(colValues, forceText);
	});

	const colDefs = columns.map((col, idx) => `${escapeIdent(col)} ${columnTypes[idx]}`).join(', ');
	const quotedTable = escapeIdent(tableName);
	const quotedCols = columns.map(escapeIdent).join(', ');
	const placeholders = columns.map(() => '?').join(', ');

	database.run(`CREATE TABLE ${quotedTable} (${colDefs});`);

	if (normalizedRows.length > 0) {
		database.run('BEGIN TRANSACTION;');
		const stmt = database.prepare(`INSERT INTO ${quotedTable} (${quotedCols}) VALUES (${placeholders});`);
		try {
			for (const row of normalizedRows) {
				const typedRow = row.map((val, colIdx) => castValueForType(val, columnTypes[colIdx]));
				stmt.run(typedRow);
			}
			database.run('COMMIT;');
		} catch (err) {
			database.run('ROLLBACK;');
			database.run(`DROP TABLE IF EXISTS ${quotedTable};`);
			throw err;
		} finally {
			stmt.free();
		}
	}

	return tableName;
}

function extractJsonTabular(parsed: unknown): {
	headers: string[];
	rows: Record<string, unknown>[];
} {
	let targetArray: unknown[] | null = null;

	if (Array.isArray(parsed)) {
		targetArray = parsed;
	} else if (parsed !== null && typeof parsed === 'object') {
		const entries = Object.entries(parsed as Record<string, unknown>);
		const arrayCandidate = entries.find(
			([, v]) =>
				Array.isArray(v) &&
				v.length > 0 &&
				v.every((item) => item !== null && typeof item === 'object' && !Array.isArray(item))
		);
		if (arrayCandidate) {
			targetArray = arrayCandidate[1] as unknown[];
		} else {
			targetArray = [parsed];
		}
	} else {
		throw new Error('JSON must contain an object, an array of objects, or a matrix.');
	}

	if (targetArray.length === 0) {
		throw new Error('JSON array is empty.');
	}

	// Matrix format: array of arrays where first row holds column headers
	if (Array.isArray(targetArray[0])) {
		const headerRow = targetArray[0] as unknown[];
		const headers = headerRow.map((h, idx) =>
			h !== null && h !== undefined && String(h).trim() !== '' ? String(h) : `column_${idx + 1}`
		);
		const rows: Record<string, unknown>[] = [];
		for (let r = 1; r < targetArray.length; r++) {
			const rowArr = Array.isArray(targetArray[r]) ? (targetArray[r] as unknown[]) : [];
			const obj: Record<string, unknown> = {};
			headers.forEach((h, idx) => {
				obj[h] = rowArr[idx] ?? null;
			});
			rows.push(obj);
		}
		return { headers, rows };
	}

	// Standard array of objects (collect union of keys in appearance order)
	const headerSet = new Set<string>();
	const objectRows: Record<string, unknown>[] = [];

	for (const item of targetArray) {
		if (item !== null && typeof item === 'object' && !Array.isArray(item)) {
			const rec = item as Record<string, unknown>;
			for (const key of Object.keys(rec)) {
				headerSet.add(key);
			}
			objectRows.push(rec);
		} else {
			headerSet.add('value');
			objectRows.push({ value: item });
		}
	}

	const headers = Array.from(headerSet);
	if (headers.length === 0) {
		throw new Error('No columns found in JSON records.');
	}

	return { headers, rows: objectRows };
}

function parseCsvTextAndInsert(
	rawTableName: string,
	text: string,
	forceText = false,
	delimiter?: string
): string {
	const cleaned = text.replace(/^\uFEFF/, '');
	const parsed = Papa.parse<Record<string, unknown>>(cleaned, {
		header: true,
		skipEmptyLines: 'greedy',
		dynamicTyping: false,
		delimiter: delimiter || ''
	});

	const headers =
		parsed.meta.fields && parsed.meta.fields.length > 0
			? parsed.meta.fields
			: parsed.data.length > 0
				? Object.keys(parsed.data[0])
				: [];

	return insertTabularData(rawTableName, headers, parsed.data, forceText);
}

async function handleLoadFile(id: string, file: File, replaceDb?: boolean, forceText?: boolean) {
	if (!SQL) throw new Error('SQLite engine is not initialized yet.');

	const ext = file.name.split('.').pop()?.toLowerCase() ?? '';
	const importedTables: string[] = [];

	if (ext === 'sqlite' || ext === 'db' || ext === 'sqlite3') {
		const buffer = await file.arrayBuffer();
		if (db) db.close();
		db = new SQL.Database(new Uint8Array(buffer));
		clearUndoStacks();
		const schema = getSchema();
		send({
			id,
			type: 'FILE_LOADED',
			fileName: file.name,
			importedTables: schema.map((t) => t.name),
			schema,
			message: `Loaded SQLite database with ${schema.length} table(s).`,
			undoStatus: getUndoStatus()
		});
		return;
	}

	if (replaceDb && db) {
		db.close();
		db = new SQL.Database();
		clearUndoStacks();
	}

	if (ext === 'csv' || ext === 'tsv' || ext === 'txt') {
		const text = await file.text();
		const tableName = parseCsvTextAndInsert(
			file.name,
			text,
			forceText,
			ext === 'tsv' ? '\t' : undefined
		);
		importedTables.push(tableName);
	} else if (ext === 'json') {
		const text = (await file.text()).replace(/^\uFEFF/, '');
		const parsed: unknown = JSON.parse(text);
		const { headers, rows } = extractJsonTabular(parsed);
		const tableName = insertTabularData(file.name, headers, rows, forceText);
		importedTables.push(tableName);
	} else if (ext === 'ndjson' || ext === 'jsonl') {
		const text = (await file.text()).replace(/^\uFEFF/, '');
		const lines = text
			.split(/\r?\n/)
			.map((l) => l.trim())
			.filter((l) => l !== '');
		if (lines.length === 0) {
			throw new Error('The NDJSON/JSONL file is empty.');
		}
		const records: unknown[] = lines.map((line, idx) => {
			try {
				return JSON.parse(line) as unknown;
			} catch {
				throw new Error(`Invalid JSON on line ${idx + 1}.`);
			}
		});
		const { headers, rows } = extractJsonTabular(records);
		const tableName = insertTabularData(file.name, headers, rows, forceText);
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

			const tableName = insertTabularData(baseName, rawHeaders, objectRows, forceText);
			importedTables.push(tableName);
		}
	} else {
		throw new Error(
			`Unsupported file format ".${ext}". Please upload CSV, TSV, JSON, Excel, or SQLite files.`
		);
	}

	const schema = getSchema();
	send({
		id,
		type: 'FILE_LOADED',
		fileName: file.name,
		importedTables,
		schema,
		message: `Imported ${importedTables.length} table(s) from ${file.name}.`,
		undoStatus: getUndoStatus()
	});
}

function handleImportText(
	id: string,
	rawTableName: string,
	text: string,
	format: PasteImportFormat = 'auto',
	forceText = false
) {
	const cleaned = text.replace(/^\uFEFF/, '').trim();
	if (!cleaned) {
		throw new Error('Pasted data cannot be empty.');
	}

	let resolvedFormat: Exclude<PasteImportFormat, 'auto'> = format === 'auto' ? 'csv' : format;
	if (format === 'auto') {
		const firstChar = cleaned[0];
		if (firstChar === '[' || firstChar === '{') {
			resolvedFormat = 'json';
		} else {
			const firstLine = cleaned.split(/\r?\n/, 1)[0] ?? '';
			if (firstLine.includes('\t')) {
				resolvedFormat = 'tsv';
			} else {
				resolvedFormat = 'csv';
			}
		}
	}

	let tableName: string;
	if (resolvedFormat === 'json') {
		const parsed: unknown = JSON.parse(cleaned);
		const { headers, rows } = extractJsonTabular(parsed);
		tableName = insertTabularData(rawTableName || 'pasted_data', headers, rows, forceText);
	} else {
		tableName = parseCsvTextAndInsert(
			rawTableName || 'pasted_data',
			cleaned,
			forceText,
			resolvedFormat === 'tsv' ? '\t' : undefined
		);
	}

	const schema = getSchema();
	send({
		id,
		type: 'FILE_LOADED',
		fileName: tableName,
		importedTables: [tableName],
		schema,
		message: `Created table "${tableName}" from pasted ${resolvedFormat.toUpperCase()} data.`,
		undoStatus: getUndoStatus()
	});
}

function handlePreviewTable(id: string, tableName: string, limit?: number) {
	const database = ensureDb();
	const table = findTableOrThrow(tableName);
	const quotedTable = escapeIdent(tableName);
	const limitClause = typeof limit === 'number' && limit > 0 ? ` LIMIT ${Math.floor(limit)}` : '';

	const hasRowIdCollision = table.columns.some(
		(c) => c.name.toLowerCase() === 'rowid' || c.name === '__lds_rowid__'
	);

	const start = performance.now();

	if (!hasRowIdCollision) {
		try {
			const res = database.exec(
				`SELECT rowid AS "__lds_rowid__", * FROM ${quotedTable}${limitClause};`
			);
			const executionMs = Number((performance.now() - start).toFixed(2));
			if (res.length > 0) {
				const last = res[res.length - 1];
				const columns = last.columns.slice(1);
				const rowIds: number[] = [];
				const rows: CellValue[][] = last.values.map((r) => {
					rowIds.push(Number(r[0]));
					return r.slice(1).map(toDisplayCell);
				});
				send({
					id,
					type: 'QUERY_RESULT',
					result: {
						columns,
						rows,
						rowCount: rows.length,
						executionMs,
						statementType: 'select',
						rowIds,
						sourceTable: tableName,
						isEditable: true
					}
				});
				return;
			}
			send({
				id,
				type: 'QUERY_RESULT',
				result: {
					columns: table.columns.map((c) => c.name),
					rows: [],
					rowCount: 0,
					executionMs,
					statementType: 'select',
					rowIds: [],
					sourceTable: tableName,
					isEditable: true
				}
			});
			return;
		} catch {
			// Fallback for WITHOUT ROWID tables
		}
	}

	const fallbackRes = database.exec(`SELECT * FROM ${quotedTable}${limitClause};`);
	const executionMs = Number((performance.now() - start).toFixed(2));
	const last = fallbackRes[fallbackRes.length - 1];
	const columns = last ? last.columns : table.columns.map((c) => c.name);
	const rows = last ? last.values.map((r) => r.map(toDisplayCell)) : [];

	send({
		id,
		type: 'QUERY_RESULT',
		result: {
			columns,
			rows,
			rowCount: rows.length,
			executionMs,
			statementType: 'select',
			sourceTable: tableName,
			isEditable: false
		}
	});
}

function isLikelyWriteSql(sql: string): boolean {
	const stripped = sql
		.replace(/\/\*[\s\S]*?\*\//g, ' ')
		.replace(/--.*$/gm, ' ')
		.trim();
	const firstWord = stripped.split(/\s+/)[0]?.toUpperCase() ?? '';
	if (firstWord === 'SELECT' || firstWord === 'PRAGMA' || firstWord === 'EXPLAIN' || firstWord === 'VALUES') {
		return false;
	}
	if (firstWord === 'WITH') {
		return /\b(INSERT|UPDATE|DELETE|REPLACE)\b/i.test(stripped);
	}
	return firstWord !== '';
}

function handleQuery(id: string, sql: string) {
	const database = ensureDb();
	const trimmed = sql.trim();
	if (!trimmed) {
		throw new Error('SQL query cannot be empty.');
	}

	const likelyWrite = isLikelyWriteSql(trimmed);
	const snapshot = likelyWrite ? captureSnapshot('SQL Query') : null;

	const start = performance.now();
	const results = database.exec(trimmed);
	const executionMs = Number((performance.now() - start).toFixed(2));

	const stripped = trimmed
		.replace(/\/\*[\s\S]*?\*\//g, ' ')
		.replace(/--.*$/gm, ' ')
		.trim();
	const upperFirstWord = stripped.split(/\s+/)[0]?.toUpperCase() ?? '';
	const isReadStatement =
		!likelyWrite &&
		(upperFirstWord === 'SELECT' ||
			upperFirstWord === 'WITH' ||
			upperFirstWord === 'PRAGMA' ||
			upperFirstWord === 'EXPLAIN' ||
			upperFirstWord === 'VALUES' ||
			results.length > 0);

	if (isReadStatement && results.length > 0) {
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
				statementType: 'select',
				isEditable: false
			}
		});
		return;
	}

	if (likelyWrite) {
		commitSnapshot(snapshot);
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
			affectedRows,
			isEditable: false
		},
		schema: getSchema(),
		undoStatus: getUndoStatus()
	});
}

function handleProfileTable(id: string, tableName: string, sampleTopLimit = 5) {
	const database = ensureDb();
	const table = findTableOrThrow(tableName);
	const quotedTable = escapeIdent(tableName);
	const start = performance.now();

	const rowCount = table.rowCount;
	const colNames = table.columns.map((c) => c.name);
	const topLimit = Math.max(1, Math.min(10, Math.floor(sampleTopLimit)));

	let emptyRowCount = 0;
	let duplicateRowCount: number | null = 0;

	if (rowCount > 0 && colNames.length > 0) {
		const emptyCond = colNames
			.map((c) => {
				const q = escapeIdent(c);
				return `(${q} IS NULL OR TRIM(CAST(${q} AS TEXT)) = '')`;
			})
			.join(' AND ');
		const emptyRes = database.exec(`SELECT COUNT(*) FROM ${quotedTable} WHERE ${emptyCond};`);
		emptyRowCount = emptyRes.length > 0 ? Number(emptyRes[0].values[0][0]) : 0;

		if (colNames.length <= 45) {
			try {
				const allCols = colNames.map(escapeIdent).join(', ');
				const distinctRes = database.exec(
					`SELECT COUNT(*) FROM (SELECT DISTINCT ${allCols} FROM ${quotedTable});`
				);
				const distinctRows = distinctRes.length > 0 ? Number(distinctRes[0].values[0][0]) : rowCount;
				duplicateRowCount = Math.max(0, rowCount - distinctRows);
			} catch {
				duplicateRowCount = null;
			}
		} else {
			duplicateRowCount = null;
		}
	}

	let totalNullOrEmptyCells = 0;
	const columnProfiles: ColumnProfile[] = [];

	for (const col of table.columns) {
		const qCol = escapeIdent(col.name);

		if (rowCount === 0) {
			columnProfiles.push({
				name: col.name,
				type: col.type,
				isPrimaryKey: col.isPrimaryKey,
				totalCount: 0,
				nullCount: 0,
				emptyCount: 0,
				nonEmptyCount: 0,
				nullPercent: 0,
				distinctCount: 0,
				uniquePercent: 0,
				isAllUnique: false,
				topValues: []
			});
			continue;
		}

		const summaryRes = database.exec(`
			SELECT
				SUM(CASE WHEN ${qCol} IS NULL THEN 1 ELSE 0 END),
				SUM(CASE WHEN ${qCol} IS NOT NULL AND typeof(${qCol}) = 'text' AND TRIM(${qCol}) = '' THEN 1 ELSE 0 END),
				COUNT(DISTINCT CASE WHEN ${qCol} IS NOT NULL AND TRIM(CAST(${qCol} AS TEXT)) != '' THEN ${qCol} END),
				SUM(CASE WHEN typeof(${qCol}) IN ('integer', 'real') THEN 1 ELSE 0 END)
			FROM ${quotedTable};
		`);

		const sRow = summaryRes[0]?.values[0] ?? [0, 0, 0, 0];
		const nullCount = Number(sRow[0] ?? 0);
		const emptyCount = Number(sRow[1] ?? 0);
		const distinctCount = Number(sRow[2] ?? 0);
		const numericCount = Number(sRow[3] ?? 0);

		const missingCount = nullCount + emptyCount;
		const nonEmptyCount = Math.max(0, rowCount - missingCount);
		totalNullOrEmptyCells += missingCount;

		let numericStats: ColumnNumericStats | undefined;
		let textStats: ColumnTextStats | undefined;

		if (numericCount > 0 && (col.type === 'INTEGER' || col.type === 'REAL' || numericCount >= nonEmptyCount * 0.7)) {
			const numRes = database.exec(`
				SELECT
					MIN(${qCol}),
					MAX(${qCol}),
					AVG(${qCol}),
					SUM(${qCol})
				FROM ${quotedTable}
				WHERE typeof(${qCol}) IN ('integer', 'real');
			`);
			const nRow = numRes[0]?.values[0];
			if (nRow) {
				let median: number | null = null;
				if (numericCount > 0) {
					const offset = Math.floor((numericCount - 1) / 2);
					const take = numericCount % 2 === 0 ? 2 : 1;
					const medRes = database.exec(`
						SELECT ${qCol}
						FROM ${quotedTable}
						WHERE typeof(${qCol}) IN ('integer', 'real')
						ORDER BY ${qCol} ASC
						LIMIT ${take} OFFSET ${offset};
					`);
					if (medRes.length > 0 && medRes[0].values.length > 0) {
						const vals = medRes[0].values.map((r) => Number(r[0]));
						median =
							vals.length === 2
								? Number(((vals[0] + vals[1]) / 2).toFixed(4))
								: Number(vals[0].toFixed(4));
					}
				}

				numericStats = {
					min: Number(Number(nRow[0] ?? 0).toFixed(4)),
					max: Number(Number(nRow[1] ?? 0).toFixed(4)),
					avg: Number(Number(nRow[2] ?? 0).toFixed(4)),
					sum: Number(Number(nRow[3] ?? 0).toFixed(4)),
					median,
					numericCount
				};
			}
		}

		if (nonEmptyCount > 0 && !numericStats) {
			const txtRes = database.exec(`
				SELECT
					MIN(LENGTH(CAST(${qCol} AS TEXT))),
					MAX(LENGTH(CAST(${qCol} AS TEXT))),
					AVG(LENGTH(CAST(${qCol} AS TEXT))),
					SUM(CASE WHEN typeof(${qCol}) = 'text' AND ${qCol} != TRIM(${qCol}) THEN 1 ELSE 0 END)
				FROM ${quotedTable}
				WHERE ${qCol} IS NOT NULL AND TRIM(CAST(${qCol} AS TEXT)) != '';
			`);
			const tRow = txtRes[0]?.values[0];
			if (tRow) {
				textStats = {
					minLength: Number(tRow[0] ?? 0),
					maxLength: Number(tRow[1] ?? 0),
					avgLength: Number(Number(tRow[2] ?? 0).toFixed(1)),
					hasLeadingOrTrailingSpaces: Number(tRow[3] ?? 0)
				};
			}
		}

		const topRes = database.exec(`
			SELECT CAST(${qCol} AS TEXT) AS v, COUNT(*) AS c
			FROM ${quotedTable}
			WHERE ${qCol} IS NOT NULL AND TRIM(CAST(${qCol} AS TEXT)) != ''
			GROUP BY v
			ORDER BY c DESC, v ASC
			LIMIT ${topLimit};
		`);

		const topValues: TopValueItem[] =
			topRes.length > 0
				? topRes[0].values.map((r) => {
						const count = Number(r[1] ?? 0);
						return {
							value: String(r[0] ?? ''),
							count,
							percent: nonEmptyCount > 0 ? Number(((count / nonEmptyCount) * 100).toFixed(1)) : 0
						};
					})
				: [];

		columnProfiles.push({
			name: col.name,
			type: col.type,
			isPrimaryKey: col.isPrimaryKey,
			totalCount: rowCount,
			nullCount,
			emptyCount,
			nonEmptyCount,
			nullPercent: Number(((missingCount / rowCount) * 100).toFixed(1)),
			distinctCount,
			uniquePercent: nonEmptyCount > 0 ? Number(((distinctCount / nonEmptyCount) * 100).toFixed(1)) : 0,
			isAllUnique: nonEmptyCount > 0 && distinctCount === nonEmptyCount,
			numericStats,
			textStats,
			topValues
		});
	}

	const totalCells = rowCount * colNames.length;
	const completenessPercent =
		totalCells > 0 ? Number((((totalCells - totalNullOrEmptyCells) / totalCells) * 100).toFixed(1)) : 100;

	const executionMs = Number((performance.now() - start).toFixed(2));

	const profile: TableProfile = {
		tableName,
		rowCount,
		columnCount: colNames.length,
		duplicateRowCount,
		emptyRowCount,
		completenessPercent,
		executionMs,
		columns: columnProfiles
	};

	send({ id, type: 'TABLE_PROFILED', profile });
}

function rebuildTable(
	database: Database,
	tableName: string,
	newColumns: { name: string; type: string; expr: string }[]
) {
	const tempName = `__lds_tmp_${Date.now()}_${Math.floor(Math.random() * 10000)}`;
	const qOrig = escapeIdent(tableName);
	const qTemp = escapeIdent(tempName);

	const colDefs = newColumns.map((c) => `${escapeIdent(c.name)} ${c.type}`).join(', ');
	const insertCols = newColumns.map((c) => escapeIdent(c.name)).join(', ');
	const selectExprs = newColumns.map((c) => c.expr).join(', ');

	database.run('BEGIN TRANSACTION;');
	try {
		database.run(`CREATE TABLE ${qTemp} (${colDefs});`);
		database.run(`INSERT INTO ${qTemp} (${insertCols}) SELECT ${selectExprs} FROM ${qOrig};`);
		database.run(`DROP TABLE ${qOrig};`);
		database.run(`ALTER TABLE ${qTemp} RENAME TO ${qOrig};`);
		database.run('COMMIT;');
	} catch (err) {
		database.run('ROLLBACK;');
		try {
			database.run(`DROP TABLE IF EXISTS ${qTemp};`);
		} catch {
			// ignore cleanup failure
		}
		throw err;
	}
}

function describeCleanAction(action: CleanAction, tableName: string): string {
	switch (action.type) {
		case 'trim_whitespace':
			return `Trim whitespace (${tableName})`;
		case 'normalize_whitespace':
			return `Normalize spaces (${tableName})`;
		case 'remove_empty_rows':
			return `Remove empty rows (${tableName})`;
		case 'deduplicate':
			return `Deduplicate (${tableName})`;
		case 'fill_nulls':
			return `Fill empty cells (${tableName})`;
		case 'change_case':
			return `Change case: ${action.mode} (${tableName})`;
		case 'find_replace':
			return `Find & replace (${tableName})`;
		case 'split_column':
			return `Split column ${action.column} (${tableName})`;
	}
}

function applyCaseTransform(text: string, mode: CaseMode): string {
	if (mode === 'upper') return text.toLocaleUpperCase();
	if (mode === 'lower') return text.toLocaleLowerCase();
	return toTitleCase(text);
}

function handleCleanTable(id: string, tableName: string, action: CleanAction) {
	const database = ensureDb();
	const table = findTableOrThrow(tableName);

	const quotedTable = escapeIdent(tableName);
	const allColumns = table.columns.map((c) => c.name);
	let affectedRows = 0;
	let message = '';

	const snapshot = captureSnapshot(describeCleanAction(action, tableName));

	if (action.type === 'trim_whitespace') {
		const targetCols = action.column ? [action.column] : allColumns;
		for (const col of targetCols) {
			if (!allColumns.includes(col)) throw new Error(`Column "${col}" not found.`);
		}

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
	} else if (action.type === 'normalize_whitespace') {
		const targetCols = action.column ? [action.column] : allColumns;
		for (const col of targetCols) {
			if (!allColumns.includes(col)) throw new Error(`Column "${col}" not found.`);
		}

		database.run('BEGIN TRANSACTION;');
		try {
			for (const col of targetCols) {
				const qCol = escapeIdent(col);
				const readStmt = database.prepare(
					`SELECT rowid, ${qCol} FROM ${quotedTable} WHERE typeof(${qCol}) = 'text';`
				);
				const updateStmt = database.prepare(`UPDATE ${quotedTable} SET ${qCol} = ? WHERE rowid = ?;`);
				try {
					while (readStmt.step()) {
						const row = readStmt.get();
						const rowId = Number(row[0]);
						const original = String(row[1] ?? '');
						const normalized = original.replace(/\s+/g, ' ').trim();
						if (normalized !== original) {
							updateStmt.run([normalized, rowId]);
							affectedRows++;
						}
					}
				} finally {
					readStmt.free();
					updateStmt.free();
				}
			}
			database.run('COMMIT;');
		} catch (err) {
			database.run('ROLLBACK;');
			throw err;
		}
		message = `Normalized spacing in ${affectedRows} cell(s).`;
	} else if (action.type === 'remove_empty_rows') {
		const condition = allColumns
			.map((col) => {
				const qCol = escapeIdent(col);
				return `(${qCol} IS NULL OR TRIM(CAST(${qCol} AS TEXT)) = '')`;
			})
			.join(' AND ');

		database.run(`DELETE FROM ${quotedTable} WHERE ${condition};`);
		affectedRows = database.getRowsModified();
		message = `Removed ${affectedRows} empty row(s).`;
	} else if (action.type === 'deduplicate') {
		const keyCols =
			action.columns && action.columns.length > 0 ? action.columns : allColumns;
		for (const col of keyCols) {
			if (!allColumns.includes(col)) {
				throw new Error(`Column "${col}" not found.`);
			}
		}
		const groupCols = keyCols.map(escapeIdent).join(', ');
		database.run(
			`DELETE FROM ${quotedTable} WHERE rowid NOT IN (SELECT MIN(rowid) FROM ${quotedTable} GROUP BY ${groupCols});`
		);
		affectedRows = database.getRowsModified();
		const scopeLabel =
			action.columns && action.columns.length > 0 ? ` based on [${keyCols.join(', ')}]` : '';
		message = `Removed ${affectedRows} duplicate row(s)${scopeLabel}.`;
	} else if (action.type === 'fill_nulls') {
		const targetCols = action.column ? [action.column] : allColumns;
		for (const col of targetCols) {
			if (!allColumns.includes(col)) throw new Error(`Column "${col}" not found.`);
		}

		database.run('BEGIN TRANSACTION;');
		try {
			for (const col of targetCols) {
				const colInfo = table.columns.find((c) => c.name === col);
				const qCol = escapeIdent(col);
				const fillCast =
					colInfo && (colInfo.type === 'INTEGER' || colInfo.type === 'REAL')
						? castValueForType(action.value, colInfo.type)
						: action.value;
				database.run(
					`UPDATE ${quotedTable} SET ${qCol} = ? WHERE ${qCol} IS NULL OR TRIM(CAST(${qCol} AS TEXT)) = '';`,
					[fillCast]
				);
				affectedRows += database.getRowsModified();
			}
			database.run('COMMIT;');
		} catch (err) {
			database.run('ROLLBACK;');
			throw err;
		}
		message = `Filled ${affectedRows} empty cell(s) with "${action.value}".`;
	} else if (action.type === 'change_case') {
		const targetCols = action.column ? [action.column] : allColumns;
		for (const col of targetCols) {
			if (!allColumns.includes(col)) throw new Error(`Column "${col}" not found.`);
		}

		database.run('BEGIN TRANSACTION;');
		try {
			for (const col of targetCols) {
				const qCol = escapeIdent(col);
				const readStmt = database.prepare(
					`SELECT rowid, ${qCol} FROM ${quotedTable} WHERE typeof(${qCol}) = 'text';`
				);
				const updateStmt = database.prepare(`UPDATE ${quotedTable} SET ${qCol} = ? WHERE rowid = ?;`);
				try {
					while (readStmt.step()) {
						const row = readStmt.get();
						const rowId = Number(row[0]);
						const original = String(row[1] ?? '');
						const transformed = applyCaseTransform(original, action.mode);
						if (transformed !== original) {
							updateStmt.run([transformed, rowId]);
							affectedRows++;
						}
					}
				} finally {
					readStmt.free();
					updateStmt.free();
				}
			}
			database.run('COMMIT;');
		} catch (err) {
			database.run('ROLLBACK;');
			throw err;
		}
		message = `Updated letter case in ${affectedRows} cell(s).`;
	} else if (action.type === 'find_replace') {
		if (action.find === '') {
			throw new Error('Find text cannot be empty.');
		}
		const targetCols = action.column ? [action.column] : allColumns;
		for (const col of targetCols) {
			if (!allColumns.includes(col)) throw new Error(`Column "${col}" not found.`);
		}

		const caseSensitive = action.caseSensitive ?? false;
		const exactMatch = action.exactMatch ?? false;
		const findNeedle = caseSensitive ? action.find : action.find.toLowerCase();
		const pattern =
			!exactMatch && !caseSensitive ? new RegExp(escapeRegExp(action.find), 'gi') : null;

		database.run('BEGIN TRANSACTION;');
		try {
			for (const col of targetCols) {
				const qCol = escapeIdent(col);
				const readStmt = database.prepare(
					`SELECT rowid, ${qCol} FROM ${quotedTable} WHERE ${qCol} IS NOT NULL;`
				);
				const updateStmt = database.prepare(`UPDATE ${quotedTable} SET ${qCol} = ? WHERE rowid = ?;`);
				try {
					while (readStmt.step()) {
						const row = readStmt.get();
						const rowId = Number(row[0]);
						const original = String(row[1] ?? '');
						let next = original;

						if (exactMatch) {
							const candidate = caseSensitive ? original : original.toLowerCase();
							if (candidate === findNeedle) {
								next = action.replace;
							}
						} else if (caseSensitive) {
							next = original.split(action.find).join(action.replace);
						} else if (pattern) {
							next = original.replace(pattern, () => action.replace);
						}

						if (next !== original) {
							updateStmt.run([next === '' ? null : next, rowId]);
							affectedRows++;
						}
					}
				} finally {
					readStmt.free();
					updateStmt.free();
				}
			}
			database.run('COMMIT;');
		} catch (err) {
			database.run('ROLLBACK;');
			throw err;
		}
		message = `Replaced values in ${affectedRows} cell(s).`;
	} else if (action.type === 'split_column') {
		if (!allColumns.includes(action.column)) {
			throw new Error(`Column "${action.column}" not found.`);
		}
		if (action.delimiter === '') {
			throw new Error('Delimiter cannot be empty.');
		}
		const maxParts = Math.max(2, Math.min(6, Math.floor(action.maxParts ?? 2)));
		const keepOriginal = action.keepOriginal ?? true;
		const qSrc = escapeIdent(action.column);

		const readRes = database.exec(`SELECT rowid, ${qSrc} FROM ${quotedTable};`);
		const rawRows = readRes.length > 0 ? readRes[0].values : [];

		let detectedParts = 2;
		const splitRows: { rowId: number; parts: (string | null)[] }[] = [];

		for (const r of rawRows) {
			const rowId = Number(r[0]);
			const val = r[1] === null || r[1] === undefined ? '' : String(r[1]);
			const rawParts = val === '' ? [] : val.split(action.delimiter);
			let finalParts: string[];

			if (rawParts.length > maxParts) {
				finalParts = [
					...rawParts.slice(0, maxParts - 1),
					rawParts.slice(maxParts - 1).join(action.delimiter)
				];
			} else {
				finalParts = rawParts;
			}

			if (finalParts.length > detectedParts) {
				detectedParts = finalParts.length;
			}

			splitRows.push({
				rowId,
				parts: finalParts.map((p) => {
					const trimmed = p.trim();
					return trimmed === '' ? null : trimmed;
				})
			});
		}

		const partCount = Math.min(maxParts, Math.max(2, detectedParts));
		const existingNames = [...allColumns];
		const newColNames: string[] = [];
		for (let i = 1; i <= partCount; i++) {
			const name = makeUniqueColumnName(`${action.column}_part_${i}`, existingNames);
			existingNames.push(name);
			newColNames.push(name);
		}

		const tempName = `__lds_split_${Date.now()}_${Math.floor(Math.random() * 10000)}`;
		const qTemp = escapeIdent(tempName);

		const schemaEntries: { name: string; type: string; sourceCol?: string; partIdx?: number }[] = [];
		for (const col of table.columns) {
			if (col.name === action.column) {
				if (keepOriginal) {
					schemaEntries.push({ name: col.name, type: col.type, sourceCol: col.name });
				}
				newColNames.forEach((n, idx) => {
					schemaEntries.push({ name: n, type: 'TEXT', partIdx: idx });
				});
			} else {
				schemaEntries.push({ name: col.name, type: col.type, sourceCol: col.name });
			}
		}

		const colDefs = schemaEntries.map((c) => `${escapeIdent(c.name)} ${c.type}`).join(', ');
		const insertCols = schemaEntries.map((c) => escapeIdent(c.name)).join(', ');
		const placeholders = schemaEntries.map(() => '?').join(', ');

		const fullRowsRes = database.exec(`SELECT rowid, ${allColumns.map(escapeIdent).join(', ')} FROM ${quotedTable};`);
		const rowMap = new Map<number, SqlValue[]>();
		if (fullRowsRes.length > 0) {
			for (const row of fullRowsRes[0].values) {
				rowMap.set(Number(row[0]), row.slice(1));
			}
		}

		database.run('BEGIN TRANSACTION;');
		try {
			database.run(`CREATE TABLE ${qTemp} (${colDefs});`);
			const insertStmt = database.prepare(`INSERT INTO ${qTemp} (${insertCols}) VALUES (${placeholders});`);
			try {
				for (const item of splitRows) {
					const origRow = rowMap.get(item.rowId) ?? [];
					const values = schemaEntries.map((entry) => {
						if (entry.sourceCol !== undefined) {
							const idx = allColumns.indexOf(entry.sourceCol);
							return origRow[idx] ?? null;
						}
						const pIdx = entry.partIdx ?? 0;
						return item.parts[pIdx] ?? null;
					});
					insertStmt.run(values);
					affectedRows++;
				}
			} finally {
				insertStmt.free();
			}
			database.run(`DROP TABLE ${quotedTable};`);
			database.run(`ALTER TABLE ${qTemp} RENAME TO ${quotedTable};`);
			database.run('COMMIT;');
		} catch (err) {
			database.run('ROLLBACK;');
			try {
				database.run(`DROP TABLE IF EXISTS ${qTemp};`);
			} catch {
				// ignore
			}
			throw err;
		}
		message = `Split "${action.column}" into ${newColNames.length} column(s): ${newColNames.join(', ')}.`;
	}

	commitSnapshot(snapshot);

	send({
		id,
		type: 'TABLE_CLEANED',
		tableName,
		affectedRows,
		message,
		schema: getSchema(),
		undoStatus: getUndoStatus()
	});
}

function handleRenameTable(id: string, oldName: string, rawNewName: string) {
	const database = ensureDb();
	findTableOrThrow(oldName);
	const newName = sanitizeSingleTableName(rawNewName);

	if (oldName === newName) {
		throw new Error('New table name is the same as the current name.');
	}

	const existing = getSchema()
		.map((t) => t.name)
		.filter((n) => n !== oldName);
	if (existing.some((n) => n.toLowerCase() === newName.toLowerCase())) {
		throw new Error(`A table named "${newName}" already exists.`);
	}

	pushUndoSnapshot(`Rename table ${oldName} → ${newName}`);

	if (oldName.toLowerCase() === newName.toLowerCase()) {
		const tmpName = `__lds_ren_${Date.now()}`;
		database.run(`ALTER TABLE ${escapeIdent(oldName)} RENAME TO ${escapeIdent(tmpName)};`);
		database.run(`ALTER TABLE ${escapeIdent(tmpName)} RENAME TO ${escapeIdent(newName)};`);
	} else {
		database.run(`ALTER TABLE ${escapeIdent(oldName)} RENAME TO ${escapeIdent(newName)};`);
	}

	send({
		id,
		type: 'SCHEMA_UPDATED',
		schema: getSchema(),
		message: `Renamed table "${oldName}" to "${newName}".`,
		undoStatus: getUndoStatus(),
		renamedFrom: oldName,
		renamedTo: newName
	});
}

function handleDuplicateTable(id: string, tableName: string, rawNewName?: string) {
	const database = ensureDb();
	const table = findTableOrThrow(tableName);
	const existing = getSchema().map((t) => t.name);
	const newName = sanitizeTableName(rawNewName || `${tableName}_copy`, existing);

	pushUndoSnapshot(`Duplicate table ${tableName}`);

	const colDefs = table.columns.map((c) => `${escapeIdent(c.name)} ${c.type}`).join(', ');
	const cols = table.columns.map((c) => escapeIdent(c.name)).join(', ');

	database.run('BEGIN TRANSACTION;');
	try {
		database.run(`CREATE TABLE ${escapeIdent(newName)} (${colDefs});`);
		database.run(
			`INSERT INTO ${escapeIdent(newName)} (${cols}) SELECT ${cols} FROM ${escapeIdent(tableName)};`
		);
		database.run('COMMIT;');
	} catch (err) {
		database.run('ROLLBACK;');
		throw err;
	}

	send({
		id,
		type: 'SCHEMA_UPDATED',
		schema: getSchema(),
		message: `Duplicated "${tableName}" as "${newName}".`,
		undoStatus: getUndoStatus(),
		renamedTo: newName
	});
}

function handleRenameColumn(id: string, tableName: string, oldName: string, rawNewName: string) {
	const database = ensureDb();
	const table = findTableOrThrow(tableName);
	const newName = rawNewName.trim();
	if (!newName) throw new Error('New column name cannot be empty.');
	if (!table.columns.some((c) => c.name === oldName)) {
		throw new Error(`Column "${oldName}" not found.`);
	}
	if (oldName === newName) return;
	if (table.columns.some((c) => c.name !== oldName && c.name.toLowerCase() === newName.toLowerCase())) {
		throw new Error(`Column "${newName}" already exists.`);
	}

	const snapshot = captureSnapshot(`Rename column ${oldName} → ${newName}`);
	try {
		database.run(
			`ALTER TABLE ${escapeIdent(tableName)} RENAME COLUMN ${escapeIdent(oldName)} TO ${escapeIdent(newName)};`
		);
	} catch {
		rebuildTable(
			database,
			tableName,
			table.columns.map((c) => ({
				name: c.name === oldName ? newName : c.name,
				type: c.type,
				expr: escapeIdent(c.name)
			}))
		);
	}
	commitSnapshot(snapshot);

	send({
		id,
		type: 'SCHEMA_UPDATED',
		schema: getSchema(),
		message: `Renamed column "${oldName}" to "${newName}".`,
		undoStatus: getUndoStatus()
	});
}

function handleDropColumn(id: string, tableName: string, columnName: string) {
	const database = ensureDb();
	const table = findTableOrThrow(tableName);
	if (table.columns.length <= 1) {
		throw new Error('Cannot drop the last remaining column in a table.');
	}
	if (!table.columns.some((c) => c.name === columnName)) {
		throw new Error(`Column "${columnName}" not found.`);
	}

	const snapshot = captureSnapshot(`Drop column ${columnName}`);
	rebuildTable(
		database,
		tableName,
		table.columns
			.filter((c) => c.name !== columnName)
			.map((c) => ({
				name: c.name,
				type: c.type,
				expr: escapeIdent(c.name)
			}))
	);
	commitSnapshot(snapshot);

	send({
		id,
		type: 'SCHEMA_UPDATED',
		schema: getSchema(),
		message: `Dropped column "${columnName}" from "${tableName}".`,
		undoStatus: getUndoStatus()
	});
}

function handleCastColumn(
	id: string,
	tableName: string,
	columnName: string,
	targetType: TargetColumnType,
	stripFormatting = true
) {
	const database = ensureDb();
	const table = findTableOrThrow(tableName);
	if (!table.columns.some((c) => c.name === columnName)) {
		throw new Error(`Column "${columnName}" not found.`);
	}

	const snapshot = captureSnapshot(`Convert ${columnName} to ${targetType}`);
	const quotedTable = escapeIdent(tableName);
	const allColNames = table.columns.map((c) => c.name);
	const targetIdx = allColNames.indexOf(columnName);

	const readRes = database.exec(`SELECT ${allColNames.map(escapeIdent).join(', ')} FROM ${quotedTable};`);
	const rows = readRes.length > 0 ? readRes[0].values : [];

	let failedConversions = 0;
	const convertedRows: SqlValue[][] = rows.map((row) => {
		const copy = row.slice();
		const originalVal = copy[targetIdx];
		if (targetType === 'TEXT') {
			copy[targetIdx] = originalVal === null || originalVal === undefined ? null : String(originalVal);
		} else {
			const res = parseFlexibleNumber(originalVal, targetType, stripFormatting);
			if (!res.converted) failedConversions++;
			copy[targetIdx] = res.value;
		}
		return copy;
	});

	const tempName = `__lds_cast_${Date.now()}_${Math.floor(Math.random() * 10000)}`;
	const qTemp = escapeIdent(tempName);
	const colDefs = table.columns
		.map((c) => `${escapeIdent(c.name)} ${c.name === columnName ? targetType : c.type}`)
		.join(', ');
	const quotedCols = allColNames.map(escapeIdent).join(', ');
	const placeholders = allColNames.map(() => '?').join(', ');

	database.run('BEGIN TRANSACTION;');
	try {
		database.run(`CREATE TABLE ${qTemp} (${colDefs});`);
		const stmt = database.prepare(`INSERT INTO ${qTemp} (${quotedCols}) VALUES (${placeholders});`);
		try {
			for (const r of convertedRows) {
				stmt.run(r);
			}
		} finally {
			stmt.free();
		}
		database.run(`DROP TABLE ${quotedTable};`);
		database.run(`ALTER TABLE ${qTemp} RENAME TO ${quotedTable};`);
		database.run('COMMIT;');
	} catch (err) {
		database.run('ROLLBACK;');
		try {
			database.run(`DROP TABLE IF EXISTS ${qTemp};`);
		} catch {
			// ignore
		}
		throw err;
	}

	commitSnapshot(snapshot);

	const suffix =
		failedConversions > 0 ? ` (${failedConversions} non-numeric cell(s) set to NULL)` : '';
	send({
		id,
		type: 'SCHEMA_UPDATED',
		schema: getSchema(),
		message: `Converted "${columnName}" to ${targetType}${suffix}.`,
		undoStatus: getUndoStatus()
	});
}

function handleUpdateCell(
	id: string,
	tableName: string,
	rowId: number,
	column: string,
	rawValue: CellValue
) {
	const database = ensureDb();
	const table = findTableOrThrow(tableName);
	const colInfo = table.columns.find((c) => c.name === column);
	if (!colInfo) {
		throw new Error(`Column "${column}" not found.`);
	}

	let sqlVal: SqlValue = rawValue;
	if (rawValue === null || rawValue === '') {
		sqlVal = null;
	} else if (colInfo.type === 'INTEGER' || colInfo.type === 'REAL') {
		sqlVal = castValueForType(rawValue, colInfo.type);
	}

	const snapshot = captureSnapshot(`Edit cell ${tableName}.${column}`);
	database.run(
		`UPDATE ${escapeIdent(tableName)} SET ${escapeIdent(column)} = ? WHERE rowid = ?;`,
		[sqlVal, rowId]
	);
	const modified = database.getRowsModified();
	if (modified === 0) {
		throw new Error(`Row #${rowId} could not be updated.`);
	}

	commitSnapshot(snapshot);

	send({
		id,
		type: 'CELL_UPDATED',
		tableName,
		rowId,
		column,
		value: toDisplayCell(sqlVal),
		message: `Updated "${column}" in row ID ${rowId}.`,
		undoStatus: getUndoStatus()
	});
}

function handleDeleteRow(id: string, tableName: string, rowId: number) {
	const database = ensureDb();
	findTableOrThrow(tableName);

	const snapshot = captureSnapshot(`Delete row from ${tableName}`);
	database.run(`DELETE FROM ${escapeIdent(tableName)} WHERE rowid = ?;`, [rowId]);
	const modified = database.getRowsModified();
	if (modified === 0) {
		throw new Error(`Row ID ${rowId} not found.`);
	}
	commitSnapshot(snapshot);

	send({
		id,
		type: 'ROW_DELETED',
		tableName,
		rowId,
		schema: getSchema(),
		message: `Deleted 1 row from "${tableName}".`,
		undoStatus: getUndoStatus()
	});
}

function handleUndo(id: string) {
	if (!SQL) throw new Error('SQLite engine is not initialized yet.');
	const entry = undoStack.pop();
	if (!entry) {
		send({
			id,
			type: 'SCHEMA_UPDATED',
			schema: getSchema(),
			message: 'Nothing to undo.',
			undoStatus: getUndoStatus()
		});
		return;
	}

	if (db) {
		const currentSnap = db.export();
		if (currentSnap.byteLength <= MAX_UNDO_DB_BYTES) {
			redoStack.push({
				label: entry.label,
				snapshot: currentSnap.slice(),
				byteSize: currentSnap.byteLength
			});
			trimUndoStack(redoStack);
		}
		db.close();
	}

	db = new SQL.Database(entry.snapshot);
	send({
		id,
		type: 'SCHEMA_UPDATED',
		schema: getSchema(),
		message: `Undid: ${entry.label}`,
		undoStatus: getUndoStatus()
	});
}

function handleRedo(id: string) {
	if (!SQL) throw new Error('SQLite engine is not initialized yet.');
	const entry = redoStack.pop();
	if (!entry) {
		send({
			id,
			type: 'SCHEMA_UPDATED',
			schema: getSchema(),
			message: 'Nothing to redo.',
			undoStatus: getUndoStatus()
		});
		return;
	}

	if (db) {
		const currentSnap = db.export();
		if (currentSnap.byteLength <= MAX_UNDO_DB_BYTES) {
			undoStack.push({
				label: entry.label,
				snapshot: currentSnap.slice(),
				byteSize: currentSnap.byteLength
			});
			trimUndoStack(undoStack);
		}
		db.close();
	}

	db = new SQL.Database(entry.snapshot);
	send({
		id,
		type: 'SCHEMA_UPDATED',
		schema: getSchema(),
		message: `Redid: ${entry.label}`,
		undoStatus: getUndoStatus()
	});
}

function buildSqlDump(database: Database, targetTable?: string, exportAll?: boolean): string {
	const schema = getSchema();
	const tablesToDump =
		exportAll || !targetTable ? schema : schema.filter((t) => t.name === targetTable);

	if (tablesToDump.length === 0) {
		throw new Error('No tables available to export.');
	}

	const lines: string[] = [
		'-- Exported by Local Data Studio',
		`-- Generated at ${new Date().toISOString()}`,
		'BEGIN TRANSACTION;',
		''
	];

	for (const tbl of tablesToDump) {
		const ddlRes = database.exec(
			`SELECT sql FROM sqlite_master WHERE type = 'table' AND name = '${tbl.name.replace(/'/g, "''")}';`
		);
		const createStmt = ddlRes[0]?.values[0]?.[0];
		if (typeof createStmt === 'string' && createStmt.trim() !== '') {
			lines.push(`${createStmt.trim().replace(/;$/, '')};`);
		}

		const quotedTable = escapeIdent(tbl.name);
		const colNames = tbl.columns.map((c) => c.name);
		const quotedCols = colNames.map(escapeIdent).join(', ');
		const stmt = database.prepare(`SELECT ${quotedCols} FROM ${quotedTable};`);
		try {
			while (stmt.step()) {
				const row = stmt.get();
				const values = row.map(toSqlLiteral).join(', ');
				lines.push(`INSERT INTO ${quotedTable} (${quotedCols}) VALUES (${values});`);
			}
		} finally {
			stmt.free();
		}
		lines.push('');
	}

	lines.push('COMMIT;');
	return lines.join('\n');
}

function handleExport(
	id: string,
	format: ExportFormat,
	tableName?: string,
	sql?: string,
	customName?: string,
	exportAll?: boolean
) {
	const database = ensureDb();
	const baseName = sanitizeFileName(customName ?? tableName ?? 'export');
	const encoder = new TextEncoder();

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

	if (format === 'sql') {
		const dump = buildSqlDump(database, tableName, exportAll);
		const bytes = encoder.encode(dump);
		send(
			{
				id,
				type: 'EXPORT_READY',
				buffer: bytes.buffer,
				mimeType: 'application/sql;charset=utf-8',
				fileName: `${baseName}.sql`
			},
			[bytes.buffer]
		);
		return;
	}

	const query = sql?.trim() || (tableName ? `SELECT * FROM ${escapeIdent(tableName)};` : '');
	if (!query) {
		throw new Error('Specify a table or SQL query to export.');
	}

	const res = database.exec(query);
	const columns = res.length > 0 ? res[res.length - 1].columns : [];
	const rows = res.length > 0 ? res[res.length - 1].values.map((r) => r.map(toDisplayCell)) : [];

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
				obj[col] = row[i];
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
				clearUndoStacks();
				send({ id: req.id, type: 'READY', undoStatus: getUndoStatus() });
				break;
			}
			case 'LOAD_FILE': {
				await handleLoadFile(req.id, req.file, req.replaceDb, req.forceText);
				break;
			}
			case 'IMPORT_TEXT': {
				handleImportText(req.id, req.tableName, req.text, req.format, req.forceText);
				break;
			}
			case 'PREVIEW_TABLE': {
				handlePreviewTable(req.id, req.tableName, req.limit);
				break;
			}
			case 'QUERY': {
				handleQuery(req.id, req.sql);
				break;
			}
			case 'PROFILE_TABLE': {
				handleProfileTable(req.id, req.tableName, req.sampleTopLimit);
				break;
			}
			case 'CLEAN_TABLE': {
				handleCleanTable(req.id, req.tableName, req.action);
				break;
			}
			case 'RENAME_TABLE': {
				handleRenameTable(req.id, req.oldName, req.newName);
				break;
			}
			case 'DUPLICATE_TABLE': {
				handleDuplicateTable(req.id, req.tableName, req.newName);
				break;
			}
			case 'DROP_TABLE': {
				const database = ensureDb();
				pushUndoSnapshot(`Drop table ${req.tableName}`);
				database.run(`DROP TABLE IF EXISTS ${escapeIdent(req.tableName)};`);
				send({
					id: req.id,
					type: 'SCHEMA_UPDATED',
					schema: getSchema(),
					message: `Dropped table "${req.tableName}".`,
					undoStatus: getUndoStatus()
				});
				break;
			}
			case 'RENAME_COLUMN': {
				handleRenameColumn(req.id, req.tableName, req.oldName, req.newName);
				break;
			}
			case 'DROP_COLUMN': {
				handleDropColumn(req.id, req.tableName, req.columnName);
				break;
			}
			case 'CAST_COLUMN': {
				handleCastColumn(
					req.id,
					req.tableName,
					req.columnName,
					req.targetType,
					req.stripFormatting
				);
				break;
			}
			case 'UPDATE_CELL': {
				handleUpdateCell(req.id, req.tableName, req.rowId, req.column, req.value);
				break;
			}
			case 'DELETE_ROW': {
				handleDeleteRow(req.id, req.tableName, req.rowId);
				break;
			}
			case 'UNDO': {
				handleUndo(req.id);
				break;
			}
			case 'REDO': {
				handleRedo(req.id);
				break;
			}
			case 'RESET_DB': {
				if (db) db.close();
				if (SQL) db = new SQL.Database();
				clearUndoStacks();
				send({
					id: req.id,
					type: 'SCHEMA_UPDATED',
					schema: [],
					message: 'Workspace cleared.',
					undoStatus: getUndoStatus()
				});
				break;
			}
			case 'EXPORT_DATA': {
				handleExport(
					req.id,
					req.format,
					req.tableName,
					req.sql,
					req.fileName,
					req.exportAll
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
