// Bot invitation link: https://discord.com/api/oauth2/authorize?client_id=881164920673165333&permissions=268553280&scope=bot%20applications.commands
// Testing bot invite : https://discord.com/api/oauth2/authorize?client_id=888106813789200405&permissions=268553280&scope=bot%20applications.commands
// permissions=268553280 is the minimum the bot needs: View Channels, Send Messages, Embed Links, Attach Files,
// Add Reactions, Read Message History, Manage Roles (for /reactionrole; the bot's role must sit above the roles it hands out).

// ==========================================
// 1. GLOBAL ERROR HANDLING
// ==========================================
// A stray error (e.g. one failed command) must not take the whole bot down: log it and keep running.
// Only a burst of errors in a short time suggests the bot is stuck in a broken state, so only then
// exit and let the host restart it (turn on automatic restarts after a crash in the host's panel).
const ERROR_BURST_LIMIT = 10;
const ERROR_BURST_WINDOW_MS = 60 * 1000;
let recentErrorTimes = [];

// Every start opens a new Discord gateway session and Discord limits how many a bot may open per day. So a
// fatal exit waits first: a host that restarts the bot at once can then not loop through hundreds of sessions.
const RESTART_DELAY_MS = 15 * 1000;
// Closing the Discord connection should take a moment; never hang on it when asked to stop
const SHUTDOWN_TIMEOUT_MS = 5 * 1000;
let exitScheduled = false;
let shuttingDown = false;

// Closes the Discord connection and exits
async function shutdown(exitCode)
{
    if (shuttingDown) return;
    shuttingDown = true;

    const forceExit = setTimeout(() => process.exit(exitCode), SHUTDOWN_TIMEOUT_MS);
    try
    {
        await client.destroy();
    }
    catch (error)
    {
        console.error("[WARN] Error while closing the Discord connection:", error);
    }
    clearTimeout(forceExit);
    process.exit(exitCode);
}

// The bot stays up and keeps answering during the delay
function exitAfterDelay(reason)
{
    if (exitScheduled) return;
    exitScheduled = true;
    console.error(`[FATAL] ${reason} Exiting in ${RESTART_DELAY_MS / 1000}s so the host can restart the bot.`);
    setTimeout(() => shutdown(1), RESTART_DELAY_MS);
}

function noteUnexpectedError(kind, error)
{
    console.error(`[ERROR] ${kind}:`, error);

    const now = Date.now();
    recentErrorTimes = recentErrorTimes.filter(t => now - t < ERROR_BURST_WINDOW_MS);
    recentErrorTimes.push(now);

    if (recentErrorTimes.length >= ERROR_BURST_LIMIT)
    {
        exitAfterDelay(`${ERROR_BURST_LIMIT} unexpected errors within ${ERROR_BURST_WINDOW_MS / 1000}s.`);
    }
}

process.on("unhandledRejection", (reason) => noteUnexpectedError("Unhandled rejection", reason));
process.on("uncaughtException", (error) => noteUnexpectedError("Uncaught exception", error));

// Load .env before any module, so settings read when a module loads (e.g. DATA_DIR) come from it
require("dotenv").config();

const path = require("path");
const fs = require("fs");

// Native v14 Import structure
const { Client, GatewayIntentBits, ActivityType, Events, DiscordjsErrorCodes, MessageFlags } = require("discord.js");
const { isTrackReporter } = require("./system/auth");
const { RELAY_ENABLED, TRACK_LENGTH_LIMIT_SECS, parseNowPlaying, rejectReason, displayName, parseChorusEntry, formatRelay, relaySettings, isChorusPost, RecentTracks } = require("./system/now-playing");
const trackChannels = require("./system/track-channels").defaultStore;
const { scheduleComment, flushComment, logStartup } = require("./ai");
const { syncAllOnStartup } = require("./system/command-registry");
const { rememberDeployedCommit } = require("./modules/version");
const client = new Client({
    intents: [
        GatewayIntentBits.Guilds,
        GatewayIntentBits.GuildMessages,
        // Critical for message text reading in v14
        GatewayIntentBits.MessageContent,
    ],
});

// ==========================================
// 2. TOKEN & INITIALIZATION CONFIG
// ==========================================
const local_testing = ["yes", "true", "1", "on"].includes((process.env.TESTING || "").trim().toLowerCase());
let temp_token;
const localDate = new Date().toLocaleString("en-US", { timeZone: "Europe/Vienna" });

if (local_testing)
{
    temp_token = process.env.FAKE_TOKEN;
    console.log(`${localDate} [INFO] Launching fake bot. Remove 'TESTING=yes', to use production build.`);
}
else
{
    temp_token = process.env.DISCORD_TOKEN;
    console.log(`${localDate} [INFO] Launching 2HTS Time Fairy...`);
}

const token = temp_token;

// ==========================================
// 3. COMMAND LOADER ROUTINE
// ==========================================
client.commands = new Map();
const commandsPath = path.join(__dirname, "modules");

try
{
    if (fs.existsSync(commandsPath))
    {
        const commandFiles = fs.readdirSync(commandsPath).filter(file => file.endsWith(".js"));

        for (const file of commandFiles)
        {
            const filePath = path.join(commandsPath, file);

            // Load each module on its own, so one broken module (e.g. a native dependency
            // failing to load) only disables itself instead of every module after it.
            try
            {
                const command = require(filePath);

                if ("data" in command && "execute" in command)
                {
                    client.commands.set(command.data.name, command);
                }
                else
                {
                    console.log(`[WARNING] The command at ${filePath} is missing a required "data" or "execute" property.`);
                }
            }
            catch (moduleError)
            {
                console.error(`[ERROR] Failed to load command module ${file}, skipping it:`, moduleError);
            }
        }
    }
    else
    {
        console.log(`[WARNING] Modules directory not found at ${commandsPath}`);
    }
}
catch (error)
{
    console.error("[CRITICAL] Failed to load command modules:", error);
}

// Fixed: Swapped once("ready") to once(Events.ClientReady) to eliminate the deprecation warning
client.once(Events.ClientReady, () =>
{
    try
    {
        if (client.user)
        {
            client.user.setActivity("/time", { type: ActivityType.Watching });
        }
        console.log("[INFO] Bot is ready! Hello :)");
        logStartup();
        console.log(chorusRelay
            ? `[CHORUS] Relaying Chorus (${chorusRelay.botId}) from channel ${chorusRelay.sourceChannelId} to ${trackChannels.list().length} registered channel(s).`
            : `[CHORUS] Relay off${RELAY_ENABLED ? " (set CHORUS_BOT_ID and CHORUS_CHANNEL_ID to turn it on)" : " (switched off in app/system/now-playing.js until Chorus is connected)"}. ${trackChannels.list().length} channel(s) registered for Now Playing posts.`);
        rememberDeployedCommit();
        console.log(`[INFO] Installed in ${client.guilds.cache.size} server(s): ${client.guilds.cache.map(g => `${g.name} (${g.id})`).join(", ") || "none"}`);
        // Make every server's slash commands match what should exist (game commands only exist while a round runs)
        syncAllOnStartup(client).catch(err => console.error("Slash command sync failed:", err));
    }
    catch (err)
    {
        console.error("Error inside ready event listener:", err);
    }
});

// ==========================================
// 4. SAFE INTERACTION HANDLER
// ==========================================
client.on(Events.InteractionCreate, async interaction =>
{
    // Button clicks go to the module whose name prefixes the button's customId (e.g. "reactionrole:REAPER")
    if (interaction.isButton())
    {
        try
        {
            const owner = interaction.customId.split(":")[0];
            const command = interaction.client.commands.get(owner);
            if (command && typeof command.handleButton === "function")
            {
                await command.handleButton(interaction);
            }
        }
        catch (error)
        {
            console.error(`Error handling button ${interaction.customId}:`, error);
            interaction.reply({ content: "Something went wrong with that button.", flags: MessageFlags.Ephemeral }).catch(() => null);
        }
        return;
    }

    // Suggestions while typing an option, e.g. the actions of the app chosen in /admin
    if (interaction.isAutocomplete())
    {
        try
        {
            const command = interaction.client.commands.get(interaction.commandName);
            if (command && typeof command.autocomplete === "function")
            {
                await command.autocomplete(interaction);
            }
        }
        catch (error)
        {
            console.error(`Error autocompleting ${interaction.commandName}:`, error);
        }
        return;
    }

    if (!interaction.isChatInputCommand()) return;

    try
    {
        const user = interaction.user;
        const command = interaction.client.commands.get(interaction.commandName);

        if (!command)
        {
            console.error(`No command matching ${interaction.commandName} was found.`);
            return;
        }

        await command.execute(interaction, user, client.commands);
    }
    catch (error)
    {
        console.error(`Error executing command ${interaction.commandName}:`, error);

        const replyPayload = { content: "There was an error while executing this command!", flags: MessageFlags.Ephemeral };
        try
        {
            if (interaction.replied || interaction.deferred)
            {
                await interaction.followUp(replyPayload);
            }
            else
            {
                await interaction.reply(replyPayload);
            }
        }
        catch (msgError)
        {
            console.error("Failed to send error reply back to Discord channel:", msgError);
        }
    }
});

// ==========================================
// 5. "NOW PLAYING" POSTS
// ==========================================
// Tracks come from people posting "Now Playing: Track by Author [m:ss]", or from the Chorus bot in its own server (when CHORUS_* is set).
// The bot only ever posts in channels registered with /admin app:nowplaying action:register. A track announced both ways is handled once.
const AI_NAME_LIMIT = 200;
const chorusRelay = relaySettings();
const recentTracks = new RecentTracks();
// channel ID -> promise of the latest track handled there
const channelQueues = new Map();

// Handles an announced track in the message's channel, in this order: posts the previous track's AI comment if it is still waiting,
// then the 3:30 length warning if the track is too long, else schedules its AI comment. Tracks of one channel are handled one after another.
// message: the "Now Playing" message the replies go next to
// track: as returned by parseNowPlaying
function handleTrack(message, track)
{
    if (recentTracks.isRepeat(message.channel.id, track))
    {
        console.log(`[INFO] No response to "${track.track}" by "${track.author}": same name, author and length already announced in this channel (duplicate).`);
        return;
    }

    console.log(`Now Playing: "${track.track}" by "${track.author}" [${track.durationSecs}s]`);
    // names go into the AI prompt as typed, only capped so a pasted wall of text cannot blow up the prompt
    const cap = name => Array.from(name).slice(0, AI_NAME_LIMIT).join("");

    const channelId = message.channel.id;
    const next = (channelQueues.get(channelId) || Promise.resolve()).then(async () =>
    {
        await flushComment(channelId);
        if (track.durationSecs > TRACK_LENGTH_LIMIT_SECS) await sendLengthWarning(message.channel, track);
        scheduleComment(message, cap(track.track) || "this track", cap(track.author) || "the artist", track.durationSecs);
    }).catch(err => console.error("Error handling Now Playing track:", err));
    channelQueues.set(channelId, next);
}

// Posts the 3:30 guideline reminder, a second after the announcement; a failed send is only logged.
// channel: where the track was announced; track: as returned by parseNowPlaying
async function sendLengthWarning(channel, track)
{
    const secsExceeded = track.durationSecs - TRACK_LENGTH_LIMIT_SECS;
    await new Promise(resolve => setTimeout(resolve, 1000));
    await channel.send({
        content: `Hi${track.author ? ` **${displayName(track.author)}**` : ""}, please kindly respect the 3 minutes 30 seconds guideline. As it is customary, ${secsExceeded} seconds were deducted from your remaining lifetime.`,
        allowedMentions: { parse: [] },
    }).catch(err => console.error("Error sending guideline warning message:", err));
}

// Copies a Chorus entry into every registered channel and handles it there; nothing is sent in Chorus's own channel.
async function relayChorusPost(message)
{
    const entry = parseChorusEntry(message);
    if (!entry) return;
    for (const channelId of trackChannels.list())
    {
        if (channelId === message.channelId) continue;
        try
        {
            const target = await client.channels.fetch(channelId);
            if (!target || !target.isTextBased()) throw new Error("not a text channel");
            const relayed = await target.send({ content: formatRelay(entry), allowedMentions: { parse: [] } });
            handleTrack(relayed, entry);
        }
        catch (error)
        {
            console.error(`[CHORUS] Could not post in registered channel ${channelId}:`, error.message);
        }
    }
}

client.on(Events.MessageCreate, function(message)
{
    try
    {
        if (!message || !message.author) return;

        if (isChorusPost(message, chorusRelay))
        {
            relayChorusPost(message).catch(err => console.error("[CHORUS] Could not relay the post:", err));
            return;
        }

        // the bot's own posts (e.g. relayed entries) are handled where they are sent
        if (client.user && message.author.id === client.user.id) return;

        const track = parseNowPlaying(message.content);
        const rejected = track ? null : rejectReason(message.content);
        if (!track && !rejected) return;

        // From here on the post looks like a Now Playing post, so staying quiet gets a reason in the log
        let reason = rejected;
        if (message.author.bot) reason = "posted by a bot";
        else if (!isTrackReporter(message.author)) reason = "the poster is not a track reporter (app/system/auth.js)";
        else if (!trackChannels.has(message.channelId)) reason = "the channel is not registered (/admin app:nowplaying action:register)";
        if (reason)
        {
            console.log(`[INFO] No response to Now Playing from ${message.author.username} in channel ${message.channelId}: ${reason}.`);
            return;
        }
        handleTrack(message, track);
    }
    catch (err)
    {
        console.error("Error parsing messageCreate event safely:", err);
    }
});

// ==========================================
// 6. DISCORD NETWORK CONNECTION LISTENERS
// ==========================================
client.on(Events.Error, (error) =>
{
    console.error("Discord client encountered a network connectivity error:", error);
});

// discord.js reconnects on its own after a dropped connection; these logs just make that visible.
// Reconnecting / resumed are chatty, so they only show with LOG_SHARDS=yes in .env.
const log_shards = ["yes", "true", "1", "on"].includes((process.env.LOG_SHARDS || "").trim().toLowerCase());
client.on(Events.ShardDisconnect, (event, shardId) => console.warn(`[WARN] Shard ${shardId} disconnected (code ${event.code}), discord.js will reconnect.`));
if (log_shards) client.on(Events.ShardReconnecting, (shardId) => console.log(`[INFO] Shard ${shardId} reconnecting...`));
if (log_shards) client.on(Events.ShardResume, (shardId) => console.log(`[INFO] Shard ${shardId} resumed.`));
client.on(Events.ShardError, (error, shardId) => console.error(`[WARN] Shard ${shardId} error:`, error));

// The session can no longer be recovered by discord.js, so a fresh start is the only way back.
client.on(Events.Invalidated, () => exitAfterDelay("Discord session was invalidated."));

// A stop or restart from the host's panel (SIGTERM) or Ctrl+C (SIGINT): leave cleanly. A second signal exits at once.
for (const signal of ["SIGTERM", "SIGINT"])
{
    process.on(signal, () =>
    {
        if (shuttingDown) process.exit(1);
        console.log(`[INFO] ${signal} received, shutting down.`);
        shutdown(0);
    });
}

// ==========================================
// 7. LOGIN
// ==========================================
const LOGIN_RETRY_MS = 30 * 1000;
// Retrying cannot fix these: they need a config change, so fail loudly instead of looping forever.
const UNRECOVERABLE_LOGIN_ERRORS = [DiscordjsErrorCodes.TokenInvalid, DiscordjsErrorCodes.TokenMissing, DiscordjsErrorCodes.DisallowedIntents];

async function connect()
{
    for (;;)
    {
        try
        {
            await client.login(token);
            return;
        }
        catch (err)
        {
            if (UNRECOVERABLE_LOGIN_ERRORS.includes(err.code))
            {
                console.error("Discord login failed:", err);
                exitAfterDelay("Discord login cannot succeed with the current configuration (check the token and the enabled intents).");
                return;
            }

            // e.g. a temporary network or Discord outage at startup: keep trying instead of staying offline
            console.error(`Discord login failed, retrying in ${LOGIN_RETRY_MS / 1000}s:`, err);
            await new Promise(resolve => setTimeout(resolve, LOGIN_RETRY_MS));
        }
    }
}

connect();
