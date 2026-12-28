import { describe, expect, test } from "bun:test";
import {
	cell, compilePattern, findPassages, htmlToText, isNetworkPath, makeDoc, pageAt, parsePages, splitPages,
	storedFileName, tidyForReading,
} from "../src/mcp/text";

const options = { context: 20, within: 50, maxPassages: 3 };
const search = (text: string, patterns: string[], overrides = {}) => findPassages(
	makeDoc(text), patterns.map(pattern => compilePattern(pattern, false)), { ...options, ...overrides }
);

describe("matching", () => {
	test("matches across line breaks, hyphenation and ligatures", () => {
		expect(search("diffusion\nweighted imaging", ["diffusion weighted"]).count).toBe(1);
		expect(search("tumor segmen-\ntation", ["segmentation"]).count).toBe(1);
		expect(search("coe\uFB03cient", ["coefficient"]).count).toBe(1);
		expect(search("子宮\n体癌", ["子宮体癌"]).count).toBe(1);
	});

	test("gives pages, also for a phrase that crosses one", () => {
		const { passages } = search("first page\fsecond has target\fthird target", ["target"], { context: 5 });
		expect(passages.map(({ page }) => page)).toEqual([2, 3]);
		expect(search("ends with diffusion\fweighted imaging", ["diffusion weighted"]).passages[0].page).toBe(1);
		expect(search("no pages target", ["target"]).passages[0].page).toBeNull();
	});

	test("requires several patterns near each other, in any order", () => {
		const text = "alpha beta " + "x ".repeat(100) + "alpha";
		expect(search(text, ["alpha", "beta"]).count).toBe(1);
		expect(search(text, ["beta", "alpha"]).count).toBe(1);
		expect(search(text, ["alpha", "gamma"]).count).toBe(0);
	});

	test("merges overlapping passages but counts every hit", () => {
		const result = search("target target target", ["target"]);
		expect(result.count).toBe(3);
		expect(result.passages).toEqual([{ page: null, text: "target target target" }]);
	});

	test("ends for patterns that match nothing, and falls back from Unicode mode", () => {
		expect(search("abc", ["x*"]).count).toBe(0);
		expect(search("a-b", ["a\\-b"]).count).toBe(1);
		expect(() => compilePattern("(", false)).toThrow();
	});
});

describe("pages", () => {
	test("splits, with or without a trailing form feed", () => {
		expect(splitPages("a\fb")).toEqual(["a", "b"]);
		expect(splitPages("a\fb\f")).toEqual(["a", "b"]);
		expect(splitPages("ab")).toBeNull();
	});

	test("finds the page of an offset", () => {
		expect([0, 9, 10, 25].map(offset => pageAt([0, 10, 20], offset))).toEqual([1, 1, 2, 3]);
	});

	test("parses ranges", () => {
		expect(parsePages("2,5-7", 6)).toEqual([2, 5, 6]);
		expect(parsePages("4-", 5)).toEqual([4, 5]);
		expect(() => parsePages("9", 5)).toThrow("has 5");
		expect(() => parsePages("one", 5)).toThrow("must look like");
	});
});

test("turns notes into text", () => {
	expect(htmlToText("<h1>A &amp; B</h1><p>x &lt; 3&#160;mm<br/>y</p>")).toBe("A & B\nx < 3\u00A0mm\ny");
});

test("keeps line breaks for reading", () => {
	expect(tidyForReading("a  1 \nb   2\n\n\n\nc")).toBe("a 1\nb 2\n\nc");
});

test("keeps TSV cells on one line", () => {
	expect(cell("a\tb\nc")).toBe("a b c");
	expect(cell("<i>In vivo</i> T<sub>2</sub> < 3")).toBe("In vivo T2 < 3");
	expect(cell("abcdef", 4)).toBe("abc…");
});

test("accepts only stored names inside the attachment's folder", () => {
	expect(storedFileName("storage:a $& b.txt")).toBe("a $& b.txt");
	for (const path of ["storage:../x.txt", "storage:..\\x.txt", "storage:..", "storage:", "/etc/hosts", null]) {
		expect(storedFileName(path)).toBeNull();
	}
});

test("recognizes network paths", () => {
	for (const path of ["\\\\server\\share\\a.pdf", "//server/share/a.pdf", "\\\\?\\C:\\a.pdf"]) {
		expect(isNetworkPath(path)).toBe(true);
	}
	expect(isNetworkPath("C:\\a.pdf")).toBe(false);
	expect(isNetworkPath("/Users/a/b.pdf")).toBe(false);
});
