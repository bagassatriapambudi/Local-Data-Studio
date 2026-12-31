export type CellValue = string | number | null;

export interface ColumnInfo {
	name: string;
	type: string;
	notNull: boolean;
	isPrimaryKey: boolean;
}

export interface TableSchema {
	name: string;
	rowCount: number;
	columns: ColumnInfo[];
	withoutRowId?: boolean;
}

export interface QueryResultData {
	columns: string[];
	rows: CellValue[][];
	rowCount: number;
	executionMs: number;
	statementType: 'select' | 'modify';
	affectedRows?: number;
}

export type CleanAction =
	| { type: 'trim_whitespace'; column?: string }
	| { type: 'remove_empty_rows' }
	| { type: 'deduplicate' }
	| { type: 'deduplicate_by_keys'; columns: string[]; keep: 'first' | 'last' }
	| { type: 'fill_nulls'; column?: string; value: string }
	| {
			type: 'find_replace';
			column?: string;
			find: string;
			replace: string;
			caseSensitive: boolean;
			useRegex: boolean;
			wholeCell: boolean;
	  }
	| { type: 'change_case'; column?: string; mode: 'upper' | 'lower' | 'title' }
	| { type: 'rename_column'; column: string; newName: string }
	| { type: 'drop_column'; column: string }
	| {
			type: 'cast_column';
			column: string;
			targetType: 'TEXT' | 'INTEGER' | 'REAL';
			invalidToNull: boolean;
	  }
	| {
			type: 'split_column';
			column: string;
			delimiter: string;
			maxParts: number;
			keepOriginal: boolean;
	  }
	| {
			type: 'merge_columns';
			columns: string[];
			separator: string;
			newName: string;
			dropSources: boolean;
	  };

export type ExportFormat = 'csv' | 'xlsx' | 'json' | 'sqlite';

export type SqliteImportMode = 'replace' | 'merge';

export type UndoSummary = Record<string, { count: number; latestLabel: string }>;

export interface ColumnNumericStats {
	count: number;
	min: number;
	max: number;
	mean: number;
	median: number;
	stdDev: number;
}

export interface ColumnTextStats {
	minLength: number;
	maxLength: number;
	avgLength: number;
	untrimmedCount: number;
}

export interface TopValueItem {
	value: string;
	count: number;
	percent: number;
}

export interface ColumnProfile {
	name: string;
	type: string;
	isPrimaryKey: boolean;
	totalRows: number;
	nullCount: number;
	emptyStringCount: number;
	missingCount: number;
	missingPercent: number;
	nonEmptyCount: number;
	distinctCount: number;
	uniquePercent: number;
	numericStats: ColumnNumericStats | null;
	textStats: ColumnTextStats | null;
	topValues: TopValueItem[];
	isConstant: boolean;
	isAllUnique: boolean;
}

export interface TableProfile {
	tableName: string;
	totalRows: number;
	totalColumns: number;
	duplicateRowCount: number | null;
	emptyRowCount: number;
	totalCells: number;
	totalMissingCells: number;
	completenessPercent: number;
	totalUntrimmedCells: number;
	withoutRowId: boolean;
	computedMs: number;
	columns: ColumnProfile[];
}

export type WorkerRequest =
	| { id: string; type: 'INIT'; wasmUrl: string }
	| {
			id: string;
			type: 'LOAD_FILE';
			file: File;
			sqliteMode?: SqliteImportMode;
			replaceDb?: boolean;
	  }
	| { id: string; type: 'QUERY'; sql: string }
	| { id: string; type: 'CLEAN_TABLE'; tableName: string; action: CleanAction }
	| { id: string; type: 'UNDO_CLEAN'; tableName: string }
	| { id: string; type: 'PROFILE_TABLE'; tableName: string }
	| { id: string; type: 'DROP_TABLE'; tableName: string }
	| { id: string; type: 'RESET_DB' }
	| {
			id: string;
			type: 'EXPORT_DATA';
			format: ExportFormat;
			tableName?: string;
			sql?: string;
			columns?: string[];
			rows?: CellValue[][];
			fileName?: string;
	  };

export type WorkerResponse =
	| { id: string; type: 'READY' }
	| {
			id: string;
			type: 'FILE_LOADED';
			fileName: string;
			importedTables: string[];
			schema: TableSchema[];
			message: string;
			undoSummary?: UndoSummary;
	  }
	| { id: string; type: 'QUERY_RESULT'; result: QueryResultData; schema?: TableSchema[] }
	| {
			id: string;
			type: 'TABLE_CLEANED';
			tableName: string;
			affectedRows: number;
			message: string;
			schema: TableSchema[];
			undoSummary: UndoSummary;
	  }
	| {
			id: string;
			type: 'CLEAN_UNDONE';
			tableName: string;
			restoredLabel: string;
			schema: TableSchema[];
			undoSummary: UndoSummary;
			message: string;
	  }
	| { id: string; type: 'TABLE_PROFILED'; profile: TableProfile }
	| {
			id: string;
			type: 'SCHEMA_UPDATED';
			schema: TableSchema[];
			message?: string;
			undoSummary?: UndoSummary;
	  }
	| {
			id: string;
			type: 'EXPORT_READY';
			buffer: ArrayBuffer;
			mimeType: string;
			fileName: string;
	  }
	| { id: string; type: 'ERROR'; error: string };
