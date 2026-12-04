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
