import { BunHttpClient, BunSocket } from "@effect/platform-bun";
import {
  Cache,
  Config,
  Context,
  Duration,
  Effect,
  Exit,
  Layer,
  Option,
  Redacted,
  Ref,
  Schema,
  Stream,
  SubscriptionRef,
} from "effect";
import {
  Discord as DiscordApi,
  DiscordConfig,
  DiscordREST,
  Intents,
} from "dfx";
import {
  DiscordGateway,
  DiscordIxLive,
  InteractionsRegistry,
  SendEvent,
} from "dfx/gateway";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import { Database } from "../database/index.ts";
import { GameAdapters } from "../game/game-adapters/index.ts";
import { PollingState } from "../polling/state.ts";
import { Rso } from "../rso/index.ts";
import { commands } from "./commands.ts";
import { devCommands } from "./dev-commands.ts";
import {
  matchEmbed,
  matchSummary,
  type MatchReport,
  type RankEmojis,
} from "./embed.ts";
import { MatchCard } from "./match-card.tsx";
import { provisionRankEmojis } from "./rank-emojis.ts";

export class DiscordError extends Schema.TaggedError<DiscordError>()(
  "DiscordError",
  { operation: Schema.String, cause: Schema.Defect() },
) {}

export interface ReportTarget {
  readonly guildId: string;
  readonly channelId: string;
}

export class Discord extends Context.Service<
  Discord,
  {
    readonly notifyMatch: (
      target: ReportTarget,
      report: MatchReport,
    ) => Effect.Effect<void, DiscordError>;
    // the bot's name, and the link that adds it to a server. Its id is also
    // the OAuth client id the website signs people in with.
    readonly application: {
      readonly id: string;
      readonly name: string;
      readonly inviteUrl: string;
    };
    // a server's name and icon, for the website; none if the bot can't see it
    readonly getServer: (guildId: string) => Effect.Effect<
      Option.Option<{
        readonly name: string;
        readonly iconUrl: string | undefined;
      }>
    >;
    // a user's profile picture, for the website; Discord's default one for
    // anyone it can't look up
    readonly getAvatarUrl: (discordUserId: string) => Effect.Effect<string>;
  }
>()("app/Discord") {}

// the picture Discord shows someone who hasn't set one, picked from their id
export const defaultAvatarUrl = (discordUserId: string) =>
  `https://cdn.discordapp.com/embed/avatars/${/^\d+$/.test(discordUserId) ? (BigInt(discordUserId) >> 22n) % 6n : 0}.png`;

// what posting a report takes: seeing the channel, sending, the card as an
// attachment or the embed it falls back to, and rank emojis
const reportPermissions =
  DiscordApi.Permissions.ViewChannel |
  DiscordApi.Permissions.SendMessages |
  DiscordApi.Permissions.EmbedLinks |
  DiscordApi.Permissions.AttachFiles |
  DiscordApi.Permissions.UseExternalEmojis;

// Unknown Channel and Missing Access: the channel is gone, or the bot was
// shut out of it or its server, and no retry will reach it
const unreachableChannelCodes = new Set([10003, 50001]);

// the one way a report reaches a channel: the bot, the admin cli and the live
// test all post through it
export const postMatchReport = Effect.fn("Discord.postMatchReport")(function* (
  {
    rest,
    channelId,
    card,
    rankEmojis,
  }: {
    readonly rest: DiscordREST["Service"];
    readonly channelId: string;
    readonly card: MatchCard["Service"];
    readonly rankEmojis: RankEmojis;
  },
  report: MatchReport,
) {
  const png = yield* card.render(report).pipe(
    Effect.tapError((error) =>
      Effect.logError("match card render failed; posting the embed", error),
    ),
    Effect.option,
  );
  if (Option.isNone(png)) {
    return yield* rest.createMessage(channelId, {
      embeds: [matchEmbed(report, rankEmojis)],
      allowed_mentions: { parse: [] },
    });
  }
  const filename = "match-report.png";
  return yield* rest
    .createMessage(channelId, {
      content: matchSummary(report),
      allowed_mentions: { parse: [] },
      attachments: [{ id: "0", filename }],
    })
    .pipe(
      rest.withFiles([new File([png.value], filename, { type: "image/png" })]),
    );
});

// Command sync, presence and rank emojis act on the whole Discord application,
// so a DEV_MODE bot must be in DEV_GUILD_ID alone. A production token, or a dev
// bot added to another server, stops here before the gateway connects.
const DevGuildGuard = Layer.effectDiscard(
  Effect.gen(function* () {
    const devMode = yield* Config.Boolean("DEV_MODE").pipe(
      Config.withDefault(false),
    );

    if (!devMode) return;
    const devGuildId = yield* Config.String("DEV_GUILD_ID");
    const token = yield* Config.Redacted("DISCORD_BOT_TOKEN");
    const client = (yield* HttpClient.HttpClient).pipe(
      HttpClient.filterStatusOk,
    );

    const guilds = yield* client
      .get("https://discord.com/api/v10/users/@me/guilds", {
        headers: { authorization: `Bot ${Redacted.value(token)}` },
      })
      .pipe(
        Effect.flatMap(
          HttpClientResponse.schemaBodyJson(
            Schema.Array(Schema.Struct({ id: Schema.String })),
          ),
        ),
      );

    if (guilds.length !== 1 || guilds[0]?.id !== devGuildId) {
      return yield* Effect.die(
        `DEV_MODE needs a bot that is only in DEV_GUILD_ID; this one is in: ${guilds.map((g) => g.id).join(", ") || "no servers"}`,
      );
    }
  }),
).pipe(Layer.provide(BunHttpClient.layer));

const DiscordApiLive = DiscordIxLive.pipe(
  Layer.provide(DevGuildGuard),
  Layer.provide(BunHttpClient.layer),
  Layer.provide(BunSocket.layerWebSocketConstructor),
  Layer.provide(
    DiscordConfig.layerConfig({
      token: Config.Redacted("DISCORD_BOT_TOKEN"),
      gateway: {
        intents: Config.succeed(Intents.fromList(["Guilds"])),
      },
    }),
  ),
);

const makeDiscord = Effect.gen(function* () {
  const rest = yield* DiscordREST;
  const registry = yield* InteractionsRegistry;
  const gateway = yield* DiscordGateway;
  const database = yield* Database;
  const gameAdapters = yield* GameAdapters;
  const pollingState = yield* PollingState;
  const rso = yield* Rso;
  const devMode = yield* Config.Boolean("DEV_MODE").pipe(
    Config.withDefault(false),
  );

  const setPresence = (paused: boolean) =>
    gateway.send(
      SendEvent.presenceUpdate({
        status: paused
          ? DiscordApi.PresenceUpdateStatus.Idle
          : DiscordApi.PresenceUpdateStatus.Online,
        since: paused ? Date.now() : null,
        activities: [],
        afk: paused,
      }),
    );

  yield* SubscriptionRef.changes(pollingState.paused).pipe(
    Stream.changes,
    Stream.runForEach(setPresence),
    Effect.forkScoped,
  );

  // Subscribe before rank-emoji / command REST so the first READY is not missed.
  const gatewayReady = yield* Ref.make(false);
  yield* gateway
    .handleDispatch("READY", () =>
      Effect.gen(function* () {
        const reconnected = yield* Ref.getAndSet(gatewayReady, true);
        yield* Effect.logInfo(
          reconnected ? "discord gateway reconnected" : "discord gateway ready",
        );
        yield* setPresence(yield* SubscriptionRef.get(pollingState.paused));
      }),
    )
    .pipe(Effect.forkScoped);

  const rankEmojis = yield* provisionRankEmojis(gameAdapters.all).pipe(
    Effect.catch((error) =>
      Effect.logWarning(
        "application rank emojis unavailable; continuing without icons",
        error,
      ).pipe(Effect.as({})),
    ),
  );

  const card = yield* MatchCard;

  const notifyMatch = Effect.fn("Discord.notifyMatch")(
    function* ({ guildId, channelId }: ReportTarget, report: MatchReport) {
      // players read as their nickname in the reporting server, else their
      // username, else the name they signed up with
      const tracked = yield* Effect.forEach(
        report.tracked,
        (player) =>
          player.discordUserId
            ? rest.getGuildMember(guildId, player.discordUserId).pipe(
                Effect.map((member) => ({
                  ...player,
                  discordName: member.nick ?? member.user.username,
                })),
                // Discord's answer (usually 10007 Unknown Member, someone who
                // left) says enough; the whole response is noise
                Effect.catchTag("ErrorResponse", (error) =>
                  Effect.logWarning(
                    "server member unavailable; reporting the signup name",
                  ).pipe(
                    Effect.annotateLogs({
                      discordUserId: player.discordUserId,
                      code: error.data.code,
                      reason: error.data.message,
                    }),
                    Effect.as(player),
                  ),
                ),
                Effect.catch((error) =>
                  Effect.logWarning(
                    "server member unavailable; reporting the signup name",
                    error,
                  ).pipe(
                    Effect.annotateLogs({
                      discordUserId: player.discordUserId,
                    }),
                    Effect.as(player),
                  ),
                ),
              )
            : Effect.succeed(player),
        { concurrency: "unbounded" },
      );
      yield* postMatchReport(
        { rest, channelId, card, rankEmojis },
        { ...report, tracked },
      ).pipe(
        Effect.tapErrorTag("ErrorResponse", (error) =>
          unreachableChannelCodes.has(error.data.code)
            ? database
                .clearChannel(channelId)
                .pipe(
                  Effect.andThen(
                    Effect.logWarning(
                      "report channel unreachable; unset until /setup picks one",
                    ),
                  ),
                  Effect.annotateLogs({ guildId, channelId }),
                  Effect.ignore,
                )
            : Effect.void,
        ),
      );
    },
    Effect.mapError(
      (cause) => new DiscordError({ operation: "notifyMatch", cause }),
    ),
  );

  // Only a removal leaves `unavailable` unset; an outage sets it.
  yield* gateway
    .handleDispatch("GUILD_DELETE", (guild) =>
      guild.unavailable
        ? Effect.void
        : database.deleteGuild(guild.id).pipe(
            Effect.flatMap(({ accountsDeleted }) =>
              Effect.logInfo("removed from server").pipe(
                Effect.annotateLogs({ guildId: guild.id, accountsDeleted }),
              ),
            ),
            Effect.catch((error) =>
              Effect.logError("removed server cleanup failed", error),
            ),
          ),
    )
    .pipe(Effect.forkScoped);
  yield* gateway
    .handleDispatch("CHANNEL_DELETE", (channel) =>
      database
        .clearChannel(channel.id)
        .pipe(
          Effect.catch((error) =>
            Effect.logError("deleted channel cleanup failed", error),
          ),
        ),
    )
    .pipe(Effect.forkScoped);

  // registering forks the interaction loop and syncs the commands with discord.
  const commandDeps = { database, gameAdapters, rest, notifyMatch, rso };
  yield* registry.register(
    (devMode
      ? commands(commandDeps).concat(devCommands(commandDeps))
      : commands(commandDeps)
    ).catchAllCause(Effect.logError),
  );
  yield* Effect.logInfo("slash commands registered").pipe(
    Effect.annotateLogs({ devMode }),
  );
  yield* gateway
    .handleDispatch("INTERACTION_CREATE", (interaction) => {
      if (!interaction.data || !("name" in interaction.data)) {
        return Effect.void;
      }
      const user =
        ("member" in interaction ? interaction.member?.user : undefined) ??
        ("user" in interaction ? interaction.user : undefined);
      return Effect.logInfo("slash command invoked").pipe(
        Effect.annotateLogs({
          command: interaction.data.name,
          discordUser: user ? `${user.username} (${user.id})` : "unknown",
        }),
      );
    })
    .pipe(Effect.forkScoped);

  const application = yield* rest.getMyOauth2Application();

  // names change rarely, so an hour stale is fine; a failed lookup isn't kept
  const servers = yield* Cache.makeWith(
    (guildId: string) =>
      rest.getGuild(guildId).pipe(
        Effect.map((guild) => ({
          name: guild.name,
          iconUrl: guild.icon
            ? `https://cdn.discordapp.com/icons/${guild.id}/${guild.icon}.png`
            : undefined,
        })),
        Effect.tapError((error) =>
          Effect.logWarning("server lookup failed", error).pipe(
            Effect.annotateLogs({ guildId }),
          ),
        ),
        Effect.option,
      ),
    {
      capacity: 1_000,
      timeToLive: (exit) =>
        Exit.isSuccess(exit) && Option.isSome(exit.value)
          ? "1 hour"
          : Duration.zero,
    },
  );

  // pictures change more often than server names, but an hour stale is fine;
  // a failed lookup falls back without being kept
  const avatars = yield* Cache.makeWith(
    (discordUserId: string) =>
      rest.getUser(discordUserId).pipe(
        Effect.map((user) =>
          Option.some(
            user.avatar
              ? `https://cdn.discordapp.com/avatars/${user.id}/${user.avatar}.png?size=64`
              : defaultAvatarUrl(user.id),
          ),
        ),
        Effect.tapError((error) =>
          Effect.logWarning("avatar lookup failed", error).pipe(
            Effect.annotateLogs({ discordUserId }),
          ),
        ),
        Effect.orElseSucceed(() => Option.none<string>()),
      ),
    {
      capacity: 5_000,
      timeToLive: (exit) =>
        Exit.isSuccess(exit) && Option.isSome(exit.value)
          ? "1 hour"
          : Duration.zero,
    },
  );

  return Discord.of({
    notifyMatch,
    getServer: (guildId) => Cache.get(servers, guildId),
    getAvatarUrl: (discordUserId) =>
      Cache.get(avatars, discordUserId).pipe(
        Effect.map(Option.getOrElse(() => defaultAvatarUrl(discordUserId))),
      ),
    application: {
      id: application.id,
      name: application.name,
      inviteUrl: `https://discord.com/oauth2/authorize?client_id=${application.id}&scope=bot+applications.commands&permissions=${reportPermissions}`,
    },
  });
});

export const DiscordLive = Layer.effect(Discord, makeDiscord).pipe(
  Layer.provide(DiscordApiLive),
  Layer.provide(BunHttpClient.layer),
);
