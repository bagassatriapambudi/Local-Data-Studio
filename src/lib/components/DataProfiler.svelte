<script lang="ts">
	import type { ColumnProfile, TableProfile, TargetColumnType, TopValueItem } from '../types/data';

	interface Props {
		profile: TableProfile | null;
		isLoading?: boolean;
		isBusy?: boolean;
		onRefresh?: () => void;
		onFilterColumn?: (colName: string, query: string) => void;
		onTrimColumn?: (colName: string) => void;
		onRemoveEmptyRows?: () => void;
		onDeduplicate?: () => void;
		onCastColumn?: (colName: string, targetType: TargetColumnType, stripFormatting: boolean) => void;
		onChartColumn?: (colName: string) => void;
	}

	type ProfileSort = 'default' | 'missing_desc' | 'unique_desc' | 'name_asc';

	let {
		profile,
		isLoading = false,
		isBusy = false,
		onRefresh,
		onFilterColumn,
		onTrimColumn,
		onRemoveEmptyRows,
		onDeduplicate,
		onCastColumn,
		onChartColumn
	}: Props = $props();

	let searchQuery = $state('');
	let sortBy = $state<ProfileSort>('default');
	let stripFormatting = $state(true);
	let castTargets = $state<Record<string, TargetColumnType>>({});
	let lastTableName = '';

	const numberFormatter = new Intl.NumberFormat(undefined, { maximumFractionDigits: 2 });

	$effect(() => {
		const currentName = profile?.tableName ?? '';
		if (currentName !== lastTableName) {
			lastTableName = currentName;
			searchQuery = '';
			sortBy = 'default';
			castTargets = {};
		}
	});

	function formatNum(value: number): string {
		return numberFormatter.format(value);
	}

	function normalizeColumnType(rawType: string): TargetColumnType {
		const upper = rawType.toUpperCase();
		if (upper.includes('INT')) return 'INTEGER';
		if (upper.includes('REAL') || upper.includes('FLOAT') || upper.includes('DOUBLE') || upper.includes('NUM')) {
			return 'REAL';
		}
		return 'TEXT';
	}

	function getSelectedCastTarget(col: ColumnProfile): TargetColumnType {
		return castTargets[col.name] ?? normalizeColumnType(col.type);
	}

	function setSelectedCastTarget(colName: string, target: TargetColumnType) {
		castTargets = { ...castTargets, [colName]: target };
	}

	function getMissingCount(col: ColumnProfile): number {
		return col.nullCount + col.emptyCount;
	}

	function getValidPct(col: ColumnProfile): number {
		if (col.totalCount === 0) return 0;
		return Math.max(0, Math.min(100, (col.nonEmptyCount / col.totalCount) * 100));
	}

	function getNullPct(col: ColumnProfile): number {
		if (col.totalCount === 0) return 0;
		return Math.max(0, Math.min(100, (col.nullCount / col.totalCount) * 100));
	}

	function getEmptyPct(col: ColumnProfile): number {
		if (col.totalCount === 0) return 0;
		return Math.max(0, Math.min(100, (col.emptyCount / col.totalCount) * 100));
	}

	function getCompletenessTone(pct: number): string {
		if (pct >= 95) return 'text-emerald-700';
		if (pct >= 80) return 'text-amber-700';
		return 'text-rose-700';
	}

	function getTypeBadgeClass(rawType: string): string {
		const normalized = normalizeColumnType(rawType);
		if (normalized === 'INTEGER') return 'bg-sky-50 text-sky-700 ring-sky-200';
		if (normalized === 'REAL') return 'bg-indigo-50 text-indigo-700 ring-indigo-200';
		return 'bg-slate-100 text-slate-700 ring-slate-200';
	}

	function buildTopValueFilterQuery(item: TopValueItem): string {
		if (item.value !== item.value.trim()) {
			return item.value.trim();
		}
		return `=${item.value}`;
	}

	let filteredColumns = $derived.by(() => {
		if (!profile) return [];
		const needle = searchQuery.trim().toLowerCase();
		const list = needle
			? profile.columns.filter((c) => c.name.toLowerCase().includes(needle))
			: profile.columns.slice();

		if (sortBy === 'missing_desc') {
			list.sort((a, b) => getMissingCount(b) - getMissingCount(a));
		} else if (sortBy === 'unique_desc') {
			list.sort((a, b) => b.uniquePercent - a.uniquePercent);
		} else if (sortBy === 'name_asc') {
			list.sort((a, b) => a.name.localeCompare(b.name));
		}

		return list;
	});

	let totalUntrimmedCells = $derived.by(() => {
		if (!profile) return 0;
		return profile.columns.reduce(
			(sum, col) => sum + (col.textStats?.hasLeadingOrTrailingSpaces ?? 0),
			0
		);
	});
</script>

<div class="space-y-4">
	{#if isLoading && !profile}
		<div class="flex h-64 flex-col items-center justify-center rounded-xl border border-slate-200 bg-white text-center shadow-sm">
			<p class="text-sm font-medium text-slate-700">Profiling table columns...</p>
			<p class="mt-1 text-xs text-slate-400">Calculating completeness, distributions, and numeric statistics in Web Worker.</p>
		</div>
	{:else if !profile}
		<div class="flex h-64 flex-col items-center justify-center gap-3 rounded-xl border border-slate-200 bg-white text-center shadow-sm">
			<p class="text-sm text-slate-600">Select a table to inspect column health and statistics.</p>
			{#if onRefresh}
				<button
					type="button"
					disabled={isBusy}
					onclick={onRefresh}
					class="rounded-lg bg-indigo-600 px-3.5 py-1.5 text-xs font-semibold text-white hover:bg-indigo-700 disabled:opacity-40"
				>
					Run Profiler
				</button>
			{/if}
		</div>
	{:else}
		<!-- Summary Overview -->
		<div class="rounded-xl border border-slate-200 bg-white p-4 shadow-sm">
			<div class="flex flex-wrap items-center justify-between gap-2 border-b border-slate-100 pb-3">
				<div>
					<h3 class="text-sm font-bold text-slate-900">
						Data Profile: <span class="font-mono text-indigo-700">{profile.tableName}</span>
					</h3>
					<p class="mt-0.5 text-[11px] text-slate-500">
						Computed in {profile.executionMs} ms &bull; {isLoading ? 'Refreshing...' : 'Up to date'}
					</p>
				</div>

				{#if onRefresh}
					<button
						type="button"
						disabled={isBusy || isLoading}
						onclick={onRefresh}
						class="rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-xs font-semibold text-slate-700 transition hover:bg-slate-50 disabled:opacity-40"
					>
						{isLoading ? 'Profiling...' : 'Refresh Profile'}
					</button>
				{/if}
			</div>

			<div class="mt-3 grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-5">
				<div class="rounded-lg border border-slate-100 bg-slate-50/80 p-3">
					<p class="text-[10px] font-semibold tracking-wide text-slate-500 uppercase">Rows</p>
					<p class="mt-1 font-mono text-lg font-bold text-slate-900">
						{profile.rowCount.toLocaleString()}
					</p>
				</div>

				<div class="rounded-lg border border-slate-100 bg-slate-50/80 p-3">
					<p class="text-[10px] font-semibold tracking-wide text-slate-500 uppercase">Columns</p>
					<p class="mt-1 font-mono text-lg font-bold text-slate-900">
						{profile.columnCount}
					</p>
				</div>

				<div class="rounded-lg border border-slate-100 bg-slate-50/80 p-3">
					<p class="text-[10px] font-semibold tracking-wide text-slate-500 uppercase">Completeness</p>
					<p class="mt-1 font-mono text-lg font-bold {getCompletenessTone(profile.completenessPercent)}">
						{profile.completenessPercent}%
					</p>
				</div>

				<div class="rounded-lg border border-slate-100 bg-slate-50/80 p-3">
					<p class="text-[10px] font-semibold tracking-wide text-slate-500 uppercase">Duplicates</p>
					<div class="mt-1 flex items-center justify-between gap-1">
						{#if profile.duplicateRowCount === null}
							<span class="text-xs font-medium text-slate-400">Skipped (&gt;45 cols)</span>
						{:else}
							<span
								class="font-mono text-lg font-bold {profile.duplicateRowCount > 0
									? 'text-amber-700'
									: 'text-emerald-700'}"
							>
								{profile.duplicateRowCount.toLocaleString()}
							</span>
							{#if profile.duplicateRowCount > 0 && onDeduplicate}
								<button
									type="button"
									disabled={isBusy}
									onclick={onDeduplicate}
									class="rounded bg-amber-100 px-1.5 py-0.5 text-[10px] font-semibold text-amber-800 hover:bg-amber-200 disabled:opacity-40"
								>
									Clean
								</button>
							{/if}
						{/if}
					</div>
				</div>

				<div class="rounded-lg border border-slate-100 bg-slate-50/80 p-3">
					<p class="text-[10px] font-semibold tracking-wide text-slate-500 uppercase">Empty Rows</p>
					<div class="mt-1 flex items-center justify-between gap-1">
						<span
							class="font-mono text-lg font-bold {profile.emptyRowCount > 0
								? 'text-rose-700'
								: 'text-emerald-700'}"
						>
							{profile.emptyRowCount.toLocaleString()}
						</span>
						{#if profile.emptyRowCount > 0 && onRemoveEmptyRows}
							<button
								type="button"
								disabled={isBusy}
								onclick={onRemoveEmptyRows}
								class="rounded bg-rose-100 px-1.5 py-0.5 text-[10px] font-semibold text-rose-800 hover:bg-rose-200 disabled:opacity-40"
							>
								Remove
							</button>
						{/if}
					</div>
				</div>
			</div>

			{#if (profile.duplicateRowCount ?? 0) > 0 || profile.emptyRowCount > 0 || totalUntrimmedCells > 0}
				<div class="mt-3 flex flex-wrap items-center gap-2 rounded-lg border border-amber-200 bg-amber-50/70 px-3 py-2 text-[11px] text-amber-900">
					<span class="font-semibold">Issues detected:</span>
					{#if (profile.duplicateRowCount ?? 0) > 0}
						<span>{profile.duplicateRowCount?.toLocaleString()} duplicate row(s)</span>
					{/if}
					{#if profile.emptyRowCount > 0}
						<span>&bull; {profile.emptyRowCount.toLocaleString()} empty row(s)</span>
					{/if}
					{#if totalUntrimmedCells > 0}
						<span>&bull; {totalUntrimmedCells.toLocaleString()} cell(s) with leading/trailing spaces</span>
					{/if}
				</div>
			{/if}
		</div>

		<!-- Filter & Controls Bar -->
		<div class="flex flex-wrap items-center justify-between gap-2.5 rounded-xl border border-slate-200 bg-white px-4 py-2.5 shadow-sm">
			<div class="flex flex-wrap items-center gap-2">
				<input
					type="text"
					bind:value={searchQuery}
					placeholder="Filter columns by name..."
					aria-label="Filter columns by name"
					class="w-56 rounded-lg border border-slate-200 bg-slate-50 px-2.5 py-1 text-xs text-slate-700 placeholder-slate-400 focus:border-indigo-500 focus:bg-white focus:outline-none"
				/>
				<select
					bind:value={sortBy}
					aria-label="Sort column profiles"
					class="rounded-lg border border-slate-200 bg-white px-2.5 py-1 text-xs text-slate-700 focus:border-indigo-500 focus:outline-none"
				>
					<option value="default">Original Column Order</option>
					<option value="missing_desc">Most Missing Values</option>
					<option value="unique_desc">Most Unique Values</option>
					<option value="name_asc">Name (A → Z)</option>
				</select>
			</div>

			{#if onCastColumn}
				<label class="flex cursor-pointer items-center gap-1.5 text-[11px] text-slate-600 select-none">
					<input
						type="checkbox"
						bind:checked={stripFormatting}
						class="h-3.5 w-3.5 rounded border-slate-300 text-indigo-600 focus:ring-indigo-500"
					/>
					<span>Strip currency/separators when converting to number</span>
				</label>
			{/if}
		</div>

		<!-- Column Profile Cards -->
		{#if filteredColumns.length === 0}
			<div class="rounded-xl border border-slate-200 bg-white p-8 text-center text-xs text-slate-500">
				No columns match "{searchQuery}".
			</div>
		{:else}
			<div class="grid grid-cols-1 gap-4 md:grid-cols-2 xl:grid-cols-3">
				{#each filteredColumns as col (col.name)}
					<div class="flex flex-col rounded-xl border border-slate-200 bg-white p-4 shadow-sm">
						<!-- Column Header -->
						<div class="flex items-start justify-between gap-2">
							<div class="min-w-0">
								<h4 class="truncate text-sm font-bold text-slate-900" title={col.name}>
									{col.name}
								</h4>
								<div class="mt-1 flex flex-wrap items-center gap-1.5">
									<span
										class="rounded px-1.5 py-0.5 font-mono text-[10px] font-semibold ring-1 ring-inset {getTypeBadgeClass(
											col.type
										)}"
									>
										{col.type}
									</span>
									{#if col.isPrimaryKey}
										<span class="rounded bg-amber-100 px-1.5 py-0.5 text-[10px] font-bold text-amber-700">
											PK
										</span>
									{/if}
									{#if col.isAllUnique}
										<span class="rounded bg-emerald-50 px-1.5 py-0.5 text-[10px] font-semibold text-emerald-700 ring-1 ring-inset ring-emerald-200">
											100% Unique
										</span>
									{/if}
								</div>
							</div>

							<div class="flex shrink-0 items-center gap-1">
								{#if onChartColumn}
									<button
										type="button"
										onclick={() => onChartColumn(col.name)}
										title="Visualize {col.name} in Chart Builder"
										class="rounded border border-slate-200 bg-slate-50 px-2 py-0.5 text-[10px] font-medium text-slate-600 transition hover:border-indigo-300 hover:bg-indigo-50 hover:text-indigo-700"
									>
										Chart
									</button>
								{/if}
							</div>
						</div>

						<!-- Completeness Stacked Bar -->
						<div class="mt-3">
							<div class="flex h-2 w-full overflow-hidden rounded-full bg-slate-100">
								{#if getValidPct(col) > 0}
									<div
										class="bg-indigo-500"
										style="width: {getValidPct(col)}%"
										title="Filled: {col.nonEmptyCount.toLocaleString()}"
									></div>
								{/if}
								{#if getEmptyPct(col) > 0}
									<div
										class="bg-amber-400"
										style="width: {getEmptyPct(col)}%"
										title="Empty string: {col.emptyCount.toLocaleString()}"
									></div>
								{/if}
								{#if getNullPct(col) > 0}
									<div
										class="bg-rose-400"
										style="width: {getNullPct(col)}%"
										title="NULL: {col.nullCount.toLocaleString()}"
									></div>
								{/if}
							</div>

							<div class="mt-1.5 flex flex-wrap items-center justify-between gap-2 text-[11px] text-slate-600">
								<span>
									<strong class="font-mono font-semibold text-slate-800">{col.nonEmptyCount.toLocaleString()}</strong>
									filled &bull;
									<strong class="font-mono font-semibold text-slate-800">{col.distinctCount.toLocaleString()}</strong>
									distinct ({col.uniquePercent}%)
								</span>
								{#if getMissingCount(col) > 0}
									<span class="font-medium text-rose-700">
										{getMissingCount(col).toLocaleString()} missing ({col.nullPercent}%)
									</span>
								{:else}
									<span class="font-medium text-emerald-700">0 missing</span>
								{/if}
							</div>
						</div>

						<!-- Contextual Quick Actions -->
						{#if (getMissingCount(col) > 0 && onFilterColumn) || ((col.textStats?.hasLeadingOrTrailingSpaces ?? 0) > 0 && onTrimColumn)}
							<div class="mt-2.5 flex flex-wrap items-center gap-1.5">
								{#if getMissingCount(col) > 0 && onFilterColumn}
									<button
										type="button"
										onclick={() => onFilterColumn(col.name, 'is:null')}
										class="rounded border border-rose-200 bg-rose-50 px-2 py-0.5 text-[10px] font-semibold text-rose-700 hover:bg-rose-100"
									>
										Filter Missing ({getMissingCount(col).toLocaleString()})
									</button>
								{/if}
								{#if (col.textStats?.hasLeadingOrTrailingSpaces ?? 0) > 0 && onTrimColumn}
									<button
										type="button"
										disabled={isBusy}
										onclick={() => onTrimColumn(col.name)}
										class="rounded border border-amber-200 bg-amber-50 px-2 py-0.5 text-[10px] font-semibold text-amber-800 hover:bg-amber-100 disabled:opacity-40"
									>
										Trim Spaces ({col.textStats?.hasLeadingOrTrailingSpaces.toLocaleString()})
									</button>
								{/if}
							</div>
						{/if}

						<!-- Numeric or Text Stats -->
						{#if col.numericStats}
							<div class="mt-3 grid grid-cols-3 gap-1.5 rounded-lg border border-slate-100 bg-slate-50/80 p-2 text-[11px]">
								<div>
									<span class="block text-[9px] font-semibold text-slate-400 uppercase">Min</span>
									<span class="font-mono font-semibold text-slate-800" title={String(col.numericStats.min)}>
										{formatNum(col.numericStats.min)}
									</span>
								</div>
								<div>
									<span class="block text-[9px] font-semibold text-slate-400 uppercase">Median</span>
									<span class="font-mono font-semibold text-slate-800">
										{col.numericStats.median !== null ? formatNum(col.numericStats.median) : '—'}
									</span>
								</div>
								<div>
									<span class="block text-[9px] font-semibold text-slate-400 uppercase">Max</span>
									<span class="font-mono font-semibold text-slate-800" title={String(col.numericStats.max)}>
										{formatNum(col.numericStats.max)}
									</span>
								</div>
								<div>
									<span class="block text-[9px] font-semibold text-slate-400 uppercase">Avg</span>
									<span class="font-mono font-semibold text-slate-800" title={String(col.numericStats.avg)}>
										{formatNum(col.numericStats.avg)}
									</span>
								</div>
								<div class="col-span-2">
									<span class="block text-[9px] font-semibold text-slate-400 uppercase">Sum</span>
									<span class="font-mono font-semibold text-slate-800" title={String(col.numericStats.sum)}>
										{formatNum(col.numericStats.sum)}
									</span>
								</div>
							</div>
						{:else if col.textStats}
							<div class="mt-3 grid grid-cols-4 gap-1.5 rounded-lg border border-slate-100 bg-slate-50/80 p-2 text-[11px]">
								<div>
									<span class="block text-[9px] font-semibold text-slate-400 uppercase">Min Len</span>
									<span class="font-mono font-semibold text-slate-800">{col.textStats.minLength}</span>
								</div>
								<div>
									<span class="block text-[9px] font-semibold text-slate-400 uppercase">Avg Len</span>
									<span class="font-mono font-semibold text-slate-800">{col.textStats.avgLength}</span>
								</div>
								<div>
									<span class="block text-[9px] font-semibold text-slate-400 uppercase">Max Len</span>
									<span class="font-mono font-semibold text-slate-800">{col.textStats.maxLength}</span>
								</div>
								<div>
									<span class="block text-[9px] font-semibold text-slate-400 uppercase">Untrimmed</span>
									<span
										class="font-mono font-semibold {col.textStats.hasLeadingOrTrailingSpaces > 0
											? 'text-amber-700'
											: 'text-slate-800'}"
									>
										{col.textStats.hasLeadingOrTrailingSpaces}
									</span>
								</div>
							</div>
						{/if}

						<!-- Top Values Distribution -->
						<div class="mt-3 flex-1">
							<p class="mb-1.5 text-[10px] font-semibold tracking-wide text-slate-500 uppercase">
								Top Values
							</p>
							{#if col.topValues.length === 0}
								<p class="text-[11px] text-slate-400 italic">No non-empty values.</p>
							{:else}
								<div class="space-y-1.5">
									{#each col.topValues as item, idx (`${item.value}-${idx}`)}
										{#if onFilterColumn}
											<button
												type="button"
												onclick={() => onFilterColumn(col.name, buildTopValueFilterQuery(item))}
												title="Click to filter rows where {col.name} matches {item.value}"
												class="group block w-full rounded px-1 py-0.5 text-left transition hover:bg-indigo-50/70"
											>
												<div class="flex items-center justify-between gap-2 text-[11px]">
													<span class="truncate font-medium text-slate-700 group-hover:text-indigo-700">
														{item.value}
													</span>
													<span class="shrink-0 font-mono text-[10px] text-slate-500">
														{item.count.toLocaleString()} ({item.percent}%)
													</span>
												</div>
												<div class="mt-0.5 h-1.5 w-full overflow-hidden rounded-full bg-slate-100">
													<div
														class="h-full rounded-full bg-indigo-400 transition group-hover:bg-indigo-600"
														style="width: {Math.max(2, item.percent)}%"
													></div>
												</div>
											</button>
										{:else}
											<div class="px-1 py-0.5">
												<div class="flex items-center justify-between gap-2 text-[11px]">
													<span class="truncate font-medium text-slate-700">{item.value}</span>
													<span class="shrink-0 font-mono text-[10px] text-slate-500">
														{item.count.toLocaleString()} ({item.percent}%)
													</span>
												</div>
												<div class="mt-0.5 h-1.5 w-full overflow-hidden rounded-full bg-slate-100">
													<div
														class="h-full rounded-full bg-indigo-400"
														style="width: {Math.max(2, item.percent)}%"
													></div>
												</div>
											</div>
										{/if}
									{/each}
								</div>
							{/if}
						</div>

						<!-- Convert Type Footer -->
						{#if onCastColumn}
							<div class="mt-3 flex items-center justify-between gap-2 border-t border-slate-100 pt-2.5">
								<span class="text-[10px] font-medium text-slate-500">Convert type:</span>
								<div class="flex items-center gap-1.5">
									<select
										value={getSelectedCastTarget(col)}
										onchange={(e) =>
											setSelectedCastTarget(
												col.name,
												e.currentTarget.value as TargetColumnType
											)}
										aria-label="Target type for {col.name}"
										class="rounded border border-slate-200 bg-white px-1.5 py-0.5 font-mono text-[10px] text-slate-700 focus:border-indigo-500 focus:outline-none"
									>
										<option value="TEXT">TEXT</option>
										<option value="INTEGER">INTEGER</option>
										<option value="REAL">REAL</option>
									</select>
									<button
										type="button"
										disabled={isBusy ||
											getSelectedCastTarget(col) === normalizeColumnType(col.type)}
										onclick={() =>
											onCastColumn(
												col.name,
												getSelectedCastTarget(col),
												stripFormatting
											)}
										class="rounded bg-slate-900 px-2 py-0.5 text-[10px] font-semibold text-white transition hover:bg-slate-800 disabled:cursor-not-allowed disabled:opacity-35"
									>
										Apply
									</button>
								</div>
							</div>
						{/if}
					</div>
				{/each}
			</div>
		{/if}
	{/if}
</div>
