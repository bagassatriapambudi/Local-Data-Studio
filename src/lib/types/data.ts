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
}

export interface QueryResultData {
	columns: string[];
	rows: CellValue[][];
	rowCount: number;
	executionMs: number;
	statementType: 'select' | 'modify';
	affectedRows?: number;
	rowIds?: number[];
	sourceTable?: string;
	isEditable?: boolean;
}

export interface UndoStatus {
	canUndo: boolean;
	canRedo: boolean;
	undoCount: number;
	redoCount: number;
	undoLabel: string | null;
	redoLabel: string | null;
	skippedReason?: string | null;
}

export interface TopValueItem {
	value: string;
	count: number;
	percent: number;
}

export interface ColumnNumericStats {
	min: number;
	max: number;
	avg: number;
	sum: number;
	median: number | null;
	numericCount: number;
}

export interface ColumnTextStats {
	minLength: number;
	maxLength: number;
	avgLength: number;
	hasLeadingOrTrailingSpaces: number;
}

export interface ColumnProfile {
	name: string;
	type: string;
	isPrimaryKey: boolean;
	totalCount: number;
	nullCount: number;
	emptyCount: number;
	nonEmptyCount: number;
	nullPercent: number;
	distinctCount: number;
	uniquePercent: number;
	isAllUnique: boolean;
	numericStats?: ColumnNumericStats;
	textStats?: ColumnTextStats;
	topValues: TopValueItem[];
}

export interface TableProfile {
	tableName: string;
	rowCount: number;
	columnCount: number;
	duplicateRowCount: number | null;
	emptyRowCount: number;
	completenessPercent: number;
	executionMs: number;
	columns: ColumnProfile[];
}

export type CaseMode = 'upper' | 'lower' | 'title';
export type TargetColumnType = 'TEXT' | 'INTEGER' | 'REAL';
export type PasteImportFormat = 'auto' | 'csv' | 'tsv' | 'json';

export type CleanAction =
	| { type: 'trim_whitespace'; column?: string }
	| { type: 'normalize_whitespace'; column?: string }
	| { type: 'remove_empty_rows' }
	| { type: 'deduplicate'; columns?: string[] }
	| { type: 'fill_nulls'; column?: string; value: string }
	| { type: 'change_case'; column?: string; mode: CaseMode }
	| {
			type: 'find_replace';
			column?: string;
			find: string;
			replace: string;
			caseSensitive?: boolean;
			exactMatch?: boolean;
	  }
	| {
			type: 'split_column';
			column: string;
			delimiter: string;
			maxParts?: number;
			keepOriginal?: boolean;
	  };

export type ExportFormat = 'csv' | 'xlsx' | 'json' | 'sqlite' | 'sql';

export type WorkerRequest =
	| { id: string; type: 'INIT'; wasmUrl: string }
	| { id: string; type: 'LOAD_FILE'; file: File; replaceDb?: boolean; forceText?: boolean }
	| {
			id: string;
			type: 'IMPORT_TEXT';
			tableName: string;
			text: string;
			format?: PasteImportFormat;
			forceText?: boolean;
	  }
	| { id: string; type: 'PREVIEW_TABLE'; tableName: string; limit?: number }
	| { id: string; type: 'QUERY'; sql: string }
	| { id: string; type: 'PROFILE_TABLE'; tableName: string; sampleTopLimit?: number }
	| { id: string; type: 'CLEAN_TABLE'; tableName: string; action: CleanAction }
	| { id: string; type: 'RENAME_TABLE'; oldName: string; newName: string }
	| { id: string; type: 'DUPLICATE_TABLE'; tableName: string; newName?: string }
	| { id: string; type: 'DROP_TABLE'; tableName: string }
	| { id: string; type: 'RENAME_COLUMN'; tableName: string; oldName: string; newName: string }
	| { id: string; type: 'DROP_COLUMN'; tableName: string; columnName: string }
	| {
			id: string;
			type: 'CAST_COLUMN';
			tableName: string;
			columnName: string;
			targetType: TargetColumnType;
			stripFormatting?: boolean;
	  }
	| {
			id: string;
			type: 'UPDATE_CELL';
			tableName: string;
			rowId: number;
			column: string;
			value: CellValue;
	  }
	| { id: string; type: 'DELETE_ROW'; tableName: string; rowId: number }
	| { id: string; type: 'UNDO' }
	| { id: string; type: 'REDO' }
	| { id: string; type: 'RESET_DB' }
	| {
			id: string;
			type: 'EXPORT_DATA';
			format: ExportFormat;
			tableName?: string;
			sql?: string;
			fileName?: string;
			exportAll?: boolean;
	  };

export type WorkerResponse =
	| { id: string; type: 'READY'; undoStatus: UndoStatus }
	| {
			id: string;
			type: 'FILE_LOADED';
			fileName: string;
			importedTables: string[];
			schema: TableSchema[];
			message: string;
			undoStatus: UndoStatus;
	  }
	| {
			id: string;
			type: 'QUERY_RESULT';
			result: QueryResultData;
			schema?: TableSchema[];
			undoStatus?: UndoStatus;
	  }
	| {
			id: string;
			type: 'TABLE_PROFILED';
			profile: TableProfile;
	  }
	| {
			id: string;
			type: 'TABLE_CLEANED';
			tableName: string;
			affectedRows: number;
			message: string;
			schema: TableSchema[];
			undoStatus: UndoStatus;
	  }
	| {
			id: string;
			type: 'CELL_UPDATED';
			tableName: string;
			rowId: number;
			column: string;
			value: CellValue;
			message: string;
			undoStatus: UndoStatus;
	  }
	| {
			id: string;
			type: 'ROW_DELETED';
			tableName: string;
			rowId: number;
			schema: TableSchema[];
			message: string;
			undoStatus: UndoStatus;
	  }
	| {
			id: string;
			type: 'SCHEMA_UPDATED';
			schema: TableSchema[];
			message?: string;
			undoStatus: UndoStatus;
			renamedFrom?: string;
			renamedTo?: string;
	  }
	| {
			id: string;
			type: 'EXPORT_READY';
			buffer: ArrayBuffer;
			mimeType: string;
			fileName: string;
	  }
	| { id: string; type: 'ERROR'; error: string };
