<script lang="ts">
	import { onMount, onDestroy } from 'svelte';
	import type {
		CleanAction,
		ExportFormat,
		QueryResultData,
		SqliteImportMode,
		TableProfile,
		TableSchema,
		UndoSummary,
		WorkerRequest,
		WorkerResponse
	} from '../lib/types/data';
	import VirtualTable from '../lib/components/VirtualTable.svelte';
	import ChartBuilder from '../lib/components/ChartBuilder.svelte';
	import DataProfilePanel from '../lib/components/DataProfilePanel.svelte';
	import CleanToolbar, { type CleanJumpRequest } from '../lib/components/CleanToolbar.svelte';
	import { beforeNavigate, goto } from '$app/navigation';
	import { page } from '$app/state';

	type WorkspaceTab = 'data' | 'profile' | 'sql' | 'chart';
	type StatusTone = 'info' | 'success' | 'error';

	interface PendingMeta {
		kind: 'init' | 'load' | 'query' | 'clean' | 'undo' | 'profile' | 'drop' | 'reset' | 'export';
		queryTarget?: 'table' | 'sql';
		tableName?: string;
		isFull?: boolean;
		autoPreview?: boolean;
		silent?: boolean;
	}

	type ConfirmModalState =
		| { kind: 'drop'; tableName: string }
		| { kind: 'drop_column'; tableName: string; columnName: string }
		| { kind: 'reset' }
		| { kind: 'sqlite'; files: File[] }
		| null;

	const PREVIEW_LIMIT = 5000;
	const SQLITE_EXTENSIONS = new Set(['sqlite', 'db', 'sqlite3']);

	let worker: Worker | null = null;
	let isReady = $state(false);
	let busyCount = $state(0);
	let isBusy = $derived(busyCount > 0);
	let isDragging = $state(false);
	let dragDepth = 0;

	let schema = $state<TableSchema[]>([]);
	let undoSummary = $state<UndoSummary>({});
	let selectedTable = $state<string | null>(null);
	let expandedTables = $state<Record<string, boolean>>({});
	let activeTab = $state<WorkspaceTab>('data');

	// Separate table preview state from SQL playground results
	let tableResult = $state<QueryResultData | null>(null);
	let tableIsFull = $state(false);

	// Data profiling state
	let activeProfile = $state<TableProfile | null>(null);
	let isProfiling = $state(false);
	let profileStale = $state(false);

	// Jump request from Data Profile card -> CleanToolbar
	let cleanJump = $state<CleanJumpRequest | null>(null);
	let cleanJumpSeq = 0;

	let sqlText = $state('');
	let sqlResult = $state<QueryResultData | null>(null);
	let sqlResultLabel = $state('SQL Query');
	let queryError = $state<string | null>(null);

	let chartSource = $state<'table' | 'sql'>('table');

	let statusBanner = $state<{ tone: StatusTone; text: string } | null>(null);
	let statusTimer: ReturnType<typeof setTimeout> | undefined;

	let confirmModal = $state<ConfirmModalState>(null);

	let activeTableSchema = $derived(schema.find((t) => t.name === selectedTable) ?? null);
	let activeUndo = $derived(selectedTable ? undoSummary[selectedTable] : undefined);

	let effectiveChartSource = $derived<'table' | 'sql'>(
		chartSource === 'sql' && sqlResult && sqlResult.columns.length > 0
			? 'sql'
			: tableResult && tableResult.columns.length > 0
				? 'table'
				: 'sql'
	);

	let activeChartData = $derived(
		effectiveChartSource === 'sql' && sqlResult && sqlResult.columns.length > 0
			? sqlResult
			: tableResult && tableResult.columns.length > 0
				? tableResult
				: null
	);

	let isChartPreviewLimited = $derived(
		effectiveChartSource === 'table' &&
			Boolean(activeTableSchema && tableResult && activeTableSchema.rowCount > tableResult.rowCount)
	);

	let exportLabel = $derived(
		activeTab === 'sql'
			? 'Export result:'
			: activeTab === 'chart'
				? 'Export data:'
				: 'Export table:'
	);

	// Track metadata requests without reactive proxies
	const pendingMeta: Record<string, PendingMeta> = {};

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

	function sendToWorker(payload: WorkerRequest, meta: PendingMeta) {
		if (!worker) return;
		pendingMeta[payload.id] = meta;
		busyCount++;
		worker.postMessage(payload);
	}

	function fetchTableRows(tableName: string, full = false) {
		const sql = full
			? `SELECT * FROM ${escapeIdent(tableName)};`
			: `SELECT * FROM ${escapeIdent(tableName)} LIMIT ${PREVIEW_LIMIT};`;
		sendToWorker(
			{ id: crypto.randomUUID(), type: 'QUERY', sql },
			{ kind: 'query', queryTarget: 'table', tableName, isFull: full }
		);
	}

	function fetchTableProfile(tableName: string) {
		isProfiling = true;
		profileStale = false;
		sendToWorker(
			{ id: crypto.randomUUID(), type: 'PROFILE_TABLE', tableName },
			{ kind: 'profile', tableName }
		);
	}

	function runSqlQuery(sql: string, sourceLabel = 'SQL Query') {
		if (!sql.trim()) return;
		queryError = null;
		sqlResultLabel = sourceLabel;
		sendToWorker(
			{ id: crypto.randomUUID(), type: 'QUERY', sql },
			{ kind: 'query', queryTarget: 'sql' }
		);
	}

	function selectTable(tableName: string, switchToData = false) {
		selectedTable = tableName;
		expandedTables = { ...expandedTables, [tableName]: true };
		tableIsFull = false;
		profileStale = true;

		if (activeProfile && activeProfile.tableName !== tableName) {
			activeProfile = null;
		}

		if (!sqlText.trim()) {
			sqlText = `SELECT * FROM ${escapeIdent(tableName)} LIMIT ${PREVIEW_LIMIT};`;
		}

		if (switchToData) {
			activeTab = 'data';
			chartSource = 'table';
		}

		fetchTableRows(tableName, false);
		if (activeTab === 'profile') {
			fetchTableProfile(tableName);
		}
	}

	function switchTab(tab: WorkspaceTab) {
		activeTab = tab;
		if (tab === 'profile' && selectedTable) {
			if (!activeProfile || activeProfile.tableName !== selectedTable || profileStale) {
				fetchTableProfile(selectedTable);
			}
		}
	}

	function loadFullTable() {
		if (!selectedTable) return;
		tableIsFull = true;
		fetchTableRows(selectedTable, true);
	}

	onMount(() => {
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
				return;
			}

			if (msg.type === 'ERROR') {
				if (meta?.kind === 'query' && meta.queryTarget === 'sql') {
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
				if (msg.undoSummary) undoSummary = msg.undoSummary;
				if (!meta?.silent) {
					notify('success', msg.message);
				}
				if (meta?.autoPreview !== false) {
					if (msg.importedTables.length > 0) {
						selectTable(msg.importedTables[0], true);
					} else if (
						schema.length > 0 &&
						(!selectedTable || !schema.some((t) => t.name === selectedTable))
					) {
						selectTable(schema[0].name, true);
					}
				}
				return;
			}

			if (msg.type === 'QUERY_RESULT') {
				if (msg.schema) schema = msg.schema;

				if (meta?.queryTarget === 'table') {
					if (meta.tableName === selectedTable) {
						tableResult = msg.result;
						tableIsFull = Boolean(meta.isFull);
					}
					return;
				}

				sqlResult = msg.result;
				queryError = null;

				if (msg.result.statementType === 'modify') {
					profileStale = true;
					if (msg.result.columns.length === 0) {
						notify(
							'info',
							`Executed in ${msg.result.executionMs} ms — ${msg.result.affectedRows ?? 0} row(s) affected.`
						);
					}

					if (schema.length === 0) {
						selectedTable = null;
						tableResult = null;
						tableIsFull = false;
						activeProfile = null;
					} else if (selectedTable && schema.some((t) => t.name === selectedTable)) {
						fetchTableRows(selectedTable, tableIsFull);
						if (activeTab === 'profile') {
							fetchTableProfile(selectedTable);
						}
					} else {
						selectTable(schema[0].name, false);
					}
				}
				return;
			}

			if (msg.type === 'TABLE_CLEANED') {
				schema = msg.schema;
				undoSummary = msg.undoSummary;
				notify(msg.affectedRows > 0 ? 'success' : 'info', msg.message);
				if (selectedTable === msg.tableName) {
					profileStale = true;
					fetchTableRows(msg.tableName, tableIsFull);
					if (activeTab === 'profile') {
						fetchTableProfile(msg.tableName);
					}
				}
				return;
			}

			if (msg.type === 'CLEAN_UNDONE') {
				schema = msg.schema;
				undoSummary = msg.undoSummary;
				notify('info', msg.message);
				if (selectedTable === msg.tableName) {
					profileStale = true;
					fetchTableRows(msg.tableName, tableIsFull);
					if (activeTab === 'profile') {
						fetchTableProfile(msg.tableName);
					}
				}
				return;
			}

			if (msg.type === 'TABLE_PROFILED') {
				if (msg.profile.tableName === selectedTable) {
					activeProfile = msg.profile;
					profileStale = false;
				}
				isProfiling = false;
				return;
			}

			if (msg.type === 'SCHEMA_UPDATED') {
				schema = msg.schema;
				if (msg.undoSummary) undoSummary = msg.undoSummary;
				if (msg.message) notify('info', msg.message);

				if (schema.length === 0) {
					selectedTable = null;
					tableResult = null;
					tableIsFull = false;
					activeProfile = null;
					profileStale = false;
					sqlResult = null;
					sqlText = '';
					sqlResultLabel = 'SQL Query';
					queryError = null;
					chartSource = 'table';
				} else if (!selectedTable || !schema.some((t) => t.name === selectedTable)) {
					selectTable(schema[0].name, false);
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

	function isSqliteFile(file: File): boolean {
		const ext = file.name.split('.').pop()?.toLowerCase() ?? '';
		return SQLITE_EXTENSIONS.has(ext);
	}

	function dispatchSqliteImports(files: File[], firstMode: SqliteImportMode) {
		files.forEach((file, idx) => {
			sendToWorker(
				{
					id: crypto.randomUUID(),
					type: 'LOAD_FILE',
					file,
					sqliteMode: idx === 0 ? firstMode : 'merge'
				},
				{ kind: 'load', autoPreview: idx === files.length - 1 }
			);
		});
	}

	function handleFiles(fileList: FileList | null) {
		if (!fileList || !isReady || fileList.length === 0) return;
		const files = Array.from(fileList);
		const sqliteFiles = files.filter(isSqliteFile);
		const tabularFiles = files.filter((f) => !isSqliteFile(f));

		tabularFiles.forEach((file, idx) => {
			sendToWorker(
				{ id: crypto.randomUUID(), type: 'LOAD_FILE', file },
				{
					kind: 'load',
					autoPreview: sqliteFiles.length === 0 && idx === tabularFiles.length - 1
				}
			);
		});

		if (sqliteFiles.length > 0) {
			if (schema.length > 0 || tabularFiles.length > 0) {
				confirmModal = { kind: 'sqlite', files: sqliteFiles };
			} else {
				dispatchSqliteImports(sqliteFiles, 'replace');
			}
		}
	}

	function handleWindowDragEnter(e: DragEvent) {
		if (!e.dataTransfer?.types.includes('Files')) return;
		e.preventDefault();
		dragDepth++;
		if (isReady) isDragging = true;
	}

	function handleWindowDragOver(e: DragEvent) {
		if (!e.dataTransfer?.types.includes('Files')) return;
		e.preventDefault();
		if (e.dataTransfer) e.dataTransfer.dropEffect = isReady ? 'copy' : 'none';
	}

	function handleWindowDragLeave(e: DragEvent) {
		if (!e.dataTransfer?.types.includes('Files')) return;
		dragDepth = Math.max(0, dragDepth - 1);
		if (dragDepth === 0) isDragging = false;
	}

	function handleWindowDrop(e: DragEvent) {
		if (!e.dataTransfer?.types.includes('Files')) return;
		e.preventDefault();
		dragDepth = 0;
		isDragging = false;
		handleFiles(e.dataTransfer?.files ?? null);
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
			' , , , , , '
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
			'Loaded sample dataset: "customers" and "orders" (includes duplicates & empty row for cleaning demo).'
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

	function undoLastClean() {
		if (!selectedTable) return;
		sendToWorker(
			{
				id: crypto.randomUUID(),
				type: 'UNDO_CLEAN',
				tableName: selectedTable
			},
			{ kind: 'undo', tableName: selectedTable }
		);
	}

	function jumpToCleanColumn(columnName: string) {
		const colProfile = activeProfile?.columns.find((c) => c.name === columnName);
		const tool =
			colProfile && (colProfile.textStats?.untrimmedCount ?? 0) > 0 ? 'transform' : 'replace';
		cleanJumpSeq++;
		cleanJump = { column: columnName, tool, token: cleanJumpSeq };
		activeTab = 'data';
	}

	function requestDropTable(tableName: string) {
		confirmModal = { kind: 'drop', tableName };
	}

	function requestDropColumn(columnName: string) {
		if (!selectedTable) return;
		confirmModal = { kind: 'drop_column', tableName: selectedTable, columnName };
	}

	function requestResetWorkspace() {
		confirmModal = { kind: 'reset' };
	}

	function closeConfirmModal() {
		confirmModal = null;
	}

	function confirmDestructiveAction() {
		const modal = confirmModal;
		if (!modal) return;
		confirmModal = null;

		if (modal.kind === 'drop') {
			sendToWorker(
				{ id: crypto.randomUUID(), type: 'DROP_TABLE', tableName: modal.tableName },
				{ kind: 'drop', tableName: modal.tableName }
			);
		} else if (modal.kind === 'drop_column') {
			sendToWorker(
				{
					id: crypto.randomUUID(),
					type: 'CLEAN_TABLE',
					tableName: modal.tableName,
					action: { type: 'drop_column', column: modal.columnName }
				},
				{ kind: 'clean', tableName: modal.tableName }
			);
		} else if (modal.kind === 'reset') {
			sendToWorker({ id: crypto.randomUUID(), type: 'RESET_DB' }, { kind: 'reset' });
		}
	}

	function chooseSqliteImportMode(mode: SqliteImportMode) {
		if (confirmModal?.kind !== 'sqlite') return;
		const files = confirmModal.files;
		confirmModal = null;
		dispatchSqliteImports(files, mode);
	}

	function exportData(format: ExportFormat) {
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

		// Export exact displayed SQL result without re-executing sqlText
		if (activeTab === 'sql') {
			if (!sqlResult || sqlResult.columns.length === 0) {
				notify('info', 'Run a SELECT query with columns first to export its result.');
				return;
			}
			sendToWorker(
				{
					id: crypto.randomUUID(),
					type: 'EXPORT_DATA',
					format,
					columns: $state.snapshot(sqlResult.columns),
					rows: $state.snapshot(sqlResult.rows),
					fileName: 'query_result'
				},
				{ kind: 'export' }
			);
			return;
		}

		if (activeTab === 'chart' && effectiveChartSource === 'sql') {
			if (!sqlResult || sqlResult.columns.length === 0) {
				notify('info', 'No SQL query result available to export.');
				return;
			}
			sendToWorker(
				{
					id: crypto.randomUUID(),
					type: 'EXPORT_DATA',
					format,
					columns: $state.snapshot(sqlResult.columns),
					rows: $state.snapshot(sqlResult.rows),
					fileName: 'chart_query_data'
				},
				{ kind: 'export' }
			);
			return;
		}

		if (!selectedTable) {
			notify('info', 'Select a table first to export.');
			return;
		}

		sendToWorker(
			{
				id: crypto.randomUUID(),
				type: 'EXPORT_DATA',
				format,
				sql: `SELECT * FROM ${escapeIdent(selectedTable)};`,
				tableName: selectedTable,
				fileName: selectedTable
			},
			{ kind: 'export' }
		);
	}

	function handleSqlKeydown(e: KeyboardEvent) {
		if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
			e.preventDefault();
			runSqlQuery(sqlText, 'SQL Query');
		}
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

		runSqlQuery(sqlText, 'SQL Query');
	}

	function visualizeSqlResult() {
		if (!sqlResult || sqlResult.columns.length === 0) return;
		chartSource = 'sql';
		activeTab = 'chart';
	}

	function toggleExpand(name: string) {
		expandedTables = { ...expandedTables, [name]: !expandedTables[name] };
	}

	// Warning before leaving the page when data has been loaded
	let showLeaveModal = $state(false);
	let pendingTarget = $state<URL | null>(null);
	let bypassLeaveGuard = false;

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

	function handleWindowKeydown(e: KeyboardEvent) {
		if (e.key !== 'Escape') return;
		if (confirmModal) {
			closeConfirmModal();
		} else if (showLeaveModal) {
			cancelLeave();
		}
	}
</script>

<svelte:window
	onkeydown={handleWindowKeydown}
	ondragenter={handleWindowDragEnter}
	ondragover={handleWindowDragOver}
	ondragleave={handleWindowDragLeave}
	ondrop={handleWindowDrop}
/>

<!-- Global Drag-and-Drop Overlay (Active Workspace) -->
{#if isDragging && schema.length > 0}
	<div
		class="pointer-events-none fixed inset-0 z-50 flex items-center justify-center bg-indigo-950/40 p-6 backdrop-blur-xs"
	>
		<div
			class="flex max-w-md flex-col items-center rounded-2xl border-2 border-dashed border-indigo-400 bg-white/95 px-10 py-8 text-center shadow-2xl"
		>
			<div class="mb-3 flex h-12 w-12 items-center justify-center rounded-xl bg-indigo-100 text-indigo-600">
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
					<path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" />
					<polyline points="17 8 12 3 7 8" />
					<line x1="12" x2="12" y1="3" y2="15" />
				</svg>
			</div>
			<p class="text-base font-bold text-slate-900">Drop files to import</p>
			<p class="mt-1 text-xs text-slate-500">
				CSV/Excel files append as new tables. SQLite files will ask to Merge or Replace.
			</p>
		</div>
	</div>
{/if}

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
				Clean, Query &amp; Visualize Data Locally
			</h1>
			<p class="mt-3 text-sm leading-relaxed text-slate-600 sm:text-base">
				Open CSV, Excel, and SQLite files directly in your browser using WebAssembly.
				Zero server uploads, leading-zero safe, and fast enough for large tables.
			</p>
		</div>

		<label
			class="flex cursor-pointer flex-col items-center justify-center rounded-2xl border-2 border-dashed p-12 text-center transition {isDragging
				? 'border-indigo-500 bg-indigo-50/70'
				: 'border-slate-300 bg-white hover:border-indigo-400 hover:bg-slate-50/80'}"
		>
			<input
				type="file"
				accept=".csv,.tsv,.txt,.xlsx,.xls,.sqlite,.db,.sqlite3"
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
				Supports multiple files at once so you can run SQL <code class="rounded bg-slate-100 px-1 py-0.5 font-mono">JOIN</code> across CSV &amp; Excel tables
			</p>

			<div class="mt-5 flex flex-wrap justify-center gap-1.5">
				{#each ['.CSV', '.TSV', '.XLSX', '.XLS', '.SQLITE', '.DB'] as ext (ext)}
					<span class="rounded-md bg-slate-100 px-2 py-0.5 text-[11px] font-semibold text-slate-600">
						{ext}
					</span>
				{/each}
			</div>
		</label>

		<div class="mt-6 flex flex-col items-center justify-center gap-2">
			<button
				type="button"
				disabled={!isReady || isBusy}
				onclick={loadSampleDataset}
				class="inline-flex items-center gap-2 rounded-lg border border-slate-300 bg-white px-4 py-2 text-xs font-semibold text-slate-700 shadow-sm transition hover:bg-slate-50 disabled:opacity-40"
			>
				Try Sample Dataset (Customers &amp; Orders)
			</button>
			<p class="text-[11px] text-slate-400">
				Includes duplicate rows, trailing spaces &amp; empty cells to test cleaning, profiling, SQL JOIN, and charts.
			</p>
		</div>
	</div>
{:else}
	<!-- Active Workspace -->
	<div class="flex flex-1 flex-col lg:flex-row">
		<!-- Left Sidebar: Schema Explorer -->
		<aside class="w-full shrink-0 border-b border-slate-200 bg-white lg:w-72 lg:border-r lg:border-b-0">
			<div class="flex items-center justify-between border-b border-slate-100 px-4 py-3">
				<h2 class="text-xs font-bold tracking-wider text-slate-500 uppercase">
					Tables ({schema.length})
				</h2>
				<div class="flex items-center gap-1.5">
					<label
						class="cursor-pointer rounded-md bg-indigo-600 px-2.5 py-1 text-[11px] font-semibold text-white transition hover:bg-indigo-700"
					>
						<input
							type="file"
							accept=".csv,.tsv,.txt,.xlsx,.xls,.sqlite,.db,.sqlite3"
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
						onclick={requestResetWorkspace}
						title="Clear all tables"
						class="rounded-md border border-slate-200 px-2 py-1 text-[11px] font-medium text-slate-600 hover:bg-slate-100"
					>
						Reset
					</button>
				</div>
			</div>

			<div class="max-h-72 overflow-y-auto p-2 lg:max-h-[calc(100vh-7.5rem)]">
				{#each schema as tbl (tbl.name)}
					{@const isSelected = selectedTable === tbl.name}
					{@const isExpanded = expandedTables[tbl.name] ?? isSelected}
					<div class="mb-1.5 rounded-lg border {isSelected ? 'border-indigo-200 bg-indigo-50/40' : 'border-transparent hover:bg-slate-50'}">
						<div class="flex items-center gap-1 px-2 py-1.5">
							<button
								type="button"
								onclick={() => toggleExpand(tbl.name)}
								class="flex h-5 w-5 items-center justify-center rounded text-[10px] text-slate-400 hover:bg-slate-200/70 hover:text-slate-700"
								aria-label="Toggle columns"
							>
								{isExpanded ? '▾' : '▸'}
							</button>
							<button
								type="button"
								onclick={() => selectTable(tbl.name, false)}
								class="min-w-0 flex-1 truncate text-left"
							>
								<span class="block truncate text-xs font-semibold {isSelected ? 'text-indigo-700' : 'text-slate-800'}">
									{tbl.name}
								</span>
								<span class="text-[10px] text-slate-400">
									{tbl.rowCount.toLocaleString()} rows &bull; {tbl.columns.length} cols
								</span>
							</button>
							<button
								type="button"
								onclick={() => requestDropTable(tbl.name)}
								title="Drop table"
								aria-label="Drop table {tbl.name}"
								class="rounded px-1.5 py-0.5 text-[11px] text-slate-400 hover:bg-red-50 hover:text-red-600"
							>
								✕
							</button>
						</div>

						{#if isExpanded}
							<div class="space-y-0.5 border-t border-slate-100/80 px-3 py-1.5 pl-7">
								{#each tbl.columns as col (col.name)}
									<div class="flex items-center justify-between gap-2 text-[11px]">
										<span class="truncate text-slate-600" title={col.name}>
											{col.name}
											{#if col.isPrimaryKey}
												<span class="ml-1 rounded bg-amber-100 px-1 text-[9px] font-bold text-amber-700">PK</span>
											{/if}
										</span>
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
			<!-- Toolbar: Tabs & Export -->
			<div class="mb-4 flex flex-wrap items-center justify-between gap-3">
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
							class="rounded-lg px-3.5 py-1.5 text-xs font-semibold transition {activeTab ===
							tab.id
								? 'bg-slate-900 text-white shadow-sm'
								: 'text-slate-600 hover:bg-slate-100 hover:text-slate-900'}"
						>
							{tab.label}
						</button>
					{/each}
				</div>

				<div class="flex flex-wrap items-center gap-1.5">
					{#if isBusy}
						<span class="mr-2 text-xs font-medium text-indigo-600">Processing...</span>
					{/if}
					<span class="text-[11px] font-medium text-slate-400">{exportLabel}</span>
					{#each [
						{ fmt: 'csv', label: 'CSV' },
						{ fmt: 'xlsx', label: 'Excel' },
						{ fmt: 'json', label: 'JSON' },
						{ fmt: 'sqlite', label: 'SQLite' }
					] as item (item.fmt)}
						<button
							type="button"
							disabled={isBusy}
							title={item.fmt === 'sqlite'
								? 'Export entire in-memory database (.sqlite)'
								: activeTab === 'sql'
									? 'Export displayed SQL query result'
									: activeTab === 'chart' && effectiveChartSource === 'sql'
										? 'Export SQL query result powering this chart'
										: selectedTable
											? `Export full "${selectedTable}" table`
											: 'Export data'}
							onclick={() => exportData(item.fmt as ExportFormat)}
							class="rounded-lg border border-slate-200 bg-white px-2.5 py-1 text-xs font-medium text-slate-700 transition hover:bg-slate-100 disabled:opacity-40"
						>
							{item.label}
						</button>
					{/each}
				</div>
			</div>

			<!-- Tab 1: Data & Cleaner -->
			{#if activeTab === 'data'}
				{#if activeTableSchema}
					<CleanToolbar
						table={activeTableSchema}
						{isBusy}
						undoCount={activeUndo?.count ?? 0}
						undoLatestLabel={activeUndo?.latestLabel ?? null}
						displayedRowCount={tableResult?.rowCount ?? 0}
						jumpRequest={cleanJump}
						onApplyClean={applyClean}
						onRequestDropColumn={requestDropColumn}
						onUndo={undoLastClean}
						onLoadFullTable={loadFullTable}
					/>
				{/if}

				{#if tableResult}
					<VirtualTable
						columns={tableResult.columns}
						rows={tableResult.rows}
						columnMeta={activeTableSchema?.columns ?? []}
					/>
				{/if}

			<!-- Tab 2: Data Profiling -->
			{:else if activeTab === 'profile'}
				<DataProfilePanel
					profile={activeProfile}
					isLoading={isProfiling}
					{isBusy}
					onRefresh={() => selectedTable && fetchTableProfile(selectedTable)}
					onQuickClean={applyClean}
					onJumpToCleanColumn={jumpToCleanColumn}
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
							<span class="text-[11px] text-slate-400">Press Ctrl + Enter to run</span>
						</div>

						<textarea
							bind:value={sqlText}
							onkeydown={handleSqlKeydown}
							rows="5"
							spellcheck="false"
							placeholder="SELECT * FROM table_name LIMIT 100;"
							class="w-full rounded-lg border border-slate-300 bg-slate-950 p-3 font-mono text-xs leading-relaxed text-slate-100 placeholder-slate-500 focus:border-indigo-500 focus:outline-none"
						></textarea>

						<div class="mt-2.5 flex flex-wrap items-center justify-between gap-2">
							<div class="text-xs text-slate-500">
								{#if sqlResult}
									<span>
										{sqlResult.rowCount.toLocaleString()} row(s) &bull;
										{sqlResult.executionMs} ms
									</span>
								{/if}
							</div>
							<div class="flex gap-2">
								<button
									type="button"
									onclick={visualizeSqlResult}
									disabled={!sqlResult || sqlResult.columns.length === 0}
									class="rounded-lg border border-slate-200 px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-100 disabled:opacity-40"
								>
									Visualize Result
								</button>
								<button
									type="button"
									disabled={isBusy || !sqlText.trim()}
									onclick={() => runSqlQuery(sqlText, 'SQL Query')}
									class="rounded-lg bg-indigo-600 px-4 py-1.5 text-xs font-semibold text-white shadow-sm hover:bg-indigo-700 disabled:opacity-40"
								>
									Run Query
								</button>
							</div>
						</div>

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
						/>
					{/if}
				</div>

			<!-- Tab 4: Instant Chart Builder -->
			{:else if activeTab === 'chart'}
				{#if tableResult && tableResult.columns.length > 0 && sqlResult && sqlResult.columns.length > 0}
					<div class="mb-3 flex flex-wrap items-center gap-2 rounded-xl border border-slate-200 bg-white px-3 py-2 shadow-sm">
						<span class="text-xs font-semibold text-slate-600">Chart Source:</span>
						<button
							type="button"
							onclick={() => (chartSource = 'table')}
							class="rounded-lg px-2.5 py-1 text-xs font-medium transition {effectiveChartSource ===
							'table'
								? 'bg-indigo-600 text-white'
								: 'bg-slate-100 text-slate-700 hover:bg-slate-200'}"
						>
							Table: {selectedTable}
						</button>
						<button
							type="button"
							onclick={() => (chartSource = 'sql')}
							class="rounded-lg px-2.5 py-1 text-xs font-medium transition {effectiveChartSource ===
							'sql'
								? 'bg-indigo-600 text-white'
								: 'bg-slate-100 text-slate-700 hover:bg-slate-200'}"
						>
							{sqlResultLabel} ({sqlResult.rowCount.toLocaleString()} rows)
						</button>
					</div>
				{/if}

				{#if activeChartData}
					<ChartBuilder
						columns={activeChartData.columns}
						rows={activeChartData.rows}
						title={effectiveChartSource === 'sql'
							? sqlResultLabel
							: (selectedTable ?? 'chart')}
						totalRowCount={effectiveChartSource === 'table'
							? (activeTableSchema?.rowCount ?? null)
							: null}
						isPreviewLimited={isChartPreviewLimited}
						onLoadFullTable={effectiveChartSource === 'table' ? loadFullTable : undefined}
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

<!-- Confirmation Modal (Drop Table / Drop Column / Reset / SQLite Import Mode) -->
{#if confirmModal}
	<div class="fixed inset-0 z-50 flex items-center justify-center p-4">
		<button
			type="button"
			tabindex="-1"
			aria-label="Close dialog"
			onclick={closeConfirmModal}
			class="fixed inset-0 bg-slate-900/50 backdrop-blur-sm"
		></button>

		<div
			role="dialog"
			aria-modal="true"
			aria-labelledby="confirm-modal-title"
			class="relative z-10 w-full max-w-md rounded-2xl border border-slate-200 bg-white p-6 shadow-xl"
		>
			{#if confirmModal.kind === 'sqlite'}
				<div class="flex items-start gap-3">
					<div class="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-indigo-100 text-indigo-600">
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
							<ellipse cx="12" cy="5" rx="9" ry="3" />
							<path d="M3 5V19A9 3 0 0 0 21 19V5" />
							<path d="M3 12A9 3 0 0 0 21 12" />
						</svg>
					</div>
					<div class="flex-1">
						<h2 id="confirm-modal-title" class="text-base font-bold text-slate-900">
							Import SQLite database
						</h2>
						<p class="mt-1.5 text-sm leading-relaxed text-slate-600">
							You already have <strong>{schema.length} table(s)</strong> loaded. How would you
							like to import <strong>{confirmModal.files[0].name}</strong>{confirmModal.files.length > 1
								? ` (+${confirmModal.files.length - 1} more)`
								: ''}?
						</p>
						<p class="mt-2.5 rounded-lg bg-slate-50 px-3 py-2 text-xs text-slate-600">
							<strong>Merge</strong> copies tables alongside existing data (auto-renaming duplicates).
							<strong>Replace</strong> closes the current database first.
						</p>
					</div>
				</div>

				<div class="mt-5 flex flex-wrap justify-end gap-2">
					<button
						type="button"
						onclick={closeConfirmModal}
						class="rounded-lg border border-slate-300 bg-white px-3.5 py-2 text-xs font-semibold text-slate-700 hover:bg-slate-50"
					>
						Cancel
					</button>
					<button
						type="button"
						onclick={() => chooseSqliteImportMode('replace')}
						class="rounded-lg border border-red-200 bg-red-50 px-3.5 py-2 text-xs font-semibold text-red-700 hover:bg-red-100"
					>
						Replace Existing
					</button>
					<button
						type="button"
						onclick={() => chooseSqliteImportMode('merge')}
						class="rounded-lg bg-indigo-600 px-3.5 py-2 text-xs font-semibold text-white shadow-sm hover:bg-indigo-700"
					>
						Merge / Append
					</button>
				</div>
			{:else}
				<div class="flex items-start gap-3">
					<div class="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-red-100 text-red-600">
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
							<path d="M3 6h18" />
							<path d="M19 6v14c0 1-1 2-2 2H7c-1 0-2-1-2-2V6" />
							<path d="M8 6V4c0-1 1-2 2-2h4c1 0 2 1 2 2v2" />
						</svg>
					</div>
					<div class="flex-1">
						<h2 id="confirm-modal-title" class="text-base font-bold text-slate-900">
							{#if confirmModal.kind === 'drop'}
								Drop table "{confirmModal.tableName}"?
							{:else if confirmModal.kind === 'drop_column'}
								Drop column "{confirmModal.columnName}"?
							{:else}
								Clear entire workspace?
							{/if}
						</h2>
						<p class="mt-1.5 text-sm leading-relaxed text-slate-600">
							{#if confirmModal.kind === 'drop'}
								This removes the table and all its rows from browser memory. Export it first if
								you still need a copy.
							{:else if confirmModal.kind === 'drop_column'}
								This removes column <strong>{confirmModal.columnName}</strong> from
								<strong>{confirmModal.tableName}</strong>. You can restore it with Undo (unless
								the table exceeds the snapshot limit).
							{:else}
								This removes all <strong>{schema.length} table(s)</strong>, query results, undo
								snapshots, and cleaning changes from browser memory.
							{/if}
						</p>
					</div>
				</div>

				<div class="mt-5 flex flex-wrap justify-end gap-2">
					<button
						type="button"
						onclick={closeConfirmModal}
						class="rounded-lg border border-slate-300 bg-white px-4 py-2 text-xs font-semibold text-slate-700 hover:bg-slate-50"
					>
						Cancel
					</button>
					<button
						type="button"
						onclick={confirmDestructiveAction}
						class="rounded-lg bg-red-600 px-4 py-2 text-xs font-semibold text-white shadow-sm hover:bg-red-700"
					>
						{#if confirmModal.kind === 'drop'}
							Drop Table
						{:else if confirmModal.kind === 'drop_column'}
							Drop Column
						{:else}
							Reset Workspace
						{/if}
					</button>
				</div>
			{/if}
		</div>
	</div>
{/if}

<!-- Leave Workspace Warning Modal -->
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
						Tip: Stay on this page and export to CSV, Excel, or SQLite first if you want to keep
						your work.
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
