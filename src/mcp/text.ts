// Pure text functions shared by the plugin and the grep worker. No Zotero APIs here.

export type Doc = {
	body: string;
	/** Start offset of each page in body, or null when the text has no page breaks */
	pageStarts: number[] | null;
};

export type Passage = { page: number | null; text: string };

export type MatchOptions = {
	/** Characters of context on each side of a match */
	context: number;
	/** With several patterns, how far apart (in characters) their matches may be */
	within: number;
	maxPassages: number;
};

export type MatchResult = { count: number; passages: Passage[] };

/** Stop counting here, so a pattern like "e" stays cheap */
export const MAX_HITS_PER_DOC = 999;

const CJK = "\\p{Script=Han}\\p{Script=Hiragana}\\p{Script=Katakana}\\u3000-\\u303F\\uFF00-\\uFFEF";
const CJK_BREAK_RE = new RegExp(`([${CJK}])[^\\S\\n]*\\n\\s*(?=[${CJK}])`, "gu");
const HYPHEN_BREAK_RE = /(\p{L})-[^\S\n]*\n\s*(?=\p{Ll})/gu;
// Ligatures and fullwidth ASCII, which would otherwise not match what people type
const COMPAT_RE = /[\uFB00-\uFB06\uFF01-\uFF5E]/g;

function joinBrokenWords(text: string): string {
	return text
		.replace(/\u00AD/g, "")
		.replace(COMPAT_RE, char => char.normalize("NFKC"))
		.replace(HYPHEN_BREAK_RE, "$1")
		.replace(CJK_BREAK_RE, "$1");
}

/** One line of text, so that patterns match across the line breaks of a PDF */
export function normalizeForSearch(text: string): string {
	return joinBrokenWords(text).replace(/\s+/g, " ").trim();
}

/** Text for reading: line breaks stay, since they carry the rows of tables */
export function tidyForReading(text: string): string {
	return joinBrokenWords(text)
		.replace(/[^\S\n]+/g, " ")
		.replace(/ ?\n ?/g, "\n")
		.replace(/\n{3,}/g, "\n\n")
		.trim();
}

/** Pages of extracted text, or null if it has no page breaks */
export function splitPages(text: string): string[] | null {
	if (!text.includes("\f")) {
		return null;
	}
	const pages = text.split("\f");
	// Some extractors end every page with a form feed, rather than separating pages with one
	if (!pages[pages.length - 1].trim()) {
		pages.pop();
	}
	return pages;
}

export function makeDoc(text: string): Doc {
	const pages = splitPages(text);
	if (!pages) {
		return { body: normalizeForSearch(text), pageStarts: null };
	}
	const pageStarts: number[] = [];
	const parts: string[] = [];
	let offset = 0;
	for (const page of pages) {
		const part = normalizeForSearch(page);
		pageStarts.push(offset);
		parts.push(part);
		offset += part.length + 1;
	}
	return { body: parts.join(" "), pageStarts };
}

/** 1-based page that an offset is on */
export function pageAt(pageStarts: number[], offset: number): number {
	let low = 0;
	let high = pageStarts.length - 1;
	while (low < high) {
		const middle = (low + high + 1) >> 1;
		if (pageStarts[middle] <= offset) {
			low = middle;
		}
		else {
			high = middle - 1;
		}
	}
	return low + 1;
}

export function compilePattern(pattern: string, caseSensitive: boolean): RegExp {
	const flags = caseSensitive ? "g" : "gi";
	try {
		return new RegExp(pattern, flags + "u");
	}
	catch {
		// Unicode mode rejects harmless escapes such as "\-"
		return new RegExp(pattern, flags);
	}
}

type Span = [start: number, end: number];

function findSpans(body: string, regExp: RegExp): Span[] {
	const spans: Span[] = [];
	regExp.lastIndex = 0;
	for (let match = regExp.exec(body); match; match = regExp.exec(body)) {
		if (match[0]) {
			spans.push([match.index, match.index + match[0].length]);
			if (spans.length >= MAX_HITS_PER_DOC) {
				break;
			}
		}
		else {
			regExp.lastIndex++;
		}
	}
	return spans;
}

/** The span closest to the given one, if it's at most `within` characters away */
function nearestSpan(spans: Span[], [start, end]: Span, within: number): Span | null {
	let best: Span | null = null;
	let bestGap = within + 1;
	for (const span of spans) {
		const gap = Math.max(0, span[0] - end, start - span[1]);
		if (gap < bestGap) {
			best = span;
			bestGap = gap;
		}
		else if (span[0] > end + within) {
			break;
		}
	}
	return best;
}

function cutPassage(body: string, start: number, end: number, context: number): string {
	let from = Math.max(0, start - context);
	let to = Math.min(body.length, end + context);
	// Don't start or end in the middle of a word. CJK text has no spaces, so look only nearby.
	if (from > 0) {
		const space = body.indexOf(" ", from);
		if (space >= 0 && space < Math.min(start, from + 20)) {
			from = space + 1;
		}
	}
	if (to < body.length) {
		const space = body.lastIndexOf(" ", to);
		if (space > Math.max(end, to - 20)) {
			to = space;
		}
	}
	return (from > 0 ? "…" : "") + body.slice(from, to) + (to < body.length ? "…" : "");
}

/**
 * Passages where the first pattern matches and, if there are more patterns, each of the others
 * matches nearby. Matches whose contexts would overlap share a passage.
 */
export function findPassages(doc: Doc, regExps: RegExp[], options: MatchOptions): MatchResult {
	const [first, ...rest] = regExps;
	let spans = findSpans(doc.body, first);
	if (spans.length && rest.length) {
		const others = rest.map(regExp => findSpans(doc.body, regExp));
		spans = others.some(other => !other.length)
			? []
			: spans.flatMap((span) => {
				const near = others.map(other => nearestSpan(other, span, options.within));
				if (near.includes(null)) {
					return [];
				}
				const all = [span, ...near as Span[]];
				return [[Math.min(...all.map(s => s[0])), Math.max(...all.map(s => s[1]))] as Span];
			});
	}

	const merged: Span[] = [];
	// One dense paragraph shouldn't turn into a passage of unlimited length
	const maxLength = Math.max(400, options.context * 4);
	for (const [start, end] of spans) {
		const last = merged[merged.length - 1];
		if (last && start <= last[1] + options.context) {
			if (end - last[0] <= maxLength) {
				last[1] = Math.max(last[1], end);
			}
			continue;
		}
		if (merged.length >= options.maxPassages) {
			break;
		}
		merged.push([start, end]);
	}
	return {
		count: spans.length,
		passages: merged.map(([start, end]) => ({
			page: doc.pageStarts ? pageAt(doc.pageStarts, start) : null,
			text: cutPassage(doc.body, start, end, options.context),
		})),
	};
}

const ENTITIES: Record<string, string> = {
	amp: "&", lt: "<", gt: ">", quot: "\"", apos: "'", nbsp: " ",
};

export function htmlToText(html: string): string {
	return html
		.replace(/<(style|script)\b[\s\S]*?<\/\1>/gi, "")
		.replace(/<br\s*\/?>|<\/(?:p|div|h[1-6]|li|tr|blockquote|pre)>/gi, "\n")
		.replace(/<\/t[dh]>/gi, " ")
		.replace(/<[^>]+>/g, "")
		.replace(/&(?:#(\d+)|#x([\da-f]+)|(\w+));/gi, (entity, decimal, hex, name) => {
			if (name) {
				return ENTITIES[name.toLowerCase()] ?? entity;
			}
			const code = decimal ? parseInt(decimal, 10) : parseInt(hex, 16);
			return code <= 0x10FFFF ? String.fromCodePoint(code) : entity;
		})
		.trim();
}

/** "3", "5-7" or "2,5-7" as sorted 1-based page numbers */
export function parsePages(value: string, totalPages: number): number[] {
	const pages = new Set<number>();
	for (const part of value.split(",")) {
		const match = part.trim().match(/^(\d+)(?:\s*-\s*(\d+)?)?$/);
		if (!match) {
			throw new Error(`pages must look like "3", "5-7" or "2,5-7", not "${value}"`);
		}
		const start = parseInt(match[1], 10);
		const isOpen = part.includes("-") && !match[2];
		const end = isOpen ? totalPages : parseInt(match[2] ?? match[1], 10);
		for (let page = Math.max(1, start); page <= Math.min(end, totalPages); page++) {
			pages.add(page);
		}
	}
	if (!pages.size) {
		throw new Error(`No such pages: ${value}. The document has ${totalPages}.`);
	}
	return [...pages].sort((a, b) => a - b);
}

/** A value as one TSV cell */
export function cell(value: unknown, maxLength = 1500): string {
	const text = String(value ?? "")
		// Zotero keeps rich text in titles as HTML
		.replace(/<\/?(?:i|b|sub|sup|span)\b[^>]*>/g, "")
		.replace(/\s+/g, " ")
		.trim();
	return text.length > maxLength ? text.slice(0, maxLength - 1) + "…" : text;
}

/** Name of a file in Zotero's storage from its "storage:" path. Null if it would lead out of its folder. */
export function storedFileName(path: string | null): string | null {
	const name = path?.match(/^storage:([^/\\]+)$/)?.[1];
	return !name || name === "." || name === ".." ? null : name;
}

/** Whether a path is a Windows network or device path, such as \\server\share */
export function isNetworkPath(path: string): boolean {
	return /^[\\/]{2}/.test(path);
}
