// Messages between the plugin and the grep worker

import type { MatchOptions, MatchResult } from "./text";

/** Either a file to read, or text that's already in memory */
export type ScanSource = { path: string } | { text: string } | { html: string };

export type ScanRequest = {
	id: number;
	sources: ScanSource[];
	patterns: string[];
	caseSensitive: boolean;
	options: MatchOptions;
	/** Date.now() time to stop at, leaving the rest of the sources unscanned */
	deadline: number;
};

export type ScanHit = MatchResult & { index: number; hasPages: boolean };

export type ScanResponse = {
	id: number;
	error?: string;
	/** Number of sources scanned, from the first */
	scanned: number;
	/** Indexes of files that don't exist */
	missing: number[];
	hits: ScanHit[];
};
