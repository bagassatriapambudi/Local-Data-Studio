<script lang="ts">
	import { onDestroy, untrack } from 'svelte';
	import Chart from 'chart.js/auto';
	import type {
		ArcElement,
		BarElement,
		ChartConfiguration,
		LegendItem,
		Plugin,
		PointElement
	} from 'chart.js';
	import type { CellValue } from '../types/data';

	interface PresetColumnRequest {
		colName: string;
		nonce: number;
	}

	interface Props {
		columns: string[];
		rows: CellValue[][];
		title?: string;
		presetXCol?: PresetColumnRequest | null;
		onNotify?: (tone: 'info' | 'success' | 'error', text: string) => void;
	}

	type VisualType =
		| 'bar'
		| 'horizontal_bar'
		| 'line'
		| 'pie'
		| 'doughnut'
		| 'polarArea'
		| 'radar'
		| 'scatter';
	type AggType = 'count' | 'sum' | 'avg' | 'min' | 'max' | 'none';
	type SortType = 'default' | 'value_desc' | 'value_asc' | 'label_asc';
	type DateGrouping = 'none' | 'day' | 'month' | 'quarter' | 'year';
	type PaletteId = 'indigo' | 'ocean' | 'sunset' | 'emerald' | 'colorblind';

	interface PreparedItem {
		label: string;
		value: number;
		isOthers?: boolean;
	}

	interface PreparedSeries {
		labels: string[];
		values: number[];
		isOthersFlags: boolean[];
		scatterPoints: { x: number; y: number }[];
		metricLabel: string;
		totalCategories: number;
		othersCount: number;
		totalSum: number;
		hasNegativeValues: boolean;
		correlationR: number | null;
	}

	let {
		columns,
		rows,
		title = 'chart',
		presetXCol = null,
		onNotify
	}: Props = $props();

	let chartType = $state<VisualType>('bar');
	let xCol = $state('');
	let yCol = $state('');
	let aggregation = $state<AggType>('sum');
	let dateGrouping = $state<DateGrouping>('none');
	let sortBy = $state<SortType>('value_desc');
	let limit = $state<'10' | '20' | '50' | 'all'>('20');
	let groupOthers = $state(true);
	let paletteId = $state<PaletteId>('indigo');
	let chartTitle = $state('');

	// Display options for circular charts (Pie, Doughnut, Polar Area)
	let showPercentage = $state(true);
	let showAmount = $state(true);
	let showOnSlices = $state(true);
	let showCenterTotal = $state(true);

	// Display options for Cartesian charts (Bar, Horizontal Bar, Line)
	let showAxisLabels = $state(false);
	let beginAtZero = $state(true);

	// Local copy feedback state
	let copiedImage = $state(false);
	let copyTimer: ReturnType<typeof setTimeout> | undefined;

	let canvasEl: HTMLCanvasElement | undefined = $state();
	let chartInstance: Chart | null = null;

	const PALETTE_LIST: { id: PaletteId; label: string; colors: string[] }[] = [
		{
			id: 'indigo',
			label: 'Indigo',
			colors: [
				'#4f46e5',
				'#0891b2',
				'#059669',
				'#d97706',
				'#e11d48',
				'#7c3aed',
				'#0284c7',
				'#ea580c',
				'#16a34a',
				'#475569'
			]
		},
		{
			id: 'ocean',
			label: 'Ocean',
			colors: [
				'#0369a1',
				'#0891b2',
				'#0d9488',
				'#0284c7',
				'#2563eb',
				'#14b8a6',
				'#38bdf8',
				'#1d4ed8',
				'#0f766e',
				'#64748b'
			]
		},
		{
			id: 'sunset',
			label: 'Sunset',
			colors: [
				'#e11d48',
				'#ea580c',
				'#d97706',
				'#be123c',
				'#f59e0b',
				'#c2410c',
				'#9f1239',
				'#fb923c',
				'#b45309',
				'#57534e'
			]
		},
		{
			id: 'emerald',
			label: 'Emerald',
			colors: [
				'#047857',
				'#059669',
				'#16a34a',
				'#0d9488',
				'#65a30d',
				'#15803d',
				'#10b981',
				'#0f766e',
				'#4d7c0f',
				'#475569'
			]
		},
		{
			id: 'colorblind',
			label: 'Accessible',
			colors: [
				'#0072B2',
				'#E69F00',
				'#009E73',
				'#D55E00',
				'#CC79A7',
				'#56B4E9',
				'#F0E442',
				'#332288',
				'#882255',
				'#64748b'
			]
		}
	];

	const OTHERS_COLOR = '#94a3b8';

	let activePalette = $derived(
		PALETTE_LIST.find((p) => p.id === paletteId)?.colors ?? PALETTE_LIST[0].colors
	);

	// Exact formatter for legends, tooltips, summaries, and center total
	const numberFormatter = new Intl.NumberFormat(undefined, { maximumFractionDigits: 2 });
	// Compact formatter for on-slice and on-bar labels so large numbers fit cleanly
	const compactFormatter = new Intl.NumberFormat(undefined, {
		notation: 'compact',
		maximumFractionDigits: 1
	});

	onDestroy(() => {
		if (copyTimer) clearTimeout(copyTimer);
		if (chartInstance) {
			chartInstance.destroy();
			chartInstance = null;
		}
	});

	function formatAmount(value: number, compact = false): string {
		if (compact && Math.abs(value) >= 10_000) {
			return compactFormatter.format(value);
		}
		return numberFormatter.format(value);
	}

	function formatPercent(percent: number): string {
		return `${Number(percent.toFixed(1))}%`;
	}

	function formatLabelSuffix(
		value: number,
		visibleTotalAbs: number,
		includePct: boolean,
		includeAmt: boolean
	): string {
		const pct = visibleTotalAbs > 0 ? (Math.abs(value) / visibleTotalAbs) * 100 : 0;
		if (includeAmt && includePct) {
			return `${formatAmount(value)} (${formatPercent(pct)})`;
		}
		if (includeAmt) {
			return formatAmount(value);
		}
		if (includePct) {
			return formatPercent(pct);
		}
		return '';
	}

	function hexToRgba(hex: string, alpha: number): string {
		const clean = hex.replace('#', '');
		if (clean.length !== 6) return `rgba(79, 70, 229, ${alpha})`;
		const r = parseInt(clean.slice(0, 2), 16);
		const g = parseInt(clean.slice(2, 4), 16);
		const b = parseInt(clean.slice(4, 6), 16);
		return `rgba(${r}, ${g}, ${b}, ${alpha})`;
	}

	function toNumber(val: CellValue): number | null {
		if (typeof val === 'number' && Number.isFinite(val)) return val;
		if (typeof val === 'string') {
			const cleaned = val.trim();
			if (cleaned === '') return null;
			const parsed = Number(cleaned);
			return Number.isFinite(parsed) ? parsed : null;
		}
		return null;
	}

	function extractDateParts(val: CellValue): { year: number; month: number; day: number } | null {
		if (val === null || val === undefined) return null;
		const str = String(val).trim();
		if (str === '') return null;

		// Match ISO-like formats: YYYY-MM-DD, YYYY/MM/DD, YYYY-MM-DD HH:MM:SS, YYYY-MM-DDTHH:MM:SS
		const isoMatch = str.match(/^(\d{4})[-/](\d{1,2})[-/](\d{1,2})(?:[T\s].*)?$/);
		if (isoMatch) {
			const year = Number(isoMatch[1]);
			const month = Number(isoMatch[2]);
			const day = Number(isoMatch[3]);
			if (year >= 1900 && year <= 2200 && month >= 1 && month <= 12 && day >= 1 && day <= 31) {
				return { year, month, day };
			}
		}

		// Match year-month format: YYYY-MM
		const ymMatch = str.match(/^(\d{4})[-/](\d{1,2})$/);
		if (ymMatch) {
			const year = Number(ymMatch[1]);
			const month = Number(ymMatch[2]);
			if (year >= 1900 && year <= 2200 && month >= 1 && month <= 12) {
				return { year, month, day: 1 };
			}
		}

		// Match DD/MM/YYYY or DD-MM-YYYY when unambiguously day-first
		const dmyMatch = str.match(/^(\d{1,2})[-/](\d{1,2})[-/](\d{4})$/);
		if (dmyMatch) {
			const first = Number(dmyMatch[1]);
			const second = Number(dmyMatch[2]);
			const year = Number(dmyMatch[3]);
			if (year >= 1900 && year <= 2200) {
				if (first > 12 && second >= 1 && second <= 12 && first <= 31) {
					return { year, month: second, day: first };
				}
				if (second > 12 && first >= 1 && first <= 12 && second <= 31) {
					return { year, month: first, day: second };
				}
				if (first >= 1 && first <= 12 && second >= 1 && second <= 31) {
					return { year, month: second, day: first };
				}
			}
		}

		return null;
	}

	function formatDateBucket(val: CellValue, grouping: DateGrouping): string {
		if (val === null || val === undefined || val === '') return '(Empty)';
		if (grouping === 'none') return String(val);

		const parts = extractDateParts(val);
		if (!parts) return String(val);

		const pad = (n: number) => String(n).padStart(2, '0');
		if (grouping === 'year') return String(parts.year);
		if (grouping === 'quarter') {
			const q = Math.floor((parts.month - 1) / 3) + 1;
			return `${parts.year}-Q${q}`;
		}
		if (grouping === 'month') return `${parts.year}-${pad(parts.month)}`;
		return `${parts.year}-${pad(parts.month)}-${pad(parts.day)}`;
	}

	function computePearsonCorrelation(points: { x: number; y: number }[]): number | null {
		const n = points.length;
		if (n < 2) return null;
		let sumX = 0;
		let sumY = 0;
		for (let i = 0; i < n; i++) {
			sumX += points[i].x;
			sumY += points[i].y;
		}
		const meanX = sumX / n;
		const meanY = sumY / n;

		let num = 0;
		let denX = 0;
		let denY = 0;
		for (let i = 0; i < n; i++) {
			const dx = points[i].x - meanX;
			const dy = points[i].y - meanY;
			num += dx * dy;
			denX += dx * dx;
			denY += dy * dy;
		}

		const denom = Math.sqrt(denX * denY);
		if (denom === 0) return null;
		return Number((num / denom).toFixed(3));
	}

	let numericColumns = $derived.by(() => {
		const found: string[] = [];
		const sampleSize = Math.min(rows.length, 200);
		if (sampleSize === 0) return found;

		columns.forEach((col, colIdx) => {
			let numCount = 0;
			let nonNullCount = 0;
			for (let r = 0; r < sampleSize; r++) {
				const v = rows[r]?.[colIdx];
				if (v === null || v === undefined || v === '') continue;
				nonNullCount++;
				if (toNumber(v) !== null) numCount++;
			}
			if (nonNullCount > 0 && numCount / nonNullCount >= 0.7) {
				found.push(col);
			}
		});
		return found;
	});

	let dateColumns = $derived.by(() => {
		const found: string[] = [];
		const sampleSize = Math.min(rows.length, 150);
		if (sampleSize === 0) return found;

		columns.forEach((col, colIdx) => {
			let dateCount = 0;
			let nonNullCount = 0;
			for (let r = 0; r < sampleSize; r++) {
				const v = rows[r]?.[colIdx];
				if (v === null || v === undefined || v === '') continue;
				nonNullCount++;
				if (extractDateParts(v) !== null) dateCount++;
			}
			if (nonNullCount > 0 && dateCount / nonNullCount >= 0.7) {
				found.push(col);
			}
		});
		return found;
	});

	// Automatically pick sensible default axes when the dataset changes
	 $effect(() => {
		const cols = columns;
		const numCols = numericColumns;

		untrack(() => {
			if (cols.length === 0) {
				xCol = '';
				yCol = '';
				return;
			}

			if (!cols.includes(xCol)) {
				const firstCategory = cols.find((c) => !numCols.includes(c));
				xCol = firstCategory ?? cols[0];
				dateGrouping = 'none';
			}

			if (!cols.includes(yCol)) {
				const candidateY = numCols.find((c) => c !== xCol) ?? numCols[0];
				if (candidateY) {
					yCol = candidateY;
					if (aggregation === 'count' && cols.length > 1) aggregation = 'sum';
				} else {
					yCol = cols[0];
					aggregation = 'count';
				}
			}
		});
	});


	// Respond to external column chart requests (e.g., from DataProfiler)
	let lastPresetNonce = -1;

	$effect(() => {
		const preset = presetXCol;
		if (!preset || preset.nonce === lastPresetNonce) return;
		if (!columns.includes(preset.colName)) return;

		lastPresetNonce = preset.nonce;
		xCol = preset.colName;
		dateGrouping = 'none';

		if (chartType === 'scatter') {
			chartType = 'bar';
		}

		const otherNumeric = numericColumns.find((c) => c !== preset.colName);
		if (otherNumeric) {
			yCol = otherNumeric;
			if (aggregation === 'none') aggregation = 'sum';
		} else {
			yCol = preset.colName;
			aggregation = 'count';
		}

		if (dateColumns.includes(preset.colName)) {
			sortBy = 'label_asc';
		} else {
			sortBy = 'value_desc';
		}
	});

	let isCircular = $derived(
		chartType === 'pie' || chartType === 'doughnut' || chartType === 'polarArea'
	);
	let isCartesian = $derived(
		chartType === 'bar' || chartType === 'horizontal_bar' || chartType === 'line'
	);
	let isAdditiveAgg = $derived(
		aggregation === 'sum' || aggregation === 'count' || aggregation === 'none'
	);
	let isXDateColumn = $derived(dateColumns.includes(xCol));

	let prepared = $derived.by<PreparedSeries>(() => {
		const xIdx = columns.indexOf(xCol);
		const yIdx = columns.indexOf(yCol);

		const empty: PreparedSeries = {
			labels: [],
			values: [],
			isOthersFlags: [],
			scatterPoints: [],
			metricLabel: '',
			totalCategories: 0,
			othersCount: 0,
			totalSum: 0,
			hasNegativeValues: false,
			correlationR: null
		};

		if (xIdx === -1 || rows.length === 0) {
			return empty;
		}

		if (chartType === 'scatter') {
			if (yIdx === -1) return empty;
			const points: { x: number; y: number }[] = [];
			const maxPoints = limit === 'all' ? rows.length : Math.min(rows.length, Number(limit) * 10);
			for (let i = 0; i < rows.length && points.length < maxPoints; i++) {
				const xv = toNumber(rows[i][xIdx]);
				const yv = toNumber(rows[i][yIdx]);
				if (xv !== null && yv !== null) {
					points.push({ x: xv, y: yv });
				}
			}
			return {
				...empty,
				scatterPoints: points,
				metricLabel: `${yCol} vs ${xCol}`,
				correlationR: computePearsonCorrelation(points)
			};
		}

		let items: PreparedItem[] = [];
		let metricLabel = '';

		if (aggregation === 'none') {
			metricLabel = yCol;
			items = rows.map((row) => ({
				label: formatDateBucket(row[xIdx], dateGrouping),
				value: yIdx !== -1 ? (toNumber(row[yIdx]) ?? 0) : 0
			}));
		} else {
			metricLabel =
				aggregation === 'count' ? `COUNT(${xCol})` : `${aggregation.toUpperCase()}(${yCol})`;

			const groups: Record<
				string,
				{ sum: number; count: number; numCount: number; min: number; max: number }
			> = Object.create(null);
			const order: string[] = [];

			for (let i = 0; i < rows.length; i++) {
				const key = formatDateBucket(rows[i][xIdx], dateGrouping);

				if (!groups[key]) {
					groups[key] = { sum: 0, count: 0, numCount: 0, min: Infinity, max: -Infinity };
					order.push(key);
				}

				const g = groups[key];
				g.count++;

				if (aggregation !== 'count' && yIdx !== -1) {
					const num = toNumber(rows[i][yIdx]);
					if (num !== null) {
						g.sum += num;
						g.numCount++;
						if (num < g.min) g.min = num;
						if (num > g.max) g.max = num;
					}
				}
			}

			items = order.map((label) => {
				const g = groups[label];
				let value = 0;
				if (aggregation === 'count') value = g.count;
				else if (aggregation === 'sum') value = g.sum;
				else if (aggregation === 'avg') value = g.numCount > 0 ? g.sum / g.numCount : 0;
				else if (aggregation === 'min') value = g.numCount > 0 ? g.min : 0;
				else if (aggregation === 'max') value = g.numCount > 0 ? g.max : 0;

				return { label, value: Number(value.toFixed(4)) };
			});
		}

		const totalCategories = items.length;

		if (sortBy === 'value_desc') items.sort((a, b) => b.value - a.value);
		else if (sortBy === 'value_asc') items.sort((a, b) => a.value - b.value);
		else if (sortBy === 'label_asc') items.sort((a, b) => a.label.localeCompare(b.label));

		let othersCount = 0;
		const canRollupOthers = groupOthers && limit !== 'all' && isAdditiveAgg;

		if (limit !== 'all') {
			const maxN = Number(limit);
			if (items.length > maxN) {
				if (canRollupOthers) {
					const topItems = items.slice(0, maxN);
					const restItems = items.slice(maxN);
					const restSum = restItems.reduce((acc, item) => acc + item.value, 0);
					othersCount = restItems.length;
					if (Math.abs(restSum) > 0) {
						items = [
							...topItems,
							{
								label: `Others (${restItems.length})`,
								value: Number(restSum.toFixed(4)),
								isOthers: true
							}
						];
					} else {
						items = topItems;
					}
				} else {
					items = items.slice(0, maxN);
				}
			}
		}

		let totalSum = 0;
		let hasNegativeValues = false;
		for (let i = 0; i < items.length; i++) {
			totalSum += items[i].value;
			if (items[i].value < 0) hasNegativeValues = true;
		}

		return {
			labels: items.map((d) => d.label),
			values: items.map((d) => d.value),
			isOthersFlags: items.map((d) => Boolean(d.isOthers)),
			scatterPoints: [],
			metricLabel,
			totalCategories,
			othersCount,
			totalSum: Number(totalSum.toFixed(4)),
			hasNegativeValues,
			correlationR: null
		};
	});

	let hasPlottableData = $derived(
		chartType === 'scatter' ? prepared.scatterPoints.length > 0 : prepared.labels.length > 0
	);

	// Grow vertical height smoothly for horizontal bar charts with many categories
	let canvasHeightPx = $derived(
		chartType === 'horizontal_bar' && prepared.labels.length > 14
			? Math.min(1800, prepared.labels.length * 28 + 80)
			: 420
	);

	const whiteBgPlugin: Plugin = {
		id: 'whiteBg',
		beforeDraw: (chart) => {
			const { ctx, width, height } = chart;
			ctx.save();
			ctx.globalCompositeOperation = 'destination-over';
			ctx.fillStyle = '#ffffff';
			ctx.fillRect(0, 0, width, height);
			ctx.restore();
		}
	};

	function createCircularLabelsPlugin(opts: {
		isDoughnut: boolean;
		includePct: boolean;
		includeAmt: boolean;
		onSlices: boolean;
		centerTotal: boolean;
		centerCaption: string;
	}): Plugin<'pie' | 'doughnut'> {
		return {
			id: 'circularLabels',
			afterDatasetsDraw: (chart) => {
				const meta = chart.getDatasetMeta(0);
				if (!meta || meta.data.length === 0) return;

				const rawValues = (chart.data.datasets[0]?.data ?? []) as number[];
				let visibleTotalAbs = 0;
				let visibleTotalSum = 0;
				let visibleCount = 0;

				for (let i = 0; i < rawValues.length; i++) {
					if (!chart.getDataVisibility(i)) continue;
					const val = Number(rawValues[i]) || 0;
					visibleTotalAbs += Math.abs(val);
					visibleTotalSum += val;
					visibleCount++;
				}

				if (visibleCount === 0) return;

				const { ctx } = chart;

				if (opts.onSlices && (opts.includePct || opts.includeAmt) && visibleTotalAbs > 0) {
					const showBoth = opts.includePct && opts.includeAmt;
					const minAngle = showBoth ? 0.34 : 0.24;

					ctx.save();
					ctx.textAlign = 'center';
					ctx.textBaseline = 'middle';
					ctx.fillStyle = '#ffffff';
					ctx.shadowColor = 'rgba(15, 23, 42, 0.38)';
					ctx.shadowBlur = 3;

					meta.data.forEach((element, i) => {
						if (!chart.getDataVisibility(i)) return;
						const val = Number(rawValues[i]) || 0;
						if (Math.abs(val) <= 0) return;

						const arc = element as ArcElement;
						const { x, y, startAngle, endAngle, innerRadius, outerRadius } = arc.getProps(
							['x', 'y', 'startAngle', 'endAngle', 'innerRadius', 'outerRadius'],
							false
						);
						if (x === null || y === null) return;

						const angleSpan = endAngle - startAngle;
						if (angleSpan < minAngle) return;

						const thickness = outerRadius - innerRadius;
						if (opts.isDoughnut && thickness < 28) return;

						const midAngle = (startAngle + endAngle) / 2;
						const radius = innerRadius > 0 ? (innerRadius + outerRadius) / 2 : outerRadius * 0.68;
						const labelX = x + Math.cos(midAngle) * radius;
						const labelY = y + Math.sin(midAngle) * radius;

						const pctText = formatPercent((Math.abs(val) / visibleTotalAbs) * 100);
						const amtText = formatAmount(val, true);

						if (showBoth) {
							ctx.font = '700 11px system-ui, -apple-system, sans-serif';
							ctx.fillText(pctText, labelX, labelY - 6);
							ctx.font = '500 10px system-ui, -apple-system, sans-serif';
							ctx.fillText(amtText, labelX, labelY + 7);
						} else {
							ctx.font = '700 11px system-ui, -apple-system, sans-serif';
							ctx.fillText(opts.includePct ? pctText : amtText, labelX, labelY);
						}
					});

					ctx.restore();
				}

				if (opts.isDoughnut && opts.centerTotal) {
					const firstArc = meta.data[0] as ArcElement;
					const { x, y, innerRadius } = firstArc.getProps(['x', 'y', 'innerRadius'], false);
					if (x === null || y === null || innerRadius < 38) return;

					const maxTextWidth = innerRadius * 1.55;
					let totalText = formatAmount(visibleTotalSum, false);

					ctx.save();
					ctx.textAlign = 'center';
					ctx.textBaseline = 'middle';

					ctx.fillStyle = '#64748b';
					ctx.font = '600 10px system-ui, -apple-system, sans-serif';
					ctx.fillText(opts.centerCaption, x, y - 10);

					ctx.fillStyle = '#0f172a';
					ctx.font = '700 20px system-ui, -apple-system, sans-serif';
					if (ctx.measureText(totalText).width > maxTextWidth) {
						totalText = formatAmount(visibleTotalSum, true);
					}
					if (ctx.measureText(totalText).width > maxTextWidth) {
						ctx.font = '700 16px system-ui, -apple-system, sans-serif';
					}
					ctx.fillText(totalText, x, y + 10);

					ctx.restore();
				}
			}
		};
	}

	function createCartesianLabelsPlugin(
		isHorizontal: boolean,
		isLine: boolean
	): Plugin<'bar' | 'line'> {
		return {
			id: 'cartesianLabels',
			afterDatasetsDraw: (chart) => {
				const meta = chart.getDatasetMeta(0);
				if (!meta || meta.hidden || meta.data.length === 0) return;

				const rawValues = (chart.data.datasets[0]?.data ?? []) as number[];
				if (rawValues.length > 35) return;

				const { ctx, chartArea } = chart;
				if (!chartArea) return;

				ctx.save();
				ctx.font = '600 10px system-ui, -apple-system, sans-serif';
				ctx.fillStyle = '#334155';

				let lastPos: number | null = null;
				const minSpacing = isHorizontal ? 16 : 30;

								meta.data.forEach((element, i) => {
					const val = Number(rawValues[i]);
					if (!Number.isFinite(val)) return;

					const coords = isLine
						? (element as PointElement).getProps(['x', 'y'], false)
						: (element as BarElement).getProps(['x', 'y'], false);
					const px = coords.x;
					const py = coords.y;
					if (
						typeof px !== 'number' ||
						typeof py !== 'number' ||
						!Number.isFinite(px) ||
						!Number.isFinite(py)
					) {
						return;
					}

					const anchorAxis = isHorizontal ? py : px;
					if (lastPos !== null && Math.abs(anchorAxis - lastPos) < minSpacing) {
						return;
					}
					lastPos = anchorAxis;

					const text = formatAmount(val, true);

					if (isHorizontal) {
						ctx.textBaseline = 'middle';
						if (val >= 0) {
							ctx.textAlign = 'left';
							const tx = Math.min(chartArea.right + 38, px + 6);
							ctx.fillText(text, tx, py);
						} else {
							ctx.textAlign = 'right';
							const tx = Math.max(chartArea.left + 2, px - 6);
							ctx.fillText(text, tx, py);
						}
					} else if (isLine) {
						ctx.textAlign = 'center';
						ctx.textBaseline = 'bottom';
						const ty = Math.max(chartArea.top + 12, py - 8);
						ctx.strokeStyle = 'rgba(255, 255, 255, 0.92)';
						ctx.lineWidth = 3;
						ctx.strokeText(text, px, ty);
						ctx.fillText(text, px, ty);
					} else {
						ctx.textAlign = 'center';
						if (val >= 0) {
							ctx.textBaseline = 'bottom';
							const ty = Math.max(chartArea.top + 12, py - 4);
							ctx.fillText(text, px, ty);
						} else {
							ctx.textBaseline = 'top';
							const ty = Math.min(chartArea.bottom - 2, py + 4);
							ctx.fillText(text, px, ty);
						}
					}
				});

				ctx.restore();
			}
		};
	}

	function handleDateGroupingChange(next: DateGrouping) {
		dateGrouping = next;
		if (next !== 'none') {
			sortBy = 'label_asc';
			if (aggregation === 'none') {
				aggregation = numericColumns.includes(yCol) && yCol !== xCol ? 'sum' : 'count';
			}
		}
	}

	function swapAxes() {
		const prevX = xCol;
		xCol = yCol;
		yCol = prevX;
		dateGrouping = 'none';
	}

	function getColorAt(index: number, isOthers: boolean, colors: string[]): string {
		if (isOthers) return OTHERS_COLOR;
		return colors[index % colors.length];
	}

	$effect(() => {
		const canvas = canvasEl;
		const data = prepared;
		const type = chartType;
		const agg = aggregation;
		const customTitle = chartTitle.trim();
		const xLabel = xCol;
		const yLabel = data.metricLabel;
		const includePct = showPercentage;
		const includeAmt = showAmount;
		const onSlices = showOnSlices;
		const centerTotal = showCenterTotal;
		const axisLabels = showAxisLabels;
		const zeroBase = beginAtZero;
		const colors = activePalette;
		const primaryColor = colors[0] ?? '#4f46e5';

		if (!canvas || !hasPlottableData) {
			if (chartInstance) {
				chartInstance.destroy();
				chartInstance = null;
			}
			return;
		}

		if (chartInstance) {
			chartInstance.destroy();
			chartInstance = null;
		}

		if (type === 'scatter') {
			const config: ChartConfiguration<'scatter'> = {
				type: 'scatter',
				data: {
					datasets: [
						{
							label: yLabel,
							data: data.scatterPoints.slice(),
							backgroundColor: hexToRgba(primaryColor, 0.72),
							borderColor: primaryColor,
							pointRadius: 4.5,
							pointHoverRadius: 6
						}
					]
				},
				options: {
					responsive: true,
					maintainAspectRatio: false,
					plugins: {
						legend: { display: true, position: 'top' },
						title: customTitle
							? { display: true, text: customTitle, font: { size: 15 } }
							: { display: false },
						tooltip: {
							callbacks: {
								label: (ctx) => {
									const pt = ctx.parsed;
									return ` (${formatAmount(pt.x ?? 0)}, ${formatAmount(pt.y ?? 0)})`;
								}
							}
						}
					},
					scales: {
						x: { title: { display: true, text: xLabel } },
						y: { title: { display: true, text: yCol } }
					}
				},
				plugins: [whiteBgPlugin]
			};
			chartInstance = new Chart(canvas, config);
		} else if (type === 'pie' || type === 'doughnut') {
			const sliceColors = data.labels.map((_, i) =>
				getColorAt(i, data.isOthersFlags[i] ?? false, colors)
			);
			const centerCaption = agg === 'sum' || agg === 'count' || agg === 'none' ? 'TOTAL' : 'SUM';

			const config: ChartConfiguration<'pie' | 'doughnut'> = {
				type,
				data: {
					labels: data.labels.slice(),
					datasets: [
						{
							label: yLabel,
							data: data.values.slice(),
							backgroundColor: sliceColors,
							borderColor: '#ffffff',
							borderWidth: 2
						}
					]
				},
				options: {
					responsive: true,
					maintainAspectRatio: false,
					animation: { duration: 260 },
					plugins: {
						legend: {
							display: true,
							position: 'right',
							labels: {
								boxWidth: 14,
								padding: 12,
								font: { size: 12 },
								generateLabels: (chart): LegendItem[] => {
									const dataset = chart.data.datasets[0];
									const labels = chart.data.labels ?? [];
									const rawValues = (dataset?.data ?? []) as number[];
									const bgColors = Array.isArray(dataset?.backgroundColor)
										? dataset.backgroundColor
										: [];

									const visibleTotalAbs = rawValues.reduce(
										(sum, val, i) =>
											chart.getDataVisibility(i) ? sum + Math.abs(Number(val) || 0) : sum,
										0
									);

									return labels.map((lbl, i) => {
										const val = Number(rawValues[i]) || 0;
										const isVisible = chart.getDataVisibility(i);
										const baseLabel = String(lbl);
										const suffix = isVisible
											? formatLabelSuffix(val, visibleTotalAbs, includePct, includeAmt)
											: '';

										return {
											text: suffix ? `${baseLabel} — ${suffix}` : baseLabel,
											fillStyle: (bgColors[i] as string | undefined) ?? getColorAt(i, false, colors),
											strokeStyle: '#ffffff',
											lineWidth: 1,
											hidden: !isVisible,
											index: i,
											datasetIndex: 0,
											fontColor: isVisible ? '#334155' : '#94a3b8'
										};
									});
								}
							}
						},
						tooltip: {
							callbacks: {
								label: (ctx) => {
									const val = typeof ctx.parsed === 'number' ? ctx.parsed : 0;
									const rawValues = (ctx.dataset.data ?? []) as number[];
									const visibleTotalAbs = rawValues.reduce(
										(sum, v, i) =>
											ctx.chart.getDataVisibility(i) ? sum + Math.abs(Number(v) || 0) : sum,
										0
									);
									const suffix =
										includePct || includeAmt
											? formatLabelSuffix(val, visibleTotalAbs, includePct, includeAmt)
											: formatLabelSuffix(val, visibleTotalAbs, true, true);
									return ` ${ctx.label}: ${suffix}`;
								}
							}
						},
						title: customTitle
							? { display: true, text: customTitle, font: { size: 15 } }
							: { display: false }
					}
				},
				plugins: [
					whiteBgPlugin,
					createCircularLabelsPlugin({
						isDoughnut: type === 'doughnut',
						includePct,
						includeAmt,
						onSlices,
						centerTotal,
						centerCaption
					})
				]
			};
			chartInstance = new Chart(canvas, config);
		} else if (type === 'polarArea') {
			const sliceColors = data.labels.map((_, i) =>
				hexToRgba(getColorAt(i, data.isOthersFlags[i] ?? false, colors), 0.78)
			);

			const config: ChartConfiguration<'polarArea'> = {
				type: 'polarArea',
				data: {
					labels: data.labels.slice(),
					datasets: [
						{
							label: yLabel,
							data: data.values.slice(),
							backgroundColor: sliceColors,
							borderColor: '#ffffff',
							borderWidth: 2
						}
					]
				},
				options: {
					responsive: true,
					maintainAspectRatio: false,
					animation: { duration: 260 },
					plugins: {
						legend: {
							display: true,
							position: 'right',
							labels: {
								boxWidth: 14,
								padding: 10,
								font: { size: 12 },
								generateLabels: (chart): LegendItem[] => {
									const dataset = chart.data.datasets[0];
									const labels = chart.data.labels ?? [];
									const rawValues = (dataset?.data ?? []) as number[];
									const bgColors = Array.isArray(dataset?.backgroundColor)
										? dataset.backgroundColor
										: [];

									const visibleTotalAbs = rawValues.reduce(
										(sum, val, i) =>
											chart.getDataVisibility(i) ? sum + Math.abs(Number(val) || 0) : sum,
										0
									);

									return labels.map((lbl, i) => {
										const val = Number(rawValues[i]) || 0;
										const isVisible = chart.getDataVisibility(i);
										const suffix = isVisible
											? formatLabelSuffix(val, visibleTotalAbs, includePct, includeAmt)
											: '';

										return {
											text: suffix ? `${String(lbl)} — ${suffix}` : String(lbl),
											fillStyle: (bgColors[i] as string | undefined) ?? primaryColor,
											strokeStyle: '#ffffff',
											lineWidth: 1,
											hidden: !isVisible,
											index: i,
											datasetIndex: 0,
											fontColor: isVisible ? '#334155' : '#94a3b8'
										};
									});
								}
							}
						},
						tooltip: {
							callbacks: {
								label: (ctx) => {
									const val = typeof ctx.parsed.r === 'number' ? ctx.parsed.r : 0;
									const rawValues = (ctx.dataset.data ?? []) as number[];
									const visibleTotalAbs = rawValues.reduce(
										(sum, v, i) =>
											ctx.chart.getDataVisibility(i) ? sum + Math.abs(Number(v) || 0) : sum,
										0
									);
									const suffix =
										includePct || includeAmt
											? formatLabelSuffix(val, visibleTotalAbs, includePct, includeAmt)
											: formatLabelSuffix(val, visibleTotalAbs, true, true);
									return ` ${ctx.label}: ${suffix}`;
								}
							}
						},
						title: customTitle
							? { display: true, text: customTitle, font: { size: 15 } }
							: { display: false }
					},
					scales: {
						r: {
							ticks: {
								backdropColor: 'rgba(255, 255, 255, 0.75)'
							}
						}
					}
				},
				plugins: [whiteBgPlugin]
			};
			chartInstance = new Chart(canvas, config);
		} else if (type === 'radar') {
			const config: ChartConfiguration<'radar'> = {
				type: 'radar',
				data: {
					labels: data.labels.slice(),
					datasets: [
						{
							label: yLabel,
							data: data.values.slice(),
							backgroundColor: hexToRgba(primaryColor, 0.2),
							borderColor: primaryColor,
							pointBackgroundColor: primaryColor,
							pointBorderColor: '#ffffff',
							pointRadius: 3.5,
							borderWidth: 2
						}
					]
				},
				options: {
					responsive: true,
					maintainAspectRatio: false,
					plugins: {
						legend: { display: true, position: 'top' },
						title: customTitle
							? { display: true, text: customTitle, font: { size: 15 } }
							: { display: false },
						tooltip: {
							callbacks: {
								label: (ctx) => ` ${ctx.dataset.label ?? ''}: ${formatAmount(Number(ctx.parsed.r) || 0)}`
							}
						}
					},
					scales: {
						r: {
							beginAtZero: zeroBase,
							ticks: {
								backdropColor: 'rgba(255, 255, 255, 0.75)'
							}
						}
					}
				},
				plugins: [whiteBgPlugin]
			};
			chartInstance = new Chart(canvas, config);
		} else {
			const isHorizontal = type === 'horizontal_bar';
			const isLine = type === 'line';
			const chartJsType: 'bar' | 'line' = isLine ? 'line' : 'bar';

			const barBackgrounds = data.labels.map((_, i) =>
				data.isOthersFlags[i]
					? OTHERS_COLOR
					: data.labels.length <= 12
						? colors[i % colors.length]
						: primaryColor
			);

			const plugins: Plugin<'bar' | 'line'>[] = [whiteBgPlugin];
			if (axisLabels) {
				plugins.push(createCartesianLabelsPlugin(isHorizontal, isLine));
			}

			const config: ChartConfiguration<'bar' | 'line'> = {
				type: chartJsType,
				data: {
					labels: data.labels.slice(),
					datasets: [
						{
							label: yLabel,
							data: data.values.slice(),
							backgroundColor: isLine ? hexToRgba(primaryColor, 0.14) : barBackgrounds,
							borderColor: primaryColor,
							borderWidth: isLine ? 2.5 : 0,
							borderRadius: isLine ? 0 : 6,
							fill: isLine,
							tension: 0.25,
							pointBackgroundColor: primaryColor,
							pointRadius: isLine ? (data.labels.length <= 25 ? 3.5 : 2) : 0
						}
					]
				},
				options: {
					indexAxis: isHorizontal ? 'y' : 'x',
					responsive: true,
					maintainAspectRatio: false,
					layout: {
						padding: {
							top: !isHorizontal && axisLabels ? 22 : 8,
							right: isHorizontal && axisLabels ? 48 : 14
						}
					},
					plugins: {
						legend: { display: false },
						title: customTitle
							? { display: true, text: customTitle, font: { size: 15 } }
							: { display: false },
						tooltip: {
							callbacks: {
								label: (ctx) => {
									const rawVal = isHorizontal ? ctx.parsed.x : ctx.parsed.y;
									return ` ${yLabel}: ${formatAmount(Number(rawVal) || 0)}`;
								}
							}
						}
					},
					scales: isHorizontal
						? {
								x: {
									beginAtZero: zeroBase,
									title: { display: true, text: yLabel }
								},
								y: {
									grid: { display: false },
									ticks: { autoSkip: false }
								}
							}
						: {
								x: {
									ticks: { maxRotation: 45, autoSkip: true },
									grid: { display: false }
								},
								y: {
									beginAtZero: zeroBase,
									title: { display: true, text: yLabel }
								}
							}
				},
				plugins
			};
			chartInstance = new Chart(canvas, config);
		}

		return () => {
			if (chartInstance) {
				chartInstance.destroy();
				chartInstance = null;
			}
		};
	});

	function getSafeBaseName(): string {
		return (chartTitle.trim() || title || 'chart')
			.replace(/[^a-zA-Z0-9_-]+/g, '_')
			.toLowerCase();
	}

	function downloadPng() {
		if (!chartInstance) return;
		const url = chartInstance.toBase64Image('image/png', 1);
		const a = document.createElement('a');
		a.href = url;
		a.download = `${getSafeBaseName()}.png`;
		a.click();
		onNotify?.('success', `Downloaded ${getSafeBaseName()}.png`);
	}

	async function copyPngToClipboard() {
		if (!chartInstance || !canvasEl) return;
		if (!navigator.clipboard || typeof ClipboardItem === 'undefined') {
			onNotify?.('error', 'Image clipboard copy is not supported in this browser.');
			return;
		}

		try {
			const blob = await new Promise<Blob | null>((resolve) => {
				canvasEl?.toBlob((b) => resolve(b), 'image/png', 1);
			});
			if (!blob) {
				onNotify?.('error', 'Failed to render chart image.');
				return;
			}
			await navigator.clipboard.write([new ClipboardItem({ 'image/png': blob })]);
			copiedImage = true;
			if (copyTimer) clearTimeout(copyTimer);
			copyTimer = setTimeout(() => {
				copiedImage = false;
			}, 2000);
			onNotify?.('success', 'Copied chart image to clipboard.');
		} catch {
			onNotify?.('error', 'Clipboard write was blocked by browser permissions.');
		}
	}

	function csvEscape(val: string | number): string {
		const str = String(val);
		if (/[",\r\n]/.test(str)) {
			return `"${str.replace(/"/g, '""')}"`;
		}
		return str;
	}

	function exportChartCsv() {
		if (!hasPlottableData) return;

		let lines: string[] = [];
		if (chartType === 'scatter') {
			lines = [
				`${csvEscape(xCol)},${csvEscape(yCol)}`,
				...prepared.scatterPoints.map((pt) => `${csvEscape(pt.x)},${csvEscape(pt.y)}`)
			];
		} else {
			lines = [
				`${csvEscape(xCol)},${csvEscape(prepared.metricLabel)}`,
				...prepared.labels.map(
					(lbl, idx) => `${csvEscape(lbl)},${csvEscape(prepared.values[idx] ?? 0)}`
				)
			];
		}

		const blob = new Blob(['\uFEFF' + lines.join('\r\n')], { type: 'text/csv;charset=utf-8' });
		const url = URL.createObjectURL(blob);
		const a = document.createElement('a');
		a.href = url;
		a.download = `${getSafeBaseName()}_data.csv`;
		a.click();
		setTimeout(() => URL.revokeObjectURL(url), 1000);
		onNotify?.('success', `Exported ${getSafeBaseName()}_data.csv`);
	}
</script>

<div class="space-y-4">
	<!-- Controls -->
	<div class="rounded-xl border border-slate-200 bg-white p-4 shadow-sm">
		<div class="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-6">
			<div>
				<label for="chart-type" class="mb-1 block text-xs font-medium text-slate-600">
					Chart Type
				</label>
				<select
					id="chart-type"
					bind:value={chartType}
					class="w-full rounded-lg border border-slate-300 bg-white px-2.5 py-1.5 text-xs focus:border-indigo-500 focus:outline-none"
				>
					<option value="bar">Bar Chart</option>
					<option value="horizontal_bar">Horizontal Bar</option>
					<option value="line">Line / Area Chart</option>
					<option value="pie">Pie Chart</option>
					<option value="doughnut">Doughnut Chart</option>
					<option value="polarArea">Polar Area</option>
					<option value="radar">Radar Chart</option>
					<option value="scatter">Scatter Plot</option>
				</select>
			</div>

			<div>
				<label for="x-axis" class="mb-1 block text-xs font-medium text-slate-600">
					{chartType === 'scatter' ? 'X Axis (Numeric)' : 'X Axis / Category'}
				</label>
				<select
					id="x-axis"
					bind:value={xCol}
					onchange={() => {
						if (!dateColumns.includes(xCol)) dateGrouping = 'none';
					}}
					class="w-full rounded-lg border border-slate-300 bg-white px-2.5 py-1.5 text-xs focus:border-indigo-500 focus:outline-none"
				>
					{#each columns as col (col)}
						<option value={col}>
							{col}{numericColumns.includes(col) ? ' (#)' : dateColumns.includes(col) ? ' (date)' : ''}
						</option>
					{/each}
				</select>
			</div>

			<div>
				<label for="agg" class="mb-1 block text-xs font-medium text-slate-600">Aggregation</label>
				<select
					id="agg"
					bind:value={aggregation}
					disabled={chartType === 'scatter'}
					class="w-full rounded-lg border border-slate-300 bg-white px-2.5 py-1.5 text-xs focus:border-indigo-500 focus:outline-none disabled:bg-slate-100 disabled:text-slate-400"
				>
					<option value="sum">SUM</option>
					<option value="count">COUNT (Rows)</option>
					<option value="avg">AVERAGE</option>
					<option value="min">MIN</option>
					<option value="max">MAX</option>
					<option value="none">None (Raw Rows)</option>
				</select>
			</div>

			<div>
				<div class="mb-1 flex items-center justify-between gap-1">
					<label for="y-axis" class="block text-xs font-medium text-slate-600">
						Y Axis / Value
					</label>
					{#if columns.length > 1 && xCol !== yCol && (chartType === 'scatter' || aggregation !== 'count')}
						<button
							type="button"
							onclick={swapAxes}
							title="Swap X and Y axes"
							class="text-[10px] font-semibold text-indigo-600 hover:text-indigo-800 hover:underline"
						>
							Swap X↔Y
						</button>
					{/if}
				</div>
				<select
					id="y-axis"
					bind:value={yCol}
					disabled={chartType !== 'scatter' && aggregation === 'count'}
					class="w-full rounded-lg border border-slate-300 bg-white px-2.5 py-1.5 text-xs focus:border-indigo-500 focus:outline-none disabled:bg-slate-100 disabled:text-slate-400"
				>
					{#each columns as col (col)}
						<option value={col}>
							{col}{numericColumns.includes(col) ? ' (#)' : ''}
						</option>
					{/each}
				</select>
			</div>

			<div>
				<label for="sort-by" class="mb-1 block text-xs font-medium text-slate-600">Sort</label>
				<select
					id="sort-by"
					bind:value={sortBy}
					disabled={chartType === 'scatter'}
					class="w-full rounded-lg border border-slate-300 bg-white px-2.5 py-1.5 text-xs focus:border-indigo-500 focus:outline-none disabled:bg-slate-100 disabled:text-slate-400"
				>
					<option value="value_desc">Value (High → Low)</option>
					<option value="value_asc">Value (Low → High)</option>
					<option value="label_asc">Label (A → Z)</option>
					<option value="default">Original Order</option>
				</select>
			</div>

			<div>
				<label for="limit-n" class="mb-1 block text-xs font-medium text-slate-600">Max Items</label>
				<select
					id="limit-n"
					bind:value={limit}
					class="w-full rounded-lg border border-slate-300 bg-white px-2.5 py-1.5 text-xs focus:border-indigo-500 focus:outline-none"
				>
					<option value="10">Top 10</option>
					<option value="20">Top 20</option>
					<option value="50">Top 50</option>
					<option value="all">All</option>
				</select>
			</div>
		</div>

		<!-- Secondary Options Row: Palette, Date Grouping, Others Rollup, Display Options -->
		<div class="mt-3 flex flex-wrap items-center justify-between gap-3 border-t border-slate-100 pt-3">
			<div class="flex flex-wrap items-center gap-4">
				<!-- Color Palette Swatches -->
				<div class="flex items-center gap-1.5">
					<span class="text-xs font-medium text-slate-600">Palette:</span>
					<div class="flex items-center gap-1">
						{#each PALETTE_LIST as pal (pal.id)}
							<button
								type="button"
								onclick={() => (paletteId = pal.id)}
								title="{pal.label} palette"
								aria-label="Use {pal.label} color palette"
								aria-pressed={paletteId === pal.id}
								class="flex h-6 items-center gap-0.5 rounded-md border px-1 transition {paletteId ===
								pal.id
									? 'border-indigo-500 bg-indigo-50 ring-1 ring-indigo-500'
									: 'border-slate-200 bg-white hover:border-slate-300'}"
							>
								<span class="h-2.5 w-2.5 rounded-full" style="background-color: {pal.colors[0]}"></span>
								<span class="h-2.5 w-2.5 rounded-full" style="background-color: {pal.colors[1]}"></span>
								<span class="h-2.5 w-2.5 rounded-full" style="background-color: {pal.colors[2]}"></span>
							</button>
						{/each}
					</div>
				</div>

				<!-- Date Grouping when applicable -->
				{#if chartType !== 'scatter' && (isXDateColumn || dateGrouping !== 'none')}
					<div class="flex items-center gap-1.5">
						<label for="date-group" class="text-xs font-medium text-slate-600">Group Date:</label>
						<select
							id="date-group"
							value={dateGrouping}
							onchange={(e) => handleDateGroupingChange(e.currentTarget.value as DateGrouping)}
							class="rounded-md border border-slate-200 bg-white px-2 py-0.5 text-xs text-slate-700 focus:border-indigo-500 focus:outline-none"
						>
							<option value="none">Raw</option>
							<option value="day">By Day</option>
							<option value="month">By Month</option>
							<option value="quarter">By Quarter</option>
							<option value="year">By Year</option>
						</select>
					</div>
				{/if}

				<!-- Others bucket rollup -->
				{#if chartType !== 'scatter' && limit !== 'all' && isAdditiveAgg}
					<label
						title="Combines items outside the Top N limit into an Others bucket"
						class="flex cursor-pointer items-center gap-1.5 text-xs text-slate-700 select-none"
					>
						<input
							type="checkbox"
							bind:checked={groupOthers}
							class="h-3.5 w-3.5 rounded border-slate-300 text-indigo-600 focus:ring-indigo-500"
						/>
						<span>Group remaining as "Others"</span>
					</label>
				{/if}
			</div>

			{#if chartType === 'scatter'}
				<span class="text-[11px] text-slate-500">
					Both axes use numeric values.
				</span>
			{:else if limit !== 'all' && !isAdditiveAgg}
				<span class="text-[11px] text-slate-400">
					"Others" rollup is available for SUM, COUNT &amp; None.
				</span>
			{/if}
		</div>

		{#if isCircular}
			<div class="mt-3 flex flex-wrap items-center justify-between gap-3 border-t border-slate-100 pt-3">
				<div class="flex flex-wrap items-center gap-4">
					<span class="text-xs font-medium text-slate-600">Data Labels:</span>

					<label class="flex cursor-pointer items-center gap-1.5 text-xs text-slate-700 select-none">
						<input
							type="checkbox"
							bind:checked={showPercentage}
							class="h-3.5 w-3.5 rounded border-slate-300 text-indigo-600 focus:ring-indigo-500"
						/>
						<span>Percentage (%)</span>
					</label>

					<label class="flex cursor-pointer items-center gap-1.5 text-xs text-slate-700 select-none">
						<input
							type="checkbox"
							bind:checked={showAmount}
							class="h-3.5 w-3.5 rounded border-slate-300 text-indigo-600 focus:ring-indigo-500"
						/>
						<span>Amount (Value)</span>
					</label>

					{#if chartType === 'pie' || chartType === 'doughnut'}
						<label
							class="flex items-center gap-1.5 text-xs select-none {showPercentage || showAmount
								? 'cursor-pointer text-slate-700'
								: 'cursor-not-allowed text-slate-400'}"
						>
							<input
								type="checkbox"
								bind:checked={showOnSlices}
								disabled={!showPercentage && !showAmount}
								class="h-3.5 w-3.5 rounded border-slate-300 text-indigo-600 focus:ring-indigo-500 disabled:opacity-50"
							/>
							<span>Show on slices</span>
						</label>
					{/if}

					{#if chartType === 'doughnut'}
						<label class="flex cursor-pointer items-center gap-1.5 text-xs text-slate-700 select-none">
							<input
								type="checkbox"
								bind:checked={showCenterTotal}
								class="h-3.5 w-3.5 rounded border-slate-300 text-indigo-600 focus:ring-indigo-500"
							/>
							<span>Center total</span>
						</label>
					{/if}
				</div>

				<span class="text-[11px] text-slate-400">
					Click legend items to toggle slices &amp; recalculate percentages.
				</span>
			</div>
		{:else if isCartesian || chartType === 'radar'}
			<div class="mt-3 flex flex-wrap items-center justify-between gap-3 border-t border-slate-100 pt-3">
				<div class="flex flex-wrap items-center gap-4">
					<span class="text-xs font-medium text-slate-600">Display:</span>

					{#if isCartesian}
						<label class="flex cursor-pointer items-center gap-1.5 text-xs text-slate-700 select-none">
							<input
								type="checkbox"
								bind:checked={showAxisLabels}
								class="h-3.5 w-3.5 rounded border-slate-300 text-indigo-600 focus:ring-indigo-500"
							/>
							<span>Show value labels</span>
						</label>
					{/if}

					<label class="flex cursor-pointer items-center gap-1.5 text-xs text-slate-700 select-none">
						<input
							type="checkbox"
							bind:checked={beginAtZero}
							class="h-3.5 w-3.5 rounded border-slate-300 text-indigo-600 focus:ring-indigo-500"
						/>
						<span>Start axis at 0</span>
					</label>
				</div>

				{#if isCartesian && showAxisLabels && prepared.labels.length > 35}
					<span class="text-[11px] text-amber-600">
						Value labels auto-hide above 35 items to prevent overlap.
					</span>
				{/if}
			</div>
		{/if}

		<!-- Title & Export Actions -->
		<div class="mt-3 flex flex-col gap-2.5 border-t border-slate-100 pt-3 sm:flex-row sm:items-center sm:justify-between">
			<input
				type="text"
				bind:value={chartTitle}
				placeholder="Optional chart title (shown on exported PNG)..."
				class="flex-1 rounded-lg border border-slate-300 px-3 py-1.5 text-xs focus:border-indigo-500 focus:outline-none"
			/>
			<div class="flex flex-wrap items-center gap-1.5">
				<button
					type="button"
					disabled={!hasPlottableData}
					onclick={exportChartCsv}
					class="inline-flex items-center justify-center rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 transition hover:bg-slate-100 disabled:cursor-not-allowed disabled:opacity-40"
				>
					Export CSV
				</button>
				<button
					type="button"
					disabled={!hasPlottableData}
					onclick={() => void copyPngToClipboard()}
					class="inline-flex items-center justify-center rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 transition hover:bg-slate-100 disabled:cursor-not-allowed disabled:opacity-40"
				>
					{copiedImage ? 'Copied!' : 'Copy Image'}
				</button>
				<button
					type="button"
					disabled={!hasPlottableData}
					onclick={downloadPng}
					class="inline-flex items-center justify-center rounded-lg bg-indigo-600 px-3.5 py-1.5 text-xs font-semibold text-white shadow-sm transition hover:bg-indigo-700 disabled:cursor-not-allowed disabled:opacity-40"
				>
					Download PNG
				</button>
			</div>
		</div>
	</div>

	<!-- Chart Canvas Card -->
	<div class="rounded-xl border border-slate-200 bg-white p-5 shadow-sm">
		{#if !hasPlottableData}
			<div class="flex h-95 flex-col items-center justify-center text-center text-sm text-slate-500">
				<p class="font-medium text-slate-700">No plottable data for this selection.</p>
				<p class="mt-1 text-xs">
					{chartType === 'scatter'
						? 'Scatter plots require numeric columns on both X and Y axes.'
						: 'Try selecting a different column or switching Aggregation to COUNT.'}
				</p>
			</div>
		{:else}
			<!-- Quick Chart Stats Header -->
			<div class="mb-3 flex flex-wrap items-center justify-between gap-2 border-b border-slate-100 pb-2 text-[11px] text-slate-500">
				<div class="flex flex-wrap items-center gap-2">
					{#if chartType === 'scatter'}
						<span>
							Plotted <strong class="font-mono font-semibold text-slate-700">{prepared.scatterPoints.length.toLocaleString()}</strong> point(s)
						</span>
						{#if prepared.correlationR !== null}
							<span class="rounded bg-indigo-50 px-2 py-0.5 font-mono font-semibold text-indigo-700">
								r = {prepared.correlationR}
							</span>
						{/if}
					{:else}
						<span>
							Showing <strong class="font-mono font-semibold text-slate-700">{prepared.labels.length.toLocaleString()}</strong>
							{#if prepared.othersCount > 0}
								series (incl. {prepared.othersCount} grouped into Others)
							{:else if prepared.totalCategories > prepared.labels.length}
								of {prepared.totalCategories.toLocaleString()} categories
							{:else}
								categories
							{/if}
						</span>
						{#if isAdditiveAgg}
							<span>&bull;</span>
							<span>
								Total: <strong class="font-mono font-semibold text-slate-800">{formatAmount(prepared.totalSum)}</strong>
							</span>
						{/if}
					{/if}
				</div>

				{#if isCircular && prepared.hasNegativeValues}
					<span class="rounded bg-amber-50 px-2 py-0.5 text-[10px] font-medium text-amber-700">
						Negative values detected — percentages use absolute magnitudes.
					</span>
				{/if}
			</div>

			<div class="{chartType === 'horizontal_bar' && canvasHeightPx > 420 ? 'max-h-135 overflow-y-auto pr-1' : ''}">
				<div class="relative w-full" style="height: {canvasHeightPx}px;">
					<canvas bind:this={canvasEl}></canvas>
				</div>
			</div>
		{/if}
	</div>
</div>
