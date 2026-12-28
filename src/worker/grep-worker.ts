// Runs in a ChromeWorker, so that neither a large library nor a slow regular expression can
// block Zotero's UI. The plugin terminates it if a pattern never finishes.

import type { ScanRequest, ScanResponse, ScanSource } from "../mcp/protocol";
import { compilePattern, findPassages, htmlToText, makeDoc } from "../mcp/text";

declare const IOUtils: { read(path: string): Promise<Uint8Array> };
declare const self: {
	onmessage: ((event: { data: ScanRequest }) => void) | null;
	postMessage(message: ScanResponse): void;
};

const BATCH_SIZE = 16;
const decoder = new TextDecoder("utf-8");

async function load(source: ScanSource): Promise<string | null> {
	if ("text" in source) {
		return source.text;
	}
	if ("html" in source) {
		return htmlToText(source.html);
	}
	try {
		return decoder.decode(await IOUtils.read(source.path));
	}
	catch {
		return null;
	}
}

async function scan(request: ScanRequest): Promise<ScanResponse> {
	const { id, sources, patterns, caseSensitive, options, deadline } = request;
	const response: ScanResponse = { id, scanned: 0, missing: [], hits: [] };
	const regExps = patterns.map(pattern => compilePattern(pattern, caseSensitive));
	while (response.scanned < sources.length && (!response.scanned || Date.now() < deadline)) {
		const start = response.scanned;
		const batch = await Promise.all(sources.slice(start, start + BATCH_SIZE).map(load));
		for (const [i, text] of batch.entries()) {
			if (text === null) {
				response.missing.push(start + i);
				continue;
			}
			const doc = makeDoc(text);
			const result = findPassages(doc, regExps, options);
			if (result.count) {
				response.hits.push({ ...result, index: start + i, hasPages: !!doc.pageStarts });
			}
		}
		response.scanned += batch.length;
	}
	return response;
}

self.onmessage = async ({ data }) => {
	try {
		self.postMessage(await scan(data));
	}
	catch (e) {
		self.postMessage({ id: data.id, scanned: 0, missing: [], hits: [], error: String(e) });
	}
};
