<script lang="ts">
	import type { CleanAction, ColumnProfile, TableProfile } from '../types/data';

	interface Props {
		profile: TableProfile | null;
		isLoading: boolean;
		isBusy: boolean;
		onRefresh: () => void;
		onQuickClean: (action: CleanAction) => void;
		onJumpToCleanColumn: (columnName: string) => void;
	}

	let {
		profile,
		isLoading,
		isBusy,
		onRefresh,
		onQuickClean,
		onJumpToCleanColumn
	}: Props = $props();

	let columnQuery = $state('');

	const numFmt = new Intl.NumberFormat(undefined, { maximumFractionDigits: 4 });

	let filteredColumns = $derived.by<ColumnProfile[]>(() => {
		if (!profile) return [];
		const q = columnQuery.trim().toLowerCase();
		if (!q) return profile.columns;
		return profile.columns.filter(
			(c) => c.name.toLowerCase().includes(q) || c.type.toLowerCase().includes(q)
		);
	});

	let hasTableIssues = $derived(
		Boolean(
			profile &&
				(profile.totalUntrimmedCells > 0 ||
					profile.emptyRowCount > 0 ||
					(profile.duplicateRowCount ?? 0) > 0)
		)
	);
</script>

{#if isLoading && !profile}
	<div class="flex h-64 flex-col items-center justify-center rounded-xl border border-slate-200 bg-white text-center">
		<p class="text-sm font-medium text-slate-700">Profiling full table in Web Worker...</p>
		<p class="mt-1 text-xs text-slate-400">Calculating exact counts, distributions, and numeric stats.</p>
	</div>
{:else if !profile}
	<div class="flex h-64 items-center justify-center rounded-xl border border-slate-200 bg-white text-sm text-slate-500">
		Select a table to inspect its data profile.
	</div>
{:else}
	<div class="space-y-4">
		<!-- Header & Controls -->
		<div class="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-slate-200 bg-white px-4 py-3 shadow-sm">
			<div>
				<h2 class="text-sm font-bold text-slate-900">
					Profile: <span class="text-indigo-700">{profile.tableName}</span>
				</h2>
				<p class="text-[11px] text-slate-500">
					Exact stats computed over all {profile.totalRows.toLocaleString()} row(s) in {profile.computedMs} ms.
				</p>
			</div>

			<div class="flex flex-wrap items-center gap-2">
				<input
					type="search"
					bind:value={columnQuery}
					placeholder="Filter columns..."
					aria-label="Filter profiled columns"
					class="w-44 rounded-lg border border-slate-200 px-2.5 py-1.5 text-xs focus:border-indigo-500 focus:outline-none"
				/>
				<button
					type="button"
					disabled={isBusy || isLoading}
					onclick={onRefresh}
					class="rounded-lg border border-slate-200 bg-slate-50 px-3 py-1.5 text-xs font-semibold text-slate-700 hover:bg-slate-100 disabled:opacity-40"
				>
					{isLoading ? 'Refreshing...' : 'Refresh'}
				</button>
			</div>
		</div>

		<!-- Table-Level KPI Cards -->
		<div class="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-5">
			<div class="rounded-xl border border-slate-200 bg-white p-3.5 shadow-sm">
				<p class="text-[11px] font-medium text-slate-500">Total Rows</p>
				<p class="mt-1 text-xl font-bold text-slate-900">{profile.totalRows.toLocaleString()}</p>
			</div>

			<div class="rounded-xl border border-slate-200 bg-white p-3.5 shadow-sm">
				<p class="text-[11px] font-medium text-slate-500">Columns</p>
				<p class="mt-1 text-xl font-bold text-slate-900">{profile.totalColumns.toLocaleString()}</p>
			</div>

			<div class="rounded-xl border border-slate-200 bg-white p-3.5 shadow-sm">
				<p class="text-[11px] font-medium text-slate-500">Completeness</p>
				<p class="mt-1 text-xl font-bold {profile.completenessPercent >= 95 ? 'text-emerald-700' : profile.completenessPercent >= 80 ? 'text-amber-600' : 'text-red-600'}">
					{profile.completenessPercent}%
				</p>
				<p class="text-[10px] text-slate-400">
					{profile.totalMissingCells.toLocaleString()} empty cell(s)
				</p>
			</div>

			<div class="rounded-xl border border-slate-200 bg-white p-3.5 shadow-sm">
				<p class="text-[11px] font-medium text-slate-500">Duplicate Rows</p>
				{#if profile.duplicateRowCount === null}
					<p class="mt-1 text-sm font-semibold text-slate-400">N/A (PK)</p>
				{:else}
					<p class="mt-1 text-xl font-bold {profile.duplicateRowCount > 0 ? 'text-amber-600' : 'text-emerald-700'}">
						{profile.duplicateRowCount.toLocaleString()}
					</p>
				{/if}
			</div>

			<div class="rounded-xl border border-slate-200 bg-white p-3.5 shadow-sm">
				<p class="text-[11px] font-medium text-slate-500">Empty Rows</p>
				<p class="mt-1 text-xl font-bold {profile.emptyRowCount > 0 ? 'text-amber-600' : 'text-emerald-700'}">
					{profile.emptyRowCount.toLocaleString()}
				</p>
				{#if profile.totalUntrimmedCells > 0}
					<p class="text-[10px] text-amber-600">
						{profile.totalUntrimmedCells.toLocaleString()} untrimmed cell(s)
					</p>
				{/if}
			</div>
		</div>

		<!-- Actionable Quality Fixes -->
		{#if hasTableIssues}
			<div class="flex flex-wrap items-center gap-2 rounded-xl border border-amber-200 bg-amber-50 px-4 py-2.5 text-xs text-amber-900">
				<span class="font-semibold">Quick fixes detected:</span>
				{#if profile.totalUntrimmedCells > 0}
					<button
						type="button"
						disabled={isBusy}
						onclick={() => onQuickClean({ type: 'trim_whitespace' })}
						class="rounded-md bg-white px-2.5 py-1 font-semibold text-amber-800 shadow-xs ring-1 ring-amber-200 hover:bg-amber-100 disabled:opacity-40"
					>
						Trim {profile.totalUntrimmedCells.toLocaleString()} cell(s)
					</button>
				{/if}
				{#if profile.emptyRowCount > 0}
					<button
						type="button"
						disabled={isBusy}
						onclick={() => onQuickClean({ type: 'remove_empty_rows' })}
						class="rounded-md bg-white px-2.5 py-1 font-semibold text-amber-800 shadow-xs ring-1 ring-amber-200 hover:bg-amber-100 disabled:opacity-40"
					>
						Remove {profile.emptyRowCount.toLocaleString()} empty row(s)
					</button>
				{/if}
				{#if (profile.duplicateRowCount ?? 0) > 0}
					<button
						type="button"
						disabled={isBusy}
						onclick={() => onQuickClean({ type: 'deduplicate' })}
						class="rounded-md bg-white px-2.5 py-1 font-semibold text-amber-800 shadow-xs ring-1 ring-amber-200 hover:bg-amber-100 disabled:opacity-40"
					>
						Deduplicate {(profile.duplicateRowCount ?? 0).toLocaleString()} row(s)
					</button>
				{/if}
			</div>
		{/if}

		<!-- Per-Column Profile Cards -->
		{#if filteredColumns.length === 0}
			<div class="rounded-xl border border-slate-200 bg-white p-8 text-center text-xs text-slate-500">
				No columns match "{columnQuery}".
			</div>
		{:else}
			<div class="grid grid-cols-1 gap-3 lg:grid-cols-2">
				{#each filteredColumns as col (col.name)}
					{@const filledPercent = Math.max(0, Math.min(100, Number((100 - col.missingPercent).toFixed(1))))}
					<div class="flex flex-col rounded-xl border border-slate-200 bg-white p-4 shadow-sm">
						<!-- Card Title -->
						<div class="flex items-start justify-between gap-2">
							<div class="min-w-0">
								<div class="flex flex-wrap items-center gap-1.5">
									<h3 class="truncate text-sm font-bold text-slate-900" title={col.name}>
										{col.name}
									</h3>
									<span class="rounded bg-slate-100 px-1.5 py-0.5 font-mono text-[10px] font-semibold text-slate-600">
										{col.type}
									</span>
									{#if col.isPrimaryKey}
										<span class="rounded bg-amber-100 px-1.5 py-0.5 text-[9px] font-bold text-amber-700">
											PK
										</span>
									{/if}
								</div>

								<!-- Issue / Trait Pills -->
								<div class="mt-1.5 flex flex-wrap gap-1">
									{#if col.missingCount > 0}
										<span class="rounded-full bg-red-50 px-2 py-0.5 text-[10px] font-semibold text-red-700">
											{col.missingCount.toLocaleString()} missing ({col.missingPercent}%)
										</span>
									{/if}
									{#if (col.textStats?.untrimmedCount ?? 0) > 0}
										<span class="rounded-full bg-amber-50 px-2 py-0.5 text-[10px] font-semibold text-amber-700">
											{col.textStats?.untrimmedCount.toLocaleString()} untrimmed
										</span>
									{/if}
									{#if col.isAllUnique}
										<span class="rounded-full bg-indigo-50 px-2 py-0.5 text-[10px] font-semibold text-indigo-700">
											All unique
										</span>
									{/if}
									{#if col.isConstant}
										<span class="rounded-full bg-slate-100 px-2 py-0.5 text-[10px] font-semibold text-slate-600">
											Constant value
										</span>
									{/if}
								</div>
							</div>

							<button
								type="button"
								onclick={() => onJumpToCleanColumn(col.name)}
								class="shrink-0 rounded-md border border-slate-200 px-2 py-1 text-[11px] font-medium text-slate-600 hover:border-indigo-300 hover:bg-indigo-50 hover:text-indigo-700"
							>
								Clean →
							</button>
						</div>

						<!-- Completeness Bar -->
						<div class="mt-3">
							<div class="mb-1 flex justify-between text-[10px] text-slate-500">
								<span>Filled: {filledPercent}%</span>
								<span>Missing: {col.missingPercent}%</span>
							</div>
							<div class="flex h-2 w-full overflow-hidden rounded-full bg-slate-100">
								<div
									class="h-full bg-emerald-500"
									style="width: {filledPercent}%"
								></div>
								{#if col.missingPercent > 0}
									<div
										class="h-full bg-red-400"
										style="width: {Math.min(100 - filledPercent, col.missingPercent)}%"
									></div>
								{/if}
							</div>
						</div>

						<!-- Counts Row -->
						<div class="mt-3 grid grid-cols-3 gap-2 rounded-lg bg-slate-50 p-2 text-center text-[11px]">
							<div>
								<p class="text-[10px] text-slate-400">Non-empty</p>
								<p class="font-semibold text-slate-800">{col.nonEmptyCount.toLocaleString()}</p>
							</div>
							<div>
								<p class="text-[10px] text-slate-400">Missing</p>
								<p class="font-semibold text-slate-800" title="NULL: {col.nullCount}, Blank strings: {col.emptyStringCount}">
									{col.missingCount.toLocaleString()}
									{#if col.emptyStringCount > 0}
										<span class="block text-[9px] font-normal text-slate-400">
											{col.nullCount} null / {col.emptyStringCount} blank
										</span>
									{/if}
								</p>
							</div>
							<div>
								<p class="text-[10px] text-slate-400">Distinct</p>
								<p class="font-semibold text-slate-800">
									{col.distinctCount.toLocaleString()}
									<span class="block text-[9px] font-normal text-slate-400">
										{col.uniquePercent}%
									</span>
								</p>
							</div>
						</div>

						<!-- Numeric Stats -->
						{#if col.numericStats}
							<div class="mt-3 grid grid-cols-5 gap-1.5 rounded-lg border border-indigo-100 bg-indigo-50/40 p-2 text-center text-[10px]">
								<div>
									<p class="text-slate-500">Min</p>
									<p class="font-mono font-semibold text-slate-800">{numFmt.format(col.numericStats.min)}</p>
								</div>
								<div>
									<p class="text-slate-500">Median</p>
									<p class="font-mono font-semibold text-slate-800">{numFmt.format(col.numericStats.median)}</p>
								</div>
								<div>
									<p class="text-slate-500">Mean</p>
									<p class="font-mono font-semibold text-slate-800">{numFmt.format(col.numericStats.mean)}</p>
								</div>
								<div>
									<p class="text-slate-500">Max</p>
									<p class="font-mono font-semibold text-slate-800">{numFmt.format(col.numericStats.max)}</p>
								</div>
								<div>
									<p class="text-slate-500">Std Dev</p>
									<p class="font-mono font-semibold text-slate-800">{numFmt.format(col.numericStats.stdDev)}</p>
								</div>
							</div>
						{/if}

						<!-- Text Length Stats -->
						{#if col.textStats && col.textStats.maxLength > 0}
							<div class="mt-2.5 flex flex-wrap gap-3 text-[11px] text-slate-500">
								<span>Len min: <strong class="text-slate-700">{col.textStats.minLength}</strong></span>
								<span>avg: <strong class="text-slate-700">{col.textStats.avgLength}</strong></span>
								<span>max: <strong class="text-slate-700">{col.textStats.maxLength}</strong></span>
							</div>
						{/if}

						<!-- Top Values Distribution -->
						{#if col.topValues.length > 0}
							<div class="mt-3 space-y-1.5 border-t border-slate-100 pt-2.5">
								<p class="text-[10px] font-semibold tracking-wider text-slate-400 uppercase">
									Top Values
								</p>
								{#each col.topValues as tv (`${col.name}:${tv.value}`)}
									<div class="space-y-0.5">
										<div class="flex items-center justify-between gap-2 text-[11px]">
											<span class="truncate font-mono text-slate-700" title={tv.value}>
												{tv.value}
											</span>
											<span class="shrink-0 text-[10px] text-slate-500">
												{tv.count.toLocaleString()} ({tv.percent}%)
											</span>
										</div>
										<div class="h-1.5 w-full overflow-hidden rounded-full bg-slate-100">
											<div
												class="h-full rounded-full bg-indigo-500"
												style="width: {Math.max(2, Math.min(100, tv.percent))}%"
											></div>
										</div>
									</div>
								{/each}
							</div>
						{/if}
					</div>
				{/each}
			</div>
		{/if}
	</div>
{/if}
