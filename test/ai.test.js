const test = require("node:test");
const assert = require("node:assert");
const ai = require("../app/ai");

test("the comment comes between 40% and 85% of the track", () =>
{
    for (let i = 0; i < 50; i++)
    {
        const delay = ai.commentDelayMs(100);
        assert.ok(delay >= 40000 && delay <= 85000, String(delay));
    }
});

test("generateComment reports skipped providers only when asked, then falls back", async () =>
{
    const cfg = ai.settings({ AI_PROVIDER: "gemini", AI_FALLBACK: "nope" });
    const report = [];
    const result = await ai.generateComment("Track", "Author", cfg, report);
    assert.strictEqual(result.source, "fallback");
    assert.deepStrictEqual(report, ["gemini: GEMINI_API_KEY is not set, skipped", "nope: unknown provider, skipped"]);
    assert.strictEqual((await ai.generateComment("Track", "Author", cfg)).source, "fallback");
});

test("the admin test announces itself and posts the steps, ignoring AI_ENABLED and the party window", async (t) =>
{
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const sent = [];
    const channel = { send: async payload => sent.push(payload.content) };
    const cfg = ai.settings({ AI_ENABLED: "false", AI_PROVIDER: "gemini" });

    const announcement = ai.scheduleTestComment(channel, "Eye to Eye", "Vaiaphraim", 60, cfg);
    assert.match(announcement, /^Received command to comment on \*\*Eye to Eye\*\* by \*\*Vaiaphraim\*\*, length 1:00\. Will respond after 0:\d\d\.\.\./);
    assert.match(announcement, /AI_ENABLED is off/);
    assert.strictEqual(sent.length, 0);

    t.mock.timers.tick(60 * 1000);
    t.mock.timers.reset();
    await new Promise(resolve => setImmediate(resolve));
    await new Promise(resolve => setImmediate(resolve));
    assert.match(sent[0], /gemini: GEMINI_API_KEY is not set, skipped/);
    assert.match(sent[0], /Test comment via \*\*fallback\*\*/);
    assert.strictEqual(sent.length, 2);
});

test("party comments are only scheduled for tracks up to 3:30", (t) =>
{
    // Sunday 23:30 in Vienna, during the party
    t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: Date.UTC(2026, 11, 6, 22, 30) });
    const before = process.env.AI_ENABLED;
    process.env.AI_ENABLED = "true";
    t.after(() =>
    {
        if (before === undefined) delete process.env.AI_ENABLED;
        else process.env.AI_ENABLED = before;
    });
    const timers = t.mock.method(globalThis, "setTimeout");
    const message = { channel: { id: "c1", send: async () => null } };

    ai.scheduleComment(message, "Long", "Ben", 211);
    assert.strictEqual(timers.mock.callCount(), 0);
    ai.scheduleComment(message, "Fits", "Ben", 210);
    assert.strictEqual(timers.mock.callCount(), 1);
});

test("a waiting comment is posted at once when flushed, and only once", async (t) =>
{
    t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: Date.UTC(2026, 11, 6, 22, 30) });
    const before = { enabled: process.env.AI_ENABLED, provider: process.env.AI_PROVIDER };
    process.env.AI_ENABLED = "true";
    process.env.AI_PROVIDER = "none";
    t.after(() =>
    {
        for (const [key, value] of [["AI_ENABLED", before.enabled], ["AI_PROVIDER", before.provider]])
        {
            if (value === undefined) delete process.env[key];
            else process.env[key] = value;
        }
    });
    const sent = [];
    const message = { channel: { id: "flush", send: async payload => sent.push(payload.content) } };

    ai.scheduleComment(message, "First", "Ben", 200);
    assert.strictEqual(sent.length, 0);
    await Promise.all([ai.flushComment("flush"), ai.flushComment("flush")]);
    assert.strictEqual(sent.length, 1);
    t.mock.timers.tick(200 * 1000);
    await ai.flushComment("flush");
    assert.strictEqual(sent.length, 1);
});

test("the AI is asked at the announcement and the held reply is posted later", async (t) =>
{
    t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: Date.UTC(2026, 11, 6, 22, 30) });
    const keys = ["AI_ENABLED", "AI_PROVIDER", "ANTHROPIC_API_KEY"];
    const before = keys.map(key => [key, process.env[key]]);
    Object.assign(process.env, { AI_ENABLED: "true", AI_PROVIDER: "anthropic", ANTHROPIC_API_KEY: "test-key" });
    t.after(() =>
    {
        for (const [key, value] of before)
        {
            if (value === undefined) delete process.env[key];
            else process.env[key] = value;
        }
    });
    const generate = t.mock.method(ai.PROVIDERS.anthropic, "generate", async () => "Lovely!");
    const sent = [];
    const message = { channel: { id: "early", send: async payload => sent.push(payload.content) } };

    ai.scheduleComment(message, "Song", "Ben", 100);
    assert.strictEqual(generate.mock.callCount(), 1);
    assert.strictEqual(sent.length, 0);
    await ai.flushComment("early");
    assert.deepStrictEqual(sent, ["Lovely!"]);
    assert.strictEqual(generate.mock.callCount(), 1);
});

test("clean removes quotes only when they wrap the whole reply", () =>
{
    const { clean } = require("../app/ai");
    assert.strictEqual(clean("\"Test Track\" by Edi is great."), "\"Test Track\" by Edi is great.");
    assert.strictEqual(clean("I love \"Test Track\""), "I love \"Test Track\"");
    assert.strictEqual(clean("\"Intro\" leads into \"Outro\""), "\"Intro\" leads into \"Outro\"");
    assert.strictEqual(clean("\"What a track, it's great!\""), "What a track, it's great!");
    assert.strictEqual(clean("'What a track, it's great!'"), "What a track, it's great!");
    assert.strictEqual(clean("“Nice one”"), "Nice one");
});
