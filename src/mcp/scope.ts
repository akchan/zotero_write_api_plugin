// Turns the query / where / collection / keys arguments of find and grep into item IDs

import { type Args, Z, ToolError, getCollection, getItem, libraryID, stringList } from "./common";

type Leaf = [field: string, op: string, value?: string | number];
type Group = { all?: Condition[]; any?: Condition[] };
type Condition = Leaf | Group;

const OPERATORS: Record<string, string> = {
	"=": "is",
	"!=": "isNot",
	"~": "contains",
	"!~": "doesNotContain",
	"<": "isLessThan",
	">": "isGreaterThan",
	"empty": "isEmpty",
	"!empty": "isNotEmpty",
	"last": "isInTheLast",
};
const DATE_OPERATORS: Record<string, string> = { "<": "isBefore", ">": "isAfter" };

// Conditions about an item's children have to be evaluated on the children
const CHILD_LEVELS: Record<string, string> = {
	note: "note",
	annotationText: "annotation",
	annotationComment: "annotation",
	annotationType: "annotation",
	annotationColor: "annotation",
	fulltextContent: "attachment",
};

/** A collection with its subcollections */
function getCollectionTree(value: string): any[] {
	const collection = getCollection(value);
	const descendents = collection.getDescendents(false, "collection") as { id: number }[];
	const ids = new Set([collection.id, ...descendents.map(({ id }) => id)]);
	return Zotero.Collections.get([...ids]) as any[];
}

function addGroup(search: any, joinMode: "all" | "any", add: () => void, level?: string): void {
	search.addCondition("groupStart", "true", "");
	if (level) {
		search.addCondition("resultLevel", level);
	}
	search.addCondition("joinMode", joinMode);
	add();
	search.addCondition("groupEnd", "true", "");
}

function addYear(search: any, op: string, value: string): void {
	const year = parseInt(value, 10);
	if (!/^\d{4}$/.test(value)) {
		throw new ToolError(`year needs four digits, not "${value}"`);
	}
	switch (op) {
		case ">": return search.addCondition("date", "isAfter", `${year}-12-31`);
		case ">=": return search.addCondition("date", "isAfter", `${year - 1}-12-31`);
		// Items without a date shouldn't count as old
		case "<":
		case "<=":
			return addGroup(search, "all", () => {
				search.addCondition("date", "isBefore", `${op === "<" ? year : year + 1}-01-01`);
				search.addCondition("date", "isNotEmpty", "");
			});
	}
}

function addLeaf(search: any, leaf: Leaf): void {
	const [field, op] = leaf;
	const value = String(leaf[2] ?? "");
	if (typeof field !== "string" || typeof op !== "string") {
		throw new ToolError(`A condition is [field, op, value], not ${JSON.stringify(leaf)}`);
	}
	if (field === "year" && ["<", "<=", ">", ">="].includes(op)) {
		addYear(search, op, value);
		return;
	}
	if (field === "collection") {
		if (op !== "=" && op !== "!=") {
			throw new ToolError("collection takes = or !=");
		}
		const collections = getCollectionTree(value);
		addGroup(search, op === "=" ? "any" : "all", () => {
			for (const collection of collections) {
				search.addCondition("collection", OPERATORS[op], collection.key);
			}
		});
		return;
	}
	const conditions = Z.SearchConditions;
	let known = false;
	try {
		known = !!conditions.get(field);
	}
	catch {
		// Unknown conditions throw
	}
	if (!known) {
		throw new ToolError(`Unknown field "${field}". Use a Zotero field name such as title, creator, `
			+ "publicationTitle, DOI, date, dateAdded, itemType, tag, collection, anyField, abstractNote, "
			+ "note, annotationText, annotationComment or numAttachments.");
	}
	const candidates = [OPERATORS[op], DATE_OPERATORS[op]].filter(Boolean);
	const operator = candidates.find(candidate => conditions.hasOperator(field, candidate));
	if (!operator) {
		const valid = Object.keys(OPERATORS).filter(key => [OPERATORS[key], DATE_OPERATORS[key]]
			.some(candidate => candidate && conditions.hasOperator(field, candidate)));
		throw new ToolError(`${field} takes the operators ${valid.join(" ")}, not "${op}"`);
	}
	if (field === "itemType" && !Zotero.ItemTypes.getID(value)) {
		throw new ToolError(`Unknown itemType "${value}"`);
	}
	const level = CHILD_LEVELS[field];
	if (level) {
		// "No note contains x" isn't the same as "a note doesn't contain x", so negate outside
		if (operator === "doesNotContain" || operator === "isNot") {
			throw new ToolError(`${field} can't be negated`);
		}
		addGroup(search, "all", () => search.addCondition(field, operator, value), level);
		return;
	}
	search.addCondition(field, operator, value);
}

function addCondition(search: any, condition: Condition): void {
	if (Array.isArray(condition)) {
		addLeaf(search, condition);
		return;
	}
	const { all, any, ...others } = (condition ?? {}) as Group;
	const children = all ?? any;
	if (!Array.isArray(children) || !children.length || (all && any) || Object.keys(others).length) {
		throw new ToolError("where is [field, op, value], {\"all\": [conditions]} or {\"any\": [conditions]}");
	}
	addGroup(search, all ? "all" : "any", () => children.forEach(child => addCondition(search, child)));
}

export function hasScope({ query, where, collection, keys }: Args): boolean {
	return !!(query || where || collection || keys);
}

/** IDs of the top-level items that meet all the given arguments, outside the trash */
export async function findItemIDs({ query, where, collection, keys }: Args): Promise<number[]> {
	let allowed: Set<number> | null = null;
	if (keys) {
		allowed = new Set(stringList(keys, "keys").map((key) => {
			const item = getItem(key);
			return ((item as any).topLevelItem ?? item).id;
		}));
		if (!query && !where && !collection) {
			return [...allowed];
		}
	}
	const search = new Zotero.Search() as any;
	search.libraryID = libraryID();
	search.addCondition("resultLevel", "item");
	if (query) {
		search.addCondition("quicksearch-fields", "contains", String(query));
	}
	if (collection) {
		addLeaf(search, ["collection", "=", String(collection)]);
	}
	if (where) {
		addCondition(search, where as Condition);
	}
	const ids = (await search.search()) as number[];
	return allowed ? ids.filter(id => allowed.has(id)) : ids;
}
