<script lang="ts">
	import type { CleanAction, TableSchema } from '../types/data';

	export type CleanToolTab = 'rows' | 'replace' | 'transform' | 'columns';

	export interface CleanJumpRequest {
		column: string;
		tool?: CleanToolTab;
		token: number;
	}

	interface Props {
		table: TableSchema;
		isBusy: boolean;
		undoCount: number;
		undoLatestLabel: string | null;
		displayedRowCount: number;
		jumpRequest?: CleanJumpRequest | null;
		onApplyClean: (action: CleanAction) => void;
		onRequestDropColumn: (columnName: string) => void;
		onUndo: () => void;
		onLoadFullTable: () => void;
	}

	let {
		table,
		isBusy,
		undoCount,
		undoLatestLabel,
		displayedRowCount,
		jumpRequest = null,
		onApplyClean,
		onRequestDropColumn,
		onUndo,
		onLoadFullTable
	}: Props = $props();

	let showAdvanced = $state(false);
	let activeTool = $state<CleanToolTab>('rows');

	// Quick Clean: Fill Empty
	let fillColumn = $state('');
	let fillValue = $state('0');

	// Deduplicate by key columns
	let dedupKeySelection = $state<Record<string, boolean>>({});
	let dedupKeep = $state<'first' | 'last'>('first');

	// Find & Replace
	let replaceColumn = $state('');
	let findText = $state('');
	let replaceText = $state('');
	let caseSensitive = $state(false);
	let useRegex = $state(false);
	let wholeCell = $state(false);

	// Transform: Case & Cast
	let caseColumn = $state('');
	let caseMode = $state<'upper' | 'lower' | 'title'>('title');
	let castColumn = $state('');
	let castTarget = $state<'TEXT' | 'INTEGER' | 'REAL'>('INTEGER');
	let invalidToNull = $state(true);

	// Columns: Rename / Drop / Split / Merge
	let manageColumn = $state('');
	let renameNewName = $state('');

	let splitColumn = $state('');
	let splitDelimiter = $state(',');
	let splitMaxParts = $state(2);
	let splitKeepOriginal = $state(true);

	let mergeSelection = $state<Record<string, boolean>>({});
	let mergeSeparator = $state(' ');
	let mergeNewName = $state('');
	let mergeDropSources = $state(false);

	let lastTableName = '';
	let lastJumpToken = -1;

	let columnNames = $derived(table.columns.map((c) => c.name));

	let selectedDedupKeys = $derived(columnNames.filter((c) => Boolean(dedupKeySelection[c])));
	let selectedMergeCols = $derived(columnNames.filter((c) => Boolean(mergeSelection[c])));

	// Keep column selections valid when switching tables or changing schema
	$effect(() => {
		const cols = table.columns.map((c) => c.name);
		const firstCol = cols[0] ?? '';

		if (table.name !== lastTableName) {
			lastTableName = table.name;
			fillColumn = '';
			replaceColumn = '';
			caseColumn = '';
			castColumn = firstCol;
			manageColumn = firstCol;
			renameNewName = firstCol;
			splitColumn = firstCol;
			dedupKeySelection = {};
			mergeSelection = {};
			mergeNewName = '';
			return;
		}

		if (fillColumn && !cols.includes(fillColumn)) fillColumn = '';
		if (replaceColumn && !cols.includes(replaceColumn)) replaceColumn = '';
		if (caseColumn && !cols.includes(caseColumn)) caseColumn = '';
		if (!cols.includes(castColumn)) castColumn = firstCol;
		if (!cols.includes(manageColumn)) {
			manageColumn = firstCol;
			renameNewName = firstCol;
		}
		if (!cols.includes(splitColumn)) splitColumn = firstCol;
	});

	// Handle direct jumps from Data Profile cards ("Clean →")
	$effect(() => {
		if (!jumpRequest || jumpRequest.token === lastJumpToken) return;
		lastJumpToken = jumpRequest.token;
		if (!columnNames.includes(jumpRequest.column)) return;

		fillColumn = jumpRequest.column;
		replaceColumn = jumpRequest.column;
		caseColumn = jumpRequest.column;
		castColumn = jumpRequest.column;
		manageColumn = jumpRequest.column;
		renameNewName = jumpRequest.column;
		splitColumn = jumpRequest.column;
		showAdvanced = true;
		if (jumpRequest.tool) {
			activeTool = jumpRequest.tool;
		}
	});

	function toggleDedupKey(col: string) {
		dedupKeySelection = { ...dedupKeySelection, [col]: !dedupKeySelection[col] };
	}

	function toggleMergeCol(col: string) {
		mergeSelection = { ...mergeSelection, [col]: !mergeSelection[col] };
	}

	function clearDedupKeys() {
		dedupKeySelection = {};
	}

	function selectAllDedupKeys() {
		const next: Record<string, boolean> = {};
		columnNames.forEach((c) => {
			next[c] = true;
		});
		dedupKeySelection = next;
	}

	function handleRenameChange(val: string) {
		manageColumn = val;
		renameNewName = val;
	}

	function runMerge() {
		if (selectedMergeCols.length < 2 || !mergeNewName.trim()) return;
		onApplyClean({
			type: 'merge_columns',
			columns: selectedMergeCols,
			separator: mergeSeparator,
			newName: mergeNewName.trim(),
			dropSources: mergeDropSources
		});
		mergeNewName = '';
		mergeSelection = {};
	}
</script>

<div class="mb-3 rounded-xl border border-slate-200 bg-white p-3 shadow-sm">
	<!-- Quick Clean Row -->
	<div class="flex flex-wrap items-center justify-between gap-2">
		<div class="flex flex-wrap items-center gap-1.5">
			<span class="mr-0.5 text-xs font-bold text-slate-700">Quick Clean:</span>
			<button
				type="button"
				disabled={isBusy}
				onclick={() => onApplyClean({ type: 'trim_whitespace' })}
				class="rounded-lg border border-slate-200 bg-slate-50 px-2.5 py-1 text-xs font-medium text-slate-700 transition hover:border-indigo-300 hover:bg-indigo-50 hover:text-indigo-700 disabled:opacity-40"
			>
				Trim Whitespace
			</button>
			<button
				type="button"
				disabled={isBusy}
				onclick={() => onApplyClean({ type: 'remove_empty_rows' })}
				class="rounded-lg border border-slate-200 bg-slate-50 px-2.5 py-1 text-xs font-medium text-slate-700 transition hover:border-indigo-300 hover:bg-indigo-50 hover:text-indigo-700 disabled:opacity-40"
			>
				Remove Empty Rows
			</button>
			<button
				type="button"
				disabled={isBusy || table.withoutRowId}
				title={table.withoutRowId
					? 'WITHOUT ROWID tables already enforce unique rows by primary key'
					: 'Remove exact duplicate rows'}
				onclick={() => onApplyClean({ type: 'deduplicate' })}
				class="rounded-lg border border-slate-200 bg-slate-50 px-2.5 py-1 text-xs font-medium text-slate-700 transition hover:border-indigo-300 hover:bg-indigo-50 hover:text-indigo-700 disabled:cursor-not-allowed disabled:opacity-40"
			>
				Remove Duplicates
			</button>

			<button
				type="button"
				disabled={isBusy || undoCount === 0}
				title={undoCount > 0 && undoLatestLabel
					? `Undo: ${undoLatestLabel}`
					: 'No cleaning steps to undo'}
				onclick={onUndo}
				class="rounded-lg border px-2.5 py-1 text-xs font-semibold transition disabled:cursor-not-allowed disabled:opacity-40 {undoCount > 0
					? 'border-indigo-200 bg-indigo-50 text-indigo-700 hover:bg-indigo-100'
					: 'border-slate-200 bg-white text-slate-400'}"
			>
				Undo{undoCount > 0 ? ` (${undoCount})` : ''}
			</button>
		</div>

		<div class="flex flex-wrap items-center gap-1.5">
			<select
				bind:value={fillColumn}
				aria-label="Column to fill"
				class="rounded-lg border border-slate-200 bg-white px-2 py-1 text-xs text-slate-700 focus:border-indigo-500 focus:outline-none"
			>
				<option value="">All columns</option>
				{#each table.columns as col (col.name)}
					<option value={col.name}>{col.name}</option>
				{/each}
			</select>
			<input
				type="text"
				bind:value={fillValue}
				placeholder="Fill value"
				aria-label="Default fill value"
				class="w-20 rounded-lg border border-slate-200 px-2 py-1 text-xs focus:border-indigo-500 focus:outline-none"
			/>
			<button
				type="button"
				disabled={isBusy}
				onclick={() =>
					onApplyClean({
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
				onclick={() => (showAdvanced = !showAdvanced)}
				class="rounded-lg border px-2.5 py-1 text-xs font-semibold transition {showAdvanced
					? 'border-indigo-300 bg-indigo-50 text-indigo-700'
					: 'border-slate-200 bg-white text-slate-700 hover:bg-slate-50'}"
			>
				{showAdvanced ? 'Hide Tools ▴' : 'More Tools ▾'}
			</button>
		</div>
	</div>

	<!-- Expandable Advanced Cleaning Drawer -->
	{#if showAdvanced}
		<div class="mt-3 border-t border-slate-100 pt-3">
			<div class="mb-3 flex flex-wrap gap-1.5">
				{#each [
					{ id: 'rows', label: 'Deduplicate by Key' },
					{ id: 'replace', label: 'Find & Replace' },
					{ id: 'transform', label: 'Case & Cast Type' },
					{ id: 'columns', label: 'Manage Columns' }
				] as subTab (subTab.id)}
					<button
						type="button"
						onclick={() => (activeTool = subTab.id as CleanToolTab)}
						class="rounded-md px-2.5 py-1 text-[11px] font-semibold transition {activeTool ===
						subTab.id
							? 'bg-slate-900 text-white'
							: 'bg-slate-100 text-slate-600 hover:bg-slate-200'}"
					>
						{subTab.label}
					</button>
				{/each}
			</div>

			{#if activeTool === 'rows'}
				{#if table.withoutRowId}
					<p class="rounded-lg bg-slate-50 px-3 py-2 text-xs text-slate-500">
						Key-based deduplication is unavailable for <code class="font-mono">WITHOUT ROWID</code> tables.
					</p>
				{:else}
					<div class="space-y-2.5">
						<div class="flex flex-wrap items-center justify-between gap-2">
							<p class="text-xs text-slate-600">
								Select key column(s) that identify duplicate records:
							</p>
							<div class="flex gap-2 text-[11px]">
								<button
									type="button"
									onclick={selectAllDedupKeys}
									class="font-medium text-indigo-600 hover:underline"
								>
									Select all
								</button>
								<button
									type="button"
									onclick={clearDedupKeys}
									class="font-medium text-slate-500 hover:underline"
								>
									Clear
								</button>
							</div>
						</div>

						<div class="flex max-h-28 flex-wrap gap-1.5 overflow-y-auto rounded-lg border border-slate-100 bg-slate-50 p-2">
							{#each columnNames as col (col)}
								<label class="flex cursor-pointer items-center gap-1.5 rounded-md border px-2 py-1 text-[11px] select-none {dedupKeySelection[col] ? 'border-indigo-300 bg-indigo-50 text-indigo-800' : 'border-slate-200 bg-white text-slate-700'}">
									<input
										type="checkbox"
										checked={Boolean(dedupKeySelection[col])}
										onchange={() => toggleDedupKey(col)}
										class="h-3 w-3 rounded border-slate-300 text-indigo-600"
									/>
									<span>{col}</span>
								</label>
							{/each}
						</div>

						<div class="flex flex-wrap items-center justify-between gap-2">
							<div class="flex items-center gap-2 text-xs text-slate-700">
								<label for="dedup-keep" class="font-medium">When duplicates exist:</label>
								<select
									id="dedup-keep"
									bind:value={dedupKeep}
									class="rounded-lg border border-slate-200 bg-white px-2 py-1 text-xs focus:border-indigo-500 focus:outline-none"
								>
									<option value="first">Keep first row</option>
									<option value="last">Keep last row</option>
								</select>
							</div>
							<button
								type="button"
								disabled={isBusy || selectedDedupKeys.length === 0}
								onclick={() =>
									onApplyClean({
										type: 'deduplicate_by_keys',
										columns: selectedDedupKeys,
										keep: dedupKeep
									})}
								class="rounded-lg bg-indigo-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-indigo-700 disabled:opacity-40"
							>
								Deduplicate ({selectedDedupKeys.length} key{selectedDedupKeys.length === 1 ? '' : 's'})
							</button>
						</div>
					</div>
				{/if}

			{:else if activeTool === 'replace'}
				<div class="grid grid-cols-1 gap-2 sm:grid-cols-3">
					<div>
						<label for="replace-col" class="mb-1 block text-[11px] font-medium text-slate-600">
							Target Column
						</label>
						<select
							id="replace-col"
							bind:value={replaceColumn}
							class="w-full rounded-lg border border-slate-200 bg-white px-2 py-1.5 text-xs focus:border-indigo-500 focus:outline-none"
						>
							<option value="">All columns</option>
							{#each columnNames as col (col)}
								<option value={col}>{col}</option>
							{/each}
						</select>
					</div>

					<div>
						<label for="find-input" class="mb-1 block text-[11px] font-medium text-slate-600">
							Find {useRegex ? '(Regex)' : ''}
						</label>
						<input
							id="find-input"
							type="text"
							bind:value={findText}
							placeholder={useRegex ? '^Rp\\s*' : 'Text to find...'}
							class="w-full rounded-lg border border-slate-200 px-2.5 py-1.5 text-xs focus:border-indigo-500 focus:outline-none"
						/>
					</div>

					<div>
						<label for="replace-input" class="mb-1 block text-[11px] font-medium text-slate-600">
							Replace With
						</label>
						<input
							id="replace-input"
							type="text"
							bind:value={replaceText}
							placeholder="Leave blank to remove"
							class="w-full rounded-lg border border-slate-200 px-2.5 py-1.5 text-xs focus:border-indigo-500 focus:outline-none"
						/>
					</div>
				</div>

				<div class="mt-2.5 flex flex-wrap items-center justify-between gap-2">
					<div class="flex flex-wrap items-center gap-3 text-xs text-slate-700">
						<label class="flex cursor-pointer items-center gap-1.5 select-none">
							<input
								type="checkbox"
								bind:checked={caseSensitive}
								class="h-3.5 w-3.5 rounded border-slate-300 text-indigo-600"
							/>
							<span>Case sensitive</span>
						</label>
						<label class="flex cursor-pointer items-center gap-1.5 select-none">
							<input
								type="checkbox"
								bind:checked={useRegex}
								class="h-3.5 w-3.5 rounded border-slate-300 text-indigo-600"
							/>
							<span>Regex</span>
						</label>
						<label class="flex cursor-pointer items-center gap-1.5 select-none">
							<input
								type="checkbox"
								bind:checked={wholeCell}
								class="h-3.5 w-3.5 rounded border-slate-300 text-indigo-600"
							/>
							<span>Whole cell</span>
						</label>
					</div>

					<button
						type="button"
						disabled={isBusy || !findText}
						onclick={() =>
							onApplyClean({
								type: 'find_replace',
								column: replaceColumn || undefined,
								find: findText,
								replace: replaceText,
								caseSensitive,
								useRegex,
								wholeCell
							})}
						class="rounded-lg bg-indigo-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-indigo-700 disabled:opacity-40"
					>
						Apply Replace
					</button>
				</div>

			{:else if activeTool === 'transform'}
				<div class="grid grid-cols-1 gap-3 lg:grid-cols-2">
					<!-- Case Standardization -->
					<div class="rounded-lg border border-slate-200 bg-slate-50/70 p-3">
						<h4 class="mb-2 text-xs font-bold text-slate-800">Case Standardization</h4>
						<div class="flex flex-wrap items-center gap-2">
							<select
								bind:value={caseColumn}
								aria-label="Column for case standardization"
								class="min-w-32 flex-1 rounded-lg border border-slate-200 bg-white px-2 py-1.5 text-xs focus:border-indigo-500 focus:outline-none"
							>
								<option value="">All text columns</option>
								{#each columnNames as col (col)}
									<option value={col}>{col}</option>
								{/each}
							</select>
							<select
								bind:value={caseMode}
								aria-label="Case mode"
								class="rounded-lg border border-slate-200 bg-white px-2 py-1.5 text-xs focus:border-indigo-500 focus:outline-none"
							>
								<option value="upper">UPPERCASE</option>
								<option value="lower">lowercase</option>
								<option value="title">Title Case</option>
							</select>
							<button
								type="button"
								disabled={isBusy}
								onclick={() =>
									onApplyClean({
										type: 'change_case',
										column: caseColumn || undefined,
										mode: caseMode
									})}
								class="rounded-lg bg-indigo-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-indigo-700 disabled:opacity-40"
							>
								Convert
							</button>
						</div>
					</div>

					<!-- Cast Column Type -->
					<div class="rounded-lg border border-slate-200 bg-slate-50/70 p-3">
						<h4 class="mb-2 text-xs font-bold text-slate-800">Change Column Type (Cast)</h4>
						<div class="flex flex-wrap items-center gap-2">
							<select
								bind:value={castColumn}
								aria-label="Column to cast"
								class="min-w-32 flex-1 rounded-lg border border-slate-200 bg-white px-2 py-1.5 text-xs focus:border-indigo-500 focus:outline-none"
							>
								{#each table.columns as col (col.name)}
									<option value={col.name}>{col.name} ({col.type})</option>
								{/each}
							</select>
							<select
								bind:value={castTarget}
								aria-label="Target SQLite type"
								class="rounded-lg border border-slate-200 bg-white px-2 py-1.5 text-xs focus:border-indigo-500 focus:outline-none"
							>
								<option value="TEXT">TEXT</option>
								<option value="INTEGER">INTEGER</option>
								<option value="REAL">REAL</option>
							</select>
							<button
								type="button"
								disabled={isBusy || !castColumn}
								onclick={() =>
									onApplyClean({
										type: 'cast_column',
										column: castColumn,
										targetType: castTarget,
										invalidToNull
									})}
								class="rounded-lg bg-indigo-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-indigo-700 disabled:opacity-40"
							>
								Cast
							</button>
						</div>
						<label class="mt-2 flex cursor-pointer items-center gap-1.5 text-[11px] text-slate-600 select-none">
							<input
								type="checkbox"
								bind:checked={invalidToNull}
								disabled={castTarget === 'TEXT'}
								class="h-3 w-3 rounded border-slate-300 text-indigo-600 disabled:opacity-40"
							/>
							<span>Set unconvertible values to NULL (INTEGER truncates decimals)</span>
						</label>
					</div>
				</div>

			{:else if activeTool === 'columns'}
				<div class="grid grid-cols-1 gap-3 lg:grid-cols-3">
					<!-- Rename / Drop -->
					<div class="rounded-lg border border-slate-200 bg-slate-50/70 p-3">
						<h4 class="mb-2 text-xs font-bold text-slate-800">Rename or Drop</h4>
						<select
							value={manageColumn}
							onchange={(e) => handleRenameChange(e.currentTarget.value)}
							aria-label="Select column to rename or drop"
							class="mb-2 w-full rounded-lg border border-slate-200 bg-white px-2 py-1.5 text-xs focus:border-indigo-500 focus:outline-none"
						>
							{#each columnNames as col (col)}
								<option value={col}>{col}</option>
							{/each}
						</select>
						<input
							type="text"
							bind:value={renameNewName}
							placeholder="New column name"
							aria-label="New column name"
							class="mb-2 w-full rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 text-xs focus:border-indigo-500 focus:outline-none"
						/>
						<div class="flex gap-1.5">
							<button
								type="button"
								disabled={isBusy || !manageColumn || !renameNewName.trim() || renameNewName.trim() === manageColumn}
								onclick={() =>
									onApplyClean({
										type: 'rename_column',
										column: manageColumn,
										newName: renameNewName.trim()
									})}
								class="flex-1 rounded-lg bg-slate-900 px-2.5 py-1.5 text-xs font-semibold text-white hover:bg-slate-800 disabled:opacity-40"
							>
								Rename
							</button>
							<button
								type="button"
								disabled={isBusy || columnNames.length <= 1 || !manageColumn}
								title={columnNames.length <= 1 ? 'Cannot drop the last column' : 'Drop selected column'}
								onclick={() => onRequestDropColumn(manageColumn)}
								class="rounded-lg border border-red-200 bg-red-50 px-2.5 py-1.5 text-xs font-semibold text-red-700 hover:bg-red-100 disabled:opacity-40"
							>
								Drop
							</button>
						</div>
					</div>

					<!-- Split Column -->
					<div class="rounded-lg border border-slate-200 bg-slate-50/70 p-3">
						<h4 class="mb-2 text-xs font-bold text-slate-800">Split Column</h4>
						<select
							bind:value={splitColumn}
							aria-label="Column to split"
							class="mb-2 w-full rounded-lg border border-slate-200 bg-white px-2 py-1.5 text-xs focus:border-indigo-500 focus:outline-none"
						>
							{#each columnNames as col (col)}
								<option value={col}>{col}</option>
							{/each}
						</select>
						<div class="mb-2 flex gap-1.5">
							<input
								type="text"
								bind:value={splitDelimiter}
								placeholder="Delimiter"
								aria-label="Split delimiter"
								class="min-w-0 flex-1 rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 text-xs focus:border-indigo-500 focus:outline-none"
							/>
							<input
								type="number"
								min="2"
								max="20"
								bind:value={splitMaxParts}
								aria-label="Maximum split parts"
								title="Max parts (2-20)"
								class="w-16 rounded-lg border border-slate-200 bg-white px-2 py-1.5 text-xs focus:border-indigo-500 focus:outline-none"
							/>
						</div>
						<div class="mb-2 flex flex-wrap gap-1 text-[10px]">
							{#each [
								{ lbl: ',', val: ',' },
								{ lbl: 'Space', val: ' ' },
								{ lbl: '-', val: '-' },
								{ lbl: '/', val: '/' }
							] as preset (preset.lbl)}
								<button
									type="button"
									onclick={() => (splitDelimiter = preset.val)}
									class="rounded bg-white px-1.5 py-0.5 font-mono text-slate-600 ring-1 ring-slate-200 hover:bg-slate-100"
								>
									{preset.lbl}
								</button>
							{/each}
						</div>
						<div class="flex items-center justify-between gap-2">
							<label class="flex cursor-pointer items-center gap-1.5 text-[11px] text-slate-600 select-none">
								<input
									type="checkbox"
									bind:checked={splitKeepOriginal}
									class="h-3 w-3 rounded border-slate-300 text-indigo-600"
								/>
								<span>Keep original</span>
							</label>
							<button
								type="button"
								disabled={isBusy || !splitColumn || !splitDelimiter}
								onclick={() =>
									onApplyClean({
										type: 'split_column',
										column: splitColumn,
										delimiter: splitDelimiter,
										maxParts: splitMaxParts,
										keepOriginal: splitKeepOriginal
									})}
								class="rounded-lg bg-indigo-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-indigo-700 disabled:opacity-40"
							>
								Split
							</button>
						</div>
					</div>

					<!-- Merge Columns -->
					<div class="rounded-lg border border-slate-200 bg-slate-50/70 p-3">
						<h4 class="mb-2 text-xs font-bold text-slate-800">Merge Columns (2+)</h4>
						<div class="mb-2 flex max-h-16 flex-wrap gap-1 overflow-y-auto">
							{#each columnNames as col (col)}
								<label class="flex cursor-pointer items-center gap-1 rounded border px-1.5 py-0.5 text-[10px] select-none {mergeSelection[col] ? 'border-indigo-300 bg-indigo-50 text-indigo-800' : 'border-slate-200 bg-white text-slate-700'}">
									<input
										type="checkbox"
										checked={Boolean(mergeSelection[col])}
										onchange={() => toggleMergeCol(col)}
										class="h-2.5 w-2.5 rounded border-slate-300 text-indigo-600"
									/>
									<span>{col}</span>
								</label>
							{/each}
						</div>
						<div class="mb-2 flex gap-1.5">
							<input
								type="text"
								bind:value={mergeNewName}
								placeholder="New column name"
								aria-label="Merged column name"
								class="min-w-0 flex-1 rounded-lg border border-slate-200 bg-white px-2 py-1.5 text-xs focus:border-indigo-500 focus:outline-none"
							/>
							<input
								type="text"
								bind:value={mergeSeparator}
								placeholder="Sep"
								title="Separator between values"
								aria-label="Merge separator"
								class="w-14 rounded-lg border border-slate-200 bg-white px-2 py-1.5 text-xs focus:border-indigo-500 focus:outline-none"
							/>
						</div>
						<div class="flex items-center justify-between gap-2">
							<label class="flex cursor-pointer items-center gap-1.5 text-[11px] text-slate-600 select-none">
								<input
									type="checkbox"
									bind:checked={mergeDropSources}
									class="h-3 w-3 rounded border-slate-300 text-indigo-600"
								/>
								<span>Drop sources</span>
							</label>
							<button
								type="button"
								disabled={isBusy || selectedMergeCols.length < 2 || !mergeNewName.trim()}
								onclick={runMerge}
								class="rounded-lg bg-indigo-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-indigo-700 disabled:opacity-40"
							>
								Merge
							</button>
						</div>
					</div>
				</div>
			{/if}
		</div>
	{/if}

	<!-- Preview Limit Warning -->
	{#if table.rowCount > displayedRowCount}
		<div class="mt-2.5 flex items-center justify-between border-t border-slate-100 pt-2 text-[11px] text-amber-700">
			<span>
				Preview limited to {displayedRowCount.toLocaleString()} of {table.rowCount.toLocaleString()} rows.
			</span>
			<button
				type="button"
				onclick={onLoadFullTable}
				class="font-semibold underline hover:text-amber-900"
			>
				Load all rows
			</button>
		</div>
	{/if}
</div>
