// A stateless MCP server on Zotero's HTTP server: one JSON-RPC message per POST, JSON answers,
// no session and no event stream.

import { type Args, ToolError, Z } from "./common";
import { initGrep, shutdownGrep } from "./grep";
import { INSTRUCTIONS, getHandler, getTools } from "./tools";

const TOKEN_PREF = "extensions.zotero-write-api.mcp_token";
/** Set to false to leave out the tools that change the library */
const WRITE_PREF = "extensions.zotero-write-api.mcp_write";
const PROTOCOL_VERSIONS = ["2025-11-25", "2025-06-18", "2025-03-26"];
/** Nested search conditions came with Zotero 10 */
const MIN_ZOTERO_VERSION = 10;

type Request = { headers: Record<string, string>; data: unknown };
type Response = number | [code: number, contentType: string, body: string];

export type ServerOptions = {
	path: string;
	version: string;
	workerURL: string;
	log: (message: string) => void;
	/** Throws if the request isn't from this computer */
	verifyRequest: (headers: Record<string, string>) => void;
};

function getToken(): string {
	let token = Zotero.Prefs.get(TOKEN_PREF, true) as string | undefined;
	if (!token) {
		token = [1, 2].map(() => Services.uuid.generateUUID().toString().replace(/[{}-]/g, "")).join("");
		Zotero.Prefs.set(TOKEN_PREF, token, true);
		// The user copies it from prefs.js, which is otherwise written only now and then
		Services.prefs.savePrefFile(null as any);
	}
	return token;
}

function json(code: number, value: unknown): Response {
	return [code, "application/json", JSON.stringify(value)];
}

async function callTool(
	name: string, handler: (args: Args) => Promise<string>, args: unknown, log: ServerOptions["log"]
): Promise<object> {
	const start = Date.now();
	try {
		const text = await handler((args ?? {}) as Args);
		log(`${name} took ${Date.now() - start} ms and returned ${text.length} characters`);
		return { content: [{ type: "text", text }] };
	}
	catch (e) {
		if (!(e instanceof ToolError)) {
			Zotero.logError(e as Error);
		}
		return { content: [{ type: "text", text: (e as Error).message || String(e) }], isError: true };
	}
}

export function startServer(options: ServerOptions): boolean {
	if (parseInt(Zotero.version, 10) < MIN_ZOTERO_VERSION) {
		options.log(`The MCP server needs Zotero ${MIN_ZOTERO_VERSION}, so it's off`);
		return false;
	}
	initGrep(options.workerURL);
	const token = getToken();

	const handle = async ({ headers, data }: Request): Promise<Response> => {
		try {
			options.verifyRequest(headers);
		}
		catch (e) {
			return [403, "text/plain", (e as Error).message];
		}
		// Read again on each request, so that changing the pref takes effect at once
		if (headers.authorization !== `Bearer ${Zotero.Prefs.get(TOKEN_PREF, true) || token}`) {
			return [401, "text/plain", "Missing or wrong bearer token"];
		}
		const { id, method, params } = (data ?? {}) as { id?: unknown; method?: unknown; params?: any };
		if (typeof method !== "string") {
			return json(400, { jsonrpc: "2.0", id: null, error: { code: -32600, message: "Invalid request" } });
		}
		if (id === undefined) {
			// Notifications get no answer
			return 202;
		}
		const result = (value: object) => json(200, { jsonrpc: "2.0", id, result: value });
		const error = (code: number, message: string) => json(200, { jsonrpc: "2.0", id, error: { code, message } });
		const canWrite = Zotero.Prefs.get(WRITE_PREF, true) !== false;
		switch (method) {
			case "initialize":
				return result({
					protocolVersion: PROTOCOL_VERSIONS.includes(params?.protocolVersion)
						? params.protocolVersion
						: PROTOCOL_VERSIONS[0],
					capabilities: { tools: {} },
					serverInfo: { name: "zotero", version: options.version },
					instructions: INSTRUCTIONS,
				});
			case "ping":
				return result({});
			case "tools/list":
				return result({ tools: getTools(canWrite) });
			case "tools/call": {
				const handler = getHandler(params?.name, canWrite);
				if (!handler) {
					return error(-32602, `Unknown tool: ${params?.name}`);
				}
				return result(await callTool(params.name, handler, params.arguments, options.log));
			}
			default:
				return error(-32601, `Method not found: ${method}`);
		}
	};

	const endpoint = function() {} as any;
	endpoint.prototype = {
		supportedMethods: ["POST"],
		supportedDataTypes: ["application/json"],
		init: (request: Request) => handle(request),
	};
	Z.Server.Endpoints[options.path] = endpoint;
	return true;
}

export function stopServer(path: string): void {
	delete Z.Server.Endpoints[path];
	shutdownGrep();
}
