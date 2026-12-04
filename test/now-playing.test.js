const test = require("node:test");
const assert = require("node:assert");
const np = require("../app/system/now-playing");

// A Chorus post as in the 2HTS657 party: text line plus embed
function chorusPost(content = "Now Playing: Eye to Eye by Vaiaphraim [3:02]")
{
    return {
        author: { id: "chorus" },
        channelId: "source",
        content,
        embeds: [{
            title: "Eye to Eye",
            description: "2HTS657 listening party, entry 2 of 7.\n[Tune in to the stream here!](http://chorus.thasauce.net:8000/compo)",
            fields: [{ name: "Artist", value: "Vaiaphraim" }, { name: "Length", value: "3:02" }],
        }],
    };
}

test("parseNowPlaying reads track, author and length, keeping \" by \" inside the title", () =>
{
    assert.deepStrictEqual(np.parseNowPlaying("**Now Playing:** Stand by Me by Ben [1:05]"), { track: "Stand by Me", author: "Ben", durationSecs: 65 });
    assert.strictEqual(np.parseNowPlaying("Now Playing: no length by Ben"), null);
    assert.strictEqual(np.parseNowPlaying("Starting stream... http://x"), null);
});

test("parseNowPlaying takes the author after the LAST \" by \" and keeps the track name exactly as typed", () =>
{
    assert.deepStrictEqual(np.parseNowPlaying("Now Playing: my track by composer by composer [3:45]"),
        { track: "my track by composer", author: "composer", durationSecs: 225 });
    assert.deepStrictEqual(np.parseNowPlaying("Now Playing: by by by by by [3:45]"), { track: "by by by", author: "by", durationSecs: 225 });
    assert.deepStrictEqual(np.parseNowPlaying("Now Playing: Song by DJ By Night [3:45]"), { track: "Song", author: "DJ By Night", durationSecs: 225 });
});

test("parseNowPlaying accepts the bold variants", () =>
{
    const eye = { track: "Eye to Eye", author: "Vaiaphraim", durationSecs: 182 };
    assert.deepStrictEqual(np.parseNowPlaying("**Now Playing: Eye to Eye by Vaiaphraim [3:02]**"), eye);
    assert.deepStrictEqual(np.parseNowPlaying("**Now Playing:** Eye to Eye by Vaiaphraim [3:02]"), eye);
    assert.deepStrictEqual(np.parseNowPlaying("**Now Playing: Eye to Eye by Vaiaphraim** [3:02]"), eye);
    assert.deepStrictEqual(np.parseNowPlaying("Now Playing: **Eye to Eye** by **Vaiaphraim** [3:02]"), eye);
    assert.deepStrictEqual(np.parseNowPlaying("now playing: Eye to Eye by Vaiaphraim [ 03:02 ]"), eye);
});

test("parseNowPlaying keeps garbage, emotes and markdown in names", () =>
{
    assert.deepStrictEqual(np.parseNowPlaying("Now Playing: 🔥💀 <:pog:123456> __x__ *y by <a:dance_cat:42> ~~me~~ [1:00]"),
        { track: "🔥💀 <:pog:123456> __x__ *y", author: "<a:dance_cat:42> ~~me~~", durationSecs: 60 });
    assert.deepStrictEqual(np.parseNowPlaying("Now Playing: [1:00] remix [2:00] by Ben [3:45] lol"), { track: "[1:00] remix [2:00]", author: "Ben", durationSecs: 225 });
    assert.deepStrictEqual(np.parseNowPlaying("Now Playing: no author [1:05]"), { track: "no author", author: "", durationSecs: 65 });
    assert.deepStrictEqual(np.parseNowPlaying("Now Playing:  by  [1:05]"), { track: "by", author: "", durationSecs: 65 });
    assert.deepStrictEqual(np.parseNowPlaying("Now Playing: Long one by Ben [1:02:03]"), { track: "Long one", author: "Ben", durationSecs: 3723 });
});

test("parseNowPlaying ignores other messages", () =>
{
    assert.strictEqual(np.parseNowPlaying("I am now playing a game [3:00]"), null);
    assert.strictEqual(np.parseNowPlaying("Now Playing: Song by Ben 3:45"), null);
    assert.strictEqual(np.parseNowPlaying("Now Playing: zero by Ben [0:00]"), null);
    assert.strictEqual(np.parseNowPlaying("hi\nNow Playing: Song by Ben [3:45]"), null);
    assert.strictEqual(np.parseNowPlaying(""), null);
});

test("displayName escapes markdown but keeps emoji and mentions whole, cuts long names and fills empty ones", () =>
{
    assert.strictEqual(np.displayName("**bold** _x_"), "\\*\\*bold\\*\\* \\_x\\_");
    assert.strictEqual(np.displayName("<a:dance_cat:42> me_me <@123>"), "<a:dance_cat:42> me\\_me <@123>");
    assert.strictEqual(np.displayName("   "), "?");
    assert.strictEqual(np.displayName("", "someone"), "someone");
    const long = np.displayName("🔥".repeat(150));
    assert.strictEqual(Array.from(long).length, 101);
    assert.ok(!np.displayName("a".repeat(95) + "<:pog:123456>").includes("<:po"), "a cut emoji is dropped");
});

test("parseChorusEntry adds round and entry number from the embed", () =>
{
    assert.deepStrictEqual(np.parseChorusEntry(chorusPost()),
        { track: "Eye to Eye", author: "Vaiaphraim", durationSecs: 182, round: "2HTS657", entry: 2, total: 7 });
});

test("parseChorusEntry falls back to the embed when the text line is missing", () =>
{
    const entry = np.parseChorusEntry(chorusPost(""));
    assert.strictEqual(entry.track, "Eye to Eye");
    assert.strictEqual(entry.durationSecs, 182);
});

test("parseChorusEntry ignores Chorus's other posts", () =>
{
    assert.strictEqual(np.parseChorusEntry({ content: "Downloading 2HTS657 songs... done!", embeds: [] }), null);
});

test("formatRelay keeps the Now Playing line and adds the entry below it", () =>
{
    const text = np.formatRelay(np.parseChorusEntry(chorusPost()));
    assert.strictEqual(text, "Now Playing: **Eye to Eye** by **Vaiaphraim** [3:02]\n-# 2HTS657, entry 2 of 7");
    assert.deepStrictEqual(np.parseNowPlaying(text), { track: "Eye to Eye", author: "Vaiaphraim", durationSecs: 182 });
});

test("formatRelay escapes markdown in names", () =>
{
    assert.ok(np.formatRelay({ track: "a_b_", author: "*x*", durationSecs: 61 }).includes("a\\_b\\_"));
});

test("the relay is off while switched off in code, even with both IDs set", () =>
{
    assert.strictEqual(np.RELAY_ENABLED, false);
    assert.strictEqual(np.relaySettings({ CHORUS_BOT_ID: "chorus", CHORUS_CHANNEL_ID: "source" }), null);
});

test("the relay is on only with both IDs and only reacts to Chorus in the watched channel", () =>
{
    assert.strictEqual(np.relaySettings({ CHORUS_BOT_ID: "chorus" }, true), null);
    const relay = np.relaySettings({ CHORUS_BOT_ID: "chorus", CHORUS_CHANNEL_ID: "source" }, true);
    assert.ok(np.isChorusPost(chorusPost(), relay));
    assert.ok(!np.isChorusPost({ ...chorusPost(), channelId: "elsewhere" }, relay));
    assert.ok(!np.isChorusPost({ ...chorusPost(), author: { id: "someone" } }, relay));
    assert.ok(!np.isChorusPost(chorusPost(), null));
});

test("a track announced twice in a channel within its length is a repeat, later or elsewhere it is not", () =>
{
    const recent = new np.RecentTracks();
    const track = { track: "Eye to Eye", author: "Vaiaphraim", durationSecs: 182 };
    assert.strictEqual(recent.isRepeat("c1", track, 0), false);
    assert.strictEqual(recent.isRepeat("c1", { ...track, track: "eye to eye" }, 60 * 1000), true);
    assert.strictEqual(recent.isRepeat("c2", track, 60 * 1000), false);
    assert.strictEqual(recent.isRepeat("c1", { ...track, durationSecs: 10 }, 60 * 1000), false, "another length");
    assert.strictEqual(recent.isRepeat("c1", { ...track, author: "Ben" }, 60 * 1000), false, "another author");
    assert.strictEqual(recent.isRepeat("c1", { ...track, track: "Other" }, 60 * 1000), false, "another name");
    assert.strictEqual(recent.isRepeat("c1", track, 183 * 1000), false);
});

test("rejectReason explains unreadable Now Playing posts and stays out of everything else", () =>
{
    assert.match(np.rejectReason("Now Playing: Song by Ben 3:45"), /no \[m:ss\] length/);
    assert.match(np.rejectReason("**Now Playing: Song by Ben [0:00]**"), /zero/);
    assert.strictEqual(np.rejectReason("Now Playing: Song by Ben [3:45]"), null);
    assert.strictEqual(np.rejectReason("hello"), null);
});
