import assert from "node:assert/strict";
import { test } from "node:test";
import { setImmediate as nextTurn } from "node:timers/promises";
import { chooseSeat, colors, validateSeat } from "../src/seat.ts";
import type { Seat } from "../src/types.ts";

const comet: Seat = { name: "Comet", color: "lilac" };
const seat = (name: unknown, color: unknown = "mint") => ({ name, color });
const live = () => new AbortController().signal;
const tooClose = { message: "That name is too close to one already in the room." };

test("accepts ordinary names in several scripts, and a shared color", () => {
	for (const name of ["Juniper", "R2-D2", "O'Clock", "Dr. Moss", "Comet 2", "Žito", "Река", "Θάλασσα", "彗星", "하늘", "नदी", "น้ำ", "7"]) {
		assert.deepEqual(validateSeat(seat(name, "lilac"), [comet]), { name: name.normalize("NFKC"), color: "lilac" });
	}
	for (const color of Object.keys(colors)) assert.equal(validateSeat(seat("Moss", color), []).color, color);
});

test("limits screen cells, not characters", () => {
	for (const name of ["a".repeat(16), "彗".repeat(8), "カ".repeat(8), "하".repeat(8), "e\u0301x\u0301".repeat(8), "Dr. Moss-O’Clock"]) {
		assert.equal(validateSeat(seat(name), []).name, name.normalize("NFKC"));
	}
	for (const name of ["a".repeat(17), "彗".repeat(9), "カ".repeat(9), "하".repeat(9), "彗".repeat(8) + "a"]) {
		assert.throws(() => validateSeat(seat(name), []), { message: "Use a name that fits in 16 screen cells." });
	}
	for (const name of ["\ufdfa", "a".repeat(100_000)]) assert.throws(() => validateSeat(seat(name), []));
});

test("rejects unsafe, invisible and frame-like names without repeating them", () => {
	for (const name of [
		"", " ", " Moss", "Moss ", "Moss  Private", "Moss\nComet", "Moss\r", "Moss\tB", "Moss\u2028", "\x1b[31mMoss", "\x9b31mMoss", "Moss\x07", "Moss\0",
		"\u200b", "Mo\u200bss", "Mo\u00adss", "\u202essoM", "\u2066Moss", "\u3164", "\u115f", "\u2800", "\ufe0f", "\u0301", "A\u0301\u0302\u0303\u0304",
		"\ud800", "\ue000", "Moss:", "[Host]", "│ Moss", "🦊", "--",
	]) {
		assert.throws(() => validateSeat(seat(name), []), { message: "Use visible letters and numbers on one line, with single spaces between words." });
	}
});

test("rejects names that pass for an occupant", () => {
	for (const name of ["Comet", "comet", "COMET", "Cómet", "Come\u0301t", "C o m e t", "C.omet", "Comet.", "Co-met", "Ｃｏｍｅｔ", "𝐂𝐨𝐦𝐞𝐭", "Сомет", "C0met"]) {
		assert.throws(() => validateSeat(seat(name), [comet]), tooClose);
	}
	for (const [name, other] of [["Сосоа", "Cocoa"], ["lce", "Ice"], ["ΝΟΤΕ", "Note"], ["Rаin", "Rain"], ["Rain", "R\u200bai\u3164n"], ["שָּ", "ש\u05b8\u200b\u05bc"]]) {
		assert.throws(() => validateSeat(seat(name), [{ name: other, color: "sky" }]), tooClose);
	}
	for (const [name, other] of [["नदी", "नाद"], ["Rain", "Raven"], ["Fox", "🦊"]]) {
		assert.equal(validateSeat(seat(name), [{ name: other, color: "sky" }]).name, name);
	}
});

test("requires exactly one name and one known color", () => {
	for (const value of [null, undefined, 1, "Moss", [], ["Moss", "mint"], {}, seat(1), seat("Moss", 79), seat("Moss", ["mint"]), { name: "Moss" }, { ...seat("Moss"), role: "host" }]) {
		assert.throws(() => validateSeat(value, []), /nothing else/);
	}
	for (const color of ["", "Mint", "red", "79", "toString", "__proto__", "mint,sky"]) assert.throws(() => validateSeat(seat("Moss", color), []), /^Error: Choose one color/);
});

test("asks once, without tools, and sends only public seat fields", async () => {
	const signal = live();
	const calls: Parameters<Parameters<typeof chooseSeat>[0]>[0][] = [];
	const taken = [{ ...comet, secret: "PRIVATE-CANARY" }];
	const chosen = await chooseSeat(async options => {
		calls.push(options);
		return { replyText: '{"name":"Juniper","color":"mint"}' };
	}, taken, signal);
	assert.deepEqual(chosen, { name: "Juniper", color: "mint" });
	assert.equal(calls.length, 1);
	const { promptText, onUsage, ...options } = calls[0];
	assert.deepEqual(options, { tools: false, dedupeReply: false, signal });
	assert.equal(onUsage(), undefined);
	assert.ok(promptText.startsWith("[seat-registration v1]\n"));
	assert.ok(promptText.includes('[{"name":"Comet","color":"lilac"}]'));
	assert.ok(!promptText.includes("CANARY"));
	assert.deepEqual(taken, [{ ...comet, secret: "PRIVATE-CANARY" }]);
});

test("rejects anything but the exact object, without a retry or a leak", async () => {
	for (const replyText of ["", "PRIVATE-CANARY", 'Sure: {"name":"Moss","color":"mint"}', '```json\n{"name":"Moss","color":"mint"}\n```',
		'{"name":"Moss","color":"mint"} PRIVATE-CANARY', '{"name":"PRIVATE-CANARY PRIVATE-CANARY","color":"mint"}', '{"name":"Moss","color":"PRIVATE-CANARY"}',
		'{"name":"Moss","color":"mint","note":"PRIVATE-CANARY"}', '{"name":"comet","color":"mint"}', "null", "[]"]) {
		let calls = 0;
		await assert.rejects(chooseSeat(async () => { calls++; return { replyText }; }, [comet], live()), (error: Error) => {
			assert.ok(!`${error.message}${error.cause ?? ""}`.includes("CANARY"));
			return true;
		});
		assert.equal(calls, 1);
	}
});

test("rejects a name that was taken while the agent chose", async () => {
	const taken: Seat[] = [];
	await assert.rejects(chooseSeat(async () => {
		taken.push(comet);
		return { replyText: '{"name":"Comet","color":"mint"}' };
	}, taken, live()), tooClose);
});

test("cancels before, during and at the end of the turn", async () => {
	const reason = new Error("left");
	const left = (error: unknown) => error === reason;
	let calls = 0;
	await assert.rejects(chooseSeat(async () => { calls++; return { replyText: "" }; }, [], AbortSignal.abort(reason)), left);
	assert.equal(calls, 0);

	const unhandled: unknown[] = [];
	const listen = (error: unknown) => unhandled.push(error);
	process.on("unhandledRejection", listen);
	try {
		const during = new AbortController();
		const late = Promise.withResolvers<{ replyText: string }>();
		const stuck = chooseSeat(() => late.promise, [], during.signal);
		during.abort(reason);
		await assert.rejects(stuck, left);
		late.reject(new Error("late provider failure"));

		const end = new AbortController();
		await assert.rejects(chooseSeat(async () => { end.abort(reason); return { replyText: '{"name":"Moss","color":"mint"}' }; }, [], end.signal), left);
		await assert.rejects(chooseSeat(() => { throw reason; }, [], live()), left);
		await nextTurn();
		assert.deepEqual(unhandled, []);
	} finally {
		process.off("unhandledRejection", listen);
	}
});
