// Text of attachments

import { TIMED_OUT, Z, withTimeout } from "./common";
import { splitPages } from "./text";

const CACHE_SIZE = 5;
const CACHE_MS = 5 * 60 * 1000;

// Reading usually follows a grep hit in the same file. Kept small, since memory is the point.
const recent = new Map<number, { text: string; expires: number }>();

/**
 * Text of a whole PDF with its page breaks, extracted from the file. Null if the file isn't on
 * this computer or can't be read.
 */
export async function extractPDF(attachment: any, ms: number): Promise<string | null | typeof TIMED_OUT> {
	const cached = recent.get(attachment.id);
	if (cached && cached.expires > Date.now()) {
		return cached.text;
	}
	recent.delete(attachment.id);
	if (!await attachment.fileExists()) {
		return null;
	}
	const extracting = (async () => {
		const { text } = await Z.PDFWorker.getFullText(attachment.id, null, true);
		for (const [id, { expires }] of recent) {
			if (expires <= Date.now() || recent.size >= CACHE_SIZE) {
				recent.delete(id);
			}
		}
		recent.set(attachment.id, { text, expires: Date.now() + CACHE_MS });
		return text as string;
	})();
	try {
		return await withTimeout(extracting, ms);
	}
	catch (e) {
		Zotero.logError(e as Error);
		return null;
	}
}

export function clearFileCache(): void {
	recent.clear();
}

/** Path of the text Zotero extracted for its own full-text index */
export function getCachePath(key: string): string {
	return PathUtils.join(Z.DataDirectory.dir, "storage", key, ".zotero-ft-cache");
}

async function readIndexedText(attachment: any): Promise<string | null> {
	const path = Z.FullText.isCachedMIMEType(attachment.attachmentContentType)
		? getCachePath(attachment.key)
		: await attachment.getFilePathAsync();
	try {
		return path ? await IOUtils.readUTF8(path) : null;
	}
	catch {
		return null;
	}
}

export type DocumentText = { pages: string[] } | { text: string } | typeof TIMED_OUT | null;

/** An attachment's text, by page for PDFs whenever possible */
export async function getDocumentText(attachment: any, ms: number): Promise<DocumentText> {
	const indexed = await readIndexedText(attachment);
	if (!attachment.isPDFAttachment()) {
		return indexed === null ? null : { text: indexed };
	}
	const indexedPages = indexed === null ? null : splitPages(indexed);
	if (indexedPages) {
		// Zotero indexes only the first 100 pages by default
		const stats = await Z.FullText.getPages(attachment.id);
		if (stats && stats.indexedPages && stats.indexedPages === stats.total) {
			return { pages: indexedPages };
		}
	}
	const extracted = await extractPDF(attachment, ms);
	if (extracted === TIMED_OUT) {
		return TIMED_OUT;
	}
	if (extracted) {
		return { pages: splitPages(extracted) ?? [extracted] };
	}
	if (indexedPages) {
		return { pages: indexedPages };
	}
	return indexed === null ? null : { text: indexed };
}
