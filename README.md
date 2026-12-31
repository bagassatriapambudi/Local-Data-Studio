# Local Data Studio

A fast, privacy-first **CSV, Excel, JSON, and SQLite workbench** built to run **100% in your browser** using **WebAssembly (`sql.js`)** and **Web Workers**. Import spreadsheets, JSON feeds, or pasted clipboard data, profile column quality, edit cells inline with Undo/Redo, clean messy rows, run SQL `JOIN` queries, build interactive charts, and export results—without ever uploading your data to a server.

**Live Demo:** [localdatastudio.netlify.app](https://localdatastudio.netlify.app/)

## Features

- **100% Client-Side & Private:** All file parsing, SQLite execution, profiling, cleaning, charting, and exports run locally inside browser memory. `sql-wasm.wasm` is bundled in `static/` with zero server uploads and no external CDN dependencies. SQL query history and saved bookmarks are stored locally in `localStorage` (only SQL text, never your dataset rows).
- **Multi-Format Import & Clipboard Paste:**
  - **CSV / TSV / TXT** — Automatic delimiter detection (comma `,`, semicolon `;`, tab) powered by [`PapaParse`](https://www.npmjs.com/package/papaparse).
  - **Excel (`.xlsx`, `.xls`)** — Multi-sheet workbook support powered by [`SheetJS`](https://www.npmjs.com/package/xlsx) (each sheet becomes a queryable SQLite table).
  - **JSON / NDJSON / JSONL** — Import arrays of objects, matrices, or newline-delimited JSON records.
  - **SQLite (`.sqlite`, `.db`, `.sqlite3`)** — Open existing relational databases directly via [`sql.js`](https://github.com/sql-js/sql.js).
  - **Paste Data Modal** — Paste CSV, TSV (straight from Excel or Google Sheets), or JSON directly into a new table.
  - **Force All as TEXT** — Optional toggle to preserve raw text formatting across every imported column.
- **Leading-Zero & Long-ID Safe:** Automatically preserves phone numbers (`0812...`), SKUs (`00101`), and long numeric IDs (>15 safe-integer digits) as `TEXT` instead of stripping zeros or converting them into scientific notation.
- **Snapshot-Based Undo / Redo:** Reverse cleaning actions, inline edits, row deletions, schema edits, and SQL modifications using toolbar buttons or **`Ctrl + Z` / `Ctrl + Shift + Z` / `Ctrl + Y`** (`Cmd` on macOS). Snapshots are capped at 8 steps and automatically skipped above 25 MB to protect browser memory.
- **Advanced Data Cleaner & Schema Tools:**
  - **Quick Clean:** Trim whitespace, normalize internal spaces, remove empty rows, deduplicate full rows, and fill empty/NULL cells.
  - **More Tools:** Find & replace (match case / exact cell), change letter case (UPPER / lower / Title Case), split column by delimiter, deduplicate by selected key columns, rename/drop columns, and convert column types (with optional currency & thousand-separator stripping for both US and Indonesian formats).
  - **Table Management:** Rename, duplicate, or drop tables directly from the sidebar explorer.
- **Data Profiler (`DataProfiler`):**
  - Completeness overview, duplicate-row count, empty-row count, and per-column health bars.
  - Numeric statistics (**Min**, **Median**, **Avg**, **Max**, **Sum**) and text statistics (min/avg/max length & untrimmed space detection).
  - Clickable **Top 5 Values** distribution bars and **Filter Missing** shortcuts that jump directly into filtered table rows, plus one-click type conversion and chart launching.
- **High-Performance Virtual Table (`VirtualTable`):**
  - Fixed-height virtual scrolling with overscan for smooth rendering on large tables (initial preview capped at 5,000 rows with a one-click **Load all rows** option).
  - **Inline cell editing** (double-click any cell in table preview mode with `Enter` save, `Esc` cancel, and `NULL` button).
  - **Row Detail Drawer** (click any row number `#` to inspect fields, navigate `Prev`/`Next`, copy JSON/TSV, edit multi-line values, or delete the row).
  - **Global search**, **per-column quick filters**, **3-state sorting**, **column visibility toggles**, and **View CSV / JSON export** for currently filtered/visible rows & columns.
- **SQL Playground & Schema Explorer:**
  - Browse tables, row/column counts, column types, and primary keys (`PK`). Click any column name in the sidebar to insert its quoted identifier into the SQL editor.
  - Separate SQL result grid so running `JOIN` or `GROUP BY` queries preserves your editable table preview.
  - Built-in **SQL Formatter**, quick snippets, **Query History** (latest 20), and **Saved Queries** with **`Ctrl + Enter`** (`Cmd + Enter`) execution.
- **Enhanced Chart Builder (`Chart.js`):**
  - **8 chart types:** Bar, Horizontal Bar, Line / Area, Pie, Doughnut, Polar Area, Radar, and Scatter (with automatic Pearson *r* correlation).
  - **Auto Date Grouping** (`Raw`, `By Day`, `By Month`, `By Quarter`, `By Year`) and **Group remaining as "Others"** rollup for accurate Top-N percentages.
  - **5 color palettes** (`Indigo`, `Ocean`, `Sunset`, `Emerald`, and colorblind-accessible `Accessible` / Okabe-Ito), value labels on bars/lines/slices, doughnut center totals, **Start axis at 0**, **Swap X ↔ Y**, **Copy Image** to clipboard, **Download PNG**, and **Export CSV**.
  - Switch seamlessly between **Active Table** and **Last SQL Result** as the chart data source.
- **Multi-Format Export:** Download the active table or SQL query result as **`.csv`** (with UTF-8 BOM for Excel), **`.xlsx`**, **`.json`**, **`.sql` dump** (active table or entire database), or export the full database as **`.sqlite`**.
- **Built-in Sample Dataset & Unsaved Guard:** Includes **Customers & Orders** sample data (with duplicates, trailing spaces, and empty cells) for testing profiling, cleaning, `JOIN`s, and charts, plus a navigation modal & browser unload prompt when tables are loaded in memory.

## Tech Stack

- **Framework:** [SvelteKit](https://svelte.dev/) (Svelte 5 Runes) + TypeScript
- **Styling:** [Tailwind CSS v4](https://tailwindcss.com/) (`@tailwindcss/vite`)
- **SQLite Engine (WASM):** [`sql.js`](https://github.com/sql-js/sql.js)
- **CSV Parser:** [`papaparse`](https://www.npmjs.com/package/papaparse)
- **Excel Parser/Exporter:** [`xlsx`](https://sheetjs.com/) (SheetJS)
- **Charts:** [`chart.js`](https://www.chartjs.org/)
- **Deployment Adapter:** `@sveltejs/adapter-static` (`prerender = true`, `ssr = false`)
- **Concurrency:** Web Workers API (ES module format)

## Project Structure

```text
local-data-studio/
├── src/
│   ├── lib/
│   │   ├── assets/
│   │   ├── components/
│   │   │   ├── ChartBuilder.svelte   # Interactive Chart.js builder & PNG/CSV/clipboard export
│   │   │   ├── DataProfiler.svelte   # Column stats, quality bars & top-value distributions
│   │   │   └── VirtualTable.svelte   # Virtual table with filter, sort, inline edit & row drawer
│   │   ├── types/
│   │   │   └── data.ts               # Shared TypeScript types for worker & UI
│   │   ├── workers/
│   │   │   └── data.worker.ts        # Web Worker: PapaParse, SheetJS, profiler, undo & sql.js
│   │   └── index.ts
│   ├── routes/
│   │   ├── about/
│   │   │   └── +page.svelte          # App overview, open-source credits & developer info
│   │   ├── +layout.svelte            # Sticky navigation header & global layout
│   │   ├── +layout.ts                # Static prerender & client-side SPA config
│   │   ├── +page.svelte              # Main workspace, cleaner, tools, profile, SQL & charts
│   │   └── layout.css                # Tailwind CSS v4 entry point
│   ├── app.d.ts
│   └── app.html
├── static/
│   ├── robots.txt
│   └── sql-wasm.wasm                 # Local SQLite WebAssembly binary
├── package.json
├── tsconfig.json
└── vite.config.ts                    # Vite config (adapter-static, Tailwind v4, ES worker)
```

## Getting Started

### Prerequisites

- [Node.js](https://nodejs.org/) (v18 or newer recommended)
- `npm`

### Installation & Local Development

1. **Clone the repository:**
   ```bash
   git clone [https://github.com/bgst-p/Local-Data-Studio.git](https://github.com/bgst-p/Local-Data-Studio.git)
   cd local-data-studio
   ```

2. **Install dependencies:**
   ```bash
   npm install
   ```

3. **Start the development server:**
   ```bash
   npm run dev
   ```
   Open `http://localhost:5173` in your browser.

> **Upgrading `sql.js`:** `static/sql-wasm.wasm` is already included in the repo. If you later upgrade `sql.js`, copy the updated binary into `static/`:
> - Windows (CMD): `copy node_modules\sql.js\dist\sql-wasm.wasm static\sql-wasm.wasm`
> - macOS / Linux: `cp node_modules/sql.js/dist/sql-wasm.wasm static/sql-wasm.wasm`
>
> **Vite Note:** Keep `sql.js` pre-bundled (do **not** add it to `optimizeDeps.exclude`) and keep `worker: { format: 'es' }` in `vite.config.ts` so Vite handles its CommonJS/UMD module correctly inside the ES Web Worker.

### Building for Production

```bash
npm run build
```

Because `@sveltejs/adapter-static` is configured with `prerender = true` and `ssr = false`, the compiled output in `build/` can be deployed directly to **GitHub Pages**, **Netlify**, **Cloudflare Pages**, or any static web host.

## Example Quick Filter Syntax

Inside the **Column Filters** row of the data table, you can type:

| Input | Effect |
| :--- | :--- |
| `jakarta` | Case-insensitive partial match |
| `>1000000` / `<=500` | Numeric comparison (`>`, `>=`, `<`, `<=`) |
| `=Paid` / `!=Pending` | Exact match / not equal (leading-zero safe) |
| `is:null` / `is:empty` | Match `NULL` or blank cells |
| `!null` / `is:notnull` | Match non-empty cells |

## Open-Source Credits

- **[sql.js](https://www.npmjs.com/package/sql.js)** — SQLite compiled to WebAssembly (`MIT`)
- **[PapaParse](https://www.npmjs.com/package/papaparse)** — Fast in-browser CSV parser & serializer (`MIT`)
- **[SheetJS (`xlsx`)](https://sheetjs.com/)** — Excel reader & writer (`Apache-2.0`)
- **[Chart.js](https://www.chartjs.org/)** — HTML5 Canvas charting library (`MIT`)
- **[SvelteKit](https://svelte.dev/)** & **[Tailwind CSS](https://tailwindcss.com/)** (`MIT`)

## License

This project is open-source and available under the [MIT License](LICENSE).
