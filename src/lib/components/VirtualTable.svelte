<script lang="ts">
	import { onDestroy } from 'svelte';
	import type { CellValue, ColumnInfo } from '../types/data';

	interface ExternalFilterRequest {
		colName: string;
		query: string;
		nonce: number;
	}

	interface ProcessedRow {
		sourceIndex: number;
		rowId: number | null;
		cells: CellValue[];
	}

	interface EditingCellState {
		sourceIndex: number;
		colIdx: number;
		rowId: number;
		colName: string;
		draft: string;
	}

	interface Props {
		columns: string[];
		rows: CellValue[][];
		columnMeta?: ColumnInfo[];
		maxHeightClass?: string;
		sourceTable?: string;
		rowIds?: number[];
		isEditable?: boolean;
		exportBaseName?: string;
		externalFilter?: ExternalFilterRequest | null;
		onUpdateCell?: (rowId: number, column: string, value: CellValue) => void;
		onDeleteRow?: (rowId: number) => void;
		onNotify?: (tone: 'info' | 'success' | 'error', text: string) => void;
	}

	type SortDir = 'asc' | 'desc';
	type FilterMatcher = (val: CellValue) => boolean;

	let {
		columns,
		rows,
		columnMeta = [],
		maxHeightClass = 'h-130',
		sourceTable,
		rowIds,
		isEditable = false,
		exportBaseName = 'filtered_data',
		externalFilter = null,
		onUpdateCell,
		onDeleteRow,
		onNotify
	}: Props = $props();

	const ROW_HEIGHT = 34;
	const OVERSCAN = 8;
	const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });

	let scrollEl: HTMLDivElement | undefined = $state();
	let scrollTop = $state(0);
	let containerHeight = $state(520);

	// Search, per-column filter, sort, & column visibility state
	let showFilters = $state(true);
	let showColumnMenu = $state(false);
	let globalSearchInput = $state('');
	let globalSearch = $state('');
	let filterInputs = $state<Record<number, string>>({});
	let activeFilters = $state<Record<number, string>>({});
	let hiddenCols = $state<Record<string, boolean>>({});
	let sortColIdx = $state<number | null>(null);
	let sortDir = $state<SortDir>('asc');
	let filterTimer: ReturnType<typeof setTimeout> | undefined;

	// Inline editing state
	let editingCell = $state<EditingCellState | null>(null);

	// Row detail drawer state
	let drawerSourceIndex = $state<number | null>(null);
	let drawerEditColIdx = $state<number | null>(null);
	let drawerEditDraft = $state('');
	let confirmDeleteRowId = $state<number | null>(null);

	onDestroy(() => {
		if (filterTimer) clearTimeout(filterTimer);
	});

	let canEdit = $derived(
		Boolean(isEditable && sourceTable && rowIds && rowIds.length === rows.length && onUpdateCell)
	);
	let canDelete = $derived(
		Boolean(isEditable && sourceTable && rowIds && rowIds.length === rows.length && onDeleteRow)
	);

	// Precompute column metadata lookups for fast rendering without template declarations
	let colMetaLookup = $derived.by(() => {
		const map: Record<string, ColumnInfo> = Object.create(null);
		for (const info of columnMeta) {
			map[info.name] = info;
		}
		return map;
	});

	let visibleColIndices = $derived.by(() => {
		const indices: number[] = [];
		for (let i = 0; i < columns.length; i++) {
			if (!hiddenCols[columns[i]]) {
				indices.push(i);
			}
		}
		return indices;
	});

	let hiddenCount = $derived(columns.length - visibleColIndices.length);

	function getColumnType(colName: string): string | undefined {
		return colMetaLookup[colName]?.type;
	}

	function isPrimaryKeyColumn(colName: string): boolean {
		return colMetaLookup[colName]?.isPrimaryKey ?? false;
	}

	function scheduleFilterApply() {
		if (filterTimer) clearTimeout(filterTimer);
		filterTimer = setTimeout(() => {
			globalSearch = globalSearchInput;
			activeFilters = { ...filterInputs };
		}, 120);
	}

	function handleColumnFilterInput(colIdx: number, value: string) {
		if (value === '') {
			const next = { ...filterInputs };
			delete next[colIdx];
			filterInputs = next;
		} else {
			filterInputs = { ...filterInputs, [colIdx]: value };
		}
		scheduleFilterApply();
	}

	function clearGlobalSearch() {
		if (filterTimer) clearTimeout(filterTimer);
		globalSearchInput = '';
		globalSearch = '';
		activeFilters = { ...filterInputs };
	}

	function clearColumnFilter(colIdx: number) {
		if (filterTimer) clearTimeout(filterTimer);
		const nextInputs = { ...filterInputs };
		delete nextInputs[colIdx];
		filterInputs = nextInputs;
		globalSearch = globalSearchInput;
		activeFilters = { ...nextInputs };
	}

	function clearSort() {
		sortColIdx = null;
		sortDir = 'asc';
	}

	function clearAllControls() {
		if (filterTimer) clearTimeout(filterTimer);
		globalSearchInput = '';
		globalSearch = '';
		filterInputs = {};
		activeFilters = {};
		sortColIdx = null;
		sortDir = 'asc';
		editingCell = null;
	}

	function toggleColumnVisibility(colName: string) {
		const next = { ...hiddenCols };
		if (next[colName]) {
			delete next[colName];
		} else {
			next[colName] = true;
		}
		hiddenCols = next;
	}

	function showAllColumns() {
		hiddenCols = {};
	}

	function hideOtherColumns(keepCol: string) {
		const next: Record<string, boolean> = {};
		for (const c of columns) {
			if (c !== keepCol) next[c] = true;
		}
		hiddenCols = next;
	}

	function handleSort(colIdx: number) {
		editingCell = null;
		if (sortColIdx !== colIdx) {
			sortColIdx = colIdx;
			sortDir = 'asc';
		} else if (sortDir === 'asc') {
			sortDir = 'desc';
		} else {
			sortColIdx = null;
			sortDir = 'asc';
		}
	}

	function buildMatcher(raw: string): FilterMatcher | null {
		const trimmed = raw.trim();
		if (!trimmed) return null;

		const lower = trimmed.toLowerCase();
		if (lower === 'is:null' || lower === 'is:empty') {
			return (val) => val === null || val === undefined || String(val).trim() === '';
		}
		if (lower === 'is:notnull' || lower === '!null' || lower === 'is:notempty') {
			return (val) => val !== null && val !== undefined && String(val).trim() !== '';
		}

		const opMatch = trimmed.match(/^(>=|<=|!=|>|<|=)\s*(.*)$/);
		if (opMatch) {
			const op = opMatch[1];
			const rhs = opMatch[2].trim();
			if (rhs === '') return null;

			if (op === '=' || op === '!=') {
				const rhsLower = rhs.toLowerCase();
				const isEq = op === '=';
				if (rhsLower === 'null') {
					return (val) => (val === null) === isEq;
				}
				const rhsNum = Number(rhs);
				const rhsIsNum = Number.isFinite(rhsNum) && !/^0\d+$/.test(rhs);
				return (val) => {
					if (val === null) return !isEq;
					const matches =
						typeof val === 'number' && rhsIsNum
							? val === rhsNum
							: String(val).toLowerCase() === rhsLower;
					return isEq ? matches : !matches;
				};
			}

			const targetNum = Number(rhs);
			if (!Number.isFinite(targetNum)) return null;

			return (val) => {
				if (val === null) return false;
				if (typeof val === 'number') {
					if (!Number.isFinite(val)) return false;
					if (op === '>') return val > targetNum;
					if (op === '>=') return val >= targetNum;
					if (op === '<') return val < targetNum;
					if (op === '<=') return val <= targetNum;
					return false;
				}
				const str = String(val).trim();
				if (str === '') return false;
				const num = Number(str);
				if (!Number.isFinite(num)) return false;
				if (op === '>') return num > targetNum;
				if (op === '>=') return num >= targetNum;
				if (op === '<') return num < targetNum;
				if (op === '<=') return num <= targetNum;
				return false;
			};
		}

		return (val) => (val === null ? false : String(val).toLowerCase().includes(lower));
	}

	// Reset controls when switching tables or when the column structure changes
	let columnsKey = $derived(columns.join('\u0000'));
	let prevColumnsKey = '';

	$effect(() => {
		const currentKey = columnsKey;
		if (currentKey !== prevColumnsKey) {
			prevColumnsKey = currentKey;
			if (filterTimer) clearTimeout(filterTimer);
			globalSearchInput = '';
			globalSearch = '';
			filterInputs = {};
			activeFilters = {};
			hiddenCols = {};
			sortColIdx = null;
			sortDir = 'asc';
			editingCell = null;
			drawerSourceIndex = null;
			drawerEditColIdx = null;
			drawerEditDraft = '';
			confirmDeleteRowId = null;
			showColumnMenu = false;
		}
	});

	// Apply external filter requests (for example, clicking values inside DataProfiler)
	let lastExternalNonce = -1;

	$effect(() => {
		const req = externalFilter;
		if (!req || req.nonce === lastExternalNonce) return;
		const colIdx = columns.indexOf(req.colName);
		if (colIdx === -1) return;

		lastExternalNonce = req.nonce;
		if (filterTimer) clearTimeout(filterTimer);
		showFilters = true;

		if (hiddenCols[req.colName]) {
			const nextHidden = { ...hiddenCols };
			delete nextHidden[req.colName];
			hiddenCols = nextHidden;
		}

		const nextInputs = { ...filterInputs };
		if (req.query === '') {
			delete nextInputs[colIdx];
		} else {
			nextInputs[colIdx] = req.query;
		}
		filterInputs = nextInputs;
		activeFilters = { ...nextInputs };
		globalSearch = globalSearchInput;
		editingCell = null;
	});

	let processedRows = $derived.by<ProcessedRow[]>(() => {
		const globalLower = globalSearch.trim().toLowerCase();
		const colMatchers: { colIdx: number; match: FilterMatcher }[] = [];

		for (const [idxStr, raw] of Object.entries(activeFilters)) {
			const match = buildMatcher(raw);
			if (match) {
				colMatchers.push({ colIdx: Number(idxStr), match });
			}
		}

		const colCount = columns.length;
		const hasFilter = globalLower !== '' || colMatchers.length > 0;
		const hasRowIds = Boolean(rowIds && rowIds.length === rows.length);

		const matched: ProcessedRow[] = [];

		for (let r = 0; r < rows.length; r++) {
			const row = rows[r];

			if (hasFilter) {
				if (globalLower !== '') {
					let hit = false;
					for (let c = 0; c < colCount; c++) {
						const cell = row[c];
						if (
							cell !== null &&
							cell !== undefined &&
							String(cell).toLowerCase().includes(globalLower)
						) {
							hit = true;
							break;
						}
					}
					if (!hit) continue;
				}

				let allMatched = true;
				for (let m = 0; m < colMatchers.length; m++) {
					const { colIdx, match } = colMatchers[m];
					const val = row[colIdx] === undefined ? null : row[colIdx];
					if (!match(val)) {
						allMatched = false;
						break;
					}
				}
				if (!allMatched) continue;
			}

			matched.push({
				sourceIndex: r,
				rowId: hasRowIds && rowIds ? rowIds[r] : null,
				cells: row
			});
		}

		if (sortColIdx !== null) {
			const idx = sortColIdx;
			const dir = sortDir;
			matched.sort((itemA, itemB) => {
				const a = itemA.cells[idx] === undefined ? null : itemA.cells[idx];
				const b = itemB.cells[idx] === undefined ? null : itemB.cells[idx];

				const aEmpty = a === null || a === '';
				const bEmpty = b === null || b === '';
				if (aEmpty && bEmpty) return 0;
				if (aEmpty) return 1;
				if (bEmpty) return -1;

				const cmp =
					typeof a === 'number' && typeof b === 'number'
						? a - b
						: collator.compare(String(a), String(b));
				return dir === 'asc' ? cmp : -cmp;
			});
		}

		return matched;
	});

	let activeColumnFilterCount = $derived(
		Object.values(filterInputs).filter((v) => v.trim() !== '').length
	);
	let isFiltered = $derived(processedRows.length !== rows.length);
	let hasActiveControls = $derived(
		globalSearchInput.trim() !== '' || activeColumnFilterCount > 0 || sortColIdx !== null
	);

	// Keep drawer synced with currently visible filtered/sorted list
	let drawerPosition = $derived.by(() => {
		if (drawerSourceIndex === null) return -1;
		return processedRows.findIndex((item) => item.sourceIndex === drawerSourceIndex);
	});
	let activeDrawerRow = $derived(drawerPosition >= 0 ? processedRows[drawerPosition] : null);

	$effect(() => {
		if (drawerSourceIndex !== null && drawerPosition === -1) {
			drawerSourceIndex = null;
			drawerEditColIdx = null;
			drawerEditDraft = '';
			confirmDeleteRowId = null;
		}
	});

	// Reset vertical scroll position whenever table, filter result size, or sort state changes
	let scrollResetToken = $derived(
		`${columnsKey}\u0001${processedRows.length}\u0001${sortColIdx ?? ''}\u0001${sortDir}`
	);

	$effect(() => {
		if (scrollResetToken.length >= 0) {
			scrollTop = 0;
			if (scrollEl) scrollEl.scrollTop = 0;
		}
	});

	let startIndex = $derived(Math.max(0, Math.floor(scrollTop / ROW_HEIGHT) - OVERSCAN));
	let endIndex = $derived(
		Math.min(processedRows.length, Math.ceil((scrollTop + containerHeight) / ROW_HEIGHT) + OVERSCAN)
	);
	let visibleRows = $derived(processedRows.slice(startIndex, endIndex));
	let topPad = $derived(startIndex * ROW_HEIGHT);
	let bottomPad = $derived(Math.max(0, (processedRows.length - endIndex) * ROW_HEIGHT));

	function handleScroll(e: Event) {
		scrollTop = (e.currentTarget as HTMLDivElement).scrollTop;
	}

	function parseEditedValue(
		raw: string,
		colName: string
	): { ok: true; value: CellValue } | { ok: false; error: string } {
		if (raw === '') return { ok: true, value: null };
		const colType = getColumnType(colName)?.toUpperCase();

		if (colType === 'INTEGER') {
			const trimmed = raw.trim();
			if (trimmed === '') return { ok: true, value: null };
			const num = Number(trimmed);
			if (!Number.isFinite(num) || !Number.isInteger(num)) {
				return {
					ok: false,
					error: `"${colName}" is an INTEGER column. Enter a whole number or click NULL.`
				};
			}
			return { ok: true, value: num };
		}

		if (colType === 'REAL') {
			const trimmed = raw.trim();
			if (trimmed === '') return { ok: true, value: null };
			const num = Number(trimmed);
			if (!Number.isFinite(num)) {
				return {
					ok: false,
					error: `"${colName}" is a REAL column. Enter a valid number or click NULL.`
				};
			}
			return { ok: true, value: num };
		}

		return { ok: true, value: raw };
	}

	function isEditingCell(sourceIndex: number, colIdx: number): boolean {
		return editingCell !== null && editingCell.sourceIndex === sourceIndex && editingCell.colIdx === colIdx;
	}

	function startInlineEdit(item: ProcessedRow, colIdx: number) {
		if (!canEdit || item.rowId === null) return;
		const colName = columns[colIdx];
		if (!colName) return;
		const currentVal = item.cells[colIdx];
		editingCell = {
			sourceIndex: item.sourceIndex,
			colIdx,
			rowId: item.rowId,
			colName,
			draft: currentVal === null || currentVal === undefined ? '' : String(currentVal)
		};
	}

	function cancelInlineEdit() {
		editingCell = null;
	}

	function commitInlineEdit(forceNull = false) {
		if (!editingCell || !onUpdateCell) return;
		const current = editingCell;

		if (forceNull) {
			onUpdateCell(current.rowId, current.colName, null);
			editingCell = null;
			return;
		}

		const parsed = parseEditedValue(current.draft, current.colName);
		if (!parsed.ok) {
			onNotify?.('error', parsed.error);
			return;
		}

		const origVal = rows[current.sourceIndex]?.[current.colIdx] ?? null;
		if (parsed.value !== origVal) {
			onUpdateCell(current.rowId, current.colName, parsed.value);
		}
		editingCell = null;
	}

	function handleInlineKeydown(e: KeyboardEvent) {
		if (e.key === 'Enter') {
			e.preventDefault();
			commitInlineEdit(false);
		} else if (e.key === 'Escape') {
			e.preventDefault();
			e.stopPropagation();
			cancelInlineEdit();
		}
	}

	function focusOnMount(node: HTMLInputElement | HTMLTextAreaElement) {
		node.focus();
		node.select();
	}

	function openRowDrawer(item: ProcessedRow) {
		editingCell = null;
		drawerSourceIndex = item.sourceIndex;
		drawerEditColIdx = null;
		drawerEditDraft = '';
		confirmDeleteRowId = null;
	}

	function closeRowDrawer() {
		drawerSourceIndex = null;
		drawerEditColIdx = null;
		drawerEditDraft = '';
		confirmDeleteRowId = null;
	}

	function navigateDrawer(delta: number) {
		if (drawerPosition < 0) return;
		const nextPos = drawerPosition + delta;
		if (nextPos < 0 || nextPos >= processedRows.length) return;
		drawerSourceIndex = processedRows[nextPos].sourceIndex;
		drawerEditColIdx = null;
		drawerEditDraft = '';
		confirmDeleteRowId = null;
	}

	function startDrawerEdit(colIdx: number, val: CellValue) {
		if (!canEdit) return;
		drawerEditColIdx = colIdx;
		drawerEditDraft = val === null || val === undefined ? '' : String(val);
	}

	function commitDrawerEdit(forceNull = false) {
		if (!activeDrawerRow || activeDrawerRow.rowId === null || drawerEditColIdx === null || !onUpdateCell) {
			return;
		}
		const colName = columns[drawerEditColIdx];
		if (!colName) return;

		if (forceNull) {
			onUpdateCell(activeDrawerRow.rowId, colName, null);
			drawerEditColIdx = null;
			drawerEditDraft = '';
			return;
		}

		const parsed = parseEditedValue(drawerEditDraft, colName);
		if (!parsed.ok) {
			onNotify?.('error', parsed.error);
			return;
		}

		const origVal = activeDrawerRow.cells[drawerEditColIdx] ?? null;
		if (parsed.value !== origVal) {
			onUpdateCell(activeDrawerRow.rowId, colName, parsed.value);
		}
		drawerEditColIdx = null;
		drawerEditDraft = '';
	}

	function handleDeleteDrawerRow() {
		if (!activeDrawerRow || activeDrawerRow.rowId === null || !onDeleteRow) return;
		if (confirmDeleteRowId !== activeDrawerRow.rowId) {
			confirmDeleteRowId = activeDrawerRow.rowId;
			return;
		}
		const idToDelete = activeDrawerRow.rowId;
		confirmDeleteRowId = null;
		drawerSourceIndex = null;
		onDeleteRow(idToDelete);
	}

	async function copyText(text: string, label: string) {
		try {
			await navigator.clipboard.writeText(text);
			onNotify?.('success', `Copied ${label}.`);
		} catch {
			onNotify?.('error', 'Clipboard access was blocked by the browser.');
		}
	}

	function copyRowAsJson(item: ProcessedRow) {
		const obj: Record<string, CellValue> = {};
		columns.forEach((col, i) => {
			obj[col] = item.cells[i] ?? null;
		});
		void copyText(JSON.stringify(obj, null, 2), 'row as JSON');
	}

	function copyRowAsTsv(item: ProcessedRow) {
		const line = columns
			.map((_, i) => {
				const v = item.cells[i];
				return v === null || v === undefined ? '' : String(v).replace(/\t|\r?\n/g, ' ');
			})
			.join('\t');
		void copyText(line, 'row as TSV');
	}

	function csvEscapeCell(val: CellValue): string {
		if (val === null || val === undefined) return '';
		const str = String(val);
		if (/[",\r\n]/.test(str)) {
			return `"${str.replace(/"/g, '""')}"`;
		}
		return str;
	}

	function safeDownloadFile(content: string, mimeType: string, ext: string) {
		const safeBase = (exportBaseName || 'filtered_data')
			.replace(/[^a-zA-Z0-9_-]+/g, '_')
			.toLowerCase();
		const suffix = isFiltered ? '_filtered' : '';
		const blob = new Blob([content], { type: mimeType });
		const url = URL.createObjectURL(blob);
		const a = document.createElement('a');
		a.href = url;
		a.download = `${safeBase}${suffix}.${ext}`;
		a.click();
		setTimeout(() => URL.revokeObjectURL(url), 1000);
	}

	function exportViewCsv() {
		if (visibleColIndices.length === 0) return;
		const headerLine = visibleColIndices.map((idx) => csvEscapeCell(columns[idx])).join(',');
		const dataLines = processedRows.map((item) =>
			visibleColIndices.map((idx) => csvEscapeCell(item.cells[idx] ?? null)).join(',')
		);
		const csv = '\uFEFF' + [headerLine, ...dataLines].join('\r\n');
		safeDownloadFile(csv, 'text/csv;charset=utf-8', 'csv');
		onNotify?.(
			'success',
			`Exported ${processedRows.length.toLocaleString()} visible row(s) to CSV.`
		);
	}

	function exportViewJson() {
		if (visibleColIndices.length === 0) return;
		const records = processedRows.map((item) => {
			const obj: Record<string, CellValue> = {};
			for (const idx of visibleColIndices) {
				obj[columns[idx]] = item.cells[idx] ?? null;
			}
			return obj;
		});
		safeDownloadFile(JSON.stringify(records, null, 2), 'application/json;charset=utf-8', 'json');
		onNotify?.(
			'success',
			`Exported ${processedRows.length.toLocaleString()} visible row(s) to JSON.`
		);
	}

	function handleWindowKeydown(e: KeyboardEvent) {
		if (e.key === 'Escape') {
			if (showColumnMenu) {
				showColumnMenu = false;
			} else if (drawerSourceIndex !== null && drawerEditColIdx === null) {
				closeRowDrawer();
			}
		}
	}
</script>

<svelte:window onkeydown={handleWindowKeydown} />

<div class="overflow-hidden rounded-xl border border-slate-200 bg-white shadow-sm">
	{#if columns.length === 0}
		<div class="flex h-48 items-center justify-center p-6 text-sm text-slate-500">
			No columns to display.
		</div>
	{:else}
		<!-- Toolbar Search, Filter, Column Visibility & Export Controls -->
		<div
			class="flex flex-wrap items-center justify-between gap-2 border-b border-slate-200 bg-slate-50/80 px-3 py-2"
		>
			<div class="relative min-w-48 flex-1 sm:max-w-72">
				<svg
					xmlns="http://www.w3.org/2000/svg"
					viewBox="0 0 24 24"
					fill="none"
					stroke="currentColor"
					stroke-width="2"
					stroke-linecap="round"
					stroke-linejoin="round"
					class="pointer-events-none absolute top-1/2 left-2.5 h-3.5 w-3.5 -translate-y-1/2 text-slate-400"
					aria-hidden="true"
				>
					<circle cx="11" cy="11" r="8" />
					<path d="m21 21-4.3-4.3" />
				</svg>
				<input
					type="text"
					bind:value={globalSearchInput}
					oninput={scheduleFilterApply}
					placeholder="Search across all columns..."
					aria-label="Search across all columns"
					class="w-full rounded-lg border border-slate-200 bg-white py-1 pr-7 pl-8 text-xs text-slate-700 placeholder-slate-400 focus:border-indigo-500 focus:outline-none"
				/>
				{#if globalSearchInput}
					<button
						type="button"
						onclick={clearGlobalSearch}
						aria-label="Clear search"
						class="absolute top-1/2 right-2 -translate-y-1/2 text-xs text-slate-400 hover:text-slate-700"
					>
						✕
					</button>
				{/if}
			</div>

			<div class="flex flex-wrap items-center gap-1.5">
				{#if sortColIdx !== null && columns[sortColIdx] !== undefined}
					<button
						type="button"
						onclick={clearSort}
						title="Click to reset sorting"
						class="inline-flex items-center gap-1 rounded-lg border border-indigo-200 bg-indigo-50 px-2 py-1 text-[11px] font-medium text-indigo-700 transition hover:bg-indigo-100"
					>
						<span>{columns[sortColIdx]} {sortDir === 'asc' ? '↑' : '↓'}</span>
						<span class="opacity-65">✕</span>
					</button>
				{/if}

				<!-- Column Visibility Dropdown -->
				<div class="relative">
					<button
						type="button"
						onclick={() => (showColumnMenu = !showColumnMenu)}
						class="inline-flex items-center gap-1.5 rounded-lg border px-2.5 py-1 text-[11px] font-medium transition {hiddenCount > 0 || showColumnMenu
							? 'border-indigo-200 bg-indigo-50 text-indigo-700'
							: 'border-slate-200 bg-white text-slate-600 hover:bg-slate-100'}"
					>
						<span>Columns</span>
						{#if hiddenCount > 0}
							<span class="rounded-full bg-indigo-600 px-1.5 text-[10px] font-semibold text-white">
								{visibleColIndices.length}/{columns.length}
							</span>
						{/if}
					</button>

					{#if showColumnMenu}
						<button
							type="button"
							tabindex="-1"
							aria-label="Close column visibility menu"
							onclick={() => (showColumnMenu = false)}
							class="fixed inset-0 z-30 cursor-default"
						></button>

						<div
							class="absolute right-0 z-40 mt-1.5 w-60 rounded-xl border border-slate-200 bg-white p-2 shadow-lg"
						>
							<div class="mb-1.5 flex items-center justify-between border-b border-slate-100 px-1.5 pb-1.5">
								<span class="text-[11px] font-semibold text-slate-700">Visible Columns</span>
								{#if hiddenCount > 0}
									<button
										type="button"
										onclick={showAllColumns}
										class="text-[10px] font-semibold text-indigo-600 hover:underline"
									>
										Show all
									</button>
								{/if}
							</div>

							<div class="max-h-60 space-y-0.5 overflow-y-auto">
								{#each columns as col, idx (idx)}
									<div class="flex items-center justify-between gap-1 rounded px-1.5 py-1 hover:bg-slate-50">
										<label class="flex min-w-0 flex-1 cursor-pointer items-center gap-2 text-xs text-slate-700 select-none">
											<input
												type="checkbox"
												checked={!hiddenCols[col]}
												onchange={() => toggleColumnVisibility(col)}
												class="h-3.5 w-3.5 rounded border-slate-300 text-indigo-600 focus:ring-indigo-500"
											/>
											<span class="truncate" title={col}>{col}</span>
										</label>
										<button
											type="button"
											onclick={() => hideOtherColumns(col)}
											title="Show only {col}"
											class="shrink-0 rounded px-1 py-0.5 text-[10px] text-slate-400 hover:bg-slate-200 hover:text-slate-700"
										>
											only
										</button>
									</div>
								{/each}
							</div>
						</div>
					{/if}
				</div>

				<button
					type="button"
					onclick={() => (showFilters = !showFilters)}
					class="inline-flex items-center gap-1.5 rounded-lg border px-2.5 py-1 text-[11px] font-medium transition {showFilters
						? 'border-indigo-200 bg-indigo-50 text-indigo-700'
						: 'border-slate-200 bg-white text-slate-600 hover:bg-slate-100'}"
				>
					<span>Column Filters</span>
					{#if activeColumnFilterCount > 0}
						<span class="rounded-full bg-indigo-600 px-1.5 text-[10px] font-semibold text-white">
							{activeColumnFilterCount}
						</span>
					{/if}
				</button>

				{#if isFiltered || hiddenCount > 0}
					<div class="inline-flex items-center overflow-hidden rounded-lg border border-slate-200 bg-white">
						<button
							type="button"
							disabled={processedRows.length === 0 || visibleColIndices.length === 0}
							onclick={exportViewCsv}
							title="Export visible rows & columns to CSV"
							class="border-r border-slate-200 px-2 py-1 text-[11px] font-medium text-slate-600 transition hover:bg-slate-100 disabled:opacity-40"
						>
							View CSV
						</button>
						<button
							type="button"
							disabled={processedRows.length === 0 || visibleColIndices.length === 0}
							onclick={exportViewJson}
							title="Export visible rows & columns to JSON"
							class="px-2 py-1 text-[11px] font-medium text-slate-600 transition hover:bg-slate-100 disabled:opacity-40"
						>
							JSON
						</button>
					</div>
				{/if}

				{#if hasActiveControls}
					<button
						type="button"
						onclick={clearAllControls}
						class="rounded-lg border border-slate-200 bg-white px-2.5 py-1 text-[11px] font-medium text-slate-600 transition hover:border-red-200 hover:bg-red-50 hover:text-red-600"
					>
						Clear
					</button>
				{/if}
			</div>
		</div>

		{#if visibleColIndices.length === 0}
			<div class="flex h-48 flex-col items-center justify-center gap-2 p-6 text-sm text-slate-500">
				<p>All columns are currently hidden.</p>
				<button
					type="button"
					onclick={showAllColumns}
					class="rounded-lg bg-indigo-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-indigo-700"
				>
					Show all columns
				</button>
			</div>
		{:else}
			<!-- Virtualized Table Container -->
			<div
				bind:this={scrollEl}
				bind:clientHeight={containerHeight}
				onscroll={handleScroll}
				class="overflow-auto {maxHeightClass}"
			>
				<table class="min-w-full border-separate border-spacing-0 text-left text-xs">
					<thead>
						<!-- Header Row 1: Sortable Column Titles -->
						<tr>
							<th
								class="sticky top-0 left-0 z-30 h-9 w-12 border-r border-b border-slate-200 bg-slate-100 px-2.5 text-right font-medium text-slate-400 select-none"
							>
								#
							</th>
							{#each visibleColIndices as colIdx (colIdx)}
								<th
									aria-sort={sortColIdx === colIdx
										? sortDir === 'asc'
											? 'ascending'
											: 'descending'
										: 'none'}
									class="sticky top-0 z-20 h-9 min-w-32 border-r border-b border-slate-200 p-0 whitespace-nowrap last:border-r-0 {sortColIdx ===
									colIdx
										? 'bg-indigo-50 text-indigo-800'
										: 'bg-slate-100 text-slate-700'}"
								>
									<button
										type="button"
										onclick={() => handleSort(colIdx)}
										title="Click to sort by {columns[colIdx]} (Asc → Desc → Default)"
										class="flex h-9 w-full items-center justify-between gap-2 px-3 text-left font-semibold transition hover:bg-indigo-50/70"
									>
										<span class="flex items-center gap-1.5">
											<span>{columns[colIdx]}</span>
											{#if isPrimaryKeyColumn(columns[colIdx])}
												<span class="rounded bg-amber-100 px-1 py-0.5 text-[9px] font-bold text-amber-700">
													PK
												</span>
											{/if}
											{#if getColumnType(columns[colIdx])}
												<span
													class="rounded px-1 py-0.5 text-[10px] font-medium {sortColIdx === colIdx
														? 'bg-indigo-100 text-indigo-600'
														: 'bg-slate-200/80 text-slate-500'}"
												>
													{getColumnType(columns[colIdx])}
												</span>
											{/if}
										</span>
										<span
											aria-hidden="true"
											class="text-[11px] leading-none {sortColIdx === colIdx
												? 'font-bold text-indigo-600'
												: 'text-slate-300'}"
										>
											{#if sortColIdx === colIdx}
												{sortDir === 'asc' ? '↑' : '↓'}
											{:else}
												↕
											{/if}
										</span>
									</button>
								</th>
							{/each}
						</tr>

						<!-- Header Row 2: Per-Column Quick Filter -->
						{#if showFilters}
							<tr>
								<th
									class="sticky top-9 left-0 z-30 h-9 border-r border-b border-slate-200 bg-slate-50 px-1.5 text-center text-[10px] text-slate-400 select-none"
								>
									⌕
								</th>
								{#each visibleColIndices as colIdx (colIdx)}
									<th
										class="sticky top-9 z-20 h-9 border-r border-b border-slate-200 bg-slate-50 px-1.5 py-1 font-normal last:border-r-0"
									>
										<div class="relative flex items-center">
											<input
												type="text"
												value={filterInputs[colIdx] ?? ''}
												oninput={(e) => handleColumnFilterInput(colIdx, e.currentTarget.value)}
												placeholder="Filter..."
												aria-label="Filter {columns[colIdx]}"
												title="Filter {columns[colIdx]} — supports text, >100, <=50, =value, !=value, is:null, !null"
												class="w-full rounded border px-2 py-0.5 pr-5 text-[11px] text-slate-700 placeholder-slate-400 focus:border-indigo-500 focus:outline-none {filterInputs[
													colIdx
												]
													? 'border-indigo-300 bg-indigo-50/40'
													: 'border-slate-200 bg-white'}"
											/>
											{#if filterInputs[colIdx]}
												<button
													type="button"
													onclick={() => clearColumnFilter(colIdx)}
													aria-label="Clear {columns[colIdx]} filter"
													class="absolute right-1 text-[10px] text-slate-400 hover:text-slate-700"
												>
													✕
												</button>
											{/if}
										</div>
									</th>
								{/each}
							</tr>
						{/if}
					</thead>

					<tbody class="bg-white">
						{#if processedRows.length === 0}
							<tr>
								<td
									colspan={visibleColIndices.length + 1}
									class="px-4 py-12 text-center text-sm text-slate-400"
								>
									{#if rows.length > 0 && hasActiveControls}
										<span>No rows match the current filter.</span>
										<button
											type="button"
											onclick={clearAllControls}
											class="ml-1.5 font-medium text-indigo-600 underline hover:text-indigo-800"
										>
											Reset filters
										</button>
									{:else}
										0 rows returned.
									{/if}
								</td>
							</tr>
						{:else}
							{#if topPad > 0}
								<tr aria-hidden="true">
									<td
										colspan={visibleColIndices.length + 1}
										style="height: {topPad}px; padding: 0; border: 0;"
									></td>
								</tr>
							{/if}

							{#each visibleRows as item, localIdx (item.sourceIndex)}
								<tr class="group hover:bg-indigo-50/40">
									<td
										class="sticky left-0 z-10 h-8.5 border-r border-b border-slate-100 bg-slate-50 p-0 text-right font-mono text-[11px] text-slate-400 group-hover:bg-indigo-50/70"
									>
										<button
											type="button"
											onclick={() => openRowDrawer(item)}
											title="Click to inspect row details"
											class="flex h-8.5 w-full items-center justify-end px-2.5 transition hover:text-indigo-700"
										>
											{startIndex + localIdx + 1}
										</button>
									</td>

									{#each visibleColIndices as colIdx (colIdx)}
										<td
											ondblclick={() => startInlineEdit(item, colIdx)}
											title={isEditingCell(item.sourceIndex, colIdx)
												? ''
												: item.cells[colIdx] === null || item.cells[colIdx] === undefined
													? canEdit
														? 'NULL — double-click to edit'
														: 'NULL'
													: canEdit
														? `${String(item.cells[colIdx])} — double-click to edit`
														: String(item.cells[colIdx])}
											class="h-8.5 max-w-65 truncate border-r border-b border-slate-100 whitespace-nowrap last:border-r-0 {isEditingCell(
												item.sourceIndex,
												colIdx
											)
												? 'overflow-visible bg-indigo-50/70 p-0.5'
												: 'px-3'} {typeof item.cells[colIdx] === 'number' &&
											!isEditingCell(item.sourceIndex, colIdx)
												? 'text-right font-mono text-slate-800'
												: 'text-slate-700'} {canEdit ? 'cursor-text' : ''}"
										>
											{#if isEditingCell(item.sourceIndex, colIdx) && editingCell}
												<div class="flex h-7 items-center gap-1">
													<input
														type="text"
														{@attach focusOnMount}
														bind:value={editingCell.draft}
														onkeydown={handleInlineKeydown}
														aria-label="Edit {columns[colIdx]}"
														class="h-7 min-w-24 flex-1 rounded border border-indigo-500 bg-white px-2 text-xs text-slate-900 focus:outline-none"
													/>
													<button
														type="button"
														onmousedown={(e) => e.preventDefault()}
														onclick={() => commitInlineEdit(false)}
														title="Save (Enter)"
														aria-label="Save cell"
														class="flex h-6 w-6 shrink-0 items-center justify-center rounded bg-indigo-600 text-[11px] font-bold text-white hover:bg-indigo-700"
													>
														✓
													</button>
													<button
														type="button"
														onmousedown={(e) => e.preventDefault()}
														onclick={() => commitInlineEdit(true)}
														title="Set value to NULL"
														class="h-6 shrink-0 rounded border border-slate-300 bg-white px-1 text-[9px] font-semibold text-slate-600 hover:bg-slate-100"
													>
														NULL
													</button>
													<button
														type="button"
														onmousedown={(e) => e.preventDefault()}
														onclick={cancelInlineEdit}
														title="Cancel (Esc)"
														aria-label="Cancel edit"
														class="flex h-6 w-6 shrink-0 items-center justify-center rounded border border-slate-300 bg-white text-[10px] text-slate-500 hover:bg-red-50 hover:text-red-600"
													>
														✕
													</button>
												</div>
											{:else if item.cells[colIdx] === null || item.cells[colIdx] === undefined}
												<span
													class="rounded bg-slate-100 px-1.5 py-0.5 text-[10px] font-medium text-slate-400 italic"
												>
													NULL
												</span>
											{:else}
												{item.cells[colIdx]}
											{/if}
										</td>
									{/each}
								</tr>
							{/each}

							{#if bottomPad > 0}
								<tr aria-hidden="true">
									<td
										colspan={visibleColIndices.length + 1}
										style="height: {bottomPad}px; padding: 0; border: 0;"
									></td>
								</tr>
							{/if}
						{/if}
					</tbody>
				</table>
			</div>
		{/if}

		<!-- Footer Status -->
		<div
			class="flex flex-wrap items-center justify-between gap-2 border-t border-slate-200 bg-slate-50 px-3 py-1.5 text-[11px] text-slate-500"
		>
			<div class="flex flex-wrap items-center gap-2">
				<span>
					{#if isFiltered}
						Showing <strong class="font-semibold text-slate-700">{processedRows.length.toLocaleString()}</strong>
						of {rows.length.toLocaleString()} row(s)
					{:else}
						Showing {processedRows.length.toLocaleString()} row(s)
					{/if}
					&bull; {visibleColIndices.length}{#if hiddenCount > 0}/{columns.length}{/if} column(s)
				</span>
				{#if canEdit}
					<span class="hidden rounded bg-emerald-50 px-1.5 py-0.5 text-[10px] font-medium text-emerald-700 sm:inline">
						Double-click cell to edit &bull; Click # to inspect row
					</span>
				{:else}
					<span class="hidden text-slate-400 sm:inline">
						Click # to inspect row
					</span>
				{/if}
			</div>

			{#if processedRows.length > 0 && visibleColIndices.length > 0}
				<span>
					Rows {(startIndex + 1).toLocaleString()}–{Math.min(endIndex, processedRows.length).toLocaleString()} rendered
				</span>
			{/if}
		</div>
	{/if}
</div>

<!-- Row Detail Drawer -->
{#if activeDrawerRow}
	<div class="fixed inset-0 z-50 flex justify-end">
		<button
			type="button"
			tabindex="-1"
			aria-label="Close row inspector"
			onclick={closeRowDrawer}
			class="fixed inset-0 bg-slate-900/40 backdrop-blur-[1px]"
		></button>

		<div
			role="dialog"
			aria-modal="true"
			aria-labelledby="row-drawer-title"
			class="relative z-10 flex h-full w-full max-w-lg flex-col border-l border-slate-200 bg-white shadow-2xl"
		>
			<div class="flex items-center justify-between gap-2 border-b border-slate-200 bg-slate-50 px-4 py-3">
				<div>
					<h3 id="row-drawer-title" class="text-sm font-bold text-slate-900">
						Row #{(drawerPosition + 1).toLocaleString()}
						{#if activeDrawerRow.rowId !== null}
							<span class="ml-1.5 rounded bg-slate-200 px-1.5 py-0.5 font-mono text-[10px] font-medium text-slate-600">
								rowid: {activeDrawerRow.rowId}
							</span>
						{/if}
					</h3>
					{#if sourceTable}
						<p class="mt-0.5 text-[11px] text-slate-500">{sourceTable}</p>
					{/if}
				</div>

				<div class="flex items-center gap-1">
					<button
						type="button"
						disabled={drawerPosition <= 0}
						onclick={() => navigateDrawer(-1)}
						title="Previous row"
						aria-label="Previous row"
						class="rounded-lg border border-slate-200 bg-white px-2 py-1 text-xs font-medium text-slate-600 hover:bg-slate-100 disabled:opacity-40"
					>
						←
					</button>
					<button
						type="button"
						disabled={drawerPosition >= processedRows.length - 1}
						onclick={() => navigateDrawer(1)}
						title="Next row"
						aria-label="Next row"
						class="rounded-lg border border-slate-200 bg-white px-2 py-1 text-xs font-medium text-slate-600 hover:bg-slate-100 disabled:opacity-40"
					>
						→
					</button>
					<button
						type="button"
						onclick={closeRowDrawer}
						aria-label="Close drawer"
						class="ml-1 rounded-lg px-2 py-1 text-sm text-slate-500 hover:bg-slate-200 hover:text-slate-900"
					>
						✕
					</button>
				</div>
			</div>

			<div class="flex flex-wrap items-center gap-1.5 border-b border-slate-100 px-4 py-2">
				<button
					type="button"
					onclick={() => copyRowAsJson(activeDrawerRow)}
					class="rounded-md border border-slate-200 bg-white px-2.5 py-1 text-[11px] font-medium text-slate-700 hover:bg-slate-50"
				>
					Copy JSON
				</button>
				<button
					type="button"
					onclick={() => copyRowAsTsv(activeDrawerRow)}
					class="rounded-md border border-slate-200 bg-white px-2.5 py-1 text-[11px] font-medium text-slate-700 hover:bg-slate-50"
				>
					Copy TSV
				</button>

				{#if canDelete && activeDrawerRow.rowId !== null}
					<div class="ml-auto flex items-center gap-1.5">
						{#if confirmDeleteRowId === activeDrawerRow.rowId}
							<button
								type="button"
								onclick={() => (confirmDeleteRowId = null)}
								class="rounded-md border border-slate-200 bg-white px-2 py-1 text-[11px] font-medium text-slate-600 hover:bg-slate-50"
							>
								Cancel
							</button>
							<button
								type="button"
								onclick={handleDeleteDrawerRow}
								class="rounded-md bg-red-600 px-2.5 py-1 text-[11px] font-semibold text-white hover:bg-red-700"
							>
								Confirm Delete
							</button>
						{:else}
							<button
								type="button"
								onclick={handleDeleteDrawerRow}
								class="rounded-md border border-red-200 bg-red-50 px-2.5 py-1 text-[11px] font-medium text-red-700 hover:bg-red-100"
							>
								Delete Row
							</button>
						{/if}
					</div>
				{/if}
			</div>

			<div class="flex-1 divide-y divide-slate-100 overflow-y-auto px-4 py-2">
				{#each columns as colName, colIdx (colIdx)}
					<div class="py-2.5">
						<div class="mb-1 flex items-center justify-between gap-2">
							<div class="flex min-w-0 items-center gap-1.5">
								<span class="truncate text-xs font-semibold text-slate-700" title={colName}>
									{colName}
								</span>
								{#if getColumnType(colName)}
									<span class="rounded bg-slate-100 px-1 py-0.5 font-mono text-[9px] text-slate-500">
										{getColumnType(colName)}
									</span>
								{/if}
								{#if hiddenCols[colName]}
									<span class="rounded bg-amber-50 px-1 py-0.5 text-[9px] font-medium text-amber-700">
										hidden
									</span>
								{/if}
							</div>

							<div class="flex shrink-0 items-center gap-1">
								{#if activeDrawerRow.cells[colIdx] !== null && activeDrawerRow.cells[colIdx] !== undefined}
									<button
										type="button"
										onclick={() =>
											void copyText(String(activeDrawerRow.cells[colIdx] ?? ''), colName)}
										class="rounded px-1.5 py-0.5 text-[10px] font-medium text-slate-500 hover:bg-slate-100 hover:text-slate-800"
									>
										Copy
									</button>
								{/if}
								{#if canEdit && activeDrawerRow.rowId !== null && drawerEditColIdx !== colIdx}
									<button
										type="button"
										onclick={() => startDrawerEdit(colIdx, activeDrawerRow.cells[colIdx] ?? null)}
										class="rounded px-1.5 py-0.5 text-[10px] font-medium text-indigo-600 hover:bg-indigo-50"
									>
										Edit
									</button>
								{/if}
							</div>
						</div>

						{#if drawerEditColIdx === colIdx}
							<div class="space-y-1.5">
								<textarea
									{@attach focusOnMount}
									bind:value={drawerEditDraft}
									rows="2"
									onkeydown={(e) => {
										if (e.key === 'Escape') {
											e.preventDefault();
											drawerEditColIdx = null;
											drawerEditDraft = '';
										} else if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
											e.preventDefault();
											commitDrawerEdit(false);
										}
									}}
									class="w-full rounded-lg border border-indigo-400 bg-white p-2 font-mono text-xs text-slate-800 focus:border-indigo-500 focus:outline-none"
								></textarea>
								<div class="flex items-center justify-end gap-1.5">
									<button
										type="button"
										onclick={() => {
											drawerEditColIdx = null;
											drawerEditDraft = '';
										}}
										class="rounded border border-slate-200 px-2 py-1 text-[11px] font-medium text-slate-600 hover:bg-slate-50"
									>
										Cancel
									</button>
									<button
										type="button"
										onclick={() => commitDrawerEdit(true)}
										class="rounded border border-slate-200 px-2 py-1 text-[11px] font-medium text-slate-700 hover:bg-slate-100"
									>
										Set NULL
									</button>
									<button
										type="button"
										onclick={() => commitDrawerEdit(false)}
										class="rounded bg-indigo-600 px-2.5 py-1 text-[11px] font-semibold text-white hover:bg-indigo-700"
									>
										Save
									</button>
								</div>
							</div>
						{:else if activeDrawerRow.cells[colIdx] === null || activeDrawerRow.cells[colIdx] === undefined}
							<span class="inline-block rounded bg-slate-100 px-1.5 py-0.5 text-[11px] font-medium text-slate-400 italic">
								NULL
							</span>
						{:else}
							<p class="rounded-lg bg-slate-50 px-2.5 py-1.5 text-xs wrap-break-word whitespace-pre-wrap text-slate-800 {typeof activeDrawerRow
								.cells[colIdx] === 'number'
								? 'font-mono'
								: ''}">
								{activeDrawerRow.cells[colIdx]}
							</p>
						{/if}
					</div>
				{/each}
			</div>
		</div>
	</div>
{/if}
