// Helpers shared by the tools

/** An error caused by the arguments, whose message is meant for the model */
export class ToolError extends Error {}

// Zotero 10 APIs that zotero-types doesn't know yet
export const Z = Zotero as any;

export type Args = Record<string, any>;

export const TIMED_OUT = Symbol("timedOut");

export async function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T | typeof TIMED_OUT> {
	// The work goes on after a timeout, so its error needs a handler
	promise.catch(() => {});
	return Promise.race([
		promise,
		Z.Promise.delay(Math.max(0, ms)).then(() => TIMED_OUT) as Promise<typeof TIMED_OUT>,
	]);
}

export function intArg(value: unknown, name: string, fallback: number, min: number, max: number): number {
	if (value === undefined || value === null) {
		return fallback;
	}
	const number = Number(value);
	if (!Number.isInteger(number) || number < min) {
		throw new ToolError(`${name} must be an integer of at least ${min}`);
	}
	return Math.min(number, max);
}

export function stringList(value: unknown, name: string): string[] {
	const list = typeof value === "string" ? [value] : value;
	if (!Array.isArray(list) || !list.length || list.some(entry => typeof entry !== "string" || !entry)) {
		throw new ToolError(`${name} must be a non-empty string or an array of them`);
	}
	return list;
}

export function libraryID(): number {
	return Zotero.Libraries.userLibraryID;
}

export function getItem(key: string): Zotero.Item {
	const item = Zotero.Items.getByLibraryAndKey(libraryID(), key) as Zotero.Item | false;
	if (!item) {
		throw new ToolError(`No item with key ${key}`);
	}
	return item;
}

export function getYear(item: Zotero.Item): string {
	return (item.getField("date", true) as string).slice(0, 4).replace(/^0000$/, "");
}

/** "Smith et al." without the invisible direction marks Zotero puts around names */
export function getCreator(item: Zotero.Item): string {
	return ((item as any).firstCreator || "").replace(/[\u2068\u2069]/g, "");
}

export function collectionPath(collection: any): string {
	const names = [collection.name];
	for (let id = collection.parentID; id;) {
		const parent = Zotero.Collections.get(id) as any;
		names.unshift(parent.name);
		id = parent.parentID;
	}
	return names.join("/");
}

/** A collection by key, path or name */
export function getCollection(value: string): any {
	const all = Zotero.Collections.getByLibrary(libraryID(), true) as any[];
	const wanted = value.toLowerCase();
	const tests = [
		(collection: any) => collection.key === value,
		(collection: any) => collectionPath(collection).toLowerCase() === wanted,
		(collection: any) => collection.name.toLowerCase() === wanted,
	];
	for (const test of tests) {
		const found = all.filter(test);
		if (found.length === 1) {
			return found[0];
		}
		if (found.length) {
			const choices = found.map(collection => `${collection.key} ${collectionPath(collection)}`).join("; ");
			throw new ToolError(`"${value}" is ambiguous. Use a key: ${choices}`);
		}
	}
	throw new ToolError(`No collection "${value}". List them with find {"list": "collections"}.`);
}

/** Rows of a query as plain objects with the given columns */
export async function query(sql: string, params: unknown[], columns: string[]): Promise<Record<string, any>[]> {
	const rows = (await Zotero.DB.queryAsync(sql, params as any)) as any[] | undefined;
	return (rows ?? []).map(row => Object.fromEntries(columns.map(column => [column, row[column]])));
}
