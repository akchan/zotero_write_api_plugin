import {
	type Args, ToolError, Z, collectionPath, getCreator, getYear, intArg, libraryID, query, stringList,
} from "./common";
import { findItemIDs } from "./scope";
import { cell } from "./text";

const DEFAULT_FIELDS = ["key", "year", "creator", "title"];
const SORTS = ["dateAdded", "dateModified", "date", "title", "creator"];

function getValue(item: any, field: string): unknown {
	switch (field) {
		case "key": return item.key;
		case "year": return getYear(item);
		case "creator": return getCreator(item);
		case "creators":
			return item.getCreators().map((creator: any) => [creator.lastName, creator.firstName]
				.filter(Boolean).join(", ")).join("; ");
		case "title": return cell(item.getDisplayTitle(), 160);
		case "itemType": return item.itemType;
		case "tags": return item.getTags().map(({ tag }: { tag: string }) => tag).join("; ");
		case "collections":
			return item.getCollections()
				.map((id: number) => collectionPath(Zotero.Collections.get(id))).join("; ");
		case "dateAdded":
		case "dateModified":
			return item[field].slice(0, 10);
		case "files":
			return item.isRegularItem()
				? (Z.Items.get(item.getAttachments()) as any[])
					.map(attachment => `${attachment.key} ${attachment.attachmentContentType || "link"}`).join("; ")
				: "";
	}
	if (!Zotero.ItemFields.getID(field)) {
		throw new ToolError(`Unknown field "${field}". Besides Zotero field names, use key, year, creator, `
			+ "creators, itemType, tags, collections, files, dateAdded or dateModified.");
	}
	return item.getField(field, false, true);
}

async function listCollections(filter: string): Promise<string[][]> {
	const collections = Zotero.Collections.getByLibrary(libraryID(), true) as any[];
	return collections
		.map(collection => [collection.key, collectionPath(collection), String(collection.getChildItems(true).length)])
		.filter(([, path]) => path.toLowerCase().includes(filter))
		.sort((a, b) => a[1].localeCompare(b[1]));
}

async function listTags(filter: string): Promise<string[][]> {
	const rows = await query(
		"SELECT name, COUNT(*) AS num FROM itemTags JOIN tags USING (tagID) JOIN items USING (itemID) "
			+ "WHERE libraryID=? AND itemID NOT IN (SELECT itemID FROM deletedItems) "
			+ "GROUP BY tagID ORDER BY num DESC, name",
		[libraryID()],
		["name", "num"]
	);
	return rows
		.filter(({ name }) => name.toLowerCase().includes(filter))
		.map(({ name, num }) => [name, String(num)]);
}

function render(header: string[], rows: string[][], total: number, offset: number, noun: string): string {
	if (!total) {
		return `0 ${noun}`;
	}
	const end = offset + rows.length;
	const range = rows.length < total ? `, ${offset + 1}-${end} shown` : "";
	const more = end < total ? `; next: cursor=${end}` : "";
	return [
		`${total} ${noun}${range}${more}`,
		header.join("\t"),
		...rows.map(row => row.map(value => cell(value)).join("\t")),
	].join("\n");
}

export async function find(args: Args): Promise<string> {
	const limit = intArg(args.limit, "limit", 25, 1, 200);
	const offset = intArg(args.cursor, "cursor", 0, 0, Number.MAX_SAFE_INTEGER);
	if (args.list) {
		const filter = String(args.query ?? "").toLowerCase();
		if (args.list === "collections") {
			const rows = await listCollections(filter);
			return render(["key", "path", "items"], rows.slice(offset, offset + limit), rows.length, offset, "collections");
		}
		if (args.list === "tags") {
			const rows = await listTags(filter);
			return render(["tag", "items"], rows.slice(offset, offset + limit), rows.length, offset, "tags");
		}
		throw new ToolError("list takes collections or tags");
	}

	const fields = args.fields ? stringList(args.fields, "fields") : DEFAULT_FIELDS;
	const sort = String(args.sort ?? "-dateAdded");
	const sortField = sort.replace(/^-/, "");
	if (!SORTS.includes(sortField)) {
		throw new ToolError(`sort takes ${SORTS.join(", ")}, with "-" in front for descending`);
	}
	const ids = await findItemIDs(args);
	const items = (await Zotero.Items.getAsync(ids)) as any[];
	const sortKey = (item: any): string => {
		switch (sortField) {
			case "date": return item.getField("date", true);
			case "title": return item.getDisplayTitle().toLowerCase();
			case "creator": return getCreator(item).toLowerCase();
			default: return item[sortField];
		}
	};
	const direction = sort.startsWith("-") ? -1 : 1;
	const sorted = items
		.map(item => ({ item, value: sortKey(item) }))
		.sort((a, b) => direction * (a.value < b.value ? -1 : a.value > b.value ? 1 : a.item.id - b.item.id))
		.slice(offset, offset + limit)
		.map(({ item }) => fields.map(field => String(getValue(item, field) ?? "")));
	return render(fields, sorted, items.length, offset, "items");
}
