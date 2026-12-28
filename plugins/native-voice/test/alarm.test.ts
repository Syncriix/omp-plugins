import assert from "node:assert/strict";
import { test } from "node:test";
import { ALARM_HZ, createAlarm } from "../src/alarm.ts";

const READY = ["ready", "open", "sound"];
const WARNED = ["continuous", "open", "sound"];
const REMINDED = ["reminder", "open", "sound"];

/**
 * What the microphone sent since the last update. "clicks" carry noise, but do not prove a live
 * input, so they only end a silence before the first live input. "stalled" sends nothing, so the
 * last good readings stay.
 */
type Input = "muted" | "clicks" | "room" | "speech" | "stalled";

/** An alarm on a silent speaker that plays its queue on the same clock. */
function setup({ onStart, onReady }: { onStart?: () => void; onReady?: () => void } = {}) {
	const log: string[] = [];
	const starts: number[] = [];
	const written: Float32Array[] = [];
	const fault: { open?: Error; write?: Error; stop?: Error } = {};
	let now = 0;
	let silenceMs = 0;
	let inputMs = 0;
	let liveMs = 0;
	let queuedUntil = 0;
	class Speaker {
		constructor(sampleRate: number) {
			assert.equal(sampleRate, 24000);
			if (fault.open) throw fault.open;
			log.push("open");
		}
		write(samples: Float32Array) {
			if (fault.write) throw fault.write;
			written.push(samples);
			queuedUntil = Math.max(queuedUntil, now) + samples.length / 24;
			if (log.at(-1) !== "sound") log.push("sound");
		}
		stop() {
			log.push("stop");
			queuedUntil = now;
			if (fault.stop) throw fault.stop;
		}
	}
	const alarm = createAlarm(Speaker, {
		start(kind) {
			log.push(kind);
			starts.push(now);
			onStart?.();
		},
		error: error => { log.push(`error: ${error.message}`); },
		ready() {
			log.push("ready");
			onReady?.();
		},
		readyError: error => { log.push(`ready error: ${error.message}`); },
	});
	const tick = (ms: number, input: Input) => {
		const passed = ms - now;
		const live = input === "room" || input === "speech";
		now = ms;
		if (live || (input === "clicks" && !liveMs)) silenceMs = 0;
		else silenceMs += passed;
		if (live) liveMs += passed;
		if (input !== "stalled") inputMs += passed;
		alarm.update({
			elapsedMs: ms,
			inputMs,
			signal: input === "speech" || input === "stalled",
			ready: live || input === "stalled",
			liveMs,
			silenceMs,
		});
	};
	return {
		alarm,
		fault,
		/** Times of the warnings, continuous alarms and reminders. */
		starts,
		written,
		tick,
		/** Updates every 80 ms, and at `until` exactly. */
		run(until: number, input: Input) {
			while (now < until) tick(Math.min(now + 80, until), input);
		},
		/** Events since the last call. Consecutive writes count as one "sound". */
		take: () => log.splice(0),
		get queued() { return Math.max(0, queuedUntil - now); },
	};
}

test("a muted start gets one repeating alarm at two seconds until the input works", () => {
	const rig = setup();
	rig.run(1999, "muted");
	assert.deepEqual(rig.take(), []);
	rig.tick(2000, "muted");
	assert.deepEqual(rig.take(), WARNED);
	assert.equal(rig.written.length, 1);
	for (let ms = 2160; ms <= 60000; ms += 160) {
		rig.tick(ms, "muted");
		assert.ok(rig.queued >= 400 && rig.queued <= 2000, `${rig.queued} ms queued at ${ms} ms`);
	}
	assert.deepEqual(rig.take(), ["sound"]);
	rig.tick(60080, "room");
	assert.deepEqual(rig.take(), ["stop", ...READY]);
	assert.equal(rig.queued, 260, "nothing of the alarm stays in the queue");
});

test("a headset that connects slowly gets only the ready sound, also if the user does not speak yet", () => {
	for (const at of [560, 1240, 1480]) {
		const rig = setup();
		rig.run(at - 80, "muted");
		assert.deepEqual(rig.take(), []);
		rig.tick(at, "room");
		assert.deepEqual(rig.take(), READY);
		rig.run(60000, "room");
		assert.deepEqual(rig.take(), ["stop"]);
	}
});

test("540 ms of silence and then quiet room tone until the first word does not warn", () => {
	const rig = setup();
	rig.run(540, "muted");
	rig.run(700, "clicks");
	rig.run(1240, "room");
	rig.run(9000, "speech");
	assert.deepEqual(rig.take(), [...READY, "stop"]);
});

test("input that starts just before the warning gets until two seconds to prove itself", () => {
	const live = setup();
	live.run(1480, "muted");
	live.run(1900, "clicks");
	assert.deepEqual(live.take(), []);
	live.tick(1980, "room");
	assert.deepEqual(live.take(), READY);

	const noise = setup();
	noise.run(1480, "muted");
	noise.run(1999, "clicks");
	assert.deepEqual(noise.take(), []);
	noise.tick(2000, "clicks");
	assert.deepEqual(noise.take(), WARNED);
	noise.run(4999, "clicks");
	assert.deepEqual(noise.take(), ["sound"]);
});

test("the ready sound plays to its end and never again", () => {
	const rig = setup();
	rig.alarm.update({ elapsedMs: 560, inputMs: 560, signal: true, ready: false, liveMs: 0, silenceMs: 0 });
	assert.deepEqual(rig.take(), [], "only a proven input is ready");
	rig.tick(640, "room");
	rig.run(1899, "speech");
	assert.deepEqual(rig.take(), READY, "live updates do not cut the sound");
	rig.tick(1900, "speech");
	assert.deepEqual(rig.take(), ["stop"]);
	for (const from of [10000, 20000]) {
		rig.run(from, "speech");
		rig.run(from + 4900, "muted");
		rig.run(from + 6000, "room");
	}
	assert.deepEqual(rig.take(), []);
	assert.equal(rig.written.length, 1);
});

test("the first live input stops a startup alarm at once, even within its first group", () => {
	for (const at of [2080, 5000]) {
		const rig = setup();
		rig.run(at - 1, "muted");
		assert.deepEqual(rig.take(), WARNED);
		rig.tick(at, "room");
		assert.deepEqual(rig.take(), ["stop", ...READY]);
		assert.equal(rig.queued, 260);
		rig.run(60000, "room");
		assert.deepEqual(rig.take(), ["stop"]);
	}
});

test("a mute before five seconds of good input sounds the full alarm, a later one only a reminder", () => {
	const rig = setup();
	rig.run(560, "muted");
	rig.run(5540, "speech"); // 4980 ms of good input
	rig.take();
	rig.run(7539, "muted");
	assert.deepEqual(rig.take(), []);
	rig.tick(7540, "muted");
	assert.deepEqual(rig.take(), ["continuous", "open", "sound"]);
	rig.run(20000, "muted");
	assert.deepEqual(rig.take(), ["sound"]);
	assert.ok(rig.queued > 0);
	rig.tick(20080, "room");
	assert.deepEqual(rig.take(), ["stop"]);
	assert.equal(rig.queued, 0);
	rig.run(25080, "muted");
	assert.deepEqual(rig.take(), REMINDED);
});

test("quiet room tone counts as good input, and a mute after it still gives a sound", () => {
	for (const [until, kind] of [[4000, "continuous"], [8000, "reminder"]] as const) {
		const rig = setup();
		rig.run(until, "room");
		rig.take();
		const due = until + (kind === "continuous" ? 2000 : 5000);
		rig.run(due - 1, "muted");
		assert.deepEqual(rig.take(), []);
		rig.tick(due, "muted");
		assert.deepEqual(rig.take(), [kind, "open", "sound"]);
	}
});

test("6.5 seconds of speech and then a mute of 7.5 seconds gives one beep", () => {
	const rig = setup();
	rig.run(520, "muted");
	rig.run(6980, "speech");
	assert.deepEqual(rig.take(), [...READY, "stop"]);
	rig.run(11979, "muted");
	assert.deepEqual(rig.take(), []);
	rig.tick(11980, "muted");
	assert.deepEqual(rig.take(), REMINDED);
	assert.equal(rig.queued, 180);
	rig.run(14440, "muted");
	assert.deepEqual(rig.take(), []);
	rig.run(59000, "speech");
	assert.deepEqual(rig.take(), ["stop"]);
	assert.equal(rig.written.length, 2);
});

test("a long mute gives one beep every five seconds; recovery stops it and restarts the time", () => {
	const rig = setup();
	rig.run(10000, "speech");
	rig.take();
	rig.run(14999, "muted");
	assert.deepEqual(rig.take(), []);
	rig.tick(15000, "muted");
	assert.deepEqual(rig.take(), REMINDED);
	rig.run(19999, "muted");
	assert.deepEqual(rig.take(), []);
	rig.tick(20000, "muted");
	assert.deepEqual(rig.take(), ["reminder", "sound"]);
	assert.equal(rig.queued, 180);
	rig.tick(20080, "room");
	assert.deepEqual(rig.take(), ["stop"]);
	assert.equal(rig.queued, 0);
	rig.run(21000, "room");
	rig.run(25999, "muted");
	assert.deepEqual(rig.take(), []);
	rig.tick(26000, "muted");
	assert.deepEqual(rig.take(), REMINDED);

	const long = setup();
	long.run(10000, "speech");
	long.run(130000, "muted");
	assert.equal(long.starts.length, 23);
	assert.equal(long.written.length, 24, "one ready sound, then one beep for each reminder");
	for (let i = 1; i < long.starts.length; i++) {
		const gap = long.starts[i] - long.starts[i - 1];
		assert.ok(gap >= 5000 && gap <= 5080, `${gap} ms between reminders`);
	}
});

test("a late update gives one reminder and does not catch up", () => {
	const rig = setup();
	rig.run(10000, "speech");
	rig.take();
	rig.tick(39900, "muted");
	assert.deepEqual(rig.take(), REMINDED);
	assert.equal(rig.queued, 180);
	rig.run(44899, "muted");
	assert.deepEqual(rig.take(), []);
	rig.tick(44900, "muted");
	assert.deepEqual(rig.take(), ["reminder", "sound"]);
});

test("the end of digital silence without live input does not stop an alarm", () => {
	const start = setup();
	start.tick(2000, "muted");
	start.take();
	start.tick(2080, "clicks");
	assert.ok(start.queued > 0);
	start.run(4999, "clicks");
	assert.deepEqual(start.take(), ["sound"]);

	const later = setup();
	later.run(3000, "speech");
	later.take();
	later.run(8000, "muted");
	assert.deepEqual(later.take(), ["continuous", "open", "sound"]);
	later.run(20000, "clicks");
	assert.deepEqual(later.take(), ["sound"]);
	assert.ok(later.queued > 0);
	later.tick(20080, "room");
	assert.deepEqual(later.take(), ["stop"]);
});

test("a click during a mute does not cut a reminder or change the time of the next one", () => {
	const rig = setup();
	rig.run(10000, "speech");
	rig.take();
	rig.run(15000, "muted");
	assert.deepEqual(rig.take(), REMINDED);
	rig.tick(15080, "clicks");
	assert.equal(rig.queued, 100);
	rig.run(19999, "muted");
	assert.deepEqual(rig.take(), []);
	rig.tick(20000, "muted");
	assert.deepEqual(rig.take(), ["reminder", "sound"]);
});

test("good readings left over from before a stream stall do not hide the stall", () => {
	for (const [from, kind] of [[3000, "continuous"], [10000, "reminder"]] as const) {
		const rig = setup();
		rig.run(from, "speech");
		rig.take();
		const due = from + (kind === "continuous" ? 2000 : 5000);
		rig.run(due - 1, "stalled");
		assert.deepEqual(rig.take(), []);
		rig.tick(due, "stalled");
		assert.deepEqual(rig.take(), [kind, "open", "sound"]);
		rig.run(from + 8000, "stalled");
		assert.deepEqual(rig.take(), kind === "continuous" ? ["sound"] : []);
		rig.tick(from + 8080, "speech");
		assert.deepEqual(rig.take(), ["stop"]);
	}
});

test("closing stops each sound once and for all", () => {
	const cases: [Input, number, Input, number][] = [
		["muted", 1920, "muted", 2000],
		["muted", 4920, "muted", 5000],
		["muted", 560, "room", 640],
		["speech", 10000, "muted", 15000],
	];
	for (const [first, until, second, at] of cases) {
		const rig = setup();
		rig.run(until, first);
		rig.run(at, second);
		assert.ok(rig.queued > 0);
		rig.take();
		rig.alarm.close();
		assert.equal(rig.queued, 0);
		rig.alarm.close();
		rig.run(at + 20000, "muted");
		rig.run(at + 30000, "speech");
		assert.deepEqual(rig.take(), ["stop"]);
	}

	const early = setup({ onStart: () => { early.alarm.close(); } });
	early.run(20000, "muted");
	assert.deepEqual(early.take(), ["continuous"]);
	const ready = setup({ onReady: () => { ready.alarm.close(); } });
	ready.run(20000, "room");
	assert.deepEqual(ready.take(), ["ready"]);
});

test("late and backward clock readings do not pile up sound", () => {
	const rig = setup();
	rig.tick(2000, "muted");
	rig.tick(5000, "muted");
	rig.tick(20000, "muted");
	assert.equal(rig.written.length, 3);
	assert.equal(rig.queued, 1600);
	rig.tick(100, "muted");
	assert.equal(rig.written.length, 3);
});

test("a missing speaker gets one retry a group later, without announcing a second alarm", () => {
	for (const repaired of [false, true]) {
		const rig = setup();
		rig.fault.open = new Error("No speaker");
		rig.tick(2000, "muted");
		assert.deepEqual(rig.take(), ["continuous", "error: No speaker"]);
		rig.run(3599, "muted");
		assert.deepEqual(rig.take(), []);
		if (repaired) rig.fault.open = undefined;
		rig.tick(3600, "muted");
		assert.deepEqual(rig.take(), repaired ? ["open", "sound"] : ["error: No speaker"]);
		rig.run(20000, "muted");
		assert.deepEqual(rig.take(), repaired ? ["sound"] : []);
	}
});

test("a missing speaker is reported once for each mute, not for each reminder", () => {
	const rig = setup();
	rig.run(10000, "speech");
	rig.take();
	rig.fault.open = new Error("No speaker");
	rig.run(15000, "muted");
	assert.deepEqual(rig.take(), ["reminder", "error: No speaker"]);
	rig.run(20000, "muted");
	assert.deepEqual(rig.take(), ["reminder"]);
	rig.tick(20080, "room");
	assert.deepEqual(rig.take(), []);
	rig.fault.open = undefined;
	rig.run(25080, "muted");
	assert.deepEqual(rig.take(), REMINDED);
});

test("a failed ready sound is not an alarm failure and does not disable the alarm", () => {
	const rig = setup();
	rig.fault.open = new Error("No speaker");
	rig.tick(600, "room");
	assert.deepEqual(rig.take(), ["ready", "ready error: No speaker"]);
	rig.fault.open = undefined;
	rig.run(2000, "room");
	assert.deepEqual(rig.take(), []);
	rig.run(7000, "muted");
	assert.deepEqual(rig.take(), ["continuous", "open", "sound"]);

	const write = setup();
	write.fault.write = new Error("Playback is closed");
	write.tick(600, "room");
	assert.deepEqual(write.take(), ["ready", "open", "stop", "ready error: Playback is closed"]);

	const stop = setup();
	stop.tick(600, "room");
	stop.take();
	stop.fault.stop = new Error("Connection terminated");
	stop.tick(1860, "room");
	assert.deepEqual(stop.take(), ["stop", "ready error: Connection terminated"]);

	const plain = createAlarm(class {
		constructor() { throw new Error("No speaker"); }
		write() {}
		stop() {}
	}, { start: assert.fail, error: assert.fail });
	plain.update({ elapsedMs: 600, inputMs: 600, signal: false, ready: true, liveMs: 100, silenceMs: 0 });
	plain.close();
});

test("a speaker that fails later is released and reports the real cause", () => {
	const rig = setup();
	rig.tick(2000, "muted");
	rig.take();
	rig.fault.write = new Error("Playback is closed");
	rig.fault.stop = new Error("Connection terminated");
	rig.tick(5000, "muted");
	assert.deepEqual(rig.take(), ["stop", "error: Connection terminated"]);
	rig.run(20000, "muted");
	assert.deepEqual(rig.take(), []);
	rig.tick(20080, "speech");
	assert.deepEqual(rig.take(), ["ready", "open", "stop", "ready error: Connection terminated"]);

	const stopping = setup();
	stopping.tick(2000, "muted");
	stopping.take();
	stopping.fault.stop = new Error("Connection terminated");
	stopping.alarm.close();
	assert.deepEqual(stopping.take(), ["stop", "error: Connection terminated"]);
});

const peak = (samples: Float32Array) => samples.reduce((max, value) => Math.max(max, Math.abs(value)), 0);

test("the alarm sounds are audible at once or after a short lead-in, never clip and have no clicks at the ends", () => {
	const start = setup();
	start.tick(2000, "muted");
	start.tick(5000, "muted");
	const later = setup();
	later.run(10000, "speech");
	later.run(15000, "muted");
	const [, reminder] = later.written;
	assert.equal(reminder.length, 180 * 24, "a lead-in of 60 ms and one pulse of 120 ms");
	assert.equal(peak(reminder.subarray(0, 60 * 24)), 0);
	assert.equal(start.written.length, 2);
	for (const sound of [...start.written, reminder]) {
		assert.equal(peak(sound.subarray(0, 60 * 24)), 0);
		const samples = sound.subarray(60 * 24);
		assert.ok(peak(samples.subarray(0, 1440)) > 0.2);
		assert.ok(peak(samples) < 0.51);
		assert.ok(peak(samples.subarray(0, 2)) < 0.001);
		assert.ok(peak(samples.subarray(-2)) < 0.001);
	}
});

test("the alarm is louder than the single reminder, which is louder than ready", () => {
	const startup = setup();
	startup.tick(2000, "muted");
	const [warning] = startup.written;
	const later = setup();
	later.tick(6000, "room");
	later.tick(11000, "muted");
	const [ready, reminder] = later.written;
	assert.ok(peak(ready) < peak(reminder));
	assert.ok(peak(reminder) < peak(warning));
});

function power(tone: Float32Array, hz: number) {
	let cos = 0;
	let sin = 0;
	for (let i = 0; i < tone.length; i++) {
		cos += tone[i] * Math.cos(2 * Math.PI * hz * i / 24000);
		sin += tone[i] * Math.sin(2 * Math.PI * hz * i / 24000);
	}
	return cos * cos + sin * sin;
}

test("the ready sound is a soft step up: a low tap, a gap, then a higher tone", () => {
	const rig = setup();
	rig.tick(600, "room");
	const [samples] = rig.written;
	const part = (fromMs: number, toMs: number) => samples.subarray(fromMs * 24, toMs * 24);
	const low = part(60, 110);
	const high = part(140, 260);
	assert.equal(samples.length, 260 * 24);
	assert.equal(peak(part(0, 60)), 0);
	assert.equal(peak(part(110, 140)), 0);
	assert.ok(power(low, ALARM_HZ[0]) > 10 * power(low, ALARM_HZ[1]));
	assert.ok(power(high, ALARM_HZ[1]) > 10 * power(high, ALARM_HZ[0]));
	assert.ok(peak(low) > 0.1 && peak(low) < peak(high));
	assert.ok(peak(high) < 0.25);
	for (const tone of [low, high]) {
		// The spring rings only at contact, not throughout the two tones.
		assert.ok(power(tone.subarray(0, 20 * 24), ALARM_HZ[2]) > 100 * power(tone.subarray(30 * 24), ALARM_HZ[2]));
		assert.ok(peak(tone.subarray(0, 2)) < 0.001);
		assert.ok(peak(tone.subarray(-2)) < 0.001);
	}
});

test("one relaxed short-short-long group every 1.6 seconds, with silence between every tap", () => {
	const rig = setup();
	rig.run(20000, "muted");
	assert.equal(rig.written.length, 12, "no extra warning group before the loop");
	for (const samples of rig.written) {
		assert.equal(samples.length, 1600 * 24);
		let end = 0;
		for (const [from, until] of [[60, 160], [320, 420], [620, 800]]) {
			assert.equal(peak(samples.subarray(end * 24, from * 24)), 0);
			const level = peak(samples.subarray(from * 24, until * 24));
			assert.ok(level > 0.30 && level < 0.4);
			end = until;
		}
		assert.equal(peak(samples.subarray(end * 24)), 0);
	}
});

test("the echo filter's 50 Hz bins cover the energy of all three sounds", () => {
	const rig = setup();
	rig.tick(5000, "muted");
	rig.tick(11000, "room");
	rig.tick(16000, "muted");
	assert.equal(rig.written.length, 3);
	for (const samples of rig.written) {
		let covered = 0;
		for (let at = 0; at < samples.length; at += 480) {
			const frame = samples.subarray(at, at + 480);
			for (const hz of ALARM_HZ) {
				for (const side of [-50, 0, 50]) covered += 2 * power(frame, hz + side) / 480;
			}
		}
		const energy = samples.reduce((sum, sample) => sum + sample ** 2, 0);
		assert.ok(covered > 0.95 * energy, `${100 * covered / energy}% covered`);
	}
});
