// Tool definitions. Every connected session pays for these tokens, so keep them short.

import type { Args } from "./common";
import { find } from "./find";
import { grep } from "./grep";
import { read } from "./read";
import { add, edit } from "./write";

export const INSTRUCTIONS = "The user's Zotero library. find narrows items by metadata, grep searches the "
	+ "text of PDFs, annotations and notes, read opens one item. Search is literal, not semantic: try "
	+ "synonyms, abbreviations and other languages before concluding something isn't there. Cite with the "
	+ "item key and page.";

const SCOPE = {
	query: { type: "string", description: "Words that must all appear in metadata or tags" },
	where: {
		description: "[field, op, value], or nested {\"all\": [...]} / {\"any\": [...]}. "
			+ "Fields: title, creator, year, date, dateAdded, publicationTitle, itemType, tag, collection, "
			+ "DOI, abstractNote, anyField, note, annotationText, annotationComment, numAttachments or any "
			+ "Zotero field. Ops: = != ~ (contains) !~ < > empty !empty last (\"30 days\"); year also <= >=. "
			+ "E.g. {\"all\": [[\"year\", \">=\", 2020], {\"any\": [[\"tag\", \"=\", \"MRI\"], [\"title\", \"~\", \"MR imaging\"]]}]}",
	},
	collection: { type: "string", description: "Key, name or path; includes subcollections" },
	keys: { type: "array", items: { type: "string" }, description: "Only these items" },
};

const READ_ONLY = { readOnlyHint: true, openWorldHint: false };

const WRITES = { readOnlyHint: false, destructiveHint: false, openWorldHint: true };

const READ_TOOLS = [
	{
		name: "find",
		description: "List Zotero items matching all given conditions, as TSV.",
		inputSchema: {
			type: "object",
			properties: {
				...SCOPE,
				fields: {
					type: "array",
					items: { type: "string" },
					description: "Columns; default key, year, creator, title. Also creators, tags, collections, "
						+ "files, itemType, dateAdded, abstractNote, DOI or any Zotero field",
				},
				sort: { type: "string", description: "[-]dateAdded, dateModified, date, title or creator; default -dateAdded" },
				list: { enum: ["collections", "tags"], description: "List these instead, filtered by query" },
				limit: { type: "integer", description: "Default 25, max 200" },
				cursor: { type: "string" },
			},
		},
		annotations: READ_ONLY,
	},
	{
		name: "grep",
		description: "Search full text, annotations and notes with a regular expression. Returns passages with "
			+ "PDF page numbers, items with most hits first. Line breaks count as spaces.",
		inputSchema: {
			type: "object",
			properties: {
				pattern: {
					type: ["string", "array"],
					items: { type: "string" },
					description: "JavaScript regex, case-insensitive. Several patterns must all match near each other",
				},
				within: { type: "integer", description: "Max characters between several patterns' matches; default 200" },
				...SCOPE,
				sources: {
					type: "array",
					items: { enum: ["text", "annotations", "notes"] },
					description: "Default all",
				},
				context: { type: "integer", description: "Characters around a match; default 120" },
				per_item: { type: "integer", description: "Passages per item; default 3" },
				limit: { type: "integer", description: "Items; default 10, max 50" },
				case_sensitive: { type: "boolean" },
				cursor: { type: "string" },
			},
			required: ["pattern"],
		},
		annotations: READ_ONLY,
	},
	{
		name: "read",
		description: "Read one item, or one of its attachments or notes.",
		inputSchema: {
			type: "object",
			properties: {
				key: { type: "string" },
				part: {
					enum: ["info", "outline", "text", "annotations", "notes"],
					description: "info (default): metadata, abstract, files. outline: headings with pages",
				},
				pages: { type: "string", description: "PDF pages to read as text, e.g. \"3\" or \"2,5-7\"" },
				offset: { type: "integer", description: "Characters to skip, to continue a cut result" },
				max_chars: { type: "integer", description: "Default 12000" },
			},
			required: ["key"],
		},
		annotations: READ_ONLY,
	},
];

const WRITE_TOOLS = [
	{
		name: "add",
		description: "Add items by identifier, or a PDF file. Skips works already in the library, and looks for "
			+ "PDFs of new ones.",
		inputSchema: {
			type: "object",
			properties: {
				identifiers: {
					type: "array",
					items: { type: "string" },
					description: "DOIs, PMIDs, arXiv IDs or ISBNs; max 10",
				},
				pdf: { type: "string", description: "Absolute path of a local PDF. Without key, Zotero identifies it" },
				key: { type: "string", description: "Item to attach the pdf to" },
				collection: { type: "string", description: "Key, name or path to add to" },
			},
		},
		annotations: WRITES,
	},
	{
		name: "edit",
		description: "Add tags or a note to an item. If key is a note, note replaces its text.",
		inputSchema: {
			type: "object",
			properties: {
				key: { type: "string" },
				add_tags: { type: "array", items: { type: "string" } },
				note: { type: "string", description: "Markdown" },
			},
			required: ["key"],
		},
		annotations: { ...WRITES, destructiveHint: true, openWorldHint: false },
	},
];

type Handler = (args: Args) => Promise<string>;

export function getTools(canWrite: boolean): object[] {
	return canWrite ? [...READ_TOOLS, ...WRITE_TOOLS] : READ_TOOLS;
}

export function getHandler(name: unknown, canWrite: boolean): Handler | null {
	const handlers = new Map<unknown, Handler>([["find", find], ["grep", grep], ["read", read]]);
	if (canWrite) {
		handlers.set("add", add).set("edit", edit);
	}
	return handlers.get(name) ?? null;
}
