import { startServer, stopServer } from "./mcp/server";

// APP_SHUTDOWN is a Zotero bootstrap constant not in zotero-types
declare const APP_SHUTDOWN: number;

let AttachEndpoint: any;
let WriteEndpoint: any;
let VersionEndpoint: any;
let chromeHandle: { destruct(): void } | null = null;

const PLUGIN_VERSION = "0.2.1";
const FULLTEXT_ATTACH_PATH = "/attach";
const LOCAL_WRITE_PATH = "/write";
const VERSION_PATH = "/version";
const MCP_PATH = "/zotero-write-api/mcp";
const CHROME_NAME = "zotero-write-api";
const ADDON_ID = "zotero-write-api@akchan.acts";
const HOMEPAGE_URL = "https://github.com/akchan/zotero_write_api_plugin";
const UPDATE_URL = "https://raw.githubusercontent.com/akchan/zotero_write_api_plugin/main/updates.json";
const STRICT_MIN_VERSION = "7.0";
const STRICT_MAX_VERSION = "*";
const TESTED_ZOTERO_VERSION = "8.0.1";
const MAX_ATTACH_MB_PREF = "extensions.zotero-write-api.max_attach_mb";
const DEFAULT_MAX_ATTACH_MB = 100;
const SUPPORTED_OPERATIONS = [
	"import_by_identifier",
	"attach_note",
	"update_note",
	"import_pdf",
	"add_tags",
];
const PLUGIN_CAPABILITIES = [
	"attach_bytes",
	"write",
	"version_probe",
];

type RequestData = Record<string, unknown>;
type EndpointRequest = {
	method: "GET" | "POST";
	pathname: string;
	query: Record<string, string>;
	headers: Record<string, string>;
	data: unknown;
};
type EndpointResponse = [code: number, contentType: string, body: string];
type JsonPayload = Record<string, unknown>;

function log(msg: string): void {
	Zotero.debug("Zotero Write API: " + msg);
}

function jsonResponse(statusCode: number, payload: JsonPayload): EndpointResponse {
	return [statusCode, "application/json", JSON.stringify(payload)];
}

function lowercaseHeaders(headers: Record<string, string> | undefined): Record<string, string> {
	const out: Record<string, string> = {};
	if (headers) {
		for (const key in headers) {
			out[key.toLowerCase()] = headers[key];
		}
	}
	return out;
}

function isLocalHostValue(value: string): boolean {
	const stripped = value.replace(/^https?:\/\//i, "");
	const hostPart = stripped.split("/")[0].split(":")[0].toLowerCase();
	return hostPart === "localhost"
		|| hostPart === "127.0.0.1"
		|| hostPart === "[::1]"
		|| hostPart === "::1";
}

// Reject cross-origin / DNS-rebinding attempts against the connector port.
function verifyLocalRequest(rawHeaders: Record<string, string> | undefined): void {
	const headers = lowercaseHeaders(rawHeaders);
	const host = headers["host"];
	if (host && !isLocalHostValue(host)) {
		throw new Error("Host header not local: " + host);
	}
	const origin = headers["origin"];
	if (origin && origin !== "null" && !isLocalHostValue(origin)) {
		throw new Error("Origin header not local: " + origin);
	}
	const referer = headers["referer"];
	if (referer && !isLocalHostValue(referer)) {
		throw new Error("Referer header not local: " + referer);
	}
}

function successResult(operation: string, details?: JsonPayload, extra?: JsonPayload): JsonPayload {
	const payload: JsonPayload = {
		success: true,
		operation: operation,
		stage: "completed",
		version: PLUGIN_VERSION,
	};
	if (details) {
		payload.details = details;
	}
	if (extra) {
		Object.assign(payload, extra);
	}
	return payload;
}

function errorResult(operation: string, stage: string, error: string, details?: JsonPayload): JsonPayload {
	return {
		success: false,
		operation: operation,
		stage: stage,
		error: error,
		details: details ?? {},
		version: PLUGIN_VERSION,
	};
}

function pluginVersionPayload(): JsonPayload {
	return {
		success: true,
		version: PLUGIN_VERSION,
		addon_id: ADDON_ID,
		homepage_url: HOMEPAGE_URL,
		update_url: UPDATE_URL,
		endpoints: {
			attach: FULLTEXT_ATTACH_PATH,
			write: LOCAL_WRITE_PATH,
			version: VERSION_PATH,
			mcp: MCP_PATH,
		},
		compatibility: {
			strict_min_version: STRICT_MIN_VERSION,
			strict_max_version: STRICT_MAX_VERSION,
			tested_zotero_version: TESTED_ZOTERO_VERSION,
		},
		capabilities: PLUGIN_CAPABILITIES.slice(),
		operations: SUPPORTED_OPERATIONS.slice(),
	};
}

function requireString(value: unknown, fieldName: string): string {
	if (typeof value !== "string") {
		throw new Error(fieldName + " must be a string");
	}
	return value;
}

function requireNonEmptyString(value: unknown, fieldName: string): string {
	const cleaned = requireString(value, fieldName).trim();
	if (!cleaned) {
		throw new Error(fieldName + " must be a non-empty string");
	}
	return cleaned;
}

function optionalNonEmptyString(value: unknown): string | null {
	if (typeof value !== "string") {
		return null;
	}
	const cleaned = value.trim();
	return cleaned ? cleaned : null;
}

function userLibraryID(): number {
	return Zotero.Libraries.userLibraryID;
}

async function getUserItemOrThrow(itemKey: string): Promise<Zotero.Item> {
	const item = await Zotero.Items.getByLibraryAndKey(userLibraryID(), itemKey);
	if (!item) {
		throw new Error("Item not found: " + itemKey);
	}
	return item;
}

async function collectionIDFromKey(collectionKey: string): Promise<number> {
	const collection = await Zotero.Collections.getByLibraryAndKey(userLibraryID(), collectionKey);
	if (!collection) {
		throw new Error("Collection not found: " + collectionKey);
	}
	return collection.id;
}

function getMaxAttachBytes(): number {
	let mb = DEFAULT_MAX_ATTACH_MB;
	try {
		const raw = Zotero.Prefs.get(MAX_ATTACH_MB_PREF, true);
		const parsed = typeof raw === "number" ? raw : parseInt(String(raw), 10);
		if (Number.isFinite(parsed) && parsed > 0) {
			mb = parsed;
		}
	}
	catch {
		// pref unset — fall back to default
	}
	return mb * 1024 * 1024;
}

// Reject oversized base64 payloads before allocating the decoded buffer.
function enforceAttachSizeLimit(fileBytesBase64: string): void {
	const maxBytes = getMaxAttachBytes();
	// base64 decodes to ~3/4 of its character count; trailing '=' padding is negligible.
	const estimatedBytes = Math.floor((fileBytesBase64.length * 3) / 4);
	if (estimatedBytes > maxBytes) {
		const limitMb = Math.floor(maxBytes / (1024 * 1024));
		const sizeMb = Math.floor(estimatedBytes / (1024 * 1024));
		throw new Error(
			`Attachment too large: ~${sizeMb} MB exceeds limit ${limitMb} MB `
			+ `(adjust via pref ${MAX_ATTACH_MB_PREF})`
		);
	}
}

async function materializeUploadBytes(fileName: string, fileBytesBase64: string): Promise<string> {
	const tempDir = Zotero.getTempDirectory();
	const safeFileName = Zotero.File.getValidFileName(fileName.trim()) || "attachment.bin";
	tempDir.append(`zotero-write-api-${Date.now()}-${Math.random().toString(16).slice(2)}-${safeFileName}`);
	const binary = atob(fileBytesBase64);
	const bytes = new Uint8Array(binary.length);
	for (let index = 0; index < binary.length; index++) {
		bytes[index] = binary.charCodeAt(index);
	}
	// Zotero.File.putContentsAsync() accepts Blob at runtime, but zotero-types
	// only advertises string | ArrayBuffer | nsIInputStream.
	await Zotero.File.putContentsAsync(tempDir.path, new Blob([bytes]) as unknown as ArrayBuffer);
	return tempDir.path;
}

function removeTempFile(tempPath: string): void {
	try {
		Zotero.File.pathToFile(tempPath).remove(false);
	}
	catch (error) {
		Zotero.logError(error instanceof Error ? error : new Error(String(error)));
	}
}

async function importStoredAttachment(parentItem: Zotero.Item, filePath: string, title: string): Promise<Zotero.Item> {
	const attachment = await Zotero.Attachments.importFromFile({
		file: filePath,
		libraryID: parentItem.libraryID,
		parentItemID: parentItem.id,
		title: title,
	});
	if (!attachment) {
		throw new Error("Failed to create attachment");
	}
	await attachment.saveTx();
	return attachment;
}

async function handleFulltextAttach(data: RequestData): Promise<JsonPayload> {
	const itemKey = requireNonEmptyString(data.item_key, "item_key");
	const title = requireNonEmptyString(data.title, "title");
	const fileName = requireNonEmptyString(data.file_name, "file_name");
	const fileBytesBase64 = requireNonEmptyString(data.file_bytes_base64, "file_bytes_base64");
	enforceAttachSizeLimit(fileBytesBase64);

	const parentItem = await getUserItemOrThrow(itemKey);
	let tempPath: string | null = null;
	let attachment: Zotero.Item;

	try {
		tempPath = await materializeUploadBytes(fileName, fileBytesBase64);
		attachment = await importStoredAttachment(parentItem, tempPath, title);
	}
	finally {
		if (tempPath) {
			removeTempFile(tempPath);
		}
	}

	return successResult(
		"attach_file_to_item",
		{
			parent_item_key: itemKey,
			source_mode: "bytes",
			title: title,
		},
		{
			attachment_key: attachment.key,
			attachment_id: attachment.id,
			message: "File attached successfully to item " + itemKey,
			handler: "fulltext-attach",
		}
	);
}

async function handleAttachNote(data: RequestData): Promise<JsonPayload> {
	const itemKey = requireNonEmptyString(data.item_key, "item_key");
	const noteText = requireString(data.note, "note");
	const parentItem = await getUserItemOrThrow(itemKey);

	const noteItem = new Zotero.Item("note");
	// libraryID is readonly in zotero-types but writable on unsaved items
	(noteItem as unknown as { libraryID: number }).libraryID = parentItem.libraryID;
	noteItem.parentID = parentItem.id;
	noteItem.setNote(noteText);
	await noteItem.saveTx();

	return successResult(
		"attach_note",
		{
			item_key: itemKey,
			note_length: noteText.length,
		},
		{
			note_key: noteItem.key,
			note_id: noteItem.id,
		}
	);
}

async function handleUpdateNote(data: RequestData): Promise<JsonPayload> {
	const noteKey = requireNonEmptyString(data.note_key, "note_key");
	const noteText = requireString(data.note, "note");
	const noteItem = await getUserItemOrThrow(noteKey);
	if (!noteItem.isNote()) {
		throw new Error("Item is not a note: " + noteKey);
	}
	noteItem.setNote(noteText);
	await noteItem.saveTx();

	return successResult(
		"update_note",
		{
			note_key: noteKey,
			note_length: noteText.length,
		},
		{
			note_key: noteItem.key,
			note_id: noteItem.id,
		}
	);
}

function detectIdentifier(raw: string): Record<string, string> | null {
	const doi = Zotero.Utilities.cleanDOI(raw);
	if (doi) {
		return { DOI: doi };
	}
	const isbn = Zotero.Utilities.cleanISBN(raw, false);
	if (isbn) {
		return { ISBN: isbn };
	}
	const arxivMatch = raw.match(/(?:arxiv:)?(\d{4}\.\d{4,}(?:v\d+)?|[a-z][a-z0-9\-.]+\/\d{7})/i);
	if (arxivMatch) {
		return { arXiv: arxivMatch[1] };
	}
	if (/^\d{1,10}$/.test(raw.trim())) {
		return { PMID: raw.trim() };
	}
	return null;
}

async function handleImportByIdentifier(data: RequestData): Promise<JsonPayload> {
	const raw = requireNonEmptyString(data.identifier, "identifier");
	const identifier = detectIdentifier(raw);
	if (!identifier) {
		throw new Error("Could not detect identifier type for: " + raw);
	}
	const identifierType = Object.keys(identifier)[0];

	const collectionKey = optionalNonEmptyString(data.collection_key);
	const collections: number[] = [];
	if (collectionKey) {
		collections.push(await collectionIDFromKey(collectionKey));
	}

	const search = new Zotero.Translate.Search();
	search.setIdentifier(identifier);
	const translators = await search.getTranslators();
	if (!translators || translators.length === 0) {
		throw new Error("No translator available for " + identifierType + ": " + raw);
	}
	search.setTranslator(translators);
	const items = await search.translate({
		libraryID: userLibraryID(),
		collections: collections,
	});
	if (!items || items.length === 0) {
		throw new Error("No item found for " + identifierType + ": " + raw);
	}

	return successResult(
		"import_by_identifier",
		{
			identifier: raw,
			identifier_type: identifierType,
			item_count: items.length,
			collection_key: collectionKey,
		},
		{
			item_key: items[0].key,
			item_id: items[0].id,
		}
	);
}

async function handleImportPdf(data: RequestData): Promise<JsonPayload> {
	const fileName = requireNonEmptyString(data.file_name, "file_name");
	const fileBytesBase64 = requireNonEmptyString(data.file_bytes_base64, "file_bytes_base64");
	enforceAttachSizeLimit(fileBytesBase64);
	const collectionKey = optionalNonEmptyString(data.collection_key);

	let tempPath: string | null = null;

	try {
		tempPath = await materializeUploadBytes(fileName, fileBytesBase64);
		const sourcePath = tempPath;

		const libraryID = userLibraryID();
		const attachment = await Zotero.Attachments.importFromFile({
			file: sourcePath,
			libraryID: libraryID,
		});
		if (!attachment) {
			throw new Error("Failed to create attachment");
		}

		// Zotero.RecognizeDocument is not in zotero-types
		const recognizer = (Zotero as unknown as { RecognizeDocument?: { recognizeItems: (items: Zotero.Item[]) => Promise<void> } }).RecognizeDocument;
		if (recognizer && typeof recognizer.recognizeItems === "function") {
			try {
				await recognizer.recognizeItems([attachment]);
			}
			catch (error) {
				Zotero.logError(error instanceof Error ? error : new Error(String(error)));
			}
		}

		// Re-fetch in case the recognizer reparented this attachment
		const refreshed = await Zotero.Items.getAsync(attachment.id) as Zotero.Item;
		const parentID = refreshed.parentID;

		if (parentID) {
			const parentItem = Zotero.Items.get(parentID) as Zotero.Item;
			if (collectionKey) {
				const collectionID = await collectionIDFromKey(collectionKey);
				const currentCollections = parentItem.getCollections();
				if (!currentCollections.includes(collectionID)) {
					parentItem.setCollections([...currentCollections, collectionID]);
					await parentItem.saveTx();
				}
			}
			return successResult(
				"import_pdf",
				{
					status: "recognized",
					collection_key: collectionKey,
				},
				{
					status: "recognized",
					parent_item_key: parentItem.key,
					attachment_key: refreshed.key,
				}
			);
		}

		// Standalone attachment — recognizer failed. Optionally add to collection.
		if (collectionKey) {
			const collectionID = await collectionIDFromKey(collectionKey);
			const currentCollections = refreshed.getCollections();
			if (!currentCollections.includes(collectionID)) {
				refreshed.setCollections([...currentCollections, collectionID]);
				await refreshed.saveTx();
			}
		}

		return successResult(
			"import_pdf",
			{
				status: "standalone",
				collection_key: collectionKey,
			},
			{
				status: "standalone",
				attachment_key: refreshed.key,
			}
		);
	}
	finally {
		if (tempPath) {
			removeTempFile(tempPath);
		}
	}
}

async function handleAddTags(data: RequestData): Promise<JsonPayload> {
	const itemKey = requireNonEmptyString(data.item_key, "item_key");
	if (!Array.isArray(data.tags)) {
		throw new Error("tags must be an array");
	}
	const tagNames: string[] = [];
	for (const entry of data.tags) {
		const name = requireNonEmptyString(entry, "tags[]");
		tagNames.push(name);
	}
	if (tagNames.length === 0) {
		throw new Error("tags must contain at least one entry");
	}

	const item = await getUserItemOrThrow(itemKey);
	const added: string[] = [];
	const skipped: string[] = [];
	for (const name of tagNames) {
		// addTag returns true when newly added, false when already present
		if (item.addTag(name, 0)) {
			added.push(name);
		}
		else {
			skipped.push(name);
		}
	}
	if (added.length > 0) {
		await item.saveTx();
	}

	return successResult(
		"add_tags",
		{
			item_key: itemKey,
			requested: tagNames.length,
			added_count: added.length,
			skipped_count: skipped.length,
		},
		{
			item_key: item.key,
			item_id: item.id,
			added: added,
			skipped: skipped,
		}
	);
}

async function runWrite(data: RequestData): Promise<JsonPayload> {
	const operation = requireNonEmptyString(data.operation, "operation");
	switch (operation) {
		case "import_by_identifier":
			return handleImportByIdentifier(data);
		case "attach_note":
			return handleAttachNote(data);
		case "update_note":
			return handleUpdateNote(data);
		case "import_pdf":
			return handleImportPdf(data);
		case "add_tags":
			return handleAddTags(data);
		default:
			throw new Error("Unsupported operation: " + operation);
	}
}

function install(): void {
	log("Installed " + PLUGIN_VERSION);
}

async function startup({ id, version, rootURI }: { id: string; version: string; rootURI: string }): Promise<void> {
	void id; void version;
	log("Starting " + PLUGIN_VERSION);

	AttachEndpoint = function() {};
	AttachEndpoint.prototype = {
		supportedMethods: ["POST"],
		supportedDataTypes: ["application/json"],
		init: async function(request: EndpointRequest): Promise<EndpointResponse> {
			const data = (request.data ?? {}) as RequestData;
			try {
				verifyLocalRequest(request.headers);
				log("Received POST request to " + FULLTEXT_ATTACH_PATH + " [v" + PLUGIN_VERSION + "]");
				return jsonResponse(200, await handleFulltextAttach(data));
			}
			catch (error) {
				const msg = (error as Error).message;
				log("Error in " + FULLTEXT_ATTACH_PATH + " [v" + PLUGIN_VERSION + "]: " + msg);
				return jsonResponse(500, errorResult(
					"attach_file_to_item",
					"attach_endpoint",
					msg
				));
			}
		}
	};

	WriteEndpoint = function() {};
	WriteEndpoint.prototype = {
		supportedMethods: ["POST"],
		supportedDataTypes: ["application/json"],
		init: async function(request: EndpointRequest): Promise<EndpointResponse> {
			const data = (request.data ?? {}) as RequestData;
			const operation = data?.operation ?? "unknown_operation";
			try {
				verifyLocalRequest(request.headers);
				log("Received POST request to " + LOCAL_WRITE_PATH + " [operation=" + operation + "]");
				return jsonResponse(200, await runWrite(data));
			}
			catch (error) {
				const msg = (error as Error).message;
				log("Error in " + LOCAL_WRITE_PATH + " [operation=" + operation + "]: " + msg);
				return jsonResponse(500, errorResult(
					String(operation),
					"write_endpoint",
					msg
				));
			}
		}
	};

	VersionEndpoint = function() {};
	VersionEndpoint.prototype = {
		supportedMethods: ["GET"],
		init: function(request: EndpointRequest): EndpointResponse {
			try {
				verifyLocalRequest(request.headers);
				log("Received GET request to " + VERSION_PATH + " [v" + PLUGIN_VERSION + "]");
				return jsonResponse(200, pluginVersionPayload());
			}
			catch (error) {
				const msg = (error as Error).message;
				log("Error in " + VERSION_PATH + " [v" + PLUGIN_VERSION + "]: " + msg);
				return jsonResponse(403, errorResult(
					"version_probe",
					"version_endpoint",
					msg
				));
			}
		}
	};

	Zotero.Server.Endpoints[FULLTEXT_ATTACH_PATH] = AttachEndpoint;
	Zotero.Server.Endpoints[LOCAL_WRITE_PATH] = WriteEndpoint;
	Zotero.Server.Endpoints[VERSION_PATH] = VersionEndpoint;
	log("Registered " + FULLTEXT_ATTACH_PATH + " endpoint");
	log("Registered " + LOCAL_WRITE_PATH + " endpoint");
	log("Registered " + VERSION_PATH + " endpoint");

	// Workers can't be loaded from the jar: URLs of plugins, only from chrome: URLs
	const addonManager = (Cc as any)["@mozilla.org/addons/addon-manager-startup;1"]
		.getService((Ci as any).amIAddonManagerStartup);
	chromeHandle = addonManager.registerChrome(
		Services.io.newURI(rootURI + "manifest.json"),
		[["content", CHROME_NAME, "./"]]
	);
	if (startServer({
		path: MCP_PATH,
		version: PLUGIN_VERSION,
		workerURL: `chrome://${CHROME_NAME}/content/grep-worker.js`,
		log,
		verifyRequest: verifyLocalRequest,
	})) {
		log("Registered " + MCP_PATH + " endpoint");
	}
}

function onMainWindowLoad({ window: _window }: { window: Window }): void {
	// No window modifications needed
}

function onMainWindowUnload({ window: _window }: { window: Window }): void {
	// No window modifications needed
}

function shutdown({ id, version, rootURI }: { id: string; version: string; rootURI: string }, reason: number): void {
	void id; void version; void rootURI;
	if (reason === APP_SHUTDOWN) return;
	log("Shutting down " + PLUGIN_VERSION);
	delete Zotero.Server.Endpoints[FULLTEXT_ATTACH_PATH];
	delete Zotero.Server.Endpoints[LOCAL_WRITE_PATH];
	delete Zotero.Server.Endpoints[VERSION_PATH];
	stopServer(MCP_PATH);
	chromeHandle?.destruct();
	chromeHandle = null;
	AttachEndpoint = undefined;
	WriteEndpoint = undefined;
	VersionEndpoint = undefined;
	log("Unregistered " + FULLTEXT_ATTACH_PATH + " endpoint");
	log("Unregistered " + LOCAL_WRITE_PATH + " endpoint");
	log("Unregistered " + VERSION_PATH + " endpoint");
}

function uninstall(): void {
	log("Uninstalled " + PLUGIN_VERSION);
}

// Zotero calls these by name. They stay top-level functions in the bundle, but as this file is a
// module, nothing in it uses them.
void [install, startup, onMainWindowLoad, onMainWindowUnload, shutdown, uninstall];
