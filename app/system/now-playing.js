// Reads "Now Playing: Track by Author [m:ss]" posts, typed by people or posted by the Chorus bot, and builds the relay line for 2HTS.
// Names are free text: people may type anything there, emoji and markdown included, so they are never altered and only made safe to show.
// Chorus posts in another server; when the relay is configured, the bot copies each entry into the channels registered in track-channels.js.

const { escapeMarkdown } = require("discord.js");

// The Chorus relay is switched off until Chorus is connected; while false, CHORUS_BOT_ID and CHORUS_CHANNEL_ID are ignored.
const RELAY_ENABLED = false;

// The 3:30 guideline: longer tracks get the length warning and no AI comment
const TRACK_LENGTH_LIMIT_SECS = 210;

// "Now Playing:" opens the message (case does not matter); bold markers around it are allowed
const PREFIX = /^(?:\*\*)?\s*now playing:\s*(?:\*\*)?\s*/i;
// The length in square brackets, [m:ss] (or [h:mm:ss]); spaces inside the brackets are allowed
const LENGTH = /\[\s*(?:(\d+):)?(\d+):(\d{1,2})\s*\]/g;
const BOLD = "**";

// Removes bold markers that belong to the message's formatting, not to the name: a pair wrapping the whole text, or one left over at
// the start or end when bold spans several parts (e.g. "**Track by Author** [3:45]"). Everything else is kept exactly as typed.
// text: a track or author name as typed
function unbold(text)
{
    let out = text.trim();
    while (out.length > 2 * BOLD.length && out.startsWith(BOLD) && out.endsWith(BOLD))
    {
        out = out.slice(BOLD.length, -BOLD.length).trim();
    }
    if (out.split(BOLD).length % 2 === 0)
    {
        // an odd number of markers: drop the unpaired one at an edge
        if (out.startsWith(BOLD)) out = out.slice(BOLD.length).trim();
        else if (out.endsWith(BOLD)) out = out.slice(0, -BOLD.length).trim();
    }
    return out;
}

// Track, author and length from a "Now Playing: Track by Author [m:ss]" message, or null if it does not start that way.
// - The last [m:ss] on the first line is the length; anything after it is ignored.
// - The author is what follows the LAST " by ", so "my track by composer by composer" is track "my track by composer" by "composer".
// - Names are kept as typed (emoji, symbols and markdown included); only bold around the line or a whole name is dropped.
// - Without " by ", author is "" and track is the whole name; either may be "", callers must handle that.
// text: message content
function parseNowPlaying(text)
{
    if (!text) return null;
    const line = String(text).split(/\r?\n/)[0].trim();
    if (!PREFIX.test(line)) return null;

    const rest = line.replace(PREFIX, "");
    const lengths = [...rest.matchAll(LENGTH)];
    if (lengths.length === 0) return null;
    const length = lengths[lengths.length - 1];
    const durationSecs = parseInt(length[1] || "0", 10) * 3600 + parseInt(length[2], 10) * 60 + parseInt(length[3], 10);
    if (!(durationSecs > 0)) return null;

    const name = unbold(rest.slice(0, length.index));
    const split = name.lastIndexOf(" by ");
    if (split === -1) return { track: name, author: "", durationSecs };
    return { track: unbold(name.slice(0, split)), author: unbold(name.slice(split + " by ".length)), durationSecs };
}

// Discord custom emoji (<:name:id>), mentions (<@id>, <#id>, <@&id>) and timestamps (<t:...>): kept whole when a name is shown
const DISCORD_TOKEN = /<(?:a?:\w+:\d+|[@#][!&]?\d+|t:\d+(?::\w)?)>/g;
const MAX_NAME_LENGTH = 100;

// A name as typed, made safe to put into a bot message between ** **: markdown is escaped (so a stray * or _ cannot break the
// formatting) but custom emoji stay intact, very long names are cut, and an empty name becomes the fallback.
// Mentions are kept as text; bot messages are sent with allowedMentions off, so they never ping.
// text: track or author name; fallback: shown instead of an empty name
function displayName(text, fallback = "?")
{
    let name = String(text || "").trim();
    if (!name) return fallback;
    const chars = Array.from(name);
    if (chars.length > MAX_NAME_LENGTH)
    {
        // cut by characters (not UTF-16 units, so emoji are not split), and drop a Discord token the cut broke
        name = chars.slice(0, MAX_NAME_LENGTH).join("").replace(/<[^<>]*$/, "") + "…";
    }
    let out = "";
    let last = 0;
    for (const match of name.matchAll(DISCORD_TOKEN))
    {
        out += escapeMarkdown(name.slice(last, match.index)) + match[0];
        last = match.index + match[0].length;
    }
    return out + escapeMarkdown(name.slice(last));
}

// Why a message that starts like a Now Playing post cannot be read, for the log; null if it is readable or no such post at all.
// text: message content
function rejectReason(text)
{
    const line = String(text || "").split(/\r?\n/)[0].trim();
    if (!PREFIX.test(line) || parseNowPlaying(text)) return null;
    return [...line.matchAll(LENGTH)].length === 0 ? "no [m:ss] length on the first line" : "the length is zero";
}

// "m:ss" for a number of seconds.
// secs: whole seconds
function formatLength(secs)
{
    return `${Math.floor(secs / 60)}:${String(secs % 60).padStart(2, "0")}`;
}

// Seconds from "m:ss", or NaN.
// text: a length like "3:02"
function parseLength(text)
{
    const match = String(text || "").trim().match(/^(\d+):(\d{1,2})$/);
    return match ? parseInt(match[1], 10) * 60 + parseInt(match[2], 10) : NaN;
}

// A Chorus entry as { track, author, durationSecs, round, entry, total }, read from the text line or else from its embed; null for other posts.
// message: a Discord message (content and embeds are read)
function parseChorusEntry(message)
{
    const embed = (message.embeds || [])[0];
    const description = (embed && embed.description) || "";
    const details = description.match(/(\S+) listening party, entry (\d+) of (\d+)/i);
    const extra = details ? { round: details[1], entry: parseInt(details[2], 10), total: parseInt(details[3], 10) } : {};

    const fromText = parseNowPlaying(message.content);
    if (fromText) return { ...fromText, ...extra };
    if (!embed || !embed.title) return null;

    const field = name => ((embed.fields || []).find(f => f.name.toLowerCase() === name) || {}).value;
    const author = (field("artist") || "").trim();
    const durationSecs = parseLength(field("length"));
    if (!author || !(durationSecs > 0)) return null;
    return { track: embed.title.trim(), author, durationSecs, ...extra };
}

// The line posted on 2HTS for a Chorus entry; it keeps the "Now Playing" format people know.
// entry: as returned by parseChorusEntry
function formatRelay(entry)
{
    const line = `Now Playing: **${displayName(entry.track)}** by **${displayName(entry.author)}** [${formatLength(entry.durationSecs)}]`;
    if (!entry.entry) return line;
    const details = [entry.round && displayName(entry.round), `entry ${entry.entry} of ${entry.total}`].filter(Boolean).join(", ");
    return `${line}\n-# ${details}`;
}

// Relay settings from the environment, or null when the relay is switched off or not configured.
// env: environment variables CHORUS_BOT_ID and CHORUS_CHANNEL_ID
// enabled: the code switch, RELAY_ENABLED unless given
function relaySettings(env = process.env, enabled = RELAY_ENABLED)
{
    if (!enabled) return null;
    const botId = (env.CHORUS_BOT_ID || "").trim();
    const sourceChannelId = (env.CHORUS_CHANNEL_ID || "").trim();
    return botId && sourceChannelId ? { botId, sourceChannelId } : null;
}

// True if the message is a Chorus post in the watched channel.
// message: any received message
// relay: as returned by relaySettings, or null
function isChorusPost(message, relay)
{
    return Boolean(relay) && message.author && message.author.id === relay.botId && message.channelId === relay.sourceChannelId;
}

// Remembers announced tracks per channel, so a track copied by hand after the relay (or the other way round) is handled once.
class RecentTracks
{
    constructor()
    {
        this.seen = new Map();
    }

    // Records the track and returns true if one with the same name, author and length was already announced in this channel within that length.
    // channelId: channel the track is announced in
    // track: as returned by parseNowPlaying
    // now: current time in ms
    isRepeat(channelId, track, now = Date.now())
    {
        const key = `${channelId}|${track.track.toLowerCase()}|${track.author.toLowerCase()}|${track.durationSecs}`;
        const until = this.seen.get(key);
        for (const [k, end] of this.seen)
        {
            if (end <= now) this.seen.delete(k);
        }
        if (until && until > now) return true;
        this.seen.set(key, now + track.durationSecs * 1000);
        return false;
    }
}

module.exports = { RELAY_ENABLED, TRACK_LENGTH_LIMIT_SECS, parseNowPlaying, rejectReason, displayName, parseLength, formatLength, parseChorusEntry, formatRelay, relaySettings, isChorusPost, RecentTracks };
