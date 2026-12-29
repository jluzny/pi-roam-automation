// A scheduled-only run (an automation input without a person's input) can't write schedules; normal runs, person
// inputs joined into scheduled runs and bypass runs can. Tests cover direct scheduled runs, queued and steered inputs
// joining a run, Stop leaving a queued scheduled input, handoff/restart, a subagent report and other-agent/plugin
// inputs (the backstop forced by the untraceable authors), agent timing refusal, and the persisted write limit.

import assert from "node:assert/strict";
import { rm } from "node:fs/promises";
import { afterEach, beforeEach, it } from "node:test";
import { fileURLToPath } from "node:url";
import {
	BACKGROUND_CONTEXT as context,
	type EpochMs,
	epochOf,
	type PersonId,
	type PluginName,
	type SessionId,
	Workspace,
	withTicks,
} from "@earendil-works/pi-roam/v1";
import { inputAuthor } from "@earendil-works/pi-roam/v1/harness";
import { SessionControl } from "@earendil-works/pi-roam/v1/sessions";
import {
	owner as machineOwner,
	TEST_MODEL_PROVIDER,
	testHarness,
	testServer,
} from "@earendil-works/pi-roam/v1/testing";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-roam/v1/worker";
import { type AutomationId, AutomationKind } from "../contract.ts";
import {
	as,
	entriesOf,
	listed,
	MINUTE,
	named,
	newSession,
	piOf,
	placeOf,
	pluginCopy,
	runsOf,
	say,
	script,
	sessionsAnswer,
	TOOLS,
	timing,
	type World,
} from "./world.ts";

const AUTHOR = { kind: "plugin" as const, plugin: "badlogic.automation" as PluginName, name: "Schedule: Test" };
const PLUGINS = new URL("../node_modules/@earendil-works/pi-roam/plugins/", import.meta.url);
const CONTEXT_PLUGIN = fileURLToPath(new URL("context/", PLUGINS));
const SUBAGENTS_PLUGIN = fileURLToPath(new URL("subagents/", PLUGINS));

let world: World;
let plugin: string;

beforeEach(async () => {
	plugin = await pluginCopy();
	const t = await testServer({ plugins: [plugin, TEST_MODEL_PROVIDER] }, context);
	world = { t, owner: await machineOwner(t, context), pi: await piOf(t) };
});

afterEach(async () => {
	delete process.env.AUTOMATION_ONCE_LEAD_MS;
	const errors = world.t.errors;
	await world.t.close(context);
	await rm(plugin, { recursive: true, force: true });
	assert.deepEqual(errors, []);
});

/** Makes an automation in `session` as the owner. */
async function make(
	session: SessionId,
	name: string,
	input: { task: string; every: number; first?: EpochMs },
): Promise<AutomationId> {
	const made = await as(world, world.owner, async (ctx) => {
		const place = withTicks(await ctx.get(Workspace, { workspace: placeOf(session) }), "make")!;
		return place.makeThing({ kind: AutomationKind.name, name, input }, ctx);
	});
	return made.thing as unknown as AutomationId;
}

/** Removes thing `thing` from `session` as the owner. */
async function remove(session: SessionId, thing: AutomationId): Promise<void> {
	await as(world, world.owner, async (ctx) => {
		const place = withTicks(await ctx.get(Workspace, { workspace: placeOf(session) }), "move")!;
		await place.removeThing({ thing }, ctx);
	});
}

/** Stops `world`'s server and starts this plugin on the same data directory. */
async function restart(): Promise<void> {
	const dataDir = world.t.dataDir;
	await world.t.stop(context);
	const t = await testServer({ plugins: [plugin, TEST_MODEL_PROVIDER], dataDir }, context);
	world = { t, owner: await machineOwner(t, context), pi: await piOf(t) };
}

/** An input author a test can send as: an automation plugin, another agent or the owner (a subagent report is not sent here). */
type Author =
	| { kind: "plugin"; plugin: PluginName; name: string }
	| { kind: "agent"; session: SessionId; name: string }
	| { kind: "person"; person: PersonId; name: string };

/** Sends `text` as `author` in `session` through SessionControl. */
async function sendAs(
	session: SessionId,
	author: Author,
	text: string,
	requestId: string,
	whenBusy: "steer" | "followUp" = "followUp",
): Promise<void> {
	await world.t.host.root(async (ctx) => {
		await (await ctx.get(SessionControl, { session })).send(
			{ text, author: author as never, requestId, whenBusy },
			ctx,
		);
	}, context);
}

/** Stops `session`'s main conversation as a person's Stop does. */
async function stop(session: SessionId): Promise<void> {
	await world.t.host.root(async (ctx) => {
		await (await ctx.get(SessionControl, { session })).stop({}, ctx);
	}, context);
}

/** Waits until `session` has no run under way. */
async function idle(session: SessionId): Promise<void> {
	const deadline = Date.now() + 5000;
	while (Date.now() < deadline) {
		const state = await world.t.host.root(async (ctx) => {
			return (await (await ctx.get(SessionControl, { session })).answer({}, ctx)).state;
		}, context);
		if (state === "idle") return;
		await new Promise((resolve) => setTimeout(resolve, 20));
	}
	throw new Error("session still working");
}

/** The text of `entries`, unescaped. */
function textOf(entries: readonly unknown[]): string {
	return JSON.stringify(entries).replaceAll("\\", "");
}

/** Code for a script trying one schedule tool call, returning what it answered or the refusal. */
const TRY_CODE =
	`try { await ${TOOLS}schedule({ name: 'Joined', prompt: 'x', every: '1d' }); return 'allowed'; } ` +
	"catch (error) { return 'refused: ' + error.message; }";

/** A script answer trying one schedule tool call. */
const TRY_SCHEDULE = script(TRY_CODE);

it("refuses schedule, change, resume and run in a scheduled-only run, while list, pause and remove still work", async () => {
	const actions = script(
		`const all = (await ${TOOLS}list({})).schedules;\n` +
			"const main = all.find((s) => s.name === 'Main'); const other = all.find((s) => s.name === 'Other');\n" +
			"const out = [];\n" +
			`const attempt = async (label, fn) => { try { await fn(); out.push(label + ': ok'); } catch (e) { out.push(label + ': ' + e.message); } };\n` +
			`await attempt('schedule', () => ${TOOLS}schedule({ name: 'Nope', prompt: 'x', every: '1d' }));\n` +
			`await attempt('change', () => ${TOOLS}change({ schedule: main.schedule, next: new Date(Date.now() + 120000).toISOString() }));\n` +
			`await attempt('resume', () => ${TOOLS}resume({ schedule: main.schedule }));\n` +
			`await attempt('run', () => ${TOOLS}run({ schedule: other.schedule }));\n` +
			`await attempt('list', () => ${TOOLS}list({}));\n` +
			`await attempt('pause', () => ${TOOLS}pause({ schedule: main.schedule }));\n` +
			`await attempt('remove', () => ${TOOLS}remove({ schedule: other.schedule }));\n` +
			"return out.join('\\n');",
	);
	await sessionsAnswer(world, [actions, "Done."]);
	const session = await newSession(world, "Scheduled desk");
	await make(session, "Other", { task: "Other", every: 60, first: epochOf(Date.now() + 60 * MINUTE) });
	await make(session, "Main", { task: "Main", every: 15, first: epochOf(Date.now() - 1000) });
	await runsOf(world, session, 1);
	const entries = await entriesOf(world, session, (all) => JSON.stringify(all).includes("Done."), "the answer");
	const text = textOf(entries);
	for (const label of ["schedule", "change", "resume", "run"])
		assert.match(text, new RegExp(`${label}: automation: this run was started by a schedule`));
	for (const label of ["list", "pause", "remove"]) assert.match(text, new RegExp(`${label}: ok`));
	const rows = await listed(world, (all) => all.length === 1, "only Main left");
	assert.equal(rows[0]!.name, "Main");
	const main = await timing(world, rows[0]!, () => true, "Main timing");
	assert.deepEqual([main.paused, main.runs, main.lastError], [true, 1, ""]);
});

it("allows a scheduled input joined into a person's queued run, even when the person's input is first", async () => {
	const loop = script("await tools.bash({ command: 'sleep 0.6' }); return 'waited';");
	await sessionsAnswer(world, [loop, "Person done.", TRY_SCHEDULE, "Joined done."]);
	const session = await newSession(world, "Join desk");
	await say(world, session, "start");
	// Queue a person follow-up first, then the scheduled input behind the live person run.
	await say(world, session, "person follow up");
	await sendAs(session, { kind: "plugin", plugin: AUTHOR.plugin, name: AUTHOR.name }, "Scheduled task", "join-1");
	const entries = await entriesOf(world, session, (all) => JSON.stringify(all).includes("Joined done."), "the answer");
	assert.match(textOf(entries), /allowed/);
	const authors = entries.flatMap((entry) => {
		const author = inputAuthor(entry);
		return author === undefined ? [] : [author];
	});
	assert.deepEqual(
		authors.map((author) => author.kind),
		["person", "person", "plugin"],
	);
	const rows = await listed(world, (all) => all.length === 1, "the joined schedule");
	assert.equal(rows[0]!.name, "Joined");
});

it("allows a person's steered input in a running scheduled run", async () => {
	const loop = script("await tools.bash({ command: 'sleep 1' }); return 'waited';");
	await sessionsAnswer(world, [loop, TRY_SCHEDULE, "Steered done."]);
	const session = await newSession(world, "Steer desk");
	await sendAs(session, { kind: "plugin", plugin: AUTHOR.plugin, name: AUTHOR.name }, "Scheduled task", "steer-1");
	await entriesOf(world, session, (all) => JSON.stringify(all).includes("sleep 1"), "the tool call");
	await sendAs(
		session,
		{ kind: "person", person: world.owner.person, name: world.owner.name },
		"person steers",
		"steer-person",
		"steer",
	);
	const entries = await entriesOf(
		world,
		session,
		(all) => JSON.stringify(all).includes("Steered done."),
		"the answer",
	);
	assert.match(textOf(entries), /allowed/);
	const kinds = entries.flatMap((entry) => {
		const author = inputAuthor(entry);
		return author === undefined ? [] : [author.kind];
	});
	assert.deepEqual(kinds.sort(), ["person", "plugin"]);
	assert.equal((await named(world, "Joined")).place, session);
});

it("allows a scheduled input left queued after Stop to join a person's new run", async () => {
	const loop = script("await tools.bash({ command: 'sleep 1' }); return 'waited';");
	await sessionsAnswer(world, [loop, TRY_SCHEDULE, "After stop done."]);
	const session = await newSession(world, "Stop desk");
	await say(world, session, "start");
	await entriesOf(world, session, (all) => JSON.stringify(all).includes("sleep 1"), "the tool call");
	await sendAs(session, { kind: "plugin", plugin: AUTHOR.plugin, name: AUTHOR.name }, "Scheduled task", "stop-1");
	await stop(session);
	await idle(session);
	await say(world, session, "person after stop");
	const entries = await entriesOf(
		world,
		session,
		(all) => JSON.stringify(all).includes("After stop done."),
		"the answer",
	);
	const text = textOf(entries);
	assert.match(text, /allowed/);
	assert.doesNotMatch(text, /refused: automation:/);
	const kinds = entries.flatMap((entry) => {
		const author = inputAuthor(entry);
		return author === undefined ? [] : [author.kind];
	});
	assert.deepEqual(kinds, ["person", "plugin", "person"]);
	assert.equal((await named(world, "Joined")).place, session);
});

it("still refuses a scheduled-only run joined by agent and plugin inputs", async () => {
	const loop = script("await tools.bash({ command: 'sleep 1' }); return 'waited';");
	await sessionsAnswer(world, [loop, TRY_SCHEDULE, "Mixed done."]);
	const other = await newSession(world, "Other desk");
	const session = await newSession(world, "Mixed desk");
	await sendAs(session, { kind: "plugin", plugin: AUTHOR.plugin, name: AUTHOR.name }, "Scheduled task", "mixed-1");
	await entriesOf(world, session, (all) => JSON.stringify(all).includes("sleep 1"), "the tool call");
	await sendAs(session, { kind: "agent", session: other, name: "Other" }, "agent steers", "mixed-agent", "steer");
	await sendAs(
		session,
		{ kind: "plugin", plugin: "other.plugin" as PluginName, name: "Webhook" },
		"plugin steers",
		"mixed-plugin",
		"steer",
	);
	const entries = await entriesOf(world, session, (all) => JSON.stringify(all).includes("Mixed done."), "the answer");
	assert.match(textOf(entries), /refused: automation: this run was started by a schedule/);
	const kinds = entries.flatMap((entry) => {
		const author = inputAuthor(entry);
		return author === undefined ? [] : [author.kind];
	});
	assert.deepEqual(kinds.sort(), ["agent", "plugin", "plugin"]);
	assert.equal((await listed(world, () => true, "no schedule")).length, 0);
});

it("allows a person's follow-up queued behind a scheduled run once that run ends", async () => {
	const loop = script("await tools.bash({ command: 'sleep 0.6' }); return 'waited';");
	await sessionsAnswer(world, [loop, "Scheduled done.", TRY_SCHEDULE, "Person done."]);
	const session = await newSession(world, "After desk");
	await sendAs(session, { kind: "plugin", plugin: AUTHOR.plugin, name: AUTHOR.name }, "Scheduled task", "after-1");
	await say(world, session, "person follow up");
	const entries = await entriesOf(world, session, (all) => JSON.stringify(all).includes("Person done."), "the answer");
	assert.match(textOf(entries), /allowed/);
	const joined = await named(world, "Joined");
	assert.equal(joined.place, session);
});

it("keeps the block after a context handoff and a worker restart in the same scheduled-only run", async () => {
	const h = await testHarness(world.t, { plugins: [plugin, CONTEXT_PLUGIN] }, context);
	try {
		// Handoff first; the next answer checks that the reset really happened before trying to schedule on.
		h.respond([
			fauxAssistantMessage([fauxToolCall("handoff", { text: "fresh context" })], { stopReason: "toolUse" }),
			(ctx) => {
				const text = JSON.stringify(ctx.messages);
				return text.includes("fresh context") && !text.includes("Scheduled task")
					? fauxAssistantMessage([fauxToolCall("codemode", { code: TRY_CODE })], { stopReason: "toolUse" })
					: fauxAssistantMessage([fauxText("handoff did not reset the context")]);
			},
			fauxAssistantMessage([fauxText("Handed off.")]),
		]);
		const harness = await h.harness(context);
		const id = await harness.submit(
			undefined,
			{ text: "Scheduled task", requestId: "handoff-1", author: AUTHOR },
			context,
		);
		await (await harness.durable.submission(id, context))!.wait(context);
		assert.match(
			h
				.results()
				.map((result) => result.text)
				.join("\n"),
			/refused: automation: this run was started by a schedule/,
		);
	} finally {
		await h.close(context);
	}
	// A restart mid-run keeps the run's origin too: the first request sleeps in bash while the worker restarts.
	const r = await testHarness(world.t, { plugins: [plugin] }, context);
	try {
		r.respond([
			fauxAssistantMessage(
				[fauxToolCall("codemode", { code: "await tools.bash({ command: 'sleep 0.8' }); return 'waited';" })],
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage([fauxToolCall("codemode", { code: TRY_CODE })], { stopReason: "toolUse" }),
			fauxAssistantMessage([fauxText("Restarted.")]),
		]);
		const harness = await r.harness(context);
		const id = await harness.submit(
			undefined,
			{ text: "Scheduled task", requestId: "restart-1", author: AUTHOR },
			context,
		);
		const deadline = Date.now() + 5000;
		while (r.sections().size === 0 && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 20));
		assert.ok(r.sections().size > 0, "the first request started");
		await r.restart(context);
		const next = await r.harness(context);
		await (await next.durable.submission(id, context))!.wait(context);
		assert.match(
			r
				.results()
				.map((result) => result.text)
				.join("\n"),
			/refused: automation: this run was started by a schedule/,
		);
	} finally {
		await r.close(context);
	}
});

it("bounds a subagent's report-back run with the write backstop", async () => {
	const h = await testHarness(world.t, { plugins: [plugin, SUBAGENTS_PLUGIN], settings: "agent thing" }, context);
	const call = (name: string, args: { code: string }) =>
		fauxAssistantMessage([fauxToolCall(name, args)], { stopReason: "toolUse" });
	const say = (text: string) => fauxAssistantMessage([fauxText(text)]);
	const spawnCode = "return await tools.pi__subagents__tools__spawn({ name: 'Worker', task: 'Do the work' });";
	const reportCode =
		"let made = 0; let refused = '';\n" +
		"for (let i = 0; i < 5; i++) {\n" +
		` try { await ${TOOLS}schedule({ name: 'Rep ' + i, prompt: 'P', first: new Date(Date.now() + (i + 2) * 60000).toISOString() }); made++; }\n` +
		" catch (error) { refused = error.message; break; }\n" +
		"}\n" +
		"return made + ' made; ' + refused;";
	const model = async (ctx: { messages: readonly { role: string }[] }) => {
		const text = JSON.stringify(ctx.messages);
		const assistants = ctx.messages.filter(({ role }) => role === "assistant").length;
		if (text.includes("Do the work") && !text.includes("Scheduled task")) {
			// Let the scheduled run finish before the subagent reports back, starting a new run.
			await new Promise((resolve) => setTimeout(resolve, 800));
			return say("Subagent done.");
		}
		if (!text.includes("Subagent done."))
			return assistants === 0 ? call("codemode", { code: spawnCode }) : say("Scheduled done.");
		return assistants === 2 ? call("codemode", { code: reportCode }) : say("Report done.");
	};
	try {
		h.respond(Array.from({ length: 10 }, () => model));
		const harness = await h.harness(context);
		await harness.submit(undefined, { text: "Scheduled task", requestId: "sub-1", author: AUTHOR }, context);
		await listed(world, (all) => all.length === 4, "the four");
		const deadline = Date.now() + 5000;
		while (!h.results().some((result) => result.text.includes("4 made")) && Date.now() < deadline)
			await new Promise((resolve) => setTimeout(resolve, 20));
		assert.match(
			h
				.results()
				.map((result) => result.text)
				.join("\n"),
			/4 made; automation: [^"]*try again at 20\d\d-/,
		);
	} finally {
		await h.close(context);
	}
});

it("lets an agent's or another plugin's message use the tools, and counts their writes against the backstop", async () => {
	const makeMany = (prefix: string, count: number) =>
		script(
			`let made = 0; let refused = '';\n` +
				`for (let i = 0; i < ${count}; i++) {\n` +
				` try { await ${TOOLS}schedule({ name: '${prefix} ' + i, prompt: 'x', first: new Date(Date.now() + (i + 2) * 60000).toISOString() }); made++; }\n` +
				" catch (error) { refused = error.message; break; }\n" +
				"}\n" +
				"return made + ' made; ' + refused;",
		);
	await sessionsAnswer(world, [makeMany("Agent", 3), "Agent done.", makeMany("Plugin", 2), "Plugin done."]);
	const other = await newSession(world, "Other desk");
	const session = await newSession(world, "Message desk");
	await sendAs(session, { kind: "agent", session: other, name: "Other" }, "Agent message", "msg-1");
	const afterAgent = await entriesOf(
		world,
		session,
		(all) => JSON.stringify(all).includes("Agent done."),
		"the agent answer",
	);
	assert.match(textOf(afterAgent), /3 made;/);
	await sendAs(
		session,
		{ kind: "plugin", plugin: "other.plugin" as PluginName, name: "Webhook" },
		"Plugin message",
		"msg-2",
	);
	const afterPlugin = await entriesOf(
		world,
		session,
		(all) => JSON.stringify(all).includes("Plugin done."),
		"the plugin answer",
	);
	assert.match(textOf(afterPlugin), /1 made; automation: [^"]*try again at 20\d\d-/);
	const rows = await listed(world, (all) => all.length === 4, "the four");
	assert.deepEqual(rows.map((row) => row.name).sort(), ["Agent 0", "Agent 1", "Agent 2", "Plugin 0"]);
});

it("refuses agent past and nearer-than-a-minute times in schedule and change, and past first; people may set past times", async () => {
	await sessionsAnswer(world, [
		script(
			"const at = (ms) => new Date(Date.now() + ms).toISOString();\n" +
				"const out = [];\n" +
				"for (const [label, args] of [\n" +
				" ['onePast', { name: 'OnePast', prompt: 'x', first: at(-60000) }],\n" +
				" ['repeatPast', { name: 'RepeatPast', prompt: 'x', every: '1h', first: at(-60000) }],\n" +
				" ['repeatNear', { name: 'RepeatNear', prompt: 'x', every: '1h', first: at(30000) }],\n" +
				" ['repeatEarly', { name: 'RepeatEarly', prompt: 'x', every: '1h', first: at(120000) }],\n" +
				"]) {\n try { await " +
				`${TOOLS}schedule(args); out.push(label + ': ok'); } catch (e) { out.push(label + ': ' + e.message); }\n` +
				"}\n" +
				`const early = (await ${TOOLS}list({})).schedules.find((s) => s.name === 'RepeatEarly');\n` +
				"const before = early.next;\n" +
				`try { await ${TOOLS}change({ schedule: early.schedule, next: at(-1000) }); } catch (e) { out.push('changePast: ' + e.message); }\n` +
				`try { await ${TOOLS}change({ schedule: early.schedule, next: at(30000) }); } catch (e) { out.push('changeNear: ' + e.message); }\n` +
				"const after = (await " +
				`${TOOLS}list({})).schedules.find((s) => s.name === 'RepeatEarly');\n` +
				"return out.join('\\n') + '\\n' + (before === after.next ? 'next ' + 'kept' : 'next ' + 'moved');",
		),
		"Done.",
	]);
	const session = await newSession(world, "Past desk");
	await say(world, session, "try past times");
	const entries = await entriesOf(world, session, (all) => JSON.stringify(all).includes("Done."), "the answer");
	const text = textOf(entries);
	assert.match(text, /onePast: automation: [^"]*minute/);
	assert.match(text, /repeatPast: automation: [^"]*minute/);
	assert.match(text, /repeatNear: automation: [^"]*minute/);
	assert.match(text, /repeatEarly: ok/);
	assert.match(text, /changePast: automation: [^"]*minute/);
	assert.match(text, /changeNear: automation: [^"]*minute/);
	assert.match(text, /next kept/);
	const rows = await listed(world, () => true, "the one");
	assert.deepEqual(
		rows.map((row) => row.name),
		["RepeatEarly"],
	);
	const early = await timing(world, rows[0]!, () => true, "RepeatEarly kept its next run");
	assert.equal(early.runs, 0);
	// A person's repeating automation may still start in the past and runs at once.
	await make(session, "PersonPast", { task: "Person check", every: 15, first: epochOf(Date.now() - 1000) });
	await runsOf(world, session, 1);
	const person = await named(world, "PersonPast");
	const ran = await timing(world, person, ({ runs }) => runs === 1, "the person's past first run");
	assert.equal(ran.lastError, "");
});

it("bounds writes 4 a rolling hour per session, kept across delete and restart; persons are free", async () => {
	const retry = script(
		`try { await ${TOOLS}schedule({ name: 'Again', prompt: 'P', first: new Date(Date.now() + 120000).toISOString() }); return 'allowed'; } ` +
			"catch (error) { return 'refused: ' + error.message; }",
	);
	await sessionsAnswer(world, [
		script(
			"let made = 0; let refused = '';\n" +
				"for (let i = 0; i < 5; i++) {\n" +
				` try { await ${TOOLS}schedule({ name: 'One ' + i, prompt: 'P', first: new Date(Date.now() + (i + 2) * 60000).toISOString() }); made++; }\n` +
				" catch (error) { refused = error.message; }\n" +
				"}\n" +
				"return made + ' made; ' + refused;",
		),
		"Done.",
		retry,
		"After restart.",
	]);
	const session = await newSession(world, "Limit desk");
	await say(world, session, "make five");
	const entries = await entriesOf(world, session, (all) => JSON.stringify(all).includes("Done."), "the answer");
	assert.match(textOf(entries), /4 made; automation: [^"]*try again at 20\d\d-/);
	const rows = await listed(world, (all) => all.length === 4, "the four");
	const first = rows.find((row) => row.name === "One 0")!;
	await remove(session, first.automation);
	assert.equal((await listed(world, (all) => all.length === 3, "after delete")).length, 3);
	// Delete frees no budget; restart keeps it either.
	await restart();
	await say(world, session, "try again");
	const after = await entriesOf(
		world,
		session,
		(all) => JSON.stringify(all).includes("After restart."),
		"after restart",
	);
	assert.match(textOf(after), /refused: automation: [^"]*try again at 20\d\d-/);
	await make(session, "PersonFree", { task: "Person", every: 0, first: epochOf(Date.now() + 3 * MINUTE) });
	await named(world, "PersonFree");
	assert.equal((await listed(world, () => true, "the four")).length, 4);
});
