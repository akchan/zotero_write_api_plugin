import { Marked } from "marked";
import {
	type Args, TIMED_OUT, ToolError, Z, getCollection, getCreator, getItem, getYear, libraryID, query, stringList,
	withTimeout,
} from "./common";
import { cell, htmlToText, isNetworkPath } from "./text";

const LOOKUP_MS = 45 * 1000;
const MAX_IDENTIFIERS = 10;
/** Where PDF readers look for the %PDF- header */
const PDF_HEADER_WINDOW = 1024;

type Identifier = Record<string, string>;

const escapeHTML = (text: string) => text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

// Raw HTML in Markdown is shown as text, so that a note can't bring its own markup
const markdown = new Marked({ gfm: true, renderer: { html: ({ text }) => escapeHTML(text) } });

/** "doi:10.1/x"-style keys, equal for the same work however the identifier is written */
export function identifierKeys({ DOI, ISBN, arXiv, PMID }: Identifier): string[] {
	const keys: string[] = [];
	const arXivID = arXiv ?? DOI?.match(/^10\.48550\/arxiv\.(.+)$/i)?.[1];
	if (DOI) {
		keys.push("doi:" + DOI.toLowerCase());
	}
	if (arXivID) {
		keys.push("arxiv:" + arXivID.replace(/^arxiv:/i, "").replace(/v\d+$/, "").toLowerCase());
	}
	if (ISBN) {
		keys.push("isbn:" + Z.Utilities.toISBN13(ISBN));
	}
	if (PMID) {
		keys.push("pmid:" + PMID);
	}
	return keys;
}

/** Item IDs by identifier key, for the items outside the trash, oldest first */
async function indexIdentifiers(): Promise<Map<string, number[]>> {
	const fields = ["DOI", "ISBN", "extra", "archiveID", "url"];
	const rows = await query(
		"SELECT itemID, fieldName, value FROM items JOIN itemData USING (itemID) "
			+ "JOIN itemDataValues USING (valueID) JOIN fieldsCombined USING (fieldID) "
			+ `WHERE libraryID=? AND fieldName IN (${fields.map(() => "?").join(", ")}) `
			+ "AND itemID NOT IN (SELECT itemID FROM deletedItems) ORDER BY dateAdded, itemID",
		[libraryID(), ...fields],
		["itemID", "fieldName", "value"]
	);
	const index = new Map<string, number[]>();
	const add = (itemID: number, identifier: Identifier) => {
		for (const key of identifierKeys(identifier)) {
			const ids = index.get(key) ?? [];
			if (!ids.includes(itemID)) {
				index.set(key, [...ids, itemID]);
			}
		}
	};
	for (const { itemID, fieldName, value } of rows) {
		const text = String(value);
		if (fieldName === "ISBN") {
			// A field can hold several
			for (const part of text.split(/[\s,;]+/)) {
				const ISBN = Z.Utilities.cleanISBN(part);
				if (ISBN) {
					add(itemID, { ISBN });
				}
			}
			continue;
		}
		if (fieldName === "DOI" || fieldName === "url") {
			const DOI = Z.Utilities.cleanDOI(text);
			if (DOI) {
				add(itemID, { DOI });
			}
		}
		for (const [, name, id] of text.matchAll(/^(DOI|PMID|arXiv):\s*(\S+)/gim)) {
			const type = { doi: "DOI", pmid: "PMID", arxiv: "arXiv" }[name.toLowerCase()]!;
			add(itemID, { [type]: id });
		}
		const arXiv = fieldName === "url" && text.match(/arxiv\.org\/(?:abs|pdf)\/([^?#]+?)(?:\.pdf)?$/i)?.[1];
		if (arXiv) {
			add(itemID, { arXiv });
		}
	}
	return index;
}

function describe(item: any): string {
	return [item.key, getYear(item), getCreator(item), cell(item.getDisplayTitle(), 120)].filter(Boolean).join(" ");
}

async function addToCollection(item: any, collection: any): Promise<void> {
	if (collection && !item.inCollection(collection.id)) {
		item.addToCollection(collection.id);
		await item.saveTx({ skipSelect: true });
	}
}

/** Metadata for an identifier, without adding anything to the library */
async function lookUp(identifier: Identifier): Promise<any[]> {
	const translate = new Zotero.Translate.Search() as any;
	translate.setIdentifier(identifier);
	const translators = await translate.getTranslators();
	if (!translators.length) {
		return [];
	}
	translate.setTranslator(translators);
	return translate.translate({ libraryID: false, saveAttachments: false });
}

async function saveItems(metadata: any[], collection: any): Promise<any[]> {
	const { ItemSaver } = Z.Translate;
	const saver = new ItemSaver({
		libraryID: libraryID(),
		collections: collection ? [collection.id] : false,
		// Files come afterwards, so that a slow publisher doesn't hold up the answer
		attachmentMode: ItemSaver.ATTACHMENT_MODE_IGNORE,
	});
	return saver.saveItems(metadata);
}

async function addIdentifiers(inputs: string[], collection: any): Promise<string[]> {
	const deadline = Date.now() + LOOKUP_MS;
	const jobs = inputs.flatMap((input): { input: string; identifier: Identifier | null }[] => {
		const found = Z.Utilities.extractIdentifiers(input) as Identifier[];
		return found.length ? found.map(identifier => ({ input, identifier })) : [{ input, identifier: null }];
	});
	if (jobs.length > MAX_IDENTIFIERS) {
		throw new ToolError(`At most ${MAX_IDENTIFIERS} identifiers at once`);
	}
	const index = await indexIdentifiers();
	const added: any[] = [];
	const lines: string[] = [];
	for (const { input, identifier } of jobs) {
		if (!identifier) {
			lines.push(`failed\t${input}\tno DOI, PMID, arXiv ID or ISBN found`);
			continue;
		}
		const findExisting = async (keys: string[]) => {
			const id = keys.flatMap(key => index.get(key) ?? [])[0];
			return id ? await Zotero.Items.getAsync(id) as any : null;
		};
		const reportExisting = async (item: any) => {
			await addToCollection(item, collection);
			lines.push(`exists\t${describe(item)}`);
		};
		const keys = identifierKeys(identifier);
		const existing = await findExisting(keys);
		if (existing) {
			await reportExisting(existing);
			continue;
		}
		let metadata: any[] | typeof TIMED_OUT;
		try {
			metadata = await withTimeout(lookUp(identifier), deadline - Date.now());
		}
		catch (e) {
			Zotero.debug(String(e));
			metadata = [];
		}
		if (metadata === TIMED_OUT) {
			lines.push(`failed\t${input}\tthe lookup took too long; nothing was added`);
			continue;
		}
		if (!metadata.length) {
			lines.push(`failed\t${input}\tnot found`);
			continue;
		}
		for (const json of metadata) {
			// The library may have it under another identifier, such as a DOI for a PMID
			const DOI = json.DOI && Z.Utilities.cleanDOI(json.DOI);
			const ISBN = json.ISBN && Z.Utilities.cleanISBN(json.ISBN);
			const allKeys = [...keys, ...identifierKeys({ ...DOI && { DOI }, ...ISBN && { ISBN } })];
			const twin = await findExisting(allKeys);
			if (twin) {
				await reportExisting(twin);
				continue;
			}
			const [item] = await saveItems([json], collection);
			added.push(item);
			lines.push(`added\t${describe(item)}`);
			allKeys.forEach(key => index.set(key, [item.id]));
		}
	}
	const findable = added.filter(item => Z.Attachments.canFindFileForItem(item));
	if (findable.length) {
		Z.Attachments.addAvailableFiles(findable).catch((e: Error) => Zotero.logError(e));
		lines.push("Zotero is now looking for PDFs of the added items. Check later with read.");
	}
	return lines;
}

async function checkPDF(path: string): Promise<void> {
	if (!PathUtils.isAbsolute(path)) {
		throw new ToolError(`pdf must be an absolute path, not ${path}`);
	}
	// Windows would send the user's credentials to the server just by opening one
	if (isNetworkPath(path)) {
		throw new ToolError("pdf can't be a network path");
	}
	let header: Uint8Array;
	try {
		header = await IOUtils.read(path, { maxBytes: PDF_HEADER_WINDOW });
	}
	catch {
		throw new ToolError(`Can't read ${path}`);
	}
	// Otherwise any file on this computer could be copied into a library that syncs
	if (!new TextDecoder("latin1").decode(header).includes("%PDF-")) {
		throw new ToolError(`${path} isn't a PDF`);
	}
}

async function attachPDF(path: string, key: string): Promise<string> {
	const parent = getItem(key) as any;
	if (!parent.isRegularItem()) {
		throw new ToolError(`${key} can't have attachments`);
	}
	// As when the user adds a file: named after the item, if it's the first one
	const fileBaseName = Z.Attachments.shouldAutoRenameFile(false, parent.libraryID)
		&& !parent.numNonHTMLFileAttachments()
		&& await Z.Attachments.getRenamedFileBaseNameIfAllowedType(parent, path);
	const attachment = await Z.Attachments.importFromFile({
		file: path,
		parentItemID: parent.id,
		fileBaseName: fileBaseName || undefined,
		saveOptions: { skipSelect: true },
	});
	return `attached\t${attachment.key} to ${describe(parent)}`;
}

async function addPDF(path: string, collection: any): Promise<string[]> {
	const deadline = Date.now() + LOOKUP_MS;
	const index = await indexIdentifiers();
	const attachment = await Z.Attachments.importFromFile({
		file: path,
		libraryID: libraryID(),
		collections: collection ? [collection.id] : undefined,
		saveOptions: { skipSelect: true },
	});
	const recognized = await withTimeout(
		Z.RecognizeDocument.recognizeItems([attachment]) as Promise<void>, deadline - Date.now()
	);
	if (recognized === TIMED_OUT) {
		return [`pending\t${attachment.key}\tstill identifying the PDF; use read on it later`];
	}
	const parent = attachment.parentItem;
	if (!parent) {
		return [`added\t${attachment.key}\tnot identified, so it has no metadata. If you know its DOI, add that `
			+ "and attach the PDF to the new item with key."];
	}
	const lines = [`added\t${describe(parent)}\tPDF ${attachment.key}`];
	const DOI = parent.getField("DOI");
	const twin = DOI && index.get(identifierKeys({ DOI })[0])?.[0];
	if (twin) {
		lines.push(`warning\tpossible duplicate of ${describe(await Zotero.Items.getAsync(twin))}`);
	}
	return lines;
}

export async function add(args: Args): Promise<string> {
	const { identifiers, pdf, key } = args;
	if (!identifiers === !pdf) {
		throw new ToolError("Give either identifiers or pdf");
	}
	if (key && !pdf) {
		throw new ToolError("key is only for attaching a pdf");
	}
	if (key && args.collection) {
		throw new ToolError("An attached PDF is in its item's collections, so give key or collection, not both");
	}
	const collection = args.collection ? getCollection(String(args.collection)) : null;
	if (identifiers) {
		return (await addIdentifiers(stringList(identifiers, "identifiers"), collection)).join("\n");
	}
	await checkPDF(String(pdf));
	return key ? attachPDF(String(pdf), String(key)) : (await addPDF(String(pdf), collection)).join("\n");
}

export async function edit(args: Args): Promise<string> {
	if (typeof args.key !== "string" || !args.key) {
		throw new ToolError("key is required");
	}
	const item = getItem(args.key) as any;
	const tags = args.add_tags ? stringList(args.add_tags, "add_tags") : [];
	const note = args.note === undefined ? null : String(args.note).trim();
	if (!tags.length && note === null) {
		throw new ToolError("Give add_tags or note");
	}
	if (note === "") {
		throw new ToolError("note is empty");
	}
	if (note !== null && !item.isNote() && !item.isRegularItem()) {
		throw new ToolError(`${item.key} can't have notes`);
	}

	const lines: string[] = [];
	const added = tags.map(tag => tag.trim()).filter(tag => tag && !item.hasTag(tag));
	added.forEach(tag => item.addTag(tag));
	const html = note === null ? "" : markdown.parse(note, { async: false });
	if (note !== null && item.isNote()) {
		const { length } = htmlToText(item.getNote());
		item.setNote(html);
		lines.push(`replaced note ${item.key} (was ${length} characters)`);
	}
	if (added.length || lines.length) {
		await item.saveTx({ skipSelect: true });
	}
	if (tags.length) {
		lines.push(added.length ? `tagged ${item.key}: ${added.join("; ")}` : `${item.key} already had the tags`);
	}
	if (note !== null && !item.isNote()) {
		const child = new Zotero.Item("note") as any;
		child.libraryID = item.libraryID;
		child.parentID = item.id;
		child.setNote(html);
		await child.saveTx({ skipSelect: true });
		lines.push(`added note ${child.key} to ${item.key}`);
	}
	return lines.join("\n");
}
