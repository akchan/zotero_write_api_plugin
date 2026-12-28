import {
	type Args, TIMED_OUT, ToolError, getCreator, getYear, intArg, libraryID, query, stringList, withTimeout,
} from "./common";
import { clearFileCache, extractPDF, getCachePath } from "./files";
import type { ScanHit, ScanRequest, ScanResponse, ScanSource } from "./protocol";
import { findItemIDs, hasScope } from "./scope";
import { cell, compilePattern, type Passage, storedFileName } from "./text";

declare const ChromeWorker: new (url: string) => any;

const SCAN_MS = 20 * 1000;
/** Extra time for the file being scanned at the deadline, before the worker is terminated */
const GRACE_MS = 5 * 1000;
const PAGE_LOOKUP_MS = 10 * 1000;
const WORKER_IDLE_MS = 15 * 1000;
const SOURCES = ["text", "annotations", "notes"];

let workerURL = "";
let worker: any = null;
let idleTimer: ReturnType<typeof setTimeout> | null = null;
let nextID = 1;
const pending = new Map<number, { resolve: (response: ScanResponse) => void; reject: (e: Error) => void }>();

export function initGrep(url: string): void {
	workerURL = url;
}

export function stopWorker(reason = "The search was cancelled"): void {
	clearIdleTimer();
	worker?.terminate();
	worker = null;
	for (const { reject } of pending.values()) {
		reject(new ToolError(reason));
	}
	pending.clear();
}

export function shutdownGrep(): void {
	stopWorker();
	clearFileCache();
}

function clearIdleTimer(): void {
	if (idleTimer !== null) {
		clearTimeout(idleTimer);
		idleTimer = null;
	}
}

function getWorker(): any {
	if (!worker) {
		worker = new ChromeWorker(workerURL);
		worker.onmessage = ({ data }: { data: ScanResponse }) => {
			pending.get(data.id)?.resolve(data);
			pending.delete(data.id);
		};
		worker.onerror = (event: any) => {
			event.preventDefault();
			stopWorker("The search worker failed: " + (event.message
				|| "Zotero couldn't load it. Restart Zotero, and reinstall the plugin if it's gone"));
		};
	}
	return worker;
}

async function scan(request: Omit<ScanRequest, "id">): Promise<ScanResponse> {
	clearIdleTimer();
	const id = nextID++;
	const answer = new Promise<ScanResponse>((resolve, reject) => {
		pending.set(id, { resolve, reject });
	});
	getWorker().postMessage({ ...request, id });
	try {
		const response = await withTimeout(answer, request.deadline + GRACE_MS - Date.now());
		if (response === TIMED_OUT) {
			stopWorker("Another search in progress took too long and was stopped. Try again.");
			throw new ToolError("The pattern is too slow, so the search was stopped. Avoid nested repetition "
				+ "such as (a+)+ and unbounded .* between words; give two patterns with `within` instead.");
		}
		if (response.error) {
			throw new ToolError(`The search failed: ${response.error}. Try a simpler pattern.`);
		}
		return response;
	}
	finally {
		if (!pending.size && worker) {
			// An idle worker would keep its heap
			clearIdleTimer();
			idleTimer = setTimeout(() => stopWorker(), WORKER_IDLE_MS);
		}
	}
}

type Entry = {
	/** Top-level item */
	itemID: number;
	/** Attachment or note that the text is from */
	key: string;
	/** Attachment to look up pages in, for PDFs */
	pdfID?: number;
	label: string;
	page?: string;
	source: ScanSource;
	added: string;
};

const NOT_DELETED = "NOT IN (SELECT itemID FROM deletedItems)";

async function getEntries(sources: string[], scope: Set<number> | null): Promise<Entry[]> {
	const entries: Entry[] = [];
	if (sources.includes("text")) {
		const rows = await query(
			"SELECT A.itemID AS id, I.key AS key, A.parentItemID AS parentID, A.contentType AS type, "
				+ "A.path AS path, COALESCE(P.dateAdded, I.dateAdded) AS added "
				+ "FROM itemAttachments A JOIN items I ON I.itemID=A.itemID "
				+ "LEFT JOIN items P ON P.itemID=A.parentItemID "
				+ `WHERE I.libraryID=? AND A.linkMode!=? AND A.itemID ${NOT_DELETED} `
				+ `AND (A.parentItemID IS NULL OR A.parentItemID ${NOT_DELETED}) `
				+ "AND (A.contentType IN ('application/pdf', 'application/epub+zip') OR A.contentType LIKE ?)",
			[libraryID(), Zotero.Attachments.LINK_MODE_LINKED_URL, "text/%"],
			["id", "key", "parentID", "type", "path", "added"]
		);
		for (const { id, key, parentID, type, path, added } of rows) {
			const itemID = parentID ?? id;
			if (scope && !scope.has(itemID)) {
				continue;
			}
			const isPDF = type === "application/pdf";
			const isPlain = !isPDF && type !== "application/epub+zip" && type !== "text/html";
			// Zotero indexes plain text from the file itself
			const fileName = isPlain ? storedFileName(path) : null;
			const cachePath = getCachePath(key);
			const file = fileName ? PathUtils.join(PathUtils.parent(cachePath)!, fileName) : cachePath;
			entries.push({
				itemID, key, added,
				pdfID: isPDF ? id : undefined,
				label: isPDF ? "PDF" : type === "application/epub+zip" ? "EPUB" : type === "text/html" ? "HTML" : "text",
				source: { path: file },
			});
		}
	}
	if (sources.includes("annotations")) {
		const rows = await query(
			"SELECT N.text AS text, N.comment AS comment, N.pageLabel AS page, AI.key AS key, "
				+ "COALESCE(A.parentItemID, A.itemID) AS itemID, T.dateAdded AS added "
				+ "FROM itemAnnotations N JOIN items I ON I.itemID=N.itemID "
				+ "JOIN itemAttachments A ON A.itemID=N.parentItemID JOIN items AI ON AI.itemID=A.itemID "
				+ "JOIN items T ON T.itemID=COALESCE(A.parentItemID, A.itemID) "
				+ `WHERE I.libraryID=? AND N.itemID ${NOT_DELETED} AND A.itemID ${NOT_DELETED} `
				+ `AND T.itemID ${NOT_DELETED} AND (N.text!='' OR N.comment!='')`,
			[libraryID()],
			["text", "comment", "page", "key", "itemID", "added"]
		);
		for (const { text, comment, page, key, itemID, added } of rows) {
			if (!scope || scope.has(itemID)) {
				const parts = [text, comment && `[comment: ${comment}]`].filter(Boolean);
				entries.push({ itemID, key, added, page, label: "annotations", source: { text: parts.join(" ") } });
			}
		}
	}
	if (sources.includes("notes")) {
		const rows = await query(
			"SELECT N.note AS note, I.key AS key, COALESCE(N.parentItemID, N.itemID) AS itemID, "
				+ "T.dateAdded AS added FROM itemNotes N JOIN items I ON I.itemID=N.itemID "
				+ "JOIN items T ON T.itemID=COALESCE(N.parentItemID, N.itemID) "
				+ `WHERE I.libraryID=? AND N.itemID ${NOT_DELETED} AND T.itemID ${NOT_DELETED} AND N.note!=''`,
			[libraryID()],
			["note", "key", "itemID", "added"]
		);
		for (const { note, key, itemID, added } of rows) {
			if (!scope || scope.has(itemID)) {
				entries.push({ itemID, key, added, label: "note", source: { html: note } });
			}
		}
	}
	// Newest items first, and everything of an item together, so that a scan that runs out of
	// time ends between items
	return entries.sort((a, b) => (a.added < b.added ? 1 : a.added > b.added ? -1 : a.itemID - b.itemID));
}

/** Zotero stopped indexing these partway, by default after 100 pages */
async function countPartlyIndexed(ids: number[]): Promise<number> {
	const rows = await query(
		"SELECT itemID FROM fulltextItems WHERE indexedPages < totalPages OR indexedChars < totalChars",
		[],
		["itemID"]
	);
	const wanted = new Set(ids);
	return rows.filter(({ itemID }) => wanted.has(itemID)).length;
}

type Cursor = { start: number; end: number | null; offset: number };

// start and end are positions in the entries. A scan that ran out of time is continued from its
// end, and the pages of its ranked results from offset.
function parseCursor(value: unknown): Cursor {
	if (value === undefined || value === null || value === "") {
		return { start: 0, end: null, offset: 0 };
	}
	const match = String(value).match(/^(\d+)-(\d*):(\d+)$/);
	if (!match) {
		throw new ToolError("cursor must be the value from the previous result");
	}
	return {
		start: parseInt(match[1], 10),
		end: match[2] ? parseInt(match[2], 10) : null,
		offset: parseInt(match[3], 10),
	};
}

type Group = { itemID: number; count: number; hits: { entry: Entry; hit: ScanHit }[] };

export async function grep(args: Args): Promise<string> {
	const patterns = stringList(args.pattern, "pattern");
	const caseSensitive = !!args.case_sensitive;
	for (const pattern of patterns) {
		try {
			compilePattern(pattern, caseSensitive);
		}
		catch (e) {
			throw new ToolError(`Invalid regular expression: ${(e as Error).message}`);
		}
	}
	const sources = args.sources ? stringList(args.sources, "sources") : SOURCES;
	if (sources.some(source => !SOURCES.includes(source))) {
		throw new ToolError(`sources takes ${SOURCES.join(", ")}`);
	}
	const limit = intArg(args.limit, "limit", 10, 1, 50);
	const maxPassages = intArg(args.per_item, "per_item", 3, 1, 50);
	const options = {
		context: intArg(args.context, "context", 120, 0, 1000),
		within: intArg(args.within, "within", 200, 0, 5000),
		maxPassages,
	};
	const cursor = parseCursor(args.cursor);

	const scope = hasScope(args) ? new Set(await findItemIDs(args)) : null;
	if (scope && !scope.size) {
		return "0 items in scope, so nothing was searched. Check query, where, collection and keys.";
	}
	const all = await getEntries(sources, scope);
	const entries = all.slice(cursor.start, cursor.end ?? all.length);
	const request = { patterns, caseSensitive, options };
	const response = await scan({
		...request,
		sources: entries.map(({ source }) => source),
		deadline: Date.now() + SCAN_MS,
	});

	// Leave a half-scanned item to the next call
	let scanned = response.scanned;
	if (scanned < entries.length) {
		const { itemID } = entries[scanned];
		let itemStart = scanned;
		while (itemStart > 0 && entries[itemStart - 1].itemID === itemID) {
			itemStart--;
		}
		scanned = itemStart || scanned;
	}
	const end = cursor.start + scanned;

	const groups = new Map<number, Group>();
	for (const hit of response.hits) {
		if (hit.index >= scanned) {
			continue;
		}
		const entry = entries[hit.index];
		const group = groups.get(entry.itemID) ?? { itemID: entry.itemID, count: 0, hits: [] };
		group.count += hit.count;
		group.hits.push({ entry, hit });
		groups.set(entry.itemID, group);
	}
	// Map keeps newest first, and sort() is stable
	const ranked = [...groups.values()].sort((a, b) => b.count - a.count);
	const shown = ranked.slice(cursor.offset, cursor.offset + limit);

	// Text that came through sync has no page breaks, so get pages from the PDF
	const pageDeadline = Date.now() + PAGE_LOOKUP_MS;
	let withoutPages = 0;
	for (const { hits } of shown) {
		for (const found of hits) {
			const { pdfID } = found.entry;
			if (!pdfID || found.hit.hasPages) {
				continue;
			}
			const remaining = pageDeadline - Date.now();
			const attachment = await Zotero.Items.getAsync(pdfID);
			const text = remaining > 0 ? await extractPDF(attachment, remaining) : TIMED_OUT;
			if (typeof text === "string") {
				const { hits: [hit] } = await scan({ ...request, sources: [{ text }], deadline: Date.now() + GRACE_MS });
				if (hit) {
					found.hit = { ...hit, index: found.hit.index, count: found.hit.count };
					if (!hit.hasPages) {
						// A single page has no page breaks
						found.hit.passages = hit.passages.map(passage => ({ ...passage, page: 1 }));
					}
					continue;
				}
			}
			withoutPages++;
		}
	}

	const missing = response.missing.filter(index => index < scanned).length;
	const partial = sources.includes("text")
		? await countPartlyIndexed(entries.slice(0, scanned).flatMap(({ pdfID }) => pdfID ?? []))
		: 0;
	const files = entries.slice(0, scanned).filter(({ source }) => "path" in source).length;
	const shownEnd = cursor.offset + shown.length;
	const next = shownEnd < ranked.length
		? `${cursor.start}-${end}:${shownEnd}`
		: end < (cursor.end ?? all.length) || (cursor.end !== null && cursor.end < all.length) ? `${end}-:0` : null;
	const status = [
		`${ranked.length} items match${shown.length < ranked.length ? `, ${cursor.offset + 1}-${shownEnd} shown` : ""}`,
		`${files - missing} files searched`,
		missing && `${missing} files NOT searched (Zotero has no text for them)`,
		partial && `${partial} long files searched only in part`,
		end < all.length && `time limit reached, ${all.length - end} of ${all.length} sources left`,
		withoutPages && `no page numbers for ${withoutPages} files`,
		next && `next: cursor=${next}`,
	].filter(Boolean).join("; ");

	const items = new Map(((await Zotero.Items.getAsync(shown.map(({ itemID }) => itemID))) as Zotero.Item[])
		.map(item => [item.id, item]));
	const blocks = shown.map(({ itemID, count, hits }) => renderItem(items.get(itemID)!, count, hits, maxPassages));
	return [status, ...blocks].join("\n\n");
}

function renderItem(item: Zotero.Item, count: number, hits: Group["hits"], maxPassages: number): string {
	const head = [item.key, getYear(item), getCreator(item), cell(item.getDisplayTitle(), 120)]
		.filter(Boolean).join(" ");
	const lines = [`${head} (${count} hits)`];
	let left = maxPassages;
	let lastSource = "";
	for (const { entry, hit } of hits) {
		for (const passage of hit.passages.slice(0, left)) {
			const source = `${entry.label} ${entry.key}`;
			if (source !== lastSource) {
				lines.push(`[${source}]`);
				lastSource = source;
			}
			lines.push(renderPassage(passage, entry));
			left--;
		}
	}
	return lines.join("\n");
}

function renderPassage({ page, text }: Passage, entry: Entry): string {
	const label = page ?? entry.page;
	return `${label ? `p${label}: ` : "- "}${text}`;
}
