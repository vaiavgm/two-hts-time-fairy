const { pickLine, resolve } = require("./text-files");
const { isSessionInProgress } = require("../system/session-window");
const { displayName, TRACK_LENGTH_LIMIT_SECS } = require("../system/now-playing");

const PROVIDERS = {
    anthropic: require("./providers/anthropic"),
    openai: require("./providers/openai"),
    gemini: require("./providers/gemini"),
};

const MIN_FRACTION = 0.4;
const MAX_FRACTION = 0.85;
const DISCORD_MAX_LENGTH = 2000;

const pending = new Map();

function settings(env = process.env)
{
    const chain = [env.AI_PROVIDER || "anthropic"]
        .concat((env.AI_FALLBACK || "").split(","))
        .map(s => s.trim().toLowerCase())
        .filter((s, i, arr) => s && arr.indexOf(s) === i);

    return {
        enabled: String(env.AI_ENABLED || "").toLowerCase() === "true",
        chain,
        maxTokens: parseInt(env.AI_MAX_TOKENS, 10) || 150,
        timeoutMs: parseInt(env.AI_TIMEOUT_MS, 10) || 15000,
        system: env.AI_SYSTEM_PROMPT || "",
        promptsFile: resolve(env.AI_PROMPTS_FILE, "prompts.txt"),
        fallbackFile: resolve(env.AI_FALLBACK_FILE, "fallback.txt"),
        env,
    };
}

// Quote marks around a whole reply: opening and closing mark. The same marks inside the reply mean they belong to the text.
const WRAPPING_QUOTES = [["\"", "\""], ["'", "'"], ["“", "”"]];

// A reply without the quotes a model wraps around it, cut to Discord's limit. Quotes are only removed as a pair around the whole reply,
// so a reply that starts with a quoted track name keeps both marks.
// text: reply of a provider or canned line
function clean(text)
{
    let out = String(text || "").trim();
    for (const [open, close] of WRAPPING_QUOTES)
    {
        const inner = out.slice(1, -1);
        // an apostrophe inside a word ("it's") is not a quote mark
        const marks = inner.replace(/(?<=\p{L})'(?=\p{L})/gu, "");
        if (out.length > 1 && out.startsWith(open) && out.endsWith(close) && !marks.includes(open) && !marks.includes(close))
        {
            out = inner.trim();
            break;
        }
    }
    if (out.length > DISCORD_MAX_LENGTH) out = out.slice(0, DISCORD_MAX_LENGTH - 1) + "…";
    return out;
}

async function callProvider(provider, prompt, cfg)
{
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), cfg.timeoutMs);
    try
    {
        return await provider.generate({ prompt, system: cfg.system, maxTokens: cfg.maxTokens, signal: controller.signal, env: cfg.env });
    }
    finally
    {
        clearTimeout(timer);
    }
}

// A comment as { text, source }, from the first provider of the chain that answers, else from the canned fallback; null if neither has text.
// report: optional array; each skipped or failed provider adds a line to it (used by the admin test, normal comments pass none)
async function generateComment(trackName, authorName, cfg = settings(), report = null)
{
    const note = line => { if (report) report.push(line); };
    // for reasons not logged otherwise
    const skip = line =>
    {
        console.error(`[AI] ${line}`);
        note(line);
    };
    const values = { track: trackName, author: authorName };
    const prompt = pickLine(cfg.promptsFile, null, values);

    if (prompt)
    {
        for (const name of cfg.chain)
        {
            const provider = PROVIDERS[name];
            if (!provider)
            {
                skip(`${name}: unknown provider, skipped`);
                continue;
            }
            if (!cfg.env[provider.keyVar])
            {
                skip(`${name}: ${provider.keyVar} is not set, skipped`);
                continue;
            }
            try
            {
                const text = clean(await callProvider(provider, prompt, cfg));
                if (text) return { text, source: name };
                console.error(`[AI] ${name} returned an empty reply.`);
                note(`${name}: empty reply`);
            }
            catch (err)
            {
                // err.cause names the network problem behind a bare "fetch failed"
                const cause = err.cause ? ` (${err.cause.code || err.cause.message})` : "";
                const reason = err.name === "AbortError" ? `timed out after ${cfg.timeoutMs} ms` : `${err.message}${cause}`;
                console.error(`[AI] ${name} failed:`, reason);
                note(`${name} failed: ${reason}`);
            }
        }
    }
    else
    {
        skip(`no prompt in ${cfg.promptsFile}`);
    }

    const canned = pickLine(cfg.fallbackFile, null, values);
    console.error(`[AI] No provider gave a comment, ${canned ? "using a canned fallback line" : `and ${cfg.fallbackFile} has no line`}.`);
    return canned ? { text: clean(canned), source: "fallback" } : null;
}

// Random point between MIN_FRACTION and MAX_FRACTION of the track, in ms.
// durationSecs: track length
function commentDelayMs(durationSecs)
{
    const min = Math.floor(durationSecs * MIN_FRACTION * 1000);
    const max = Math.floor(durationSecs * MAX_FRACTION * 1000);
    return min + Math.floor(Math.random() * Math.max(1, max - min));
}

// "m:ss" for a number of ms
function formatMs(ms)
{
    const secs = Math.round(ms / 1000);
    return `${Math.floor(secs / 60)}:${String(secs % 60).padStart(2, "0")}`;
}

// Admin test (/admin app:ai action:test): comments like during the party, but ignores AI_ENABLED and the session window, and says in
// the channel what it does: the returned announcement first, then which providers failed and where the comment came from.
// Normal comments (scheduleComment) never post these lines. Does not cancel or replace a pending party comment.
// channel: where the comment goes; trackName, authorName: filled into the prompt; durationSecs: track length the delay is taken from
function scheduleTestComment(channel, trackName, authorName, durationSecs, cfg = settings())
{
    const delay = commentDelayMs(durationSecs);
    const send = content => channel.send({ content, allowedMentions: { parse: [] } });

    // asked right away, like party comments
    const report = [];
    const started = Date.now();
    const reply = generateComment(trackName, authorName, cfg, report)
        .then(result => ({ result, seconds: ((Date.now() - started) / 1000).toFixed(1) }))
        .catch(error => ({ error }));

    setTimeout(async () =>
    {
        try
        {
            const { result, seconds, error } = await reply;
            if (error) throw error;
            console.log(`[AI] Test comment for "${trackName}" via ${result ? result.source : "nothing"}.`);
            const lines = report.map(line => `-# ${line}`);
            lines.push(result ? `Test comment via **${result.source}** (${seconds}s):` : `No comment produced (${seconds}s): no provider answered and ${cfg.fallbackFile} has no line.`);
            await send(lines.join("\n").slice(0, 2000));
            if (result) await send(result.text);
        }
        catch (err)
        {
            console.error("[AI] Test comment failed:", err);
            send(`Test comment failed: ${err.message}`).catch(() => null);
        }
    }, delay);

    const chain = cfg.chain.join(" -> ") || "no provider";
    return `Received command to comment on **${displayName(trackName)}** by **${displayName(authorName)}**, length ${formatMs(durationSecs * 1000)}. Will respond after ${formatMs(delay)}...` +
        `\n-# Provider chain: ${chain}, then canned fallback.${cfg.enabled ? "" : " AI_ENABLED is off, so party comments are off; testing anyway."}`;
}

// Posts the channel's waiting comment now instead of at its time; resolves once it is posted (or has failed).
// Resolves at once if nothing is waiting. A comment already being generated is waited for, not sent twice.
// channelId: channel the next track was announced in
function flushComment(channelId)
{
    const entry = pending.get(channelId);
    if (!entry) return Promise.resolve();
    if (!entry.sending) console.log(`[AI] Next track announced early, posting the waiting comment in channel ${channelId} now.`);
    return entry.send();
}

function scheduleComment(message, trackName, authorName, durationSecs)
{
    const cfg = settings();
    const none = reason => console.log(`[AI] No comment queued for "${trackName}" by "${authorName}": ${reason}.`);
    if (!cfg.enabled) return none("AI_ENABLED is not true");
    if (!isSessionInProgress()) return none("outside the party time (Sunday 23:16 to midnight, Vienna)");

    const channelId = message.channel.id;
    // callers flush before announcing the next track; this keeps a waiting comment from being lost if one did not
    flushComment(channelId);
    if (durationSecs > TRACK_LENGTH_LIMIT_SECS) return none(`the track is longer than 3:30 (${durationSecs}s)`);

    const delay = commentDelayMs(durationSecs);

    // The AI is asked right away and the reply kept until it is due, so a slow provider does not delay the post
    const asked = Date.now();
    const reply = generateComment(trackName, authorName, cfg).then(result =>
    {
        if (result) console.log(`[AI] Comment for "${trackName}" is ready (${result.source}, ${((Date.now() - asked) / 1000).toFixed(1)}s).`);
        return result;
    }).catch(err =>
    {
        console.error("[AI] Failed to generate comment:", err);
        return null;
    });

    const post = async () =>
    {
        try
        {
            const result = await reply;
            if (!result) return console.log(`[AI] No comment posted for "${trackName}": nothing to say.`);
            console.log(`[AI] Comment for "${trackName}" via ${result.source}.`);
            await message.channel.send({ content: result.text, allowedMentions: { parse: [] } });
        }
        catch (err)
        {
            console.error("[AI] Failed to post comment:", err);
        }
    };

    const entry = { sending: null };
    entry.send = () =>
    {
        if (!entry.sending)
        {
            clearTimeout(timer);
            entry.sending = post().finally(() =>
            {
                if (pending.get(channelId) === entry) pending.delete(channelId);
            });
        }
        return entry.sending;
    };
    const timer = setTimeout(entry.send, delay);

    pending.set(channelId, entry);
    console.log(`[AI] Comment for "${trackName}" queued, due in ${formatMs(delay)}.`);
}

function logStartup(env = process.env)
{
    const cfg = settings(env);
    if (!cfg.enabled)
    {
        console.log("[AI] Comments disabled (set AI_ENABLED=true to enable).");
        return;
    }
    const parts = cfg.chain.map(name =>
    {
        const provider = PROVIDERS[name];
        if (!provider) return `${name} (unknown provider)`;
        const model = env[`${name.toUpperCase()}_MODEL`] || "default model";
        return `${name} [${model}, key ${env[provider.keyVar] ? "set" : "MISSING"}]`;
    });
    console.log(`[AI] Comments enabled. Provider chain: ${parts.join(" -> ")}, then canned fallback.`);
}

module.exports = { clean, scheduleComment, flushComment, scheduleTestComment, commentDelayMs, generateComment, logStartup, settings, PROVIDERS };
