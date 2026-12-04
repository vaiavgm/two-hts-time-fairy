const { InteractionContextType, MessageFlags, SlashCommandBuilder } = require("discord.js");
const { canControlGames, isAdmin } = require("../system/auth");
const { GAME_APPS, GAME_ACTIONS, runGameAction } = require("../system/game-admin");
const slash_functions = require("../system/slash-commands");
const { relaySettings, parseLength } = require("../system/now-playing");
const { scheduleTestComment } = require("../ai");
const trackChannels = require("../system/track-channels");

// One /admin command: pick an app, then an action from the list for that app, then only the options that action reads.
// Games get host actions, nowplaying registers channels for track posts, ai tests the track comments, the other modules get their slash command switched per server.

const SLASH_MODULES = ["time", "tarot", "dice", "randomgif", "reactionrole"];

const SLASH_ACTIONS = [
    { name: "activate", description: "Add this module's slash command to this server", required: ["confirm"] },
    { name: "deactivate", description: "Remove this module's slash command from this server", required: ["confirm"] },
];

const NOWPLAYING_ACTIONS = [
    { name: "register", description: "Post Chorus entries, length warnings and AI comments in this channel" },
    { name: "unregister", description: "Stop all Now Playing posts in this channel" },
    { name: "channels", description: "List this server's registered Now Playing channels" },
];

const AI_ACTIONS = [
    { name: "test", description: "Comment on a track in this channel now, outside the party too, and show each step", options: ["track", "author", "length"] },
];

// Used by ai test when the options are left empty
const TEST_TRACK = "Test Track";
const TEST_LENGTH = "1:00";

const APPS = [
    ...GAME_APPS.map(name => ({ name, kind: "game", label: `${name} (game host controls)`, actions: GAME_ACTIONS })),
    { name: "nowplaying", kind: "nowplaying", label: "nowplaying (channels for Chorus entries and track comments)", actions: NOWPLAYING_ACTIONS },
    { name: "ai", kind: "ai", label: "ai (test the AI track comments)", actions: AI_ACTIONS },
    ...SLASH_MODULES.map(name => ({ name, kind: "slash", label: `${name} (slash command on/off)`, actions: SLASH_ACTIONS })),
];

const OPTION_NAMES = ["minutes", "sources", "user", "confirm", "track", "author", "length"];

const MAX_CHOICES = 25;
const MAX_CHOICE_LENGTH = 100;

const data = new SlashCommandBuilder().setName("admin").setDescription("Admin commands for the bot and its minigames.")
    .setContexts(InteractionContextType.Guild)
    .addStringOption(o => o.setName("app").setDescription("What to control").setRequired(true)
        .addChoices(...APPS.map(app => ({ name: app.label, value: app.name }))))
    .addStringOption(o => o.setName("action").setDescription("What to do (the list shows the actions of the chosen app)")
        .setRequired(true).setAutocomplete(true))
    .addIntegerOption(o => o.setName("minutes").setDescription("start: time limit in minutes (1-60). Empty: no limit")
        .setMinValue(1).setMaxValue(60))
    .addBooleanOption(o => o.setName("sources").setDescription("list: also name the players whose words make up each theme"))
    .addUserOption(o => o.setName("user").setDescription("kick: the player to remove"))
    .addBooleanOption(o => o.setName("confirm").setDescription("activate / deactivate: set to True to confirm"))
    .addStringOption(o => o.setName("track").setDescription(`ai test: track name. Empty: ${TEST_TRACK}`).setMaxLength(100))
    .addStringOption(o => o.setName("author").setDescription("ai test: author name. Empty: your name").setMaxLength(100))
    .addStringOption(o => o.setName("length").setDescription(`ai test: track length as m:ss, the comment comes at 40-85% of it. Empty: ${TEST_LENGTH}`).setMaxLength(10));

// The app with this name, or undefined.
// name: value of the app option
function findApp(name)
{
    return APPS.find(app => app.name === name);
}

// Autocomplete choices for the action option: the chosen app's actions (all actions before an app is chosen), filtered by the typed text.
// appName: value of the app option, or null
// typed: what the user typed into the action option so far
function suggestActions(appName, typed = "")
{
    const app = findApp(appName);
    const actions = app ? app.actions : [...GAME_ACTIONS, ...NOWPLAYING_ACTIONS, ...AI_ACTIONS, ...SLASH_ACTIONS];
    const needle = typed.trim().toLowerCase();
    return actions
        .filter(action => !needle || action.name.includes(needle) || action.description.toLowerCase().includes(needle))
        .slice(0, MAX_CHOICES)
        .map(action => ({ name: `${action.name}: ${action.description}`.slice(0, MAX_CHOICE_LENGTH), value: action.name }));
}

// Which options an action is missing and which given options it does not read.
// action: entry of GAME_ACTIONS or SLASH_ACTIONS
// options: the interaction's options
function checkOptions(action, options)
{
    const required = action.required || [];
    const used = [...(action.options || []), ...required];
    const given = name => options.get(name) !== null && options.get(name) !== undefined;
    return {
        missing: required.filter(name => name === "confirm" ? options.getBoolean("confirm") !== true : !given(name)),
        ignored: OPTION_NAMES.filter(name => given(name) && !used.includes(name)),
    };
}

// Reply text for missing options.
// actionName: the action that needs them
// missing: names of the missing options
function missingText(actionName, missing)
{
    return missing.map(name => name === "confirm"
        ? `\`${actionName}\` needs \`confirm:True\`.`
        : `\`${actionName}\` needs the \`${name}\` option.`).join("\n");
}

// Runs a nowplaying action in the interaction's channel and returns the reply text; register and unregister save the channel list.
// action: "register", "unregister" or "channels"
async function runNowPlayingAction(interaction, action, store = trackChannels.defaultStore)
{
    const here = `<#${interaction.channelId}>`;
    if (action === "channels")
    {
        const ids = store.list(interaction.guildId);
        return ids.length ? `Now Playing channels on this server: ${ids.map(id => `<#${id}>`).join(", ")}` : "No Now Playing channel is registered on this server.";
    }
    if (action === "unregister")
    {
        return await store.remove(interaction.channelId) ? `${here} no longer gets Now Playing posts.` : `${here} was not registered.`;
    }
    if (!await store.add(interaction.channelId, interaction.guildId)) return `${here} is already registered.`;
    const relayNote = relaySettings() ? "" : "\n-# The Chorus relay is not set up on this bot, so only Now Playing posts typed here are handled.";
    return `${here} now gets Chorus entries, the 3:30 length warning and AI comments during the party.${relayNote}`;
}

// Starts an AI test comment in the interaction's channel and returns the announcement, or an error text for a bad length.
// schedule: replaced in tests
function runAiAction(interaction, schedule = scheduleTestComment)
{
    const options = interaction.options;
    const lengthText = options.getString("length") || TEST_LENGTH;
    const durationSecs = parseLength(lengthText);
    if (!(durationSecs > 0)) return `\`${lengthText}\` is no track length. Use m:ss, e.g. \`3:45\`.`;
    const track = (options.getString("track") || "").trim() || TEST_TRACK;
    const author = (options.getString("author") || "").trim() || (interaction.member && interaction.member.displayName) || interaction.user.username;
    return schedule(interaction.channel, track, author, durationSecs);
}

module.exports = {
    data,
    runNowPlayingAction,
    runAiAction,
    suggestActions,
    checkOptions,

    async autocomplete(interaction)
    {
        const focused = interaction.options.getFocused(true);
        if (focused.name !== "action")
        {
            await interaction.respond([]);
            return;
        }
        await interaction.respond(suggestActions(interaction.options.getString("app"), focused.value));
    },

    async execute(interaction, user, commands)
    {
        const ephemeral = content => interaction.reply({ content, flags: MessageFlags.Ephemeral });
        const appName = interaction.options.getString("app");
        const actionName = interaction.options.getString("action");
        const app = findApp(appName);
        if (!app)
        {
            await ephemeral(`Unknown app **${appName}**.`);
            return;
        }

        // Game actions are open to moderators too; everything else is for bot admins only
        const allowed = app.kind === "game" ? canControlGames(user, interaction.member) : isAdmin(user);
        if (!allowed)
        {
            console.log(`[ADMIN] Denied ${user.username} (ID ${user.id})`);
            await ephemeral("Admin rights required.");
            return;
        }

        const action = app.actions.find(a => a.name === actionName);
        if (!action)
        {
            await ephemeral(`**${app.name}** has no action \`${actionName}\`. Choose one of: ${app.actions.map(a => `\`${a.name}\``).join(", ")}.`);
            return;
        }

        const { missing, ignored } = checkOptions(action, interaction.options);
        if (missing.length)
        {
            await ephemeral(missingText(action.name, missing));
            return;
        }

        console.log(`[ADMIN] ${user.username} (ID ${user.id}) executing [${app.name} ${action.name}]`);

        // Some actions (e.g. handing out gendom3 themes) take longer than the 3 seconds Discord allows for a first reply
        await interaction.deferReply();

        let result;
        if (app.kind === "game")
        {
            result = await runGameAction(interaction, commands, app.name, action.name);
        }
        else if (app.kind === "nowplaying")
        {
            result = await runNowPlayingAction(interaction, action.name);
        }
        else if (app.kind === "ai")
        {
            result = runAiAction(interaction);
        }
        else if (action.name === "activate")
        {
            result = await slash_functions.addCommandsToGuild(interaction, app.name);
        }
        else
        {
            result = await slash_functions.removeCommandsFromGuild(interaction, app.name);
        }

        const [reply, ...followUps] = [].concat(result);
        await interaction.editReply(reply);
        for (const followUp of followUps)
        {
            await interaction.followUp(followUp);
        }
        if (ignored.length)
        {
            await interaction.followUp({ content: `Ignored for \`${action.name}\`: ${ignored.map(n => `\`${n}\``).join(", ")}.`, flags: MessageFlags.Ephemeral });
        }
    },
};
