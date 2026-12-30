import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { createHistoryReview, listHistory, readHistory, type HistoryOptions } from "../src/history.ts";

const DAY = 86_400_000;

let root: string;
let workspace: string;
let otherWorkspace: string;
let currentFile: string;

const created: string[] = [];
function writeSession(bucket: string, id: string, cwd: string, extra: Record<string, unknown>, messages: Array<{ role: string; text: string }>, mtimeMs: number, child = false): string {
	const dir = join(root, bucket);
	mkdirSync(dir, { recursive: true });
	const lines = [
		JSON.stringify({ type: "session", version: 3, id, timestamp: new Date(mtimeMs - 60_000).toISOString(), cwd, title: `session ${id}`, ...extra }),
		...(child ? [JSON.stringify({ type: "session_init", id: `init-${id}`, parentId: null, timestamp: new Date(mtimeMs - 40_000).toISOString(), systemPrompt: "", task: "child task", tools: [], agent: "task" })] : []),
		...messages.map((m, i) =>
			JSON.stringify({
				type: "message",
				id: `e${i}${id.slice(0, 6)}`,
				parentId: i === 0 ? null : `e${i - 1}${id.slice(0, 6)}`,
				timestamp: new Date(mtimeMs - 30_000 + i).toISOString(),
				message: { role: m.role, content: m.text, timestamp: mtimeMs - 30_000 + i },
			}),
		),
	];
	const path = join(dir, `20260905T000000_${id}.jsonl`);
	writeFileSync(path, `${lines.join("\n")}\n`);
	utimesSync(path, new Date(mtimeMs), new Date(mtimeMs));
	created.push(path);
	return path;
}

function options(extra: Partial<HistoryOptions> = {}): HistoryOptions {
	return {
		workspace,
		sessionsRoot: root,
		currentSessionFile: currentFile,
		now: Date.parse("2026-09-05T12:00:00Z"),
		...extra,
	};
}

beforeAll(() => {
	root = mkdtempSync("/tmp/pstack-history-");
	workspace = mkdtempSync("/tmp/pstack-ws-");
	otherWorkspace = mkdtempSync("/tmp/pstack-other-");
	const old = Date.parse("2026-09-05T12:00:00Z") - 20 * DAY;
	const recent = Date.parse("2026-09-05T12:00:00Z") - 1 * DAY;
	writeSession("ws-bucket", "aaaa0001old", workspace, {}, [{ role: "user", text: "old work" }], old);
	writeSession("ws-bucket", "bbbb0002new", workspace, {}, [
		{ role: "user", text: "fix the parser" },
		{ role: "assistant", text: "done" },
	], recent);
	writeSession("ws-bucket", "cccc0003child", workspace, { parentSession: join(root, "ws-bucket", "20260905T000000_bbbb0002new.jsonl") }, [
		{ role: "user", text: "child work" },
	], recent, true);
	currentFile = writeSession("ws-bucket", "dddd0004cur", workspace, {}, [{ role: "user", text: "current session" }], recent);
	writeSession("other-bucket", "eeee0005other", otherWorkspace, {}, [{ role: "user", text: "other workspace" }], recent);
	// Unparseable file in the workspace bucket must be named as skipped.
	const junk = join(root, "ws-bucket", "20260905T000000_garbage.jsonl");
	writeFileSync(junk, "{not json\n");
	created.push(junk);
});

afterAll(() => {
	rmSync(root, { recursive: true, force: true });
	rmSync(workspace, { recursive: true, force: true });
	rmSync(otherWorkspace, { recursive: true, force: true });
});

describe("pstack_history list", () => {
	test("default window reads only the workspace's last seven days", async () => {
		const result = await listHistory(options());
		expect(result.windowDays).toBe(7);
		expect(result.sessions.map((s) => s.id)).toEqual(["bbbb0002new"]);
	});

	test("all removes the time limit but keeps workspace isolation", async () => {
		const result = await listHistory(options({ all: true }));
		const ids = result.sessions.map((s) => s.id);
		expect(ids).toContain("aaaa0001old");
		expect(ids).toContain("bbbb0002new");
		expect(ids).not.toContain("cccc0003child");
		expect(ids).not.toContain("dddd0004cur");
		expect(ids).not.toContain("eeee0005other");
	});

	test("query matches session text", async () => {
		const result = await listHistory(options({ query: "PARSER" }));
		expect(result.sessions.map((s) => s.id)).toEqual(["bbbb0002new"]);
	});

	test("malformed workspace files are named and skipped", async () => {
		const result = await listHistory(options());
		expect(result.skipped).toContain("20260905T000000_garbage.jsonl");
	});

	test("empty history is a valid explicit result", async () => {
		const result = await listHistory(options({ workspace: mkdtempSync("/tmp/pstack-empty-") }));
		expect(result.sessions).toEqual([]);
	});
});

describe("pstack_history read", () => {
	test("read returns the newest session's branch with entry citations", async () => {
		const result = await readHistory(options());
		expect(result.session?.id).toBe("bbbb0002new");
		expect(result.entries.map((e) => [e.role, e.text])).toEqual([
			["user", "fix the parser"],
			["assistant", "done"],
		]);
		expect(result.entries[0].id).toBe("e0bbbb00");
	});

	test("since excludes entries after the bound", async () => {
		const result = await readHistory(options({ since: "2026-09-06" }));
		expect(result.entries).toEqual([]);
	});

	test("sessionId prefix resolves within the workspace only", async () => {
		const result = await readHistory(options({ sessionId: "bbbb", all: true }));
		expect(result.session?.id).toBe("bbbb0002new");
		expect(readHistory(options({ sessionId: "eeee0005other" }))).rejects.toThrow(/No session matching/);
	});

	test("forked user sessions and long tool evidence remain readable", async () => {
		const evidence = "evidence ".repeat(200);
		const file = writeSession("ws-bucket", "ffff0006fork", workspace, { parentSession: currentFile }, [{ role: "toolResult", text: evidence }], Date.parse("2026-09-05T10:00:00Z"));
		try {
			const result = await readHistory(options({ sessionId: "ffff0006fork" }));
			expect(result.entries[0]?.text).toBe(evidence);
		} finally { rmSync(file); }
	});

	test("explicit listing time bounds include older same-workspace work", async () => {
		const result = await listHistory(options({ since: "2026-08-01", until: "2026-08-31" }));
		expect(result.sessions.map((session) => session.id)).toEqual(["aaaa0001old"]);
	});
});

describe("pstack_history native corrections", () => {
	test("until alone includes sessions older than the default window", async () => {
		const bound = options({ until: "2026-08-31" });
		expect((await listHistory(bound)).sessions.map(({ id }) => id)).toEqual(["aaaa0001old"]);
		expect((await readHistory(bound)).entries.map(({ text }) => text)).toEqual(["old work"]);
	});

	test("another client's session is neither listed nor malformed", async () => {
		const file = writeSession("ws-bucket", "panel", workspace, { origin: "chrome" }, [], options().now!);
		try {
			const result = await listHistory(options());
			expect(result.sessions.map(({ id }) => id)).toEqual(["bbbb0002new"]);
			expect(result.skipped).toEqual(["20260905T000000_garbage.jsonl"]);
		} finally { rmSync(file); }
	});

	for (const activeLeafId of ["e0branch", null]) {
		test(`late usage preserves active leaf ${activeLeafId} for reads and searches`, async () => {
			const file = writeSession("ws-bucket", "branch", workspace, {}, [
				{ role: "user", text: "retained question" },
				{ role: "assistant", text: "abandoned answer" },
			], options().now!);
			try {
				const late = { type: "model_usage", id: "late", parentId: "e1branch", activeLeafId, timestamp: new Date(options().now!).toISOString() };
				writeFileSync(file, `${JSON.stringify(late)}\n`, { flag: "a" });
				const read = await readHistory(options({ sessionId: "branch" }));
				expect(read.entries.map(({ text }) => text)).toEqual(activeLeafId ? ["retained question"] : []);
				expect((await listHistory(options({ query: "abandoned answer" }))).sessions).toEqual([]);
				expect((await listHistory(options({ query: "retained question" }))).sessions.map(({ id }) => id)).toEqual(activeLeafId ? ["branch"] : []);
			} finally { rmSync(file); }
		});
	}

	test("review slots stay with the selecting session across same-workspace forks and switches", async () => {
		const review = createHistoryReview();
		const origin = options({ currentSessionId: "dddd0004cur" });
		const { sessions: [recent] } = await review.select(origin, 1);
		expect(recent.id).toBe("bbbb0002new");
		await expect(review.read({ ...origin, currentSessionId: "fork" }, recent.slot)).rejects.toThrow();
		await expect(review.read({ ...origin, currentSessionFile: join(root, "other.jsonl") }, recent.slot)).rejects.toThrow();
		expect((await review.read(origin, recent.slot)).id).toBe("bbbb0002new");

		const memory = { ...origin, currentSessionFile: undefined };
		const selected = await review.select(memory, 1);
		expect(selected.sessions[0].id).toBe("bbbb0002new");
		await expect(review.read({ ...memory, currentSessionId: "new" }, selected.sessions[0].slot)).rejects.toThrow();
	});

	test("search uses the latest active compaction title only without a header title", async () => {
		const file = writeSession("ws-bucket", "summed", workspace, { title: undefined }, [{ role: "user", text: "question" }], options().now!);
		try {
			const timestamp = new Date(options().now!).toISOString();
			const entries = [
				{ type: "compaction", id: "first", parentId: "e0summed", shortSummary: "obsolete title" },
				{ type: "compaction", id: "active", parentId: "first", shortSummary: "Retained title" },
				{ type: "compaction", id: "other", parentId: "first", shortSummary: "discarded title" },
				{ type: "model_usage", id: "late", parentId: "other", activeLeafId: "active" },
			];
			const suffix = entries.map(entry => JSON.stringify({ ...entry, timestamp })).join("\n") + "\n";
			writeFileSync(file, suffix, { flag: "a" });
			const query = "retained title";
			expect((await listHistory(options({ query }))).sessions.map(s => s.title)).toEqual(["Retained title"]);
			for (const absent of ["obsolete title", "discarded title"]) {
				expect((await listHistory(options({ query: absent }))).sessions).toEqual([]);
			}
			writeSession("ws-bucket", "summed", workspace, {}, [{ role: "user", text: "question" }], options().now!);
			writeFileSync(file, suffix, { flag: "a" });
			expect((await listHistory(options({ query }))).sessions).toEqual([]);
		} finally { rmSync(file); }
	});

	test("review freezes only the newest eligible slots and never replaces a lost slot", async () => {
		const review = createHistoryReview();
		const file = writeSession("ws-bucket", "empty", workspace, {}, [], options().now!);
		try {
			const selected = await review.select(options(), 2);
			expect(selected.total).toBe(3);
			expect(selected.skipped).toEqual(["20260905T000000_garbage.jsonl"]);
			expect(selected.sessions).toEqual([
				{ id: "empty", modified: "2026-09-05T12:00:00.000Z", slot: expect.any(String) },
				{ id: "bbbb0002new", modified: "2026-09-04T12:00:00.000Z", slot: expect.any(String) },
			]);
			const [empty, recent] = selected.sessions;
			expect((await review.read(options(), empty.slot)).entries).toEqual([]);
			await expect(review.read(options({ workspace: otherWorkspace }), recent.slot)).rejects.toThrow();
			await expect(review.read(options({ currentSessionFile: file }), empty.slot)).rejects.toThrow();
			writeSession("ws-bucket", "empty", otherWorkspace, {}, [{ role: "user", text: "out of scope" }], options().now!);
			await expect(review.read(options(), empty.slot)).rejects.toThrow();
			writeSession("ws-bucket", "empty", workspace, {}, [], options().now!, true);
			await expect(review.read(options(), empty.slot)).rejects.toThrow();
			rmSync(file);
			await expect(review.read(options(), empty.slot)).rejects.toThrow();
			expect((await review.read(options(), recent.slot)).entries.map(({ text }) => text)).toEqual(["fix the parser", "done"]);
			const all = await review.select(options(), 99);
			expect(all.sessions.map(({ id }) => id)).toEqual(["bbbb0002new", "aaaa0001old"]);
			await expect(review.read(options(), recent.slot)).rejects.toThrow();
			for (const n of [0, -1, 1.1]) await expect(review.select(options(), n)).rejects.toThrow();
		} finally { rmSync(file, { force: true }); }
	});
	test("legacy v1 sessions migrate in memory and cite every entry stably", async () => {
		const dir = join(root, "ws-bucket");
		const path = join(dir, "20260905T000000_gggg0007v1.jsonl");
		const recent = Date.parse("2026-09-05T12:00:00Z") - 2 * DAY;
		const lines = [
			JSON.stringify({ type: "session", version: 1, id: "gggg0007v1", timestamp: new Date(recent).toISOString(), cwd: workspace }),
			JSON.stringify({ type: "message", timestamp: new Date(recent + 1).toISOString(), message: { role: "user", content: "legacy first", timestamp: recent + 1 } }),
			JSON.stringify({ type: "message", timestamp: new Date(recent + 2).toISOString(), message: { role: "assistant", content: "legacy second", timestamp: recent + 2 } }),
		];
		writeFileSync(path, `${lines.join("\n")}\n`);
		created.push(path);
		try {
			const first = await readHistory(options({ sessionId: "gggg0007v1" }));
			expect(first.entries.map((entry) => entry.text)).toEqual(["legacy first", "legacy second"]);
			expect(first.entries.every((entry) => entry.id.length > 0)).toBe(true);
			const second = await readHistory(options({ sessionId: "gggg0007v1" }));
			expect(second.entries.map((entry) => entry.id)).toEqual(first.entries.map((entry) => entry.id));
			expect(readFileSync(path, "utf8")).toBe(`${lines.join("\n")}\n`);
		} finally { rmSync(path); }
	});

	test("queries search complete branches, not just the 4KiB listing prefix", async () => {
		const file = writeSession("ws-bucket", "hhhh0008deep", workspace, {}, [
			{ role: "user", text: "filler ".repeat(1200) },
			{ role: "assistant", text: "the zebra-needle hides here" },
		], Date.parse("2026-09-05T11:00:00Z"));
		try {
			const result = await listHistory(options({ query: "zebra-needle" }));
			expect(result.sessions.map((session) => session.id)).toEqual(["hhhh0008deep"]);
			const none = await listHistory(options({ query: "absent-marker" }));
			expect(none.sessions.some((session) => session.id === "hhhh0008deep")).toBe(false);
		} finally { rmSync(file); }
	});

	test("invalid header timestamps are named and skipped, never crash the listing", async () => {
		const dir = join(root, "ws-bucket");
		const path = join(dir, "20260905T000000_iiii0009bad.jsonl");
		const recent = Date.parse("2026-09-05T12:00:00Z") - 3 * DAY;
		writeFileSync(path, `${[
			JSON.stringify({ type: "session", version: 3, id: "iiii0009bad", timestamp: "not-a-date", cwd: workspace }),
			JSON.stringify({ type: "message", id: "e0", parentId: null, timestamp: new Date(recent).toISOString(), message: { role: "user", content: "broken clock", timestamp: recent } }),
		].join("\n")}\n`);
		created.push(path);
		try {
			const listing = await listHistory(options());
			expect(listing.skipped).toContain("20260905T000000_iiii0009bad.jsonl");
			expect(listing.sessions.some((session) => session.id === "iiii0009bad")).toBe(false);
		} finally { rmSync(path); }
	});
});
