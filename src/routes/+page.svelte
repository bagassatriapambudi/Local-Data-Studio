<script lang="ts">
	import { onMount, onDestroy, untrack } from 'svelte';
	import type {
		CaseMode,
		CellValue,
		CleanAction,
		ExportFormat,
		PasteImportFormat,
		QueryResultData,
		TableProfile,
		TableSchema,
		TargetColumnType,
		UndoStatus,
		WorkerRequest,
		WorkerResponse
	} from '../lib/types/data';
	import VirtualTable from '../lib/components/VirtualTable.svelte';
	import DataProfiler from '../lib/components/DataProfiler.svelte';
	import ChartBuilder from '../lib/components/ChartBuilder.svelte';
	import { beforeNavigate, goto } from '$app/navigation';
	import { page } from '$app/state';

	type WorkspaceTab = 'data' | 'profile' | 'sql' | 'chart';
	type ToolPanelTab = 'replace' | 'text' | 'split' | 'dedupe' | 'columns';
	type ChartSourceMode = 'table' | 'sql';
	type StatusTone = 'info' | 'success' | 'error';

	interface PendingMeta {
		kind:
			| 'init'
			| 'load'
			| 'import_text'
			| 'preview'
			| 'query'
			| 'profile'
			| 'clean'
			| 'rename_table'
			| 'duplicate_table'
			| 'drop'
			| 'rename_column'
			| 'drop_column'
			| 'cast_column'
			| 'update_cell'
			| 'delete_row'
			| 'undo'
			| 'redo'
			| 'reset'
			| 'export';
		tableName?: string;
		autoPreview?: boolean;
		silent?: boolean;
		historySql?: string;
	}

	interface SavedQueryItem {
		id: string;
		name: string;
		sql: string;
		createdAt: number;
	}

	interface HistoryQueryItem {
		sql: string;
		executedAt: number;
	}

	const PREVIEW_LIMIT = 5000;
	const HISTORY_STORAGE_KEY = 'lds_sql_history_v1';
	const SAVED_STORAGE_KEY = 'lds_sql_saved_v1';
	const MAX_HISTORY_ITEMS = 20;

	const SQL_KEYWORDS = new Set([
		'SELECT',
		'DISTINCT',
		'FROM',
		'WHERE',
		'AND',
		'OR',
		'ON',
		'AS',
		'JOIN',
		'INNER',
		'LEFT',
		'RIGHT',
		'FULL',
		'CROSS',
		'OUTER',
		'GROUP',
		'BY',
		'ORDER',
		'HAVING',
		'LIMIT',
		'OFFSET',
		'UNION',
		'ALL',
		'INSERT',
		'INTO',
		'VALUES',
		'UPDATE',
		'SET',
		'DELETE',
		'CREATE',
		'TABLE',
		'DROP',
		'ALTER',
		'RENAME',
		'TO',
		'COLUMN',
		'CASE',
		'WHEN',
		'THEN',
		'ELSE',
		'END',
		'IS',
		'NOT',
		'NULL',
		'IN',
		'LIKE',
		'BETWEEN',
		'EXISTS',
		'ASC',
		'DESC',
		'WITH',
		'COUNT',
		'SUM',
		'AVG',
		'MIN',
		'MAX',
		'CAST',
		'COALESCE',
		'TRIM',
		'PRAGMA',
		'EXPLAIN'
	]);

	const DELIMITER_PRESETS = [
		{ id: 'comma', label: 'Comma (,)', value: ',' },
		{ id: 'space', label: 'Space', value: ' ' },
		{ id: 'hyphen', label: 'Hyphen (-)', value: '-' },
		{ id: 'slash', label: 'Slash (/)', value: '/' },
		{ id: 'pipe', label: 'Pipe (|)', value: '|' },
		{ id: 'semicolon', label: 'Semicolon (;)', value: ';' },
		{ id: 'custom', label: 'Custom', value: '' }
	];

	let worker: Worker | null = null;
	let isReady = $state(false);
	let busyCount = $state(0);
	let isBusy = $derived(busyCount > 0);
	let isDragging = $state(false);
	let importForceText = $state(false);

	let schema = $state<TableSchema[]>([]);
	let selectedTable = $state<string | null>(null);
	let expandedTables = $state<Record<string, boolean>>({});
	let fullPreviewTables = $state<Record<string, boolean>>({});
	let activeTab = $state<WorkspaceTab>('data');
	let confirmDropTableName = $state<string | null>(null);

	// Separate active table preview (editable via rowid) from custom SQL query results
	let tableResult = $state<QueryResultData | null>(null);
	let tableProfile = $state<TableProfile | null>(null);
	let isProfiling = $state(false);

	let sqlText = $state('');
	let sqlTextareaEl: HTMLTextAreaElement | undefined = $state();
	let sqlResult = $state<QueryResultData | null>(null);
	let queryError = $state<string | null>(null);
	let queryHistory = $state<HistoryQueryItem[]>([]);
	let savedQueries = $state<SavedQueryItem[]>([]);
	let showSqlPanel = $state<'history' | 'saved' | null>(null);
	let saveQueryName = $state('');
	let showSaveQueryInput = $state(false);

	// Chart Builder coordination
	let chartSource = $state<ChartSourceMode>('table');
	let chartPreset = $state<{ colName: string; nonce: number } | null>(null);
	let chartPresetCounter = 0;

	// External filter bridge from DataProfiler -> VirtualTable
	let tableExternalFilter = $state<{ colName: string; query: string; nonce: number } | null>(null);
	let externalFilterCounter = 0;

	// Undo / Redo state synced from worker
	let undoStatus = $state<UndoStatus>({
		canUndo: false,
		canRedo: false,
		undoCount: 0,
		redoCount: 0,
		undoLabel: null,
		redoLabel: null,
		skippedReason: null
	});

	// Quick Clean & Advanced Transform Tools state
	let fillColumn = $state<string>('');
	let fillValue = $state<string>('0');
	let showAdvancedTools = $state(false);
	let activeToolTab = $state<ToolPanelTab>('replace');

	// Find & Replace inputs
	let frColumn = $state('');
	let frFind = $state('');
	let frReplace = $state('');
	let frCaseSensitive = $state(false);
	let frExactMatch = $state(false);

	// Change Case & Whitespace inputs
	let textToolColumn = $state('');
	let textCaseMode = $state<CaseMode>('title');

	// Split Column inputs
	let splitColumn = $state('');
	let splitPreset = $state('comma');
	let splitCustomDelimiter = $state(':');
	let splitMaxParts = $state(2);
	let splitKeepOriginal = $state(true);

	// Deduplicate by selected key columns
	let dedupeSelectedCols = $state<Record<string, boolean>>({});

	// Manage Columns inputs
	let manageColumn = $state('');
	let renameColDraft = $state('');
	let castTargetType = $state<TargetColumnType>('TEXT');
	let castStripFormatting = $state(true);
	let confirmDropColumn = $state(false);

	// Export SQL dropdown
	let showExportSqlMenu = $state(false);

	// Paste Data Modal
	let showPasteModal = $state(false);
	let pasteTableName = $state('pasted_data');
	let pasteFormat = $state<PasteImportFormat>('auto');
	let pasteForceText = $state(false);
	let pasteContent = $state('');

	// Rename Table Modal
	let renameTableModalTarget = $state<string | null>(null);
	let renameTableDraft = $state('');

	// Leave confirmation modal
	let showLeaveModal = $state(false);
	let pendingTarget = $state<URL | null>(null);
	let bypassLeaveGuard = false;

	// Notification Toast
	let statusBanner = $state<{ tone: StatusTone; text: string } | null>(null);
	let statusTimer: ReturnType<typeof setTimeout> | undefined;

	// Track non-reactive worker request metadata
	const pendingMeta: Record<string, PendingMeta> = {};

	let activeTableSchema = $derived(schema.find((t) => t.name === selectedTable) ?? null);
	let activeSplitDelimiter = $derived(
		splitPreset === 'custom'
			? splitCustomDelimiter
			: (DELIMITER_PRESETS.find((d) => d.id === splitPreset)?.value ?? ',')
	);
	let selectedDedupeColumns = $derived(
		activeTableSchema
			? activeTableSchema.columns.filter((c) => dedupeSelectedCols[c.name]).map((c) => c.name)
			: []
	);
	let activeChartData = $derived.by(() => {
		if (chartSource === 'sql' && sqlResult && sqlResult.columns.length > 0) {
			return {
				columns: sqlResult.columns,
				rows: sqlResult.rows,
				title: 'sql_query_result'
			};
		}
		if (tableResult && tableResult.columns.length > 0) {
			return {
				columns: tableResult.columns,
				rows: tableResult.rows,
				title: selectedTable ?? 'chart'
			};
		}
		if (sqlResult && sqlResult.columns.length > 0) {
			return {
				columns: sqlResult.columns,
				rows: sqlResult.rows,
				title: 'sql_query_result'
			};
		}
		return null;
	});

	function notify(tone: StatusTone, text: string) {
		statusBanner = { tone, text };
		if (statusTimer) clearTimeout(statusTimer);
		if (tone !== 'error') {
			statusTimer = setTimeout(() => {
				statusBanner = null;
			}, 4500);
		}
	}

	function escapeIdent(name: string): string {
		return `"${name.replace(/"/g, '""')}"`;
	}

	function loadPersistedSqlLists() {
		try {
			const rawHistory = localStorage.getItem(HISTORY_STORAGE_KEY);
			if (rawHistory) {
				const parsed = JSON.parse(rawHistory) as unknown;
				if (Array.isArray(parsed)) {
					queryHistory = parsed
						.filter(
							(item): item is HistoryQueryItem =>
								Boolean(item) &&
								typeof item === 'object' &&
								typeof (item as HistoryQueryItem).sql === 'string' &&
								typeof (item as HistoryQueryItem).executedAt === 'number'
						)
						.slice(0, MAX_HISTORY_ITEMS);
				}
			}
		} catch {
			// Ignore storage read failures
		}

		try {
			const rawSaved = localStorage.getItem(SAVED_STORAGE_KEY);
			if (rawSaved) {
				const parsed = JSON.parse(rawSaved) as unknown;
				if (Array.isArray(parsed)) {
					savedQueries = parsed.filter(
						(item): item is SavedQueryItem =>
							Boolean(item) &&
							typeof item === 'object' &&
							typeof (item as SavedQueryItem).id === 'string' &&
							typeof (item as SavedQueryItem).name === 'string' &&
							typeof (item as SavedQueryItem).sql === 'string'
					);
				}
			}
		} catch {
			// Ignore storage read failures
		}
	}

	function recordQueryHistory(sql: string) {
		const trimmed = sql.trim();
		if (!trimmed) return;
		const next = [
			{ sql: trimmed, executedAt: Date.now() },
			...queryHistory.filter((item) => item.sql !== trimmed)
		].slice(0, MAX_HISTORY_ITEMS);
		queryHistory = next;
		try {
			localStorage.setItem(HISTORY_STORAGE_KEY, JSON.stringify(next));
		} catch {
			// Ignore storage quota errors
		}
	}

	function clearQueryHistory() {
		queryHistory = [];
		try {
			localStorage.removeItem(HISTORY_STORAGE_KEY);
		} catch {
			// Ignore
		}
		notify('info', 'Query history cleared.');
	}

	function saveCurrentQuery() {
		const sql = sqlText.trim();
		const name = saveQueryName.trim();
		if (!sql) {
			notify('error', 'Write a SQL query before saving.');
			return;
		}
		if (!name) {
			notify('error', 'Enter a short name for this saved query.');
			return;
		}
		const item: SavedQueryItem = {
			id: crypto.randomUUID(),
			name,
			sql,
			createdAt: Date.now()
		};
		const next = [item, ...savedQueries];
		savedQueries = next;
		saveQueryName = '';
		showSaveQueryInput = false;
		showSqlPanel = 'saved';
		try {
			localStorage.setItem(SAVED_STORAGE_KEY, JSON.stringify(next));
		} catch {
			// Ignore
		}
		notify('success', `Saved query "${name}".`);
	}

	function deleteSavedQuery(id: string) {
		const next = savedQueries.filter((item) => item.id !== id);
		savedQueries = next;
		try {
			localStorage.setItem(SAVED_STORAGE_KEY, JSON.stringify(next));
		} catch {
			// Ignore
		}
	}

	function loadQueryIntoEditor(sql: string, autoRun = false) {
		sqlText = sql;
		activeTab = 'sql';
		if (autoRun) {
			runSqlQuery(sql);
		}
	}

	function syncToolColumns(cols: TableSchema['columns']) {
		if (cols.length === 0) {
			fillColumn = '';
			frColumn = '';
			textToolColumn = '';
			splitColumn = '';
			manageColumn = '';
			renameColDraft = '';
			if (Object.keys(dedupeSelectedCols).length > 0) {
				dedupeSelectedCols = {};
			}
			confirmDropColumn = false;
			return;
		}

		const colNames = cols.map((c) => c.name);
		if (fillColumn && !colNames.includes(fillColumn)) fillColumn = '';
		if (frColumn && !colNames.includes(frColumn)) frColumn = '';
		if (textToolColumn && !colNames.includes(textToolColumn)) textToolColumn = '';

		if (!colNames.includes(splitColumn)) {
			splitColumn = cols.find((c) => c.type === 'TEXT')?.name ?? cols[0].name;
		}

		if (!colNames.includes(manageColumn)) {
			manageColumn = cols[0].name;
			renameColDraft = cols[0].name;
			castTargetType = normalizeTargetType(cols[0].type);
			confirmDropColumn = false;
		} else {
			const currentCol = cols.find((c) => c.name === manageColumn);
			if (currentCol) {
				renameColDraft = currentCol.name;
				castTargetType = normalizeTargetType(currentCol.type);
			}
		}

		const nextDedupe: Record<string, boolean> = {};
		for (const c of colNames) {
			if (dedupeSelectedCols[c]) nextDedupe[c] = true;
		}
		if (Object.keys(dedupeSelectedCols).length !== Object.keys(nextDedupe).length) {
			dedupeSelectedCols = nextDedupe;
		}
	}

	function normalizeTargetType(rawType: string): TargetColumnType {
		const upper = rawType.toUpperCase();
		if (upper.includes('INT')) return 'INTEGER';
		if (upper.includes('REAL') || upper.includes('FLOAT') || upper.includes('DOUBLE') || upper.includes('NUM')) {
			return 'REAL';
		}
		return 'TEXT';
	}

	$effect(() => {
		const cols = activeTableSchema?.columns ?? [];
		const hasTable = Boolean(activeTableSchema?.name);
		untrack(() => {
			if (hasTable || cols.length === 0) {
				syncToolColumns(cols);
			}
		});
	});

	function sendToWorker(payload: WorkerRequest, meta: PendingMeta) {
		if (!worker) return;
		pendingMeta[payload.id] = meta;
		busyCount++;
		worker.postMessage(payload);
	}

	function requestTablePreview(tableName: string, full?: boolean) {
		const useFull = full ?? Boolean(fullPreviewTables[tableName]);
		sendToWorker(
			{
				id: crypto.randomUUID(),
				type: 'PREVIEW_TABLE',
				tableName,
				limit: useFull ? undefined : PREVIEW_LIMIT
			},
			{ kind: 'preview', tableName }
		);
	}

	function requestTableProfile(tableName: string) {
		isProfiling = true;
		sendToWorker(
			{
				id: crypto.randomUUID(),
				type: 'PROFILE_TABLE',
				tableName,
				sampleTopLimit: 5
			},
			{ kind: 'profile', tableName }
		);
	}

	function runSqlQuery(sql: string, trackHistory = true) {
		const trimmed = sql.trim();
		if (!trimmed) return;
		queryError = null;
		sendToWorker(
			{ id: crypto.randomUUID(), type: 'QUERY', sql: trimmed },
			{ kind: 'query', historySql: trackHistory ? trimmed : undefined }
		);
	}

	function selectTable(tableName: string, switchToData = false) {
		selectedTable = tableName;
		expandedTables = { ...expandedTables, [tableName]: true };
		confirmDropTableName = null;
		confirmDropColumn = false;
		fillColumn = '';

		const isFull = Boolean(fullPreviewTables[tableName]);
		if (!sqlText.trim() || sqlText.startsWith('SELECT * FROM "')) {
			sqlText = isFull
				? `SELECT * FROM ${escapeIdent(tableName)};`
				: `SELECT * FROM ${escapeIdent(tableName)} LIMIT ${PREVIEW_LIMIT};`;
		}

		if (switchToData) {
			activeTab = 'data';
		}

		requestTablePreview(tableName, isFull);

		if (activeTab === 'profile') {
			requestTableProfile(tableName);
		} else if (tableProfile && tableProfile.tableName !== tableName) {
			tableProfile = null;
		}
	}

	function loadFullTable() {
		if (!selectedTable) return;
		fullPreviewTables = { ...fullPreviewTables, [selectedTable]: true };
		requestTablePreview(selectedTable, true);
	}

	function switchTab(next: WorkspaceTab) {
		activeTab = next;
		showExportSqlMenu = false;
		if (next === 'profile' && selectedTable) {
			if (!tableProfile || tableProfile.tableName !== selectedTable) {
				requestTableProfile(selectedTable);
			}
		}
	}

	onMount(() => {
		loadPersistedSqlLists();

		worker = new Worker(new URL('../lib/workers/data.worker.ts', import.meta.url), {
			type: 'module'
		});

		worker.onmessage = (e: MessageEvent<WorkerResponse>) => {
			const msg = e.data;
			const meta = pendingMeta[msg.id];
			delete pendingMeta[msg.id];
			busyCount = Math.max(0, busyCount - 1);

			if (msg.type === 'READY') {
				isReady = true;
				undoStatus = msg.undoStatus;
				return;
			}

			if (msg.type === 'ERROR') {
				if (meta?.kind === 'query') {
					queryError = msg.error;
				}
				if (meta?.kind === 'profile') {
					isProfiling = false;
				}
				notify('error', msg.error);
				return;
			}

			if (msg.type === 'FILE_LOADED') {
				schema = msg.schema;
				undoStatus = msg.undoStatus;
				if (!meta?.silent) {
					notify('success', msg.message);
				}
				if (meta?.autoPreview !== false && msg.importedTables.length > 0) {
					const target = msg.importedTables[0];
					chartSource = 'table';
					selectTable(target, true);
				}
				return;
			}

			if (msg.type === 'QUERY_RESULT') {
				if (meta?.kind === 'preview') {
					tableResult = msg.result;
					return;
				}

				sqlResult = msg.result;
				queryError = null;
				if (meta?.historySql) {
					recordQueryHistory(meta.historySql);
				}
				if (msg.schema) {
					schema = msg.schema;
				}
				if (msg.undoStatus) {
					undoStatus = msg.undoStatus;
				}
				if (msg.result.statementType === 'modify') {
					if (msg.result.columns.length === 0) {
						notify(
							'info',
							`Executed in ${msg.result.executionMs} ms — ${msg.result.affectedRows ?? 0} row(s) affected.`
						);
					}
					if (selectedTable && schema.some((t) => t.name === selectedTable)) {
						requestTablePreview(selectedTable);
						tableProfile = null;
					} else if (schema.length > 0) {
						selectTable(schema[0].name, false);
					} else {
						selectedTable = null;
						tableResult = null;
						tableProfile = null;
					}
				}
				return;
			}

			if (msg.type === 'TABLE_PROFILED') {
				isProfiling = false;
				if (selectedTable === msg.profile.tableName) {
					tableProfile = msg.profile;
				}
				return;
			}

			if (msg.type === 'TABLE_CLEANED') {
				schema = msg.schema;
				undoStatus = msg.undoStatus;
				notify('success', msg.message);
				if (selectedTable === msg.tableName) {
					requestTablePreview(msg.tableName);
					if (activeTab === 'profile') {
						requestTableProfile(msg.tableName);
					} else {
						tableProfile = null;
					}
				}
				return;
			}

			if (msg.type === 'CELL_UPDATED') {
				undoStatus = msg.undoStatus;
				if (
					tableResult &&
					tableResult.sourceTable === msg.tableName &&
					tableResult.rowIds
				) {
					const rIdx = tableResult.rowIds.indexOf(msg.rowId);
					const cIdx = tableResult.columns.indexOf(msg.column);
					if (rIdx !== -1 && cIdx !== -1) {
						const updatedRows = tableResult.rows.map((row, idx) => {
							if (idx !== rIdx) return row;
							const copy = row.slice();
							copy[cIdx] = msg.value;
							return copy;
						});
						tableResult = {
							...tableResult,
							rows: updatedRows
						};
					}
				}
				tableProfile = null;
				notify('success', msg.message);
				return;
			}

			if (msg.type === 'ROW_DELETED') {
				schema = msg.schema;
				undoStatus = msg.undoStatus;
				if (
					tableResult &&
					tableResult.sourceTable === msg.tableName &&
					tableResult.rowIds
				) {
					const rIdx = tableResult.rowIds.indexOf(msg.rowId);
					if (rIdx !== -1) {
						const nextRows = tableResult.rows.filter((_, idx) => idx !== rIdx);
						const nextRowIds = tableResult.rowIds.filter((_, idx) => idx !== rIdx);
						tableResult = {
							...tableResult,
							rows: nextRows,
							rowIds: nextRowIds,
							rowCount: nextRows.length
						};
					}
				}
				tableProfile = null;
				notify('success', msg.message);
				return;
			}

			if (msg.type === 'SCHEMA_UPDATED') {
				schema = msg.schema;
				undoStatus = msg.undoStatus;
				confirmDropTableName = null;
				confirmDropColumn = false;

				if (msg.message) {
					notify('info', msg.message);
				}

				if (schema.length === 0) {
					selectedTable = null;
					tableResult = null;
					tableProfile = null;
					sqlResult = null;
					sqlText = '';
					queryError = null;
					fullPreviewTables = {};
					expandedTables = {};
					return;
				}

				if (msg.renamedFrom && msg.renamedTo) {
					const nextExpanded = { ...expandedTables };
					if (nextExpanded[msg.renamedFrom] !== undefined) {
						nextExpanded[msg.renamedTo] = nextExpanded[msg.renamedFrom];
						delete nextExpanded[msg.renamedFrom];
						expandedTables = nextExpanded;
					}
					const nextFull = { ...fullPreviewTables };
					if (nextFull[msg.renamedFrom]) {
						nextFull[msg.renamedTo] = true;
						delete nextFull[msg.renamedFrom];
						fullPreviewTables = nextFull;
					}
					if (selectedTable === msg.renamedFrom) {
						selectedTable = msg.renamedTo;
						requestTablePreview(msg.renamedTo);
						if (activeTab === 'profile') {
							requestTableProfile(msg.renamedTo);
						} else {
							tableProfile = null;
						}
						return;
					}
				} else if (msg.renamedTo && schema.some((t) => t.name === msg.renamedTo)) {
					selectTable(msg.renamedTo, activeTab === 'data');
					return;
				}

				if (!selectedTable || !schema.some((t) => t.name === selectedTable)) {
					selectTable(schema[0].name, false);
				} else {
					requestTablePreview(selectedTable);
					if (activeTab === 'profile') {
						requestTableProfile(selectedTable);
					} else {
						tableProfile = null;
					}
				}
				return;
			}

			if (msg.type === 'EXPORT_READY') {
				const blob = new Blob([msg.buffer], { type: msg.mimeType });
				const url = URL.createObjectURL(blob);
				const a = document.createElement('a');
				a.href = url;
				a.download = msg.fileName;
				a.click();
				setTimeout(() => URL.revokeObjectURL(url), 1000);
				notify('success', `Exported ${msg.fileName}`);
			}
		};

		const wasmUrl = new URL('/sql-wasm.wasm', window.location.origin).href;
		sendToWorker({ id: crypto.randomUUID(), type: 'INIT', wasmUrl }, { kind: 'init' });
	});

	onDestroy(() => {
		if (statusTimer) clearTimeout(statusTimer);
		worker?.terminate();
	});

	function handleFiles(fileList: FileList | null) {
		if (!fileList || !isReady) return;
		const files = Array.from(fileList);
		files.forEach((file, idx) => {
			sendToWorker(
				{ id: crypto.randomUUID(), type: 'LOAD_FILE', file, forceText: importForceText },
				{ kind: 'load', autoPreview: idx === files.length - 1 }
			);
		});
	}

	function openPasteModal() {
		pasteTableName = `pasted_${schema.length + 1}`;
		pasteFormat = 'auto';
		pasteForceText = importForceText;
		pasteContent = '';
		showPasteModal = true;
	}

	function submitPasteImport() {
		if (!isReady) return;
		if (!pasteContent.trim()) {
			notify('error', 'Paste CSV, TSV, or JSON text first.');
			return;
		}
		showPasteModal = false;
		sendToWorker(
			{
				id: crypto.randomUUID(),
				type: 'IMPORT_TEXT',
				tableName: pasteTableName.trim() || 'pasted_data',
				text: pasteContent,
				format: pasteFormat,
				forceText: pasteForceText
			},
			{ kind: 'import_text', autoPreview: true }
		);
	}

	function loadSampleDataset() {
		if (!isReady) return;
		const customersCsv = [
			'customer_id,customer_name,city,segment,phone',
			'C001,Arif Pratama,Jakarta,Enterprise,081234567890',
			'C002,Budi Santoso,Bandung,SMB,081298765432',
			'C003,Citra Lestari,Surabaya,Consumer,081355551111',
			'C004,Dewi Kusuma ,Jakarta,Enterprise,081122223333',
			'C005,Eko Nugroho,Yogyakarta,SMB,081744445555',
			'C006,Fitri Handayani,Semarang,Consumer,081866667777',
			'C007,Gilang Ramadhan,Surabaya,Enterprise,081900008888',
			'C008,Hana Wijaya,Bandung,SMB,081211119999'
		].join('\n');

		const ordersCsv = [
			'order_id,customer_id,order_date,category,amount,status',
			'ORD-101,C001,2026-01-12,Cloud Software,12500000,Paid',
			'ORD-102,C002,2026-01-15,Hardware,4800000,Paid',
			'ORD-103,C003,2026-01-20,Accessories,750000,Paid',
			'ORD-104,C004,2026-02-02,Cloud Software,18200000,Paid',
			'ORD-105,C001,2026-02-11,Consulting,9000000,Paid',
			'ORD-106,C005,2026-02-14,Hardware,6300000,Pending',
			'ORD-107,C006,2026-03-01,Accessories,1200000,Paid',
			'ORD-108,C007,2026-03-05,Cloud Software,15400000,Paid',
			'ORD-108,C007,2026-03-05,Cloud Software,15400000,Paid',
			'ORD-109,C008,2026-03-10,Consulting,5100000,Paid',
			'ORD-110,C002,2026-03-18,Accessories,,Paid',
			'ORD-111,C004,2026-04-02,Hardware,7900000,Paid',
			'ORD-112,C007,2026-04-09,Consulting,11300000,Paid',
			'     ,     ,     ,     ,     ,     '
		].join('\n');

		const customersFile = new File([customersCsv], 'customers.csv', { type: 'text/csv' });
		const ordersFile = new File([ordersCsv], 'orders.csv', { type: 'text/csv' });

		sendToWorker(
			{ id: crypto.randomUUID(), type: 'LOAD_FILE', file: customersFile },
			{ kind: 'load', autoPreview: false, silent: true }
		);
		sendToWorker(
			{ id: crypto.randomUUID(), type: 'LOAD_FILE', file: ordersFile },
			{ kind: 'load', autoPreview: true, silent: true }
		);
		notify(
			'success',
			'Loaded sample dataset: "customers" and "orders" (includes duplicates, untrimmed spaces & empty row).'
		);
	}

	function applyClean(action: CleanAction) {
		if (!selectedTable) return;
		sendToWorker(
			{
				id: crypto.randomUUID(),
				type: 'CLEAN_TABLE',
				tableName: selectedTable,
				action
			},
			{ kind: 'clean', tableName: selectedTable }
		);
	}

	function handleUpdateCell(rowId: number, column: string, value: CellValue) {
		if (!selectedTable) return;
		sendToWorker(
			{
				id: crypto.randomUUID(),
				type: 'UPDATE_CELL',
				tableName: selectedTable,
				rowId,
				column,
				value
			},
			{ kind: 'update_cell', tableName: selectedTable }
		);
	}

	function handleDeleteRow(rowId: number) {
		if (!selectedTable) return;
		sendToWorker(
			{
				id: crypto.randomUUID(),
				type: 'DELETE_ROW',
				tableName: selectedTable,
				rowId
			},
			{ kind: 'delete_row', tableName: selectedTable }
		);
	}

	function handleCastColumn(
		columnName: string,
		targetType: TargetColumnType,
		stripFormatting: boolean
	) {
		if (!selectedTable) return;
		sendToWorker(
			{
				id: crypto.randomUUID(),
				type: 'CAST_COLUMN',
				tableName: selectedTable,
				columnName,
				targetType,
				stripFormatting
			},
			{ kind: 'cast_column', tableName: selectedTable }
		);
	}

	function handleRenameColumn() {
		if (!selectedTable || !manageColumn || !renameColDraft.trim()) return;
		sendToWorker(
			{
				id: crypto.randomUUID(),
				type: 'RENAME_COLUMN',
				tableName: selectedTable,
				oldName: manageColumn,
				newName: renameColDraft.trim()
			},
			{ kind: 'rename_column', tableName: selectedTable }
		);
	}

	function handleDropColumn() {
		if (!selectedTable || !manageColumn) return;
		if (!confirmDropColumn) {
			confirmDropColumn = true;
			return;
		}
		confirmDropColumn = false;
		sendToWorker(
			{
				id: crypto.randomUUID(),
				type: 'DROP_COLUMN',
				tableName: selectedTable,
				columnName: manageColumn
			},
			{ kind: 'drop_column', tableName: selectedTable }
		);
	}

	function openRenameTableModal(tableName: string) {
		renameTableModalTarget = tableName;
		renameTableDraft = tableName;
	}

	function submitRenameTable() {
		if (!renameTableModalTarget || !renameTableDraft.trim()) return;
		const oldName = renameTableModalTarget;
		const newName = renameTableDraft.trim();
		renameTableModalTarget = null;
		sendToWorker(
			{ id: crypto.randomUUID(), type: 'RENAME_TABLE', oldName, newName },
			{ kind: 'rename_table', tableName: oldName }
		);
	}

	function duplicateTable(tableName: string) {
		sendToWorker(
			{ id: crypto.randomUUID(), type: 'DUPLICATE_TABLE', tableName },
			{ kind: 'duplicate_table', tableName }
		);
	}

	function requestDropTable(tableName: string) {
		if (confirmDropTableName !== tableName) {
			confirmDropTableName = tableName;
			return;
		}
		confirmDropTableName = null;
		sendToWorker(
			{ id: crypto.randomUUID(), type: 'DROP_TABLE', tableName },
			{ kind: 'drop', tableName }
		);
	}

	function triggerUndo() {
		if (!undoStatus.canUndo || isBusy) return;
		sendToWorker({ id: crypto.randomUUID(), type: 'UNDO' }, { kind: 'undo' });
	}

	function triggerRedo() {
		if (!undoStatus.canRedo || isBusy) return;
		sendToWorker({ id: crypto.randomUUID(), type: 'REDO' }, { kind: 'redo' });
	}

	function resetWorkspace() {
		sendToWorker({ id: crypto.randomUUID(), type: 'RESET_DB' }, { kind: 'reset' });
	}

	function exportData(format: ExportFormat, exportAllSql = false) {
		showExportSqlMenu = false;

		if (format === 'sqlite') {
			sendToWorker(
				{
					id: crypto.randomUUID(),
					type: 'EXPORT_DATA',
					format,
					fileName: 'local-data-studio'
				},
				{ kind: 'export' }
			);
			return;
		}

		if (format === 'sql') {
			const targetTable = exportAllSql ? undefined : (selectedTable ?? undefined);
			sendToWorker(
				{
					id: crypto.randomUUID(),
					type: 'EXPORT_DATA',
					format: 'sql',
					tableName: targetTable,
					exportAll: exportAllSql || !targetTable,
					fileName: exportAllSql ? 'local_data_studio_dump' : (selectedTable ?? 'table_dump')
				},
				{ kind: 'export' }
			);
			return;
		}

		const queryToExport =
			activeTab === 'sql' && sqlText.trim()
				? sqlText.trim()
				: selectedTable
					? `SELECT * FROM ${escapeIdent(selectedTable)};`
					: '';

		if (!queryToExport) return;

		sendToWorker(
			{
				id: crypto.randomUUID(),
				type: 'EXPORT_DATA',
				format,
				sql: queryToExport,
				tableName: selectedTable ?? 'query_result',
				fileName: activeTab === 'sql' ? 'query_result' : (selectedTable ?? 'export')
			},
			{ kind: 'export' }
		);
	}

	function handleSqlKeydown(e: KeyboardEvent) {
		if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
			e.preventDefault();
			runSqlQuery(sqlText);
		}
	}

	function insertIntoSqlEditor(token: string) {
		const el = sqlTextareaEl;
		if (el && activeTab === 'sql') {
			const start = el.selectionStart ?? sqlText.length;
			const end = el.selectionEnd ?? sqlText.length;
			const before = sqlText.slice(0, start);
			const after = sqlText.slice(end);
			const prefix = before.length > 0 && !/[\s(,.]$/.test(before) ? ' ' : '';
			const nextVal = `${before}${prefix}${token}${after}`;
			sqlText = nextVal;
			const nextCursor = start + prefix.length + token.length;
			requestAnimationFrame(() => {
				el.focus();
				el.setSelectionRange(nextCursor, nextCursor);
			});
		} else {
			sqlText = sqlText.trim() ? `${sqlText.trim()} ${token}` : token;
			notify('info', `Inserted ${token} into SQL editor.`);
		}
	}

	function formatSqlQuery(raw: string): string {
		const tokens: string[] = [];
		let i = 0;

		while (i < raw.length) {
			const ch = raw[i];

			if (ch === "'" || ch === '"') {
				const quote = ch;
				let j = i + 1;
				while (j < raw.length) {
					if (raw[j] === quote) {
						if (raw[j + 1] === quote) {
							j += 2;
							continue;
						}
						j++;
						break;
					}
					j++;
				}
				tokens.push(raw.slice(i, j));
				i = j;
				continue;
			}

			if (ch === '-' && raw[i + 1] === '-') {
				let j = i + 2;
				while (j < raw.length && raw[j] !== '\n') j++;
				tokens.push(raw.slice(i, j));
				i = j;
				continue;
			}

			if (ch === '/' && raw[i + 1] === '*') {
				const endIdx = raw.indexOf('*/', i + 2);
				const j = endIdx === -1 ? raw.length : endIdx + 2;
				tokens.push(raw.slice(i, j));
				i = j;
				continue;
			}

			if (/\s/.test(ch)) {
				let j = i + 1;
				while (j < raw.length && /\s/.test(raw[j])) j++;
				tokens.push(' ');
				i = j;
				continue;
			}

			if (/[(),;]/.test(ch)) {
				tokens.push(ch);
				i++;
				continue;
			}

			let j = i + 1;
			while (
				j < raw.length &&
				!/[\s(),;'"/-]/.test(raw[j]) &&
				!(raw[j] === '-' && raw[j + 1] === '-')
			) {
				j++;
			}
			tokens.push(raw.slice(i, j));
			i = j;
		}

		const compact: string[] = [];
		for (const tok of tokens) {
			if (tok === ' ') {
				if (compact.length > 0 && compact[compact.length - 1] !== ' ') {
					compact.push(' ');
				}
			} else {
				const isLiteralOrComment =
					tok.startsWith("'") ||
					tok.startsWith('"') ||
					tok.startsWith('--') ||
					tok.startsWith('/*');
				if (!isLiteralOrComment && SQL_KEYWORDS.has(tok.toUpperCase())) {
					compact.push(tok.toUpperCase());
				} else {
					compact.push(tok);
				}
			}
		}

		const joined = compact.join('').trim();
		if (!joined) return '';

		const majorClauses = [
			'LEFT OUTER JOIN',
			'RIGHT OUTER JOIN',
			'FULL OUTER JOIN',
			'LEFT JOIN',
			'RIGHT JOIN',
			'INNER JOIN',
			'CROSS JOIN',
			'UNION ALL',
			'GROUP BY',
			'ORDER BY',
			'FROM',
			'WHERE',
			'HAVING',
			'LIMIT',
			'OFFSET',
			'JOIN',
			'UNION',
			'SET',
			'VALUES'
		];

		let out = '';
		let k = 0;
		while (k < joined.length) {
			const c = joined[k];
			if (c === "'" || c === '"') {
				const q = c;
				let end = k + 1;
				while (end < joined.length) {
					if (joined[end] === q) {
						if (joined[end + 1] === q) {
							end += 2;
							continue;
						}
						end++;
						break;
					}
					end++;
				}
				out += joined.slice(k, end);
				k = end;
				continue;
			}
			if (c === '-' && joined[k + 1] === '-') {
				out += '\n' + joined.slice(k);
				break;
			}
			if (c === '/' && joined[k + 1] === '*') {
				const endIdx = joined.indexOf('*/', k + 2);
				const end = endIdx === -1 ? joined.length : endIdx + 2;
				out += joined.slice(k, end);
				k = end;
				continue;
			}

			let matchedClause: string | null = null;
			if (k === 0 || joined[k - 1] === ' ') {
				for (const clause of majorClauses) {
					if (
						joined.startsWith(clause, k) &&
						(k + clause.length === joined.length || joined[k + clause.length] === ' ')
					) {
						matchedClause = clause;
						break;
					}
				}
			}

			if (matchedClause) {
				out = out.trimEnd() + '\n' + matchedClause;
				k += matchedClause.length;
				continue;
			}

			if (
				k > 0 &&
				joined[k - 1] === ' ' &&
				(joined.startsWith('AND ', k) || joined.startsWith('OR ', k))
			) {
				const kw = joined.startsWith('AND ', k) ? 'AND' : 'OR';
				out = out.trimEnd() + '\n  ' + kw;
				k += kw.length;
				continue;
			}

			if (c === ';') {
				out = out.trimEnd() + ';\n';
				k++;
				continue;
			}

			out += c;
			k++;
		}

		return out.trim();
	}

	function handleFormatSql() {
		if (!sqlText.trim()) return;
		sqlText = formatSqlQuery(sqlText);
	}

	function insertSnippet(kind: 'select' | 'count' | 'groupby' | 'join') {
		if (schema.length === 0) return;
		const tbl = selectedTable ?? schema[0].name;
		const qTbl = escapeIdent(tbl);
		const cols = schema.find((t) => t.name === tbl)?.columns ?? [];

		if (kind === 'select') {
			sqlText = `SELECT * FROM ${qTbl} LIMIT 100;`;
		} else if (kind === 'count') {
			sqlText = `SELECT COUNT(*) AS total_rows FROM ${qTbl};`;
		} else if (kind === 'groupby') {
			const groupCol = cols.find((c) => c.type === 'TEXT')?.name ?? cols[0]?.name ?? 'col';
			sqlText = `SELECT ${escapeIdent(groupCol)}, COUNT(*) AS count\nFROM ${qTbl}\nGROUP BY ${escapeIdent(groupCol)}\nORDER BY count DESC\nLIMIT 20;`;
		} else if (kind === 'join') {
			const hasSample =
				schema.some((t) => t.name === 'customers') && schema.some((t) => t.name === 'orders');
			if (hasSample) {
				sqlText = `SELECT c.city, c.segment, COUNT(o.order_id) AS orders, SUM(o.amount) AS total_revenue\nFROM "customers" c\nLEFT JOIN "orders" o ON c.customer_id = o.customer_id\nGROUP BY c.city, c.segment\nORDER BY total_revenue DESC;`;
			} else if (schema.length >= 2) {
				const t1 = escapeIdent(schema[0].name);
				const t2 = escapeIdent(schema[1].name);
				sqlText = `SELECT a.*, b.*\nFROM ${t1} a\nLEFT JOIN ${t2} b ON 1 = 1\nLIMIT 100;`;
			}
		}

		runSqlQuery(sqlText);
	}

	function toggleExpand(name: string) {
		expandedTables = { ...expandedTables, [name]: !expandedTables[name] };
	}

	function isTableSelected(name: string): boolean {
		return selectedTable === name;
	}

	function isTableExpanded(name: string): boolean {
		return expandedTables[name] ?? selectedTable === name;
	}

	function toggleDedupeCol(colName: string) {
		const next = { ...dedupeSelectedCols };
		if (next[colName]) {
			delete next[colName];
		} else {
			next[colName] = true;
		}
		dedupeSelectedCols = next;
	}

	function handleProfilerFilterColumn(colName: string, query: string) {
		externalFilterCounter++;
		tableExternalFilter = { colName, query, nonce: externalFilterCounter };
		activeTab = 'data';
	}

	function handleProfilerChartColumn(colName: string) {
		chartSource = 'table';
		chartPresetCounter++;
		chartPreset = { colName, nonce: chartPresetCounter };
		activeTab = 'chart';
	}

	function handleVisualizeSqlResult() {
		if (!sqlResult || sqlResult.columns.length === 0) return;
		chartSource = 'sql';
		activeTab = 'chart';
	}

	// Unsaved data navigation guard
	beforeNavigate(({ to, willUnload, cancel }) => {
		if (bypassLeaveGuard || schema.length === 0) return;

		if (willUnload) {
			cancel();
			return;
		}

		if (to && to.url.pathname !== page.url.pathname) {
			cancel();
			pendingTarget = to.url;
			showLeaveModal = true;
		}
	});

	function cancelLeave() {
		showLeaveModal = false;
		pendingTarget = null;
	}

	async function confirmLeave() {
		const target = pendingTarget;
		showLeaveModal = false;
		pendingTarget = null;
		if (!target) return;

		bypassLeaveGuard = true;
		try {
			await goto(target);
		} finally {
			bypassLeaveGuard = false;
		}
	}

	function handleGlobalKeydown(e: KeyboardEvent) {
		if (e.key === 'Escape') {
			if (showLeaveModal) cancelLeave();
			else if (showPasteModal) showPasteModal = false;
			else if (renameTableModalTarget) renameTableModalTarget = null;
			else if (showExportSqlMenu) showExportSqlMenu = false;
			return;
		}

		const target = e.target as HTMLElement | null;
		const isTypingField =
			target?.tagName === 'INPUT' ||
			target?.tagName === 'TEXTAREA' ||
			target?.tagName === 'SELECT' ||
			Boolean(target?.isContentEditable);

		if (isTypingField || schema.length === 0) return;

		if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'z') {
			if (e.shiftKey) {
				if (undoStatus.canRedo) {
					e.preventDefault();
					triggerRedo();
				}
			} else if (undoStatus.canUndo) {
				e.preventDefault();
				triggerUndo();
			}
		} else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'y') {
			if (undoStatus.canRedo) {
				e.preventDefault();
				triggerRedo();
			}
		}
	}
</script>

<svelte:window onkeydown={handleGlobalKeydown} />

<!-- Status Toast / Banner -->
{#if statusBanner}
	<div class="fixed right-4 bottom-4 z-50 max-w-md">
		<div
			class="flex items-start gap-2.5 rounded-xl border px-4 py-3 text-xs font-medium shadow-lg {statusBanner.tone ===
			'error'
				? 'border-red-200 bg-red-50 text-red-800'
				: statusBanner.tone === 'success'
					? 'border-emerald-200 bg-emerald-50 text-emerald-800'
					: 'border-indigo-200 bg-indigo-50 text-indigo-800'}"
		>
			<span class="flex-1">{statusBanner.text}</span>
			<button
				type="button"
				onclick={() => (statusBanner = null)}
				class="text-current opacity-60 hover:opacity-100"
				aria-label="Close message"
			>
				✕
			</button>
		</div>
	</div>
{/if}

{#if schema.length === 0}
	<!-- Empty State / Hero Dropzone -->
	<div class="mx-auto flex w-full max-w-3xl flex-1 flex-col justify-center px-4 py-14">
		<div class="mb-8 text-center">
			<h1 class="text-3xl font-bold tracking-tight text-slate-900 sm:text-4xl">
				Clean, Profile, Query &amp; Visualize Data Locally
			</h1>
			<p class="mt-3 text-sm leading-relaxed text-slate-600 sm:text-base">
				Open CSV, TSV, Excel, JSON, and SQLite files directly in your browser using WebAssembly.
				Zero server uploads, leading-zero safe, with undo/redo and instant profiling.
			</p>
		</div>

		<label
			ondragover={(e) => {
				e.preventDefault();
				isDragging = true;
			}}
			ondragleave={() => (isDragging = false)}
			ondrop={(e) => {
				e.preventDefault();
				isDragging = false;
				handleFiles(e.dataTransfer?.files ?? null);
			}}
			class="flex cursor-pointer flex-col items-center justify-center rounded-2xl border-2 border-dashed p-12 text-center transition {isDragging
				? 'border-indigo-500 bg-indigo-50/70'
				: 'border-slate-300 bg-white hover:border-indigo-400 hover:bg-slate-50/80'}"
		>
			<input
				type="file"
				accept=".csv,.tsv,.txt,.xlsx,.xls,.json,.ndjson,.jsonl,.sqlite,.db,.sqlite3"
				multiple
				disabled={!isReady}
				class="hidden"
				onchange={(e) => {
					handleFiles(e.currentTarget.files);
					e.currentTarget.value = '';
				}}
			/>

			<div class="mb-4 flex h-12 w-12 items-center justify-center rounded-2xl bg-indigo-50 text-indigo-600">
				<svg
					xmlns="http://www.w3.org/2000/svg"
					viewBox="0 0 24 24"
					fill="none"
					stroke="currentColor"
					stroke-width="2"
					stroke-linecap="round"
					stroke-linejoin="round"
					class="h-6 w-6"
					aria-hidden="true"
				>
					<path d="M3 3v16a2 2 0 0 0 2 2h16" />
					<path d="M18 17V9" />
					<path d="M13 17V5" />
					<path d="M8 17v-3" />
				</svg>
			</div>

			<p class="text-base font-semibold text-slate-800">
				{#if !isReady}
					Initializing SQLite WebAssembly engine...
				{:else}
					Drag &amp; drop files here, or click to browse
				{/if}
			</p>
			<p class="mt-1.5 text-xs text-slate-500">
				Supports multiple files at once so you can run SQL <code class="rounded bg-slate-100 px-1 py-0.5 font-mono">JOIN</code> across CSV, JSON &amp; Excel tables
			</p>

			<div class="mt-5 flex flex-wrap justify-center gap-1.5">
				{#each ['.CSV', '.TSV', '.XLSX', '.XLS', '.JSON', '.NDJSON', '.SQLITE', '.DB'] as ext (ext)}
					<span class="rounded-md bg-slate-100 px-2 py-0.5 text-[11px] font-semibold text-slate-600">
						{ext}
					</span>
				{/each}
			</div>
		</label>

		<div class="mt-4 flex flex-wrap items-center justify-center gap-4">
			<label class="flex cursor-pointer items-center gap-1.5 text-xs text-slate-600 select-none">
				<input
					type="checkbox"
					bind:checked={importForceText}
					class="h-3.5 w-3.5 rounded border-slate-300 text-indigo-600 focus:ring-indigo-500"
				/>
				<span>Force all imported columns as TEXT</span>
			</label>
		</div>

		<div class="mt-5 flex flex-wrap items-center justify-center gap-2.5">
			<button
				type="button"
				disabled={!isReady || isBusy}
				onclick={loadSampleDataset}
				class="inline-flex items-center gap-2 rounded-lg border border-slate-300 bg-white px-4 py-2 text-xs font-semibold text-slate-700 shadow-sm transition hover:bg-slate-50 disabled:opacity-40"
			>
				Try Sample Dataset (Customers &amp; Orders)
			</button>
			<button
				type="button"
				disabled={!isReady || isBusy}
				onclick={openPasteModal}
				class="inline-flex items-center gap-2 rounded-lg bg-slate-900 px-4 py-2 text-xs font-semibold text-white shadow-sm transition hover:bg-slate-800 disabled:opacity-40"
			>
				Paste CSV / TSV / JSON
			</button>
		</div>
		<p class="mt-2.5 text-center text-[11px] text-slate-400">
			Sample dataset includes duplicates, trailing spaces &amp; empty cells to test profiling, cleaning, SQL JOIN, and charts.
		</p>
	</div>
{:else}
	<!-- Active Workspace -->
	<div class="flex flex-1 flex-col lg:flex-row">
		<!-- Left Sidebar: Schema Explorer -->
		<aside class="w-full shrink-0 border-b border-slate-200 bg-white lg:w-76 lg:border-r lg:border-b-0">
			<div class="border-b border-slate-100 px-3 py-2.5">
				<div class="flex items-center justify-between gap-2">
					<h2 class="text-xs font-bold tracking-wider text-slate-500 uppercase">
						Tables ({schema.length})
					</h2>
					<div class="flex items-center gap-1">
						<button
							type="button"
							onclick={openPasteModal}
							title="Paste CSV, TSV, or JSON as a new table"
							class="rounded-md border border-slate-200 bg-white px-2 py-1 text-[11px] font-medium text-slate-700 hover:bg-slate-100"
						>
							Paste
						</button>
						<label
							class="cursor-pointer rounded-md bg-indigo-600 px-2 py-1 text-[11px] font-semibold text-white transition hover:bg-indigo-700"
						>
							<input
								type="file"
								accept=".csv,.tsv,.txt,.xlsx,.xls,.json,.ndjson,.jsonl,.sqlite,.db,.sqlite3"
								multiple
								class="hidden"
								onchange={(e) => {
									handleFiles(e.currentTarget.files);
									e.currentTarget.value = '';
								}}
							/>
							+ Import
						</label>
						<button
							type="button"
							onclick={resetWorkspace}
							title="Clear all tables"
							class="rounded-md border border-slate-200 px-2 py-1 text-[11px] font-medium text-slate-600 hover:bg-slate-100"
						>
							Reset
						</button>
					</div>
				</div>

				<label class="mt-2 flex cursor-pointer items-center gap-1.5 text-[10px] text-slate-500 select-none">
					<input
						type="checkbox"
						bind:checked={importForceText}
						class="h-3 w-3 rounded border-slate-300 text-indigo-600 focus:ring-indigo-500"
					/>
					<span>Import new files strictly as TEXT</span>
				</label>
			</div>

			<div class="max-h-72 overflow-y-auto p-2 lg:max-h-[calc(100vh-8.5rem)]">
				{#each schema as tbl (tbl.name)}
					<div
						class="mb-1.5 rounded-lg border {isTableSelected(tbl.name)
							? 'border-indigo-200 bg-indigo-50/40'
							: 'border-transparent hover:bg-slate-50'}"
					>
						<div class="flex items-center gap-1 px-1.5 py-1.5">
							<button
								type="button"
								onclick={() => toggleExpand(tbl.name)}
								class="flex h-5 w-5 shrink-0 items-center justify-center rounded text-[10px] text-slate-400 hover:bg-slate-200/70 hover:text-slate-700"
								aria-label="Toggle columns"
							>
								{isTableExpanded(tbl.name) ? '▾' : '▸'}
							</button>
							<button
								type="button"
								onclick={() => selectTable(tbl.name, activeTab === 'sql' ? false : false)}
								class="min-w-0 flex-1 truncate text-left"
							>
								<span
									class="block truncate text-xs font-semibold {isTableSelected(tbl.name)
										? 'text-indigo-700'
										: 'text-slate-800'}"
									title={tbl.name}
								>
									{tbl.name}
								</span>
								<span class="text-[10px] text-slate-400">
									{tbl.rowCount.toLocaleString()} rows &bull; {tbl.columns.length} cols
								</span>
							</button>

							<div class="flex shrink-0 items-center gap-0.5">
								{#if activeTab === 'sql'}
									<button
										type="button"
										onclick={() => insertIntoSqlEditor(escapeIdent(tbl.name))}
										title="Insert table name into SQL"
										class="rounded px-1 py-0.5 font-mono text-[9px] font-semibold text-indigo-600 hover:bg-indigo-100"
									>
										SQL
									</button>
								{/if}
								<button
									type="button"
									onclick={() => openRenameTableModal(tbl.name)}
									title="Rename table"
									class="rounded px-1 py-0.5 text-[10px] text-slate-400 hover:bg-slate-200/70 hover:text-slate-700"
								>
									✎
								</button>
								<button
									type="button"
									onclick={() => duplicateTable(tbl.name)}
									title="Duplicate table"
									class="rounded px-1 py-0.5 text-[10px] text-slate-400 hover:bg-slate-200/70 hover:text-slate-700"
								>
									⧉
								</button>
								<button
									type="button"
									onclick={() => requestDropTable(tbl.name)}
									title={confirmDropTableName === tbl.name
										? 'Click again to confirm dropping table'
										: 'Drop table'}
									class="rounded px-1 py-0.5 text-[10px] font-semibold transition {confirmDropTableName ===
									tbl.name
										? 'bg-red-600 text-white'
										: 'text-slate-400 hover:bg-red-50 hover:text-red-600'}"
								>
									{confirmDropTableName === tbl.name ? 'Drop?' : '✕'}
								</button>
							</div>
						</div>

						{#if isTableExpanded(tbl.name)}
							<div class="space-y-0.5 border-t border-slate-100/80 px-2.5 py-1.5 pl-6">
								{#each tbl.columns as col (col.name)}
									<div class="flex items-center justify-between gap-2 text-[11px]">
										<button
											type="button"
											onclick={() => insertIntoSqlEditor(escapeIdent(col.name))}
											title="Click to insert {escapeIdent(col.name)} into SQL editor"
											class="min-w-0 flex-1 truncate text-left text-slate-600 hover:text-indigo-700"
										>
											{col.name}
											{#if col.isPrimaryKey}
												<span class="ml-1 rounded bg-amber-100 px-1 text-[9px] font-bold text-amber-700">
													PK
												</span>
											{/if}
										</button>
										<span class="shrink-0 font-mono text-[10px] text-slate-400">
											{col.type}
										</span>
									</div>
								{/each}
							</div>
						{/if}
					</div>
				{/each}
			</div>
		</aside>

		<!-- Main Content Area -->
		<section class="min-w-0 flex-1 p-4 sm:p-5">
			<!-- Toolbar: Tabs, Undo/Redo & Export -->
			<div class="mb-4 flex flex-wrap items-center justify-between gap-3">
				<div class="flex flex-wrap items-center gap-2">
					<div class="inline-flex rounded-xl border border-slate-200 bg-white p-1 shadow-sm">
						{#each [
							{ id: 'data', label: 'Data & Cleaner' },
							{ id: 'profile', label: 'Profile' },
							{ id: 'sql', label: 'SQL Playground' },
							{ id: 'chart', label: 'Chart Builder' }
						] as tab (tab.id)}
							<button
								type="button"
								onclick={() => switchTab(tab.id as WorkspaceTab)}
								class="rounded-lg px-3 py-1.5 text-xs font-semibold transition {activeTab ===
								tab.id
									? 'bg-slate-900 text-white shadow-sm'
									: 'text-slate-600 hover:bg-slate-100 hover:text-slate-900'}"
							>
								{tab.label}
							</button>
						{/each}
					</div>

					<!-- Undo / Redo Buttons -->
					<div class="inline-flex items-center overflow-hidden rounded-xl border border-slate-200 bg-white shadow-sm">
						<button
							type="button"
							disabled={!undoStatus.canUndo || isBusy}
							onclick={triggerUndo}
							title={undoStatus.undoLabel
								? `Undo: ${undoStatus.undoLabel} (Ctrl+Z)`
								: 'Nothing to undo (Ctrl+Z)'}
							class="border-r border-slate-200 px-2.5 py-1.5 text-xs font-medium text-slate-700 transition hover:bg-slate-100 disabled:cursor-not-allowed disabled:text-slate-300"
						>
							↶ Undo{#if undoStatus.undoCount > 0} ({undoStatus.undoCount}){/if}
						</button>
						<button
							type="button"
							disabled={!undoStatus.canRedo || isBusy}
							onclick={triggerRedo}
							title={undoStatus.redoLabel
								? `Redo: ${undoStatus.redoLabel} (Ctrl+Shift+Z)`
								: 'Nothing to redo (Ctrl+Shift+Z)'}
							class="px-2.5 py-1.5 text-xs font-medium text-slate-700 transition hover:bg-slate-100 disabled:cursor-not-allowed disabled:text-slate-300"
						>
							↷ Redo
						</button>
					</div>
				</div>

				<div class="flex flex-wrap items-center gap-1.5">
					{#if isBusy}
						<span class="mr-1.5 text-xs font-medium text-indigo-600">Processing...</span>
					{/if}
					<span class="text-[11px] font-medium text-slate-400">Export:</span>
					{#each [
						{ fmt: 'csv', label: 'CSV' },
						{ fmt: 'xlsx', label: 'Excel' },
						{ fmt: 'json', label: 'JSON' },
						{ fmt: 'sqlite', label: 'SQLite' }
					] as item (item.fmt)}
						<button
							type="button"
							disabled={isBusy}
							onclick={() => exportData(item.fmt as ExportFormat)}
							class="rounded-lg border border-slate-200 bg-white px-2.5 py-1 text-xs font-medium text-slate-700 transition hover:bg-slate-100 disabled:opacity-40"
						>
							{item.label}
						</button>
					{/each}

					<!-- SQL Dump Dropdown -->
					<div class="relative">
						<button
							type="button"
							disabled={isBusy}
							onclick={() => (showExportSqlMenu = !showExportSqlMenu)}
							class="rounded-lg border border-slate-200 bg-white px-2.5 py-1 text-xs font-medium text-slate-700 transition hover:bg-slate-100 disabled:opacity-40"
						>
							SQL ▾
						</button>
						{#if showExportSqlMenu}
							<button
								type="button"
								tabindex="-1"
								aria-label="Close SQL export menu"
								onclick={() => (showExportSqlMenu = false)}
								class="fixed inset-0 z-30 cursor-default"
							></button>
							<div class="absolute right-0 z-40 mt-1.5 w-48 overflow-hidden rounded-xl border border-slate-200 bg-white p-1 shadow-lg">
								{#if selectedTable}
									<button
										type="button"
										onclick={() => exportData('sql', false)}
										class="block w-full rounded-lg px-2.5 py-1.5 text-left text-xs text-slate-700 hover:bg-indigo-50 hover:text-indigo-700"
									>
										Active table (.sql)
									</button>
								{/if}
								<button
									type="button"
									onclick={() => exportData('sql', true)}
									class="block w-full rounded-lg px-2.5 py-1.5 text-left text-xs text-slate-700 hover:bg-indigo-50 hover:text-indigo-700"
								>
									Entire database (.sql)
								</button>
							</div>
						{/if}
					</div>
				</div>
			</div>

			{#if undoStatus.skippedReason}
				<div class="mb-3 rounded-lg border border-amber-200 bg-amber-50 px-3 py-1.5 text-[11px] text-amber-800">
					{undoStatus.skippedReason}
				</div>
			{/if}

			<!-- Tab 1: Data, One-Click Cleaner & Advanced Transform Tools -->
			{#if activeTab === 'data'}
				{#if activeTableSchema}
					<div class="mb-3 rounded-xl border border-slate-200 bg-white p-3 shadow-sm">
						<div class="flex flex-wrap items-center justify-between gap-2">
							<div class="flex flex-wrap items-center gap-1.5">
								<span class="mr-0.5 text-xs font-bold text-slate-700">Quick Clean:</span>
								<button
									type="button"
									disabled={isBusy}
									onclick={() => applyClean({ type: 'trim_whitespace' })}
									class="rounded-lg border border-slate-200 bg-slate-50 px-2.5 py-1 text-xs font-medium text-slate-700 transition hover:border-indigo-300 hover:bg-indigo-50 hover:text-indigo-700 disabled:opacity-40"
								>
									Trim Whitespace
								</button>
								<button
									type="button"
									disabled={isBusy}
									onclick={() => applyClean({ type: 'normalize_whitespace' })}
									class="rounded-lg border border-slate-200 bg-slate-50 px-2.5 py-1 text-xs font-medium text-slate-700 transition hover:border-indigo-300 hover:bg-indigo-50 hover:text-indigo-700 disabled:opacity-40"
								>
									Normalize Spaces
								</button>
								<button
									type="button"
									disabled={isBusy}
									onclick={() => applyClean({ type: 'remove_empty_rows' })}
									class="rounded-lg border border-slate-200 bg-slate-50 px-2.5 py-1 text-xs font-medium text-slate-700 transition hover:border-indigo-300 hover:bg-indigo-50 hover:text-indigo-700 disabled:opacity-40"
								>
									Remove Empty Rows
								</button>
								<button
									type="button"
									disabled={isBusy}
									onclick={() => applyClean({ type: 'deduplicate' })}
									class="rounded-lg border border-slate-200 bg-slate-50 px-2.5 py-1 text-xs font-medium text-slate-700 transition hover:border-indigo-300 hover:bg-indigo-50 hover:text-indigo-700 disabled:opacity-40"
								>
									Remove Duplicates
								</button>
							</div>

							<div class="flex flex-wrap items-center gap-1.5">
								<select
									bind:value={fillColumn}
									aria-label="Column to fill"
									class="rounded-lg border border-slate-200 bg-white px-2 py-1 text-xs text-slate-700 focus:border-indigo-500 focus:outline-none"
								>
									<option value="">All columns</option>
									{#each activeTableSchema.columns as col (col.name)}
										<option value={col.name}>{col.name}</option>
									{/each}
								</select>
								<input
									type="text"
									bind:value={fillValue}
									placeholder="Fill value"
									aria-label="Default fill value"
									class="w-24 rounded-lg border border-slate-200 px-2 py-1 text-xs focus:border-indigo-500 focus:outline-none"
								/>
								<button
									type="button"
									disabled={isBusy}
									onclick={() =>
										applyClean({
											type: 'fill_nulls',
											column: fillColumn || undefined,
											value: fillValue
										})}
									class="rounded-lg bg-slate-900 px-2.5 py-1 text-xs font-medium text-white hover:bg-slate-800 disabled:opacity-40"
								>
									Fill Empty
								</button>

								<button
									type="button"
									onclick={() => (showAdvancedTools = !showAdvancedTools)}
									class="rounded-lg border px-2.5 py-1 text-xs font-semibold transition {showAdvancedTools
										? 'border-indigo-300 bg-indigo-50 text-indigo-700'
										: 'border-slate-200 bg-white text-slate-600 hover:bg-slate-100'}"
								>
									More Tools {showAdvancedTools ? '▴' : '▾'}
								</button>
							</div>
						</div>

						<!-- Collapsible Transform & Column Manager Panel -->
						{#if showAdvancedTools}
							<div class="mt-3 border-t border-slate-100 pt-3">
								<div class="mb-3 flex flex-wrap gap-1">
									{#each [
										{ id: 'replace', label: 'Find & Replace' },
										{ id: 'text', label: 'Text & Case' },
										{ id: 'split', label: 'Split Column' },
										{ id: 'dedupe', label: 'Deduplicate Keys' },
										{ id: 'columns', label: 'Manage Columns' }
									] as t (t.id)}
										<button
											type="button"
											onclick={() => (activeToolTab = t.id as ToolPanelTab)}
											class="rounded-md px-2.5 py-1 text-[11px] font-semibold transition {activeToolTab ===
											t.id
												? 'bg-indigo-600 text-white'
												: 'bg-slate-100 text-slate-600 hover:bg-slate-200'}"
										>
											{t.label}
										</button>
									{/each}
								</div>

								{#if activeToolTab === 'replace'}
									<div class="flex flex-wrap items-center gap-2">
										<select
											bind:value={frColumn}
											aria-label="Target column for find and replace"
											class="rounded-lg border border-slate-200 bg-white px-2 py-1 text-xs focus:border-indigo-500 focus:outline-none"
										>
											<option value="">All columns</option>
											{#each activeTableSchema.columns as col (col.name)}
												<option value={col.name}>{col.name}</option>
											{/each}
										</select>
										<input
											type="text"
											bind:value={frFind}
											placeholder="Find text..."
											class="w-40 rounded-lg border border-slate-200 px-2.5 py-1 text-xs focus:border-indigo-500 focus:outline-none"
										/>
										<input
											type="text"
											bind:value={frReplace}
											placeholder="Replace with (blank = NULL)"
											class="w-48 rounded-lg border border-slate-200 px-2.5 py-1 text-xs focus:border-indigo-500 focus:outline-none"
										/>
										<label class="flex cursor-pointer items-center gap-1 text-[11px] text-slate-600 select-none">
											<input type="checkbox" bind:checked={frCaseSensitive} class="h-3.5 w-3.5 rounded border-slate-300 text-indigo-600" />
											<span>Match case</span>
										</label>
										<label class="flex cursor-pointer items-center gap-1 text-[11px] text-slate-600 select-none">
											<input type="checkbox" bind:checked={frExactMatch} class="h-3.5 w-3.5 rounded border-slate-300 text-indigo-600" />
											<span>Exact cell</span>
										</label>
										<button
											type="button"
											disabled={isBusy || frFind === ''}
											onclick={() =>
												applyClean({
													type: 'find_replace',
													column: frColumn || undefined,
													find: frFind,
													replace: frReplace,
													caseSensitive: frCaseSensitive,
													exactMatch: frExactMatch
												})}
											class="rounded-lg bg-indigo-600 px-3 py-1 text-xs font-semibold text-white hover:bg-indigo-700 disabled:opacity-40"
										>
											Replace
										</button>
									</div>
								{:else if activeToolTab === 'text'}
									<div class="flex flex-wrap items-center gap-2">
										<select
											bind:value={textToolColumn}
											aria-label="Target column for text transformation"
											class="rounded-lg border border-slate-200 bg-white px-2 py-1 text-xs focus:border-indigo-500 focus:outline-none"
										>
											<option value="">All columns</option>
											{#each activeTableSchema.columns as col (col.name)}
												<option value={col.name}>{col.name}</option>
											{/each}
										</select>
										<select
											bind:value={textCaseMode}
											aria-label="Letter case mode"
											class="rounded-lg border border-slate-200 bg-white px-2 py-1 text-xs focus:border-indigo-500 focus:outline-none"
										>
											<option value="title">Title Case</option>
											<option value="upper">UPPERCASE</option>
											<option value="lower">lowercase</option>
										</select>
										<button
											type="button"
											disabled={isBusy}
											onclick={() =>
												applyClean({
													type: 'change_case',
													column: textToolColumn || undefined,
													mode: textCaseMode
												})}
											class="rounded-lg bg-indigo-600 px-3 py-1 text-xs font-semibold text-white hover:bg-indigo-700 disabled:opacity-40"
										>
											Apply Case
										</button>
										<button
											type="button"
											disabled={isBusy}
											onclick={() =>
												applyClean({
													type: 'trim_whitespace',
													column: textToolColumn || undefined
												})}
											class="rounded-lg border border-slate-200 bg-slate-50 px-2.5 py-1 text-xs font-medium text-slate-700 hover:bg-slate-100 disabled:opacity-40"
										>
											Trim Target
										</button>
										<button
											type="button"
											disabled={isBusy}
											onclick={() =>
												applyClean({
													type: 'normalize_whitespace',
													column: textToolColumn || undefined
												})}
											class="rounded-lg border border-slate-200 bg-slate-50 px-2.5 py-1 text-xs font-medium text-slate-700 hover:bg-slate-100 disabled:opacity-40"
										>
											Normalize Target
										</button>
									</div>
								{:else if activeToolTab === 'split'}
									<div class="flex flex-wrap items-center gap-2">
										<select
											bind:value={splitColumn}
											aria-label="Column to split"
											class="rounded-lg border border-slate-200 bg-white px-2 py-1 text-xs focus:border-indigo-500 focus:outline-none"
										>
											{#each activeTableSchema.columns as col (col.name)}
												<option value={col.name}>{col.name}</option>
											{/each}
										</select>
										<select
											bind:value={splitPreset}
											aria-label="Split delimiter preset"
											class="rounded-lg border border-slate-200 bg-white px-2 py-1 text-xs focus:border-indigo-500 focus:outline-none"
										>
											{#each DELIMITER_PRESETS as preset (preset.id)}
												<option value={preset.id}>{preset.label}</option>
											{/each}
										</select>
										{#if splitPreset === 'custom'}
											<input
												type="text"
												bind:value={splitCustomDelimiter}
												placeholder="Delimiter"
												class="w-20 rounded-lg border border-slate-200 px-2 py-1 text-xs focus:border-indigo-500 focus:outline-none"
											/>
										{/if}
										<label class="flex items-center gap-1 text-[11px] text-slate-600">
											<span>Max parts:</span>
											<input
												type="number"
												min="2"
												max="6"
												bind:value={splitMaxParts}
												class="w-14 rounded-lg border border-slate-200 px-2 py-1 text-xs focus:border-indigo-500 focus:outline-none"
											/>
										</label>
										<label class="flex cursor-pointer items-center gap-1 text-[11px] text-slate-600 select-none">
											<input type="checkbox" bind:checked={splitKeepOriginal} class="h-3.5 w-3.5 rounded border-slate-300 text-indigo-600" />
											<span>Keep original</span>
										</label>
										<button
											type="button"
											disabled={isBusy || !splitColumn || activeSplitDelimiter === ''}
											onclick={() =>
												applyClean({
													type: 'split_column',
													column: splitColumn,
													delimiter: activeSplitDelimiter,
													maxParts: splitMaxParts,
													keepOriginal: splitKeepOriginal
												})}
											class="rounded-lg bg-indigo-600 px-3 py-1 text-xs font-semibold text-white hover:bg-indigo-700 disabled:opacity-40"
										>
											Split
										</button>
									</div>
								{:else if activeToolTab === 'dedupe'}
									<div class="space-y-2">
										<p class="text-[11px] text-slate-500">
											Select one or more key columns to keep the first occurrence and delete duplicate keys.
										</p>
										<div class="flex flex-wrap gap-1.5">
											{#each activeTableSchema.columns as col (col.name)}
												<label class="flex cursor-pointer items-center gap-1.5 rounded-md border px-2 py-1 text-xs select-none {dedupeSelectedCols[
													col.name
												]
													? 'border-indigo-300 bg-indigo-50 font-medium text-indigo-700'
													: 'border-slate-200 bg-slate-50 text-slate-700 hover:bg-slate-100'}">
													<input
														type="checkbox"
														checked={Boolean(dedupeSelectedCols[col.name])}
														onchange={() => toggleDedupeCol(col.name)}
														class="h-3 w-3 rounded border-slate-300 text-indigo-600"
													/>
													<span>{col.name}</span>
												</label>
											{/each}
										</div>
										<div class="flex items-center gap-2">
											<button
												type="button"
												disabled={isBusy || selectedDedupeColumns.length === 0}
												onclick={() =>
													applyClean({
														type: 'deduplicate',
														columns: selectedDedupeColumns
													})}
												class="rounded-lg bg-indigo-600 px-3 py-1 text-xs font-semibold text-white hover:bg-indigo-700 disabled:opacity-40"
											>
												Deduplicate by {selectedDedupeColumns.length} Key(s)
											</button>
											{#if selectedDedupeColumns.length > 0}
												<button
													type="button"
													onclick={() => (dedupeSelectedCols = {})}
													class="text-xs text-slate-500 hover:text-slate-800"
												>
													Clear selection
												</button>
											{/if}
										</div>
									</div>
								{:else if activeToolTab === 'columns'}
									<div class="flex flex-wrap items-center gap-3">
										<select
											value={manageColumn}
											onchange={(e) => {
												const picked = e.currentTarget.value;
												manageColumn = picked;
												renameColDraft = picked;
												const info = activeTableSchema?.columns.find((c) => c.name === picked);
												if (info) castTargetType = normalizeTargetType(info.type);
												confirmDropColumn = false;
											}}
											aria-label="Column to manage"
											class="rounded-lg border border-slate-200 bg-white px-2.5 py-1 text-xs font-medium focus:border-indigo-500 focus:outline-none"
										>
											{#each activeTableSchema.columns as col (col.name)}
												<option value={col.name}>{col.name} ({col.type})</option>
											{/each}
										</select>

										<div class="flex items-center gap-1.5">
											<input
												type="text"
												bind:value={renameColDraft}
												placeholder="New column name"
												class="w-36 rounded-lg border border-slate-200 px-2 py-1 text-xs focus:border-indigo-500 focus:outline-none"
											/>
											<button
												type="button"
												disabled={isBusy || !renameColDraft.trim() || renameColDraft.trim() === manageColumn}
												onclick={handleRenameColumn}
												class="rounded-lg border border-slate-200 bg-white px-2.5 py-1 text-xs font-medium text-slate-700 hover:bg-slate-100 disabled:opacity-40"
											>
												Rename
											</button>
										</div>

										<div class="flex items-center gap-1.5">
											<select
												bind:value={castTargetType}
												aria-label="Convert column type"
												class="rounded-lg border border-slate-200 bg-white px-2 py-1 font-mono text-xs focus:border-indigo-500 focus:outline-none"
											>
												<option value="TEXT">TEXT</option>
												<option value="INTEGER">INTEGER</option>
												<option value="REAL">REAL</option>
											</select>
											<label class="flex cursor-pointer items-center gap-1 text-[11px] text-slate-600 select-none">
												<input type="checkbox" bind:checked={castStripFormatting} class="h-3.5 w-3.5 rounded border-slate-300 text-indigo-600" />
												<span>Strip Rp/$/commas</span>
											</label>
											<button
												type="button"
												disabled={isBusy || !manageColumn}
												onclick={() =>
													handleCastColumn(manageColumn, castTargetType, castStripFormatting)}
												class="rounded-lg bg-slate-900 px-2.5 py-1 text-xs font-medium text-white hover:bg-slate-800 disabled:opacity-40"
											>
												Convert
											</button>
										</div>

										<button
											type="button"
											disabled={isBusy || activeTableSchema.columns.length <= 1}
											onclick={handleDropColumn}
											class="rounded-lg px-2.5 py-1 text-xs font-semibold transition disabled:opacity-40 {confirmDropColumn
												? 'bg-red-600 text-white hover:bg-red-700'
												: 'border border-red-200 bg-red-50 text-red-700 hover:bg-red-100'}"
										>
											{confirmDropColumn ? 'Confirm Drop Column' : 'Drop Column'}
										</button>
									</div>
								{/if}
							</div>
						{/if}

						{#if tableResult && activeTableSchema.rowCount > tableResult.rowCount && tableResult.sourceTable === activeTableSchema.name}
							<div class="mt-2.5 flex items-center justify-between border-t border-slate-100 pt-2 text-[11px] text-amber-700">
								<span>
									Preview limited to {tableResult.rowCount.toLocaleString()} of {activeTableSchema.rowCount.toLocaleString()} rows.
								</span>
								<button
									type="button"
									onclick={loadFullTable}
									class="font-semibold underline hover:text-amber-900"
								>
									Load all rows
								</button>
							</div>
						{/if}
					</div>
				{/if}

				{#if tableResult}
					<VirtualTable
						columns={tableResult.columns}
						rows={tableResult.rows}
						columnMeta={activeTableSchema?.columns ?? []}
						sourceTable={tableResult.sourceTable}
						rowIds={tableResult.rowIds}
						isEditable={tableResult.isEditable}
						exportBaseName={selectedTable ?? 'table_data'}
						externalFilter={tableExternalFilter}
						onUpdateCell={handleUpdateCell}
						onDeleteRow={handleDeleteRow}
						onNotify={notify}
					/>
				{/if}

			<!-- Tab 2: Data Profiler -->
			{:else if activeTab === 'profile'}
				<DataProfiler
					profile={tableProfile}
					isLoading={isProfiling}
					{isBusy}
					onRefresh={() => selectedTable && requestTableProfile(selectedTable)}
					onFilterColumn={handleProfilerFilterColumn}
					onTrimColumn={(colName) => applyClean({ type: 'trim_whitespace', column: colName })}
					onRemoveEmptyRows={() => applyClean({ type: 'remove_empty_rows' })}
					onDeduplicate={() => applyClean({ type: 'deduplicate' })}
					onCastColumn={handleCastColumn}
					onChartColumn={handleProfilerChartColumn}
				/>

			<!-- Tab 3: SQL Playground -->
			{:else if activeTab === 'sql'}
				<div class="space-y-4">
					<div class="rounded-xl border border-slate-200 bg-white p-4 shadow-sm">
						<div class="mb-2 flex flex-wrap items-center justify-between gap-2">
							<div class="flex flex-wrap items-center gap-1.5">
								<span class="text-xs font-semibold text-slate-600">Snippets:</span>
								<button
									type="button"
									onclick={() => insertSnippet('select')}
									class="rounded bg-slate-100 px-2 py-0.5 text-[11px] font-medium text-slate-700 hover:bg-slate-200"
								>
									SELECT *
								</button>
								<button
									type="button"
									onclick={() => insertSnippet('count')}
									class="rounded bg-slate-100 px-2 py-0.5 text-[11px] font-medium text-slate-700 hover:bg-slate-200"
								>
									COUNT
								</button>
								<button
									type="button"
									onclick={() => insertSnippet('groupby')}
									class="rounded bg-slate-100 px-2 py-0.5 text-[11px] font-medium text-slate-700 hover:bg-slate-200"
								>
									GROUP BY
								</button>
								{#if schema.length >= 2}
									<button
										type="button"
										onclick={() => insertSnippet('join')}
										class="rounded bg-indigo-50 px-2 py-0.5 text-[11px] font-semibold text-indigo-700 hover:bg-indigo-100"
									>
										JOIN Tables
									</button>
								{/if}
							</div>

							<div class="flex flex-wrap items-center gap-1.5">
								<button
									type="button"
									onclick={handleFormatSql}
									disabled={!sqlText.trim()}
									class="rounded border border-slate-200 bg-white px-2 py-0.5 text-[11px] font-medium text-slate-600 hover:bg-slate-100 disabled:opacity-40"
								>
									Format SQL
								</button>
								<button
									type="button"
									onclick={() => (showSqlPanel = showSqlPanel === 'history' ? null : 'history')}
									class="rounded border px-2 py-0.5 text-[11px] font-medium transition {showSqlPanel ===
									'history'
										? 'border-indigo-300 bg-indigo-50 text-indigo-700'
										: 'border-slate-200 bg-white text-slate-600 hover:bg-slate-100'}"
								>
									History ({queryHistory.length})
								</button>
								<button
									type="button"
									onclick={() => (showSqlPanel = showSqlPanel === 'saved' ? null : 'saved')}
									class="rounded border px-2 py-0.5 text-[11px] font-medium transition {showSqlPanel ===
									'saved'
										? 'border-indigo-300 bg-indigo-50 text-indigo-700'
										: 'border-slate-200 bg-white text-slate-600 hover:bg-slate-100'}"
								>
									Saved ({savedQueries.length})
								</button>
								<span class="hidden text-[11px] text-slate-400 sm:inline">Ctrl + Enter</span>
							</div>
						</div>

						<textarea
							bind:this={sqlTextareaEl}
							bind:value={sqlText}
							onkeydown={handleSqlKeydown}
							rows="6"
							spellcheck="false"
							placeholder="SELECT * FROM table_name LIMIT 100;"
							class="w-full rounded-lg border border-slate-300 bg-slate-950 p-3 font-mono text-xs leading-relaxed text-slate-100 placeholder-slate-500 focus:border-indigo-500 focus:outline-none"
						></textarea>

						<div class="mt-2.5 flex flex-wrap items-center justify-between gap-2">
							<div class="text-xs text-slate-500">
								{#if sqlResult}
									<span>
										{sqlResult.rowCount.toLocaleString()} row(s) &bull; {sqlResult.executionMs} ms
									</span>
								{:else}
									<span class="text-[11px] text-slate-400">
										Tip: Click any column in the left sidebar to insert its name.
									</span>
								{/if}
							</div>

							<div class="flex flex-wrap items-center gap-2">
								{#if showSaveQueryInput}
									<div class="flex items-center gap-1">
										<input
											type="text"
											bind:value={saveQueryName}
											placeholder="Query name..."
											onkeydown={(e) => {
												if (e.key === 'Enter') saveCurrentQuery();
												else if (e.key === 'Escape') showSaveQueryInput = false;
											}}
											class="w-36 rounded-lg border border-slate-300 px-2 py-1 text-xs focus:border-indigo-500 focus:outline-none"
										/>
										<button
											type="button"
											onclick={saveCurrentQuery}
											class="rounded-lg bg-slate-900 px-2.5 py-1 text-xs font-medium text-white hover:bg-slate-800"
										>
											Save
										</button>
										<button
											type="button"
											onclick={() => (showSaveQueryInput = false)}
											class="rounded-lg border border-slate-200 px-2 py-1 text-xs text-slate-500 hover:bg-slate-100"
										>
											✕
										</button>
									</div>
								{:else}
									<button
										type="button"
										disabled={!sqlText.trim()}
										onclick={() => (showSaveQueryInput = true)}
										class="rounded-lg border border-slate-200 px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-100 disabled:opacity-40"
									>
										Save Query
									</button>
								{/if}

								<button
									type="button"
									onclick={handleVisualizeSqlResult}
									disabled={!sqlResult || sqlResult.columns.length === 0}
									class="rounded-lg border border-slate-200 px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-100 disabled:opacity-40"
								>
									Visualize Result
								</button>
								<button
									type="button"
									disabled={isBusy || !sqlText.trim()}
									onclick={() => runSqlQuery(sqlText)}
									class="rounded-lg bg-indigo-600 px-4 py-1.5 text-xs font-semibold text-white shadow-sm hover:bg-indigo-700 disabled:opacity-40"
								>
									Run Query
								</button>
							</div>
						</div>

						{#if showSqlPanel}
							<div class="mt-3 rounded-lg border border-slate-200 bg-slate-50/80 p-3">
								<div class="mb-2 flex items-center justify-between">
									<span class="text-[11px] font-bold tracking-wide text-slate-600 uppercase">
										{showSqlPanel === 'history'
											? 'Recent Query History (stored locally)'
											: 'Saved Queries (stored locally)'}
									</span>
									{#if showSqlPanel === 'history' && queryHistory.length > 0}
										<button
											type="button"
											onclick={clearQueryHistory}
											class="text-[11px] font-medium text-rose-600 hover:underline"
										>
											Clear history
										</button>
									{/if}
								</div>

								{#if showSqlPanel === 'history'}
									{#if queryHistory.length === 0}
										<p class="text-xs text-slate-400">No SQL queries executed yet.</p>
									{:else}
										<div class="max-h-48 space-y-1.5 overflow-y-auto">
											{#each queryHistory as item, idx (`${item.executedAt}-${idx}`)}
												<div class="flex items-start justify-between gap-2 rounded-lg border border-slate-200 bg-white px-2.5 py-2">
													<button
														type="button"
														onclick={() => loadQueryIntoEditor(item.sql, false)}
														class="min-w-0 flex-1 text-left font-mono text-[11px] break-all whitespace-pre-wrap text-slate-700 hover:text-indigo-700"
													>
														{item.sql}
													</button>
													<button
														type="button"
														onclick={() => loadQueryIntoEditor(item.sql, true)}
														class="shrink-0 rounded bg-indigo-50 px-2 py-0.5 text-[10px] font-semibold text-indigo-700 hover:bg-indigo-100"
													>
														Run
													</button>
												</div>
											{/each}
										</div>
									{/if}
								{:else if savedQueries.length === 0}
									<p class="text-xs text-slate-400">No saved queries yet. Click "Save Query" to bookmark one.</p>
								{:else}
									<div class="max-h-48 space-y-1.5 overflow-y-auto">
										{#each savedQueries as item (item.id)}
											<div class="flex items-start justify-between gap-2 rounded-lg border border-slate-200 bg-white px-2.5 py-2">
												<button
													type="button"
													onclick={() => loadQueryIntoEditor(item.sql, false)}
													class="min-w-0 flex-1 text-left"
												>
													<span class="block text-xs font-semibold text-slate-800 hover:text-indigo-700">
														{item.name}
													</span>
													<span class="mt-0.5 block truncate font-mono text-[10px] text-slate-500">
														{item.sql}
													</span>
												</button>
												<div class="flex shrink-0 items-center gap-1">
													<button
														type="button"
														onclick={() => loadQueryIntoEditor(item.sql, true)}
														class="rounded bg-indigo-50 px-2 py-0.5 text-[10px] font-semibold text-indigo-700 hover:bg-indigo-100"
													>
														Run
													</button>
													<button
														type="button"
														onclick={() => deleteSavedQuery(item.id)}
														aria-label="Delete saved query {item.name}"
														class="rounded px-1.5 py-0.5 text-[10px] text-slate-400 hover:bg-red-50 hover:text-red-600"
													>
														✕
													</button>
												</div>
											</div>
										{/each}
									</div>
								{/if}
							</div>
						{/if}

						{#if queryError}
							<div class="mt-3 rounded-lg border border-red-200 bg-red-50 px-3 py-2 font-mono text-xs text-red-700">
								{queryError}
							</div>
						{/if}
					</div>

					{#if sqlResult}
						<VirtualTable
							columns={sqlResult.columns}
							rows={sqlResult.rows}
							maxHeightClass="h-[380px]"
							exportBaseName="sql_query_result"
							onNotify={notify}
						/>
					{/if}
				</div>

			<!-- Tab 4: Instant Chart Builder -->
			{:else if activeTab === 'chart'}
				<div class="mb-3 flex flex-wrap items-center justify-between gap-2 rounded-xl border border-slate-200 bg-white px-4 py-2.5 shadow-sm">
					<span class="text-xs font-semibold text-slate-700">Chart Data Source:</span>
					<div class="inline-flex rounded-lg border border-slate-200 bg-slate-50 p-0.5">
						<button
							type="button"
							disabled={!tableResult || tableResult.columns.length === 0}
							onclick={() => (chartSource = 'table')}
							class="rounded-md px-3 py-1 text-xs font-medium transition disabled:opacity-40 {chartSource ===
							'table'
								? 'bg-white text-indigo-700 shadow-sm'
								: 'text-slate-600 hover:text-slate-900'}"
						>
							Active Table ({selectedTable ?? '—'})
						</button>
						<button
							type="button"
							disabled={!sqlResult || sqlResult.columns.length === 0}
							onclick={() => (chartSource = 'sql')}
							class="rounded-md px-3 py-1 text-xs font-medium transition disabled:opacity-40 {chartSource ===
							'sql'
								? 'bg-white text-indigo-700 shadow-sm'
								: 'text-slate-600 hover:text-slate-900'}"
						>
							Last SQL Result
						</button>
					</div>
				</div>

				{#if activeChartData}
					<ChartBuilder
						columns={activeChartData.columns}
						rows={activeChartData.rows}
						title={activeChartData.title}
						presetXCol={chartPreset}
						onNotify={notify}
					/>
				{:else}
					<div class="flex h-64 items-center justify-center rounded-xl border border-slate-200 bg-white text-sm text-slate-500">
						Select a table or run a SELECT query first to build a chart.
					</div>
				{/if}
			{/if}
		</section>
	</div>
{/if}

<!-- Paste Data Modal -->
{#if showPasteModal}
	<div class="fixed inset-0 z-50 flex items-center justify-center p-4">
		<button
			type="button"
			tabindex="-1"
			aria-label="Close paste data modal"
			onclick={() => (showPasteModal = false)}
			class="fixed inset-0 bg-slate-900/50 backdrop-blur-sm"
		></button>

		<div
			role="dialog"
			aria-modal="true"
			aria-labelledby="paste-modal-title"
			class="relative z-10 w-full max-w-2xl rounded-2xl border border-slate-200 bg-white p-5 shadow-2xl"
		>
			<div class="mb-3 flex items-center justify-between">
				<h2 id="paste-modal-title" class="text-base font-bold text-slate-900">
					Paste CSV, TSV, or JSON Data
				</h2>
				<button
					type="button"
					onclick={() => (showPasteModal = false)}
					aria-label="Close"
					class="rounded-lg px-2 py-1 text-sm text-slate-400 hover:bg-slate-100 hover:text-slate-700"
				>
					✕
				</button>
			</div>

			<div class="mb-3 grid grid-cols-1 gap-3 sm:grid-cols-2">
				<div>
					<label for="paste-table-name" class="mb-1 block text-xs font-medium text-slate-600">
						Table Name
					</label>
					<input
						id="paste-table-name"
						type="text"
						bind:value={pasteTableName}
						placeholder="pasted_data"
						class="w-full rounded-lg border border-slate-300 px-3 py-1.5 text-xs focus:border-indigo-500 focus:outline-none"
					/>
				</div>
				<div>
					<label for="paste-format" class="mb-1 block text-xs font-medium text-slate-600">
						Format
					</label>
					<select
						id="paste-format"
						bind:value={pasteFormat}
						class="w-full rounded-lg border border-slate-300 bg-white px-2.5 py-1.5 text-xs focus:border-indigo-500 focus:outline-none"
					>
						<option value="auto">Auto-detect (CSV / TSV / JSON)</option>
						<option value="csv">CSV</option>
						<option value="tsv">TSV (Excel / Google Sheets copy)</option>
						<option value="json">JSON</option>
					</select>
				</div>
			</div>

			<textarea
				bind:value={pasteContent}
				rows="10"
				spellcheck="false"
				placeholder="Paste comma-separated values, tab-separated rows copied from Excel/Sheets, or a JSON array of objects..."
				class="w-full rounded-xl border border-slate-300 bg-slate-50 p-3 font-mono text-xs text-slate-800 placeholder-slate-400 focus:border-indigo-500 focus:bg-white focus:outline-none"
			></textarea>

			<div class="mt-3 flex flex-wrap items-center justify-between gap-2">
				<label class="flex cursor-pointer items-center gap-1.5 text-xs text-slate-600 select-none">
					<input
						type="checkbox"
						bind:checked={pasteForceText}
						class="h-3.5 w-3.5 rounded border-slate-300 text-indigo-600 focus:ring-indigo-500"
					/>
					<span>Force all columns as TEXT</span>
				</label>

				<div class="flex items-center gap-2">
					<button
						type="button"
						onclick={() => (showPasteModal = false)}
						class="rounded-lg border border-slate-300 bg-white px-4 py-1.5 text-xs font-semibold text-slate-700 hover:bg-slate-50"
					>
						Cancel
					</button>
					<button
						type="button"
						disabled={!pasteContent.trim() || isBusy}
						onclick={submitPasteImport}
						class="rounded-lg bg-indigo-600 px-4 py-1.5 text-xs font-semibold text-white hover:bg-indigo-700 disabled:opacity-40"
					>
						Import as Table
					</button>
				</div>
			</div>
		</div>
	</div>
{/if}

<!-- Rename Table Modal -->
{#if renameTableModalTarget}
	<div class="fixed inset-0 z-50 flex items-center justify-center p-4">
		<button
			type="button"
			tabindex="-1"
			aria-label="Cancel rename table"
			onclick={() => (renameTableModalTarget = null)}
			class="fixed inset-0 bg-slate-900/50 backdrop-blur-sm"
		></button>

		<div
			role="dialog"
			aria-modal="true"
			aria-labelledby="rename-table-title"
			class="relative z-10 w-full max-w-sm rounded-2xl border border-slate-200 bg-white p-5 shadow-xl"
		>
			<h2 id="rename-table-title" class="text-sm font-bold text-slate-900">
				Rename Table
			</h2>
			<p class="mt-1 text-xs text-slate-500">
				Current name: <span class="font-mono text-slate-700">{renameTableModalTarget}</span>
			</p>
			<input
				type="text"
				bind:value={renameTableDraft}
				onkeydown={(e) => {
					if (e.key === 'Enter') submitRenameTable();
				}}
				class="mt-3 w-full rounded-lg border border-slate-300 px-3 py-1.5 font-mono text-xs focus:border-indigo-500 focus:outline-none"
			/>
			<div class="mt-4 flex justify-end gap-2">
				<button
					type="button"
					onclick={() => (renameTableModalTarget = null)}
					class="rounded-lg border border-slate-300 bg-white px-3.5 py-1.5 text-xs font-semibold text-slate-700 hover:bg-slate-50"
				>
					Cancel
				</button>
				<button
					type="button"
					disabled={!renameTableDraft.trim() || renameTableDraft.trim() === renameTableModalTarget}
					onclick={submitRenameTable}
					class="rounded-lg bg-indigo-600 px-3.5 py-1.5 text-xs font-semibold text-white hover:bg-indigo-700 disabled:opacity-40"
				>
					Rename
				</button>
			</div>
		</div>
	</div>
{/if}

<!-- Unsaved Leave Confirmation Modal -->
{#if showLeaveModal}
	<div class="fixed inset-0 z-50 flex items-center justify-center p-4">
		<button
			type="button"
			tabindex="-1"
			aria-label="Cancel navigation"
			onclick={cancelLeave}
			class="fixed inset-0 bg-slate-900/50 backdrop-blur-sm"
		></button>

		<div
			role="dialog"
			aria-modal="true"
			aria-labelledby="leave-modal-title"
			class="relative z-10 w-full max-w-md rounded-2xl border border-slate-200 bg-white p-6 shadow-xl"
		>
			<div class="flex items-start gap-3">
				<div
					class="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-amber-100 text-amber-600"
				>
					<svg
						xmlns="http://www.w3.org/2000/svg"
						viewBox="0 0 24 24"
						fill="none"
						stroke="currentColor"
						stroke-width="2"
						stroke-linecap="round"
						stroke-linejoin="round"
						class="h-5 w-5"
						aria-hidden="true"
					>
						<path d="m21.73 18-8-14a2 2 0 0 0-3.48 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3Z" />
						<path d="M12 9v4" />
						<path d="M12 17h.01" />
					</svg>
				</div>

				<div class="flex-1">
					<h2 id="leave-modal-title" class="text-base font-bold text-slate-900">
						Leave workspace and reset data?
					</h2>
					<p class="mt-1.5 text-sm leading-relaxed text-slate-600">
						You currently have <strong>{schema.length} table(s)</strong> loaded in memory.
						Navigating away will terminate the local SQLite session and reset all imported tables
						and cleaning changes.
					</p>
					<p class="mt-3 rounded-lg bg-amber-50 px-3 py-2 text-xs text-amber-800">
						Tip: Stay on this page and export to CSV, Excel, JSON, SQL, or SQLite first if you want
						to keep your work.
					</p>
				</div>
			</div>

			<div class="mt-5 flex flex-wrap justify-end gap-2">
				<button
					type="button"
					onclick={cancelLeave}
					class="rounded-lg border border-slate-300 bg-white px-4 py-2 text-xs font-semibold text-slate-700 transition hover:bg-slate-50"
				>
					Stay &amp; Keep Data
				</button>
				<button
					type="button"
					onclick={confirmLeave}
					class="rounded-lg bg-red-600 px-4 py-2 text-xs font-semibold text-white shadow-sm transition hover:bg-red-700"
				>
					Leave &amp; Reset
				</button>
			</div>
		</div>
	</div>
{/if}
