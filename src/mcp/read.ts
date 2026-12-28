import {
	type Args, TIMED_OUT, ToolError, Z, collectionPath, getItem, intArg, withTimeout,
} from "./common";
import { getDocumentText } from "./files";
import { cell, htmlToText, parsePages, tidyForReading } from "./text";

const EXTRACT_MS = 30 * 1000;
const PARTS = ["info", "outline", "text", "annotations", "notes"];

async function getAttachment(item: any): Promise<any> {
	if (item.isAttachment()) {
		return item;
	}
	const attachment = item.isRegularItem() ? await item.getBestAttachment() : null;
	if (!attachment) {
		throw new ToolError(`${item.key} has no file`);
	}
	return attachment;
}

function attachmentsOf(item: any): any[] {
	if (item.isAttachment()) {
		return [item];
	}
	return item.isRegularItem() ? Z.Items.get(item.getAttachments()) as any[] : [];
}

function annotationsOf(item: any): any[] {
	return attachmentsOf(item).filter(attachment => attachment.isFileAttachment())
		.flatMap(attachment => attachment.getAnnotations());
}

async function readInfo(item: any): Promise<string> {
	const lines = [`${item.key} ${item.itemType}`];
	const add = (name: string, value: unknown, maxLength = 3000) => {
		const text = cell(value, maxLength);
		if (text) {
			lines.push(`${name}: ${text}`);
		}
	};
	add("title", item.getDisplayTitle());
	if (item.isRegularItem()) {
		add("creators", item.getCreators().map((creator: any) => [creator.firstName, creator.lastName]
			.filter(Boolean).join(" ")).join("; "));
		for (const field of ["date", "publicationTitle", "volume", "issue", "pages", "DOI", "url", "extra"]) {
			add(field, item.getField(field, false, true));
		}
		add("abstract", item.getField("abstractNote"));
	}
	if (item.parentKey) {
		add("parent", item.parentKey);
	}
	add("tags", item.getTags().map(({ tag }: { tag: string }) => tag).join("; "));
	add("collections", item.getCollections().map((id: number) => collectionPath(Zotero.Collections.get(id))).join("; "));
	for (const attachment of attachmentsOf(item)) {
		const stats = attachment.isPDFAttachment() ? await Z.FullText.getPages(attachment.id) : null;
		add("file", [
			attachment.key,
			attachment.attachmentContentType || "link",
			stats?.total && `${stats.total} pages`,
			attachment.getDisplayTitle(),
		].filter(Boolean).join(" "));
	}
	if (item.isRegularItem()) {
		for (const note of Z.Items.get(item.getNotes()) as any[]) {
			add("note", `${note.key} ${note.getDisplayTitle()}`, 120);
		}
	}
	const annotations = annotationsOf(item).length;
	if (annotations) {
		add("annotations", annotations);
	}
	return lines.join("\n");
}

type OutlineEntry = { title: string; target?: any; ref?: number[]; children?: OutlineEntry[] };

/** Compares paths into the document. A path sorts before the paths it's a prefix of. */
function comparePaths(a: number[], b: number[]): number {
	for (let i = 0; i < Math.min(a.length, b.length); i++) {
		if (a[i] !== b[i]) {
			return a[i] - b[i];
		}
	}
	return a.length - b.length;
}

async function readOutline(item: any): Promise<string> {
	const attachment = await getAttachment(item);
	const reader = await withTimeout<any>(Z.SDT.getReader(attachment.id, { isPriority: true }), EXTRACT_MS);
	if (reader === TIMED_OUT) {
		return `Zotero is still working out the outline of ${attachment.key}. Ask again in a while, or read pages.`;
	}
	if (!reader) {
		throw new ToolError(`Zotero couldn't get an outline of ${attachment.key}. Read pages instead.`);
	}
	const { outline = [], pages = [] } = await reader.getCatalog() as { outline?: OutlineEntry[]; pages?: any[] };
	const getPage = ({ target, ref }: OutlineEntry): number | null => {
		const pageIndex = target?.position?.pageIndex;
		if (Number.isInteger(pageIndex)) {
			return pageIndex + 1;
		}
		if (!attachment.isPDFAttachment() || !Array.isArray(ref)) {
			return null;
		}
		// Headings that Zotero detected point only to a block, which is on the page that has it
		const index = pages.findIndex((page) => {
			const [start, end] = page?.contentRange ?? [];
			return start && end && comparePaths(start, ref) <= 0 && comparePaths(ref, end) < 0;
		});
		return index >= 0 ? index + 1 : null;
	};
	const lines: string[] = [];
	const add = (entries: OutlineEntry[], depth: number) => {
		for (const entry of entries) {
			const page = getPage(entry);
			lines.push(`${"  ".repeat(depth)}${page ? `p${page} ` : ""}${cell(entry.title, 150)}`);
			add(entry.children ?? [], depth + 1);
		}
	};
	add(outline, 0);
	const total = attachment.isPDFAttachment() && pages.length ? `, ${pages.length} pages` : "";
	return [`${attachment.key}${total}`, ...lines.length ? lines : ["No headings found"]].join("\n");
}

async function readText(item: any, args: Args, maxChars: number, offset: number): Promise<string> {
	const attachment = await getAttachment(item);
	const text = await getDocumentText(attachment, EXTRACT_MS);
	if (text === TIMED_OUT) {
		return `Zotero is still extracting the text of ${attachment.key}. Ask again in a while.`;
	}
	if (!text) {
		throw new ToolError(`${attachment.key} has no text here: the file isn't on this computer or Zotero can't read it`);
	}
	if ("text" in text) {
		if (args.pages) {
			throw new ToolError(`${attachment.key} has no pages. Use offset.`);
		}
		return readChunk(attachment.key, tidyForReading(text.text), maxChars, offset);
	}

	const { pages } = text;
	if (!args.pages) {
		const length = pages.reduce((sum, page) => sum + page.length, 0);
		if (length > maxChars) {
			return `${attachment.key} has ${pages.length} pages and about ${length} characters, which is over `
				+ "max_chars. Choose pages, using part=outline or grep.";
		}
	}
	const numbers = parsePages(String(args.pages ?? "1-"), pages.length);
	const blocks: string[] = [];
	let used = 0;
	for (const [i, number] of numbers.entries()) {
		const page = tidyForReading(pages[number - 1]).slice(i ? 0 : offset);
		if (used + page.length > maxChars) {
			if (!blocks.length) {
				// A single page that's too long
				blocks.push(`[p${number}]\n${page.slice(0, maxChars)}`);
				blocks.push(`[cut; next: pages=${number} offset=${offset + maxChars}]`);
			}
			else {
				blocks.push(`[max_chars reached; next: pages=${formatPages(numbers.slice(i))}]`);
			}
			break;
		}
		blocks.push(`[p${number}]\n${page || "(no text)"}`);
		used += page.length;
	}
	return [`${attachment.key}, ${pages.length} pages`, ...blocks].join("\n");
}

function formatPages(numbers: number[]): string {
	const ranges: [number, number][] = [];
	for (const number of numbers) {
		const last = ranges[ranges.length - 1];
		if (last && number === last[1] + 1) {
			last[1] = number;
		}
		else {
			ranges.push([number, number]);
		}
	}
	return ranges.map(([start, end]) => (start === end ? `${start}` : `${start}-${end}`)).join(",");
}

function readChunk(key: string, text: string, maxChars: number, offset: number): string {
	const end = offset + maxChars;
	const chunk = text.slice(offset, end);
	const more = end < text.length ? `\n[${text.length - end} characters left; next: offset=${end}]` : "";
	return `${key}, ${text.length} characters\n${chunk}${more}`;
}

function readAnnotations(item: any, maxChars: number, offset: number): string {
	const annotations = annotationsOf(item)
		.sort((a, b) => (a.annotationSortIndex < b.annotationSortIndex ? -1 : 1));
	const lines = annotations.map(annotation => [
		annotation.annotationPageLabel && `p${annotation.annotationPageLabel}`,
		annotation.annotationType,
		annotation.annotationText && `"${cell(annotation.annotationText, 5000)}"`,
		annotation.annotationComment && `comment: ${cell(annotation.annotationComment, 5000)}`,
	].filter(Boolean).join(" "));
	return lines.length ? readChunk(item.key, lines.join("\n"), maxChars, offset) : `${item.key} has no annotations`;
}

function readNotes(item: any, maxChars: number, offset: number): string {
	const notes = item.isNote() ? [item] : item.isRegularItem() ? Z.Items.get(item.getNotes()) as any[] : [];
	const text = notes.map(note => `[note ${note.key}]\n${tidyForReading(htmlToText(note.getNote()))}`).join("\n\n");
	return text ? readChunk(item.key, text, maxChars, offset) : `${item.key} has no notes`;
}

export async function read(args: Args): Promise<string> {
	if (typeof args.key !== "string" || !args.key) {
		throw new ToolError("key is required");
	}
	let item = getItem(args.key) as any;
	if (item.isAnnotation()) {
		item = item.parentItem;
	}
	const part = args.part ?? (item.isNote() ? "notes" : args.pages || args.offset ? "text" : "info");
	const maxChars = intArg(args.max_chars, "max_chars", 12000, 500, 60000);
	const offset = intArg(args.offset, "offset", 0, 0, Number.MAX_SAFE_INTEGER);
	switch (part) {
		case "info": return readInfo(item);
		case "outline": return readOutline(item);
		case "text": return readText(item, args, maxChars, offset);
		case "annotations": return readAnnotations(item, maxChars, offset);
		case "notes": return readNotes(item, maxChars, offset);
	}
	throw new ToolError(`part takes ${PARTS.join(", ")}`);
}
