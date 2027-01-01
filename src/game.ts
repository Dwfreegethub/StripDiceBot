import { BCConnection } from "./connection";
import { log, logError, centralTimestamp, logGameEvent } from "./logger";
import * as fs from "fs";
import * as path from "path";
import { pickRandomMessage, formatStreakMessage, SIXTY_NINE_MESSAGES, TEAM_69_MESSAGES, TEAM_69_CAP_MESSAGES } from "./messages";
// markVersionSeen deliberately not imported here — marking the version is
// index.ts's job on startup, and doing it here suppressed the changelog entry
// and the room announcement. See checkPendingUpdate().
import { readPendingUpdate, getSeenVersion } from "./pendingUpdate";
import { BOT_VERSION } from "./version";
import {
    HelpContext, renderSection, HELP_MENU, HELP_PLAYER, HELP_SOLO, HELP_TEAM, HELP_ADMIN,
    HELP_MATCHMAKING, HELP_TOURNAMENT,
} from "./help";
import {
    GameState, Player, BondageItem, BondageOutfit, BondageMode, PendingBondagePick,
    ItemSettingsLibrary, PendingLockVerification, PendingLockApplyCheck,
    PlayerRecord, GameLogEntry, CommandDef, ChangelogEntry, TournamentGameContext, SavedSettings,
} from "./types";
import {
    TEST_MODE, TEST_PASSWORD, DEFAULT_LOCK_MINUTES,
    JOIN_CONFIRMATION_WINDOW_MS, STARTING_DICE_MAX, SECOND_CHANCE_TIMER_MS,
    JOIN_PAUSE_TIMEOUT_MS, MIN_RETURN_WINDOW_MS, TOYS_CONSENT_TIMEOUT_MS,
    SAVE_SETTINGS_ASK_DELAY_MS, SAVE_SETTINGS_OFFER_TTL_MS,
    REMOVAL_SLOTS, REMOVAL_SLOT_DELAY_MS, REMOVAL_UNLOCK_GAP_MS, REMOVAL_RETRY_DELAY_MS,
    MAX_REMOVAL_ATTEMPTS, SAFEWORD_VERIFY_DELAY_MS, SAFEWORD_RETRY_DELAYS_MS,
    LOCK_VERIFY_DELAY_MS, MAX_END_GAME_LOCK_RETRIES, END_GAME_EMIT_STAGGER_MS, GAME_COOLDOWN_MS,
    ClothingPath, clothingSlotsFor, clothingAliasesFor,
    PICK_SLOTS, TIER1_SLOT_GROUPS, TIER2_SLOT_GROUPS, MOUTH_OVERFLOW_GROUPS,
    CONSENT_TOKEN_GROUPS, DEFAULT_BONDAGE_ITEM_LIMIT, PICK_LIST_TOP_N, NEW_ITEMS, MIN_CONSENT_AREAS,
    BODY_REQ_LABELS, PICK_LIST_FIT_DIVIDER, SLOT_NOTHING_FITS_MARKER, ITEM_UNKNOWN_LABEL,
    BONDAGE_MODE_TIMEOUT_MS, PICKER_RESPONSE_TIMEOUT_MS, VETO_TIMEOUT_MS,
    LOSER_PICK_TIMEOUT_MS, GAME_MODE_CHOICE_TIMEOUT_MS,
    MAX_SETTING_VARIANTS_PER_ITEM, ITEM_SETTING_STRATEGY, CHANGELOG_ENTRIES_SHOWN,
    WIKI_URL, WELCOME_NEWS,
} from "./constants";
import { BONDAGE_OUTFITS, BC_ITEM_CATALOG, BC_ITEM_BODY_REQS, BC_ITEM_UNKNOWN } from "./outfits";
import { secrets } from "./secrets";
import {
    extractPronouns, extractBodyTraits, cleanDecodedProperty, isLearnableProperty, canonicalJson,
    deepClone, generatePassword,
} from "./util";
import { GameHost } from "./host";
import { BotStorage } from "./storage";
import { SoloGameManager } from "./soloGame";
import { Feedback } from "./feedback";
import { MatchmakingManager } from "./matchmaking";
import { TournamentManager } from "./tournament";

// ============================================================
// GAME CLASS
// ============================================================
export class StripDiceGame implements GameHost {
    public readonly bot: BCConnection;
    private state: GameState = GameState.Idle;
    private players: Map<number, Player> = new Map();
    private turnOrder: number[] = [];
    private currentTurnIndex: number = 0;
    private currentDiceMax: number = STARTING_DICE_MAX;
    private countdownTimer: NodeJS.Timeout | null = null;
    private turnTimer: NodeJS.Timeout | null = null;
    private lockDurationMinutes: number = DEFAULT_LOCK_MINUTES;
    // Pending 30-second lock-time vote, between a game-over/win being
    // detected and the actual end-game locks going on (see applyEndGameLocks/
    // startEndGameLockVote/finalizeEndGameLockVote). Bound players about to
    // be locked get one chance each to nudge suggestedMinutes ±5 min before
    // it's applied; a missing vote at finalization counts as accept.
    private pendingLockTimeVote: {
        winners: Player[] | undefined;
        boundPlayers: Player[];
        // All voters = boundPlayers + winners (winner gets equal vote weight).
        allVoters: Player[];
        // Base + finisher bonus — the number whispered to voters and adjusted
        // by the majority-vote outcome. Kept separate from lockDurationMinutes
        // so the vote always starts from this computed baseline.
        suggestedMinutes: number;
        votes: Map<number, 1 | 2 | 3>;
        timeout: NodeJS.Timeout;
    } | null = null;
    // Per-player 69-roll bonus minutes accumulated during this multiplayer
    // game. Losers' bonuses are added to their individual lock duration;
    // winners distribute their bonus to bound players before the lock vote.
    private sixtyNineBonuses: Map<number, number> = new Map();
    // Team-mode 69-roll pool: every 69 rolled adds to this shared pool (capped
    // at 30 min). Applied flat to every losing player at end game — not split.
    private static readonly TEAM_69_CAP = 30;
    private teamSixtyNineBonus: number = 0;
    // Count of players who "finished" this game (reached isFullyBound or won).
    // Adds 2 min per finisher to the end-game lock baseline.
    private finisherCount: number = 0;
    // Winner's 69 bonus assignment phase — runs before startEndGameLockVote
    // if the winner accumulated bonus minutes from 69 rolls.
    private pendingWinner69Assignment: {
        winners: Player[] | undefined;
        winnerNumber: number;
        remainingMinutes: number;
        boundPlayers: Player[];
        timeout: NodeJS.Timeout;
    } | null = null;
    private roomMembers: Set<number> = new Set();
    private nameCache: Map<number, string> = new Map();
    private pronounsCache: Map<number, string> = new Map();
    private lastClothing: Map<number, string[]> = new Map();
    // player_settings.json, keyed by member number: answers players agreed
    // to have saved, or just their "don't save" (saveAllowed false).
    private playerSettings: Record<string, SavedSettings> = {};
    // First-timers asked "save your answers?" after a game: what would be saved.
    private pendingSaveOffers: Map<number, { snapshot: SavedSettings; expiresAt: number }> = new Map();
    // Solo "sensitive items OK?" answers this session (saved ones load in too).
    private soloSensitiveOK: Map<number, boolean> = new Map();
    private gamePassword: string = "";
    // Per-player override of gamePassword for this game's end-game locks.
    // A prize player's locks must all carry the one password !claim hands out,
    // so their password is decided BEFORE any lock is applied and every apply
    // path reads it from here. Previously the prize password was minted after
    // the locks had already gone on with gamePassword, and the re-lock that
    // fixed that up was a second, separate burst — so any path that re-applied
    // a lock afterwards (verification retry, player-reported failure) silently
    // reverted that player to gamePassword and left them with two different
    // passwords on different items. Empty = use gamePassword.
    private playerLockPasswords: Map<number, string> = new Map();
    private safewordMember: number | null = null;
    private prePauseState: GameState | null = null;
    private allowMidGameJoin: boolean = true;
    private bondagePhaseStarted: boolean = false; // True once the first bondage outfit is assigned this game
    private pendingLockConfirmations: Map<number, { name: string; items: string[] }> = new Map();
    // Maps memberNumber → lock release timestamp for each currently-locked player.
    // Used to block pending_update.txt restarts while players are still locked.
    private activeLockEndTimes: Map<number, number> = new Map();
    private pendingLockVerifications: Map<number, PendingLockVerification> = new Map();
    private pendingYesNoJoin: Map<number, { name: string; inlineMin: number | null; inlineMax: number | null; toysConsent: boolean; savedOffer?: SavedSettings }> = new Map();
    private pendingLateJoinConfirmations: Map<number, NodeJS.Timeout> = new Map();
    // Deferred removal timers for players whose 2-round grace period expired
    // before the 90s minimum return window did. Cleared on rejoin or once the
    // timer fires and actually removes them.
    private pendingLeaveRemovalTimers: Map<number, NodeJS.Timeout> = new Map();
    private itemStateCache: Map<string, any> = new Map();
    public readonly pendingLockApplyChecks: Map<string, PendingLockApplyCheck> = new Map();
    private playerRecords: Record<string, PlayerRecord> = {};
    private activeMultiplayer: boolean = false;
    private gameStartTime: string | null = null;
    private gameEndLogged: boolean = false;
    private reconnectPending: boolean = false;
    // True once a pending update has been announced and the process is in its
    // 2-second wind-down before exiting, so a second idle check can't announce
    // the same update again. Not persisted — the process is about to die.
    private updateRestartPending: boolean = false;
    private gameCooldownUntil: number = 0;
    private pendingTurnTimerBonusMs: number = 0;
    private pendingJoinPauses: { memberNumber: number; name: string }[] = [];
    // Joiners currently part of the active pause window who haven't resolved yet
    // (member number -> name). The pause ends when this is empty or the timer fires.
    private joinPauseActive: Map<number, string> = new Map();
    // Joiners who successfully readied up during the active pause window.
    private joinPauseJoined: { memberNumber: number; name: string }[] = [];
    private joinPauseTimer: NodeJS.Timeout | null = null;
    private pendingTurnResume: (() => void) | null = null;
    private characterDataCache: Map<number, any> = new Map();
    // Which clothing slot list (male/female) each member is using — set on
    // first resolution (auto-detected or explicit !clothes) and then sticky
    // for the rest of the session, so it doesn't flip mid-declaration if BC
    // sync data changes. Keyed by memberNumber (not Player) so it works for
    // solo-only players too, who never join the multiplayer roster.
    private clothingPathOverrides: Map<number, ClothingPath> = new Map();
    private debugNextRoll: number | null = null;
    // Bonus flavor-commentary tracking (streak comments, 69 easter egg) —
    // purely cosmetic, doesn't affect game state/scoring/flow.
    private lastRollValue: number | null = null;
    private rollStreakCount: number = 0;
    private totalRollsThisGame: number = 0;
    private secondChanceQueue: { memberNumber: number; countdown: number }[] = [];
    private activeSecondChance: number | null = null;
    private secondChanceTimer: NodeJS.Timeout | null = null;
    private minPlayers: number = 2;
    private maxPlayers: number = 6;
    private lobbyOpen: boolean = false;
    private hostMemberNumber: number | null = null;
    private awaitingMinMaxReply: boolean = false;
    // Toys consent: whether the winner may add toys/touch players at the end
    // of the current game, decided once all ready players answer (or time out).
    private toysAllowed: boolean = false;
    private awaitingToysConsent: boolean = false;
    private toysConsentTimer: NodeJS.Timeout | null = null;
    // Set once resolveToysConsent() has run for this game — lets checkAllReady()
    // resume the pregame pipeline from the next unresolved stage instead of
    // restarting from toys consent every time a player un-readies and re-readies.
    private toysConsentResolved: boolean = false;
    // Prize consent: willing non-winners get a timed leash lock at game end;
    // winner can request lock passwords via !claim.
    private awaitingPrizeConsent: boolean = false;
    private prizeConsentTimer: NodeJS.Timeout | null = null;
    // Mirrors toysConsentResolved, for the prize-consent stage.
    private prizeConsentResolved: boolean = false;
    private prizeWillingPlayers: Set<number> = new Set(); // member numbers who opted in as prizes (non-winners)
    private lastWinners: Set<number> = new Set();         // set at game end, gates !claim (all winners in team mode)
    private prizePasswords: Map<number, { name: string; password: string; lockEndTime: number; claimableBy: number[] }> = new Map(); // memberNumber → {name, password, lockEndTime, claimableBy}
    // Team mode: which teams had unanimous prize consent (1, 2, or both).
    // Used in Phase 3 to decide if the losing team's players become prizes.
    private prizeConsentTeams: Set<1 | 2> = new Set();
    // Pending team swap during pre-game prize consent resolution.
    private pendingPrizeSwap: {
        player1: { memberNumber: number; fromTeam: 1 | 2 };
        player2: { memberNumber: number; fromTeam: 1 | 2 };
        confirmed: Set<number>;
        timeout: NodeJS.Timeout;
    } | null = null;
    // Late joiners (mid-game join, or Registration-phase join after the
    // original roster's own prize question already resolved) get their own
    // individual prize question — it's a personal opt-in, not a
    // group-decided policy, so unlike toys there's nothing to just verify.
    private awaitingLatePrizeConsent: Set<number> = new Set();
    private latePrizeConsentTimers: Map<number, NodeJS.Timeout> = new Map();
    // Mid-game joiners being asked the toys consent question before their join
    // completes (only used when toysAllowed is true for the current game).
    private pendingLateJoinToysConsent: Map<number, { onAccept: () => void; onDecline: () => void; timeout: NodeJS.Timeout }> = new Map();
    // Player-pick bondage mode state
    private lastRoundLoser: number | null = null;      // memberNumber of the most recent round loser
    private lossSeqCounter: number = 0;                // increments on every loss; stamps each loser's lastLossSeq
    private pickerHistory: number[] = [];              // memberNumbers who have picked this game
    private allowVeto: boolean = true;                 // false reserved for higher-stakes modes (code hook)
    private bondageItemLimit: number = DEFAULT_BONDAGE_ITEM_LIMIT;
    private gameBondageMode: "outfit" | "player-pick" | "mixed" = "outfit";
    private awaitingBondageMode: boolean = false;
    private bondageModeTimer: NodeJS.Timeout | null = null;
    // Mirrors toysConsentResolved, for the bondage-mode stage.
    private bondageModeResolved: boolean = false;
    // Late joiners (mid-game join once clothing is confirmed, or naked join
    // after bondage phase started) are asked the same mode question
    // individually, since the group question has already resolved.
    private awaitingLateBondageMode: Set<number> = new Set();
    private lateBondageModeTimers: Map<number, NodeJS.Timeout> = new Map();
    private awaitingSlotConsent: boolean = false;
    private slotConsentTimer: NodeJS.Timeout | null = null;
    // Mirrors toysConsentResolved, for the slot-consent stage. Also set true
    // when the stage isn't applicable (no player-pick players, or catalog
    // unavailable) so checkAllReady's resume chain can't re-enter it.
    private slotConsentResolved: boolean = false;
    // True once the original roster's toys/bondage-mode Q&A has started this
    // game (set in beginToysConsent). Anyone who !joins afterward — still
    // possible since state stays Registration through this whole sequence —
    // is flagged joinedAfterPregameStart and skipped by the group asks below,
    // then given their own individual toys/bondage-mode questions in
    // handleReady once they're ready, instead of restarting the group's Q&A.
    private pregameFlowStarted: boolean = false;
    private pendingBondagePick: PendingBondagePick | null = null;
    // Pick-a-loser (DW, 2026-12-12): the player starting a game chooses it;
    // a 1 then lets the roller pick who loses instead of losing themselves.
    // Never in team games.
    private pickALoser: boolean = false;
    private gameModeChooser: { memberNumber: number; name: string; rawMessage: string; timer: NodeJS.Timeout } | null = null;
    private gameModeQueue: { memberNumber: number; name: string; rawMessage: string }[] = []; // joined while the chooser was still choosing
    private pendingLoserPick: { pickerNumber: number; candidates: number[]; double: boolean; timer: NodeJS.Timeout } | null = null;
    private pendingSlotConsent: Set<number> = new Set(); // players yet to answer the slot-consent whisper
    private bondageUsage: Record<string, Record<string, number>> = {};
    private itemSettings: ItemSettingsLibrary = {};

    // ============================================================
    // SUBSYSTEMS - each owns its own state and reaches shared
    // machinery through the GameHost interface (see host.ts).
    // ============================================================
    public readonly storage: BotStorage = new BotStorage();
    public readonly solo: SoloGameManager;
    public readonly feedback: Feedback;
    // Everyone in feedback.log, from before feedback_status.json too.
    private readonly inFeedbackLog: Set<number>;
    public readonly matchmaking: MatchmakingManager;
    public readonly tournament: TournamentManager;

    // ============================================================
    // TEAM MODE (2v2 / 3v3)
    // ============================================================
    private isTeamMode: boolean = false;
    private teamSize: 2 | 3 = 2;
    private teamRoster: { 1: number[]; 2: number[] } = { 1: [], 2: [] };
    private awaitingTeamSizeReply: boolean = false;
    // Parity vote ("keep ghost rolls or drop them?") fired when a safeword
    // brings both teams' active-player counts back to equal.
    private awaitingTeamParityVote: boolean = false;
    private teamParityResponses: Map<number, "keep" | "drop"> = new Map();
    private teamParityVoters: Set<number> = new Set(); // active players asked this round
    private teamParityTimer: NodeJS.Timeout | null = null;

    constructor(bot: BCConnection) {
        this.bot = bot;
        this.solo = new SoloGameManager(this);
        this.inFeedbackLog = this.storage.loadFeedbackMemberNumbers();
        this.feedback = new Feedback({
            folder: this.storage.baseDir, prefix: "/bot ", place: "game", admins: secrets.adminMemberNumbers,
            nudge: "💬 Enjoyed that? Type /bot feedback with any thoughts, ideas, or bugs — we read every one.",
            log, logError, timestamp: centralTimestamp,
            whisper: (mn, text) => this.sendLongWhisper(mn, text),
            tellAway: (mn, text) => { this.bot.addFriend(mn); this.bot.beep(mn, text); },
            isInRoom: mn => this.isInRoom(mn),
            present: () => this.getRoomMembers(),
            nameFor: mn => this.getPlayerName(mn),
            personNamed: word => this.matchRoomMemberByName(word.replace(/^@/, ""))?.memberNumber ?? null,
            saved: mn => this.markFeedbackGiven(mn),
        });
        this.feedback.load();
        this.matchmaking = new MatchmakingManager(this);
        this.tournament = new TournamentManager(this);
        this.bondageUsage = this.storage.loadBondageUsage();
        this.itemSettings = this.storage.loadItemSettings();
        this.seedItemSettingsFromOutfits();
        this.loadPlayerRecords();
        this.loadPlayerSettings();
        this.storage.pruneGameLog();
    }

    // ============================================================
    // PUBLIC - room events
    // ============================================================

    // Caches character data for permission pre-flight checks.
    private cacheCharacterData(character: any): void {
        const memberNumber = character?.MemberNumber;
        if (typeof memberNumber !== "number") return;
        this.characterDataCache.set(memberNumber, character);
    }

    public onMemberJoin(memberNumber: number, name: string, character?: any): void {
        this.roomMembers.add(memberNumber);
        this.nameCache.set(memberNumber, name);
        const pronouns = extractPronouns(character);
        if (pronouns) this.pronounsCache.set(memberNumber, pronouns);
        this.seedItemStateCacheFromCharacter(character);
        if (character) this.cacheCharacterData(character);
        if (memberNumber === this.bot.getMemberNumber()) return;

        // No external scheduler — the tournament advances on room activity.
        // Someone arriving is the most common trigger, and also the moment
        // they'd want to be told about their round.
        this.tournament.checkSchedule();
        // A tournament game they walked out of mid-play is held for a grace
        // window; getting back in time picks it up exactly where it was.
        this.solo.resumeParkedGame(memberNumber);
        // Owed punishment: resumes the clock if they're still bound, otherwise
        // asks whether they're ready to start (never binds unasked).
        this.tournament.onEnterRoom(memberNumber);

        const player = this.players.get(memberNumber);
        if (player?.pendingReturn) {
            player.pendingReturn = false;
            player.leaveRoundsRemaining = 0;
            player.leaveTime = null;
            player.name = name;
            this.cancelPendingLeaveRemoval(memberNumber);
            this.bot.sendChat(`${name} is back! They've been added back to the turn order.`);
            return;
        }

        const isNewPlayer = !this.playerRecords[String(memberNumber)];
        this.recordPlayerSeen(memberNumber, name);
        // One whisper covering the room, the modes, anything new and the
        // changelog nudge — see sendWelcomeWhisper. Feedback status stays
        // separate: it's personal, and rare enough not to be noise.
        this.sendWelcomeWhisper(memberNumber, name, isNewPlayer);
        this.feedback.arrived(memberNumber);
    }

    public onMemberLeave(memberNumber: number): void {
        this.roomMembers.delete(memberNumber);
        this.pendingYesNoJoin.delete(memberNumber);
        this.gameModeQueue = this.gameModeQueue.filter(q => q.memberNumber !== memberNumber);
        if (this.gameModeChooser?.memberNumber === memberNumber) this.cancelGameModeChoice(memberNumber, false);
        // Punishment only counts while they're here to be claimed — leaving
        // banks whatever they've served so far. A departing claimer also
        // releases whoever they were holding.
        this.tournament.onLeaveRoom(memberNumber);
        this.tournament.onAnyoneLeftRoom(memberNumber);
        // Walking out moments after calling !looking wastes everyone's beep.
        this.matchmaking.onLeaveRoom(memberNumber);
        this.feedback.left(memberNumber);
        this.solo.cleanupOnLeave(memberNumber);

        // If the team game host leaves during setup (before joining a team), auto-cancel.
        if (this.state === GameState.TeamSetup && memberNumber === this.hostMemberNumber) {
            this.isTeamMode = false;
            this.teamRoster = { 1: [], 2: [] };
            this.awaitingTeamSizeReply = false;
            this.hostMemberNumber = null;
            this.players.clear();
            this.state = GameState.Idle;
            this.bot.sendChat("Team game cancelled — the host left the room.");
            return;
        }

        if (this.state === GameState.Idle || !this.players.has(memberNumber)) return;

        const player = this.players.get(memberNumber)!;

        if (player.midGameJoin) {
            this.pendingJoinPauses = this.pendingJoinPauses.filter(p => p.memberNumber !== memberNumber);
            this.players.delete(memberNumber);

            if (this.joinPauseActive.has(memberNumber)) {
                this.joinPauseActive.delete(memberNumber);
                this.bot.sendChat(`${player.name} left before joining.`);
                if (this.joinPauseActive.size === 0) {
                    this.resumeFromJoinPause();
                }
            } else {
                this.bot.sendChat(`${player.name} left before joining the rotation.`);
            }
            return;
        }

        const activeGameplay = this.state === GameState.Rolling ||
            this.state === GameState.WaitingRemove ||
            this.state === GameState.WaitingBondage ||
            this.state === GameState.Paused;

        if (activeGameplay) {
            player.pendingReturn = true;
            player.leaveRoundsRemaining = 2;
            player.leaveTime = Date.now();
            player.missedTurnPending = false;
            player.missedSecondChance = false;
            this.secondChanceQueue = this.secondChanceQueue.filter(sc => sc.memberNumber !== memberNumber);
            if (this.activeSecondChance === memberNumber) {
                this.clearSecondChanceTimer();
                this.activeSecondChance = null;
            }
            this.bot.sendChat(`${player.name} has left the room — they have 2 rounds to return before being removed from the game.`);

            // Pick-a-loser: a picker who walks out leaves the choice to the dice.
            if (this.pendingLoserPick?.pickerNumber === memberNumber) {
                this.resolveLoserPickAtRandom(`${player.name} left the room`);
                return;
            }

            const wasCurrentTurn = this.getCurrentPlayer()?.memberNumber === memberNumber;
            if (wasCurrentTurn && !this.pendingLoserPick) {
                this.clearTurnTimer();
                this.currentDiceMax = STARTING_DICE_MAX;
                this.advanceTurn();
            }
            return;
        }

        // Not mid-turn (e.g. still in registration/countdown) - remove immediately.
        this.bot.sendChat(`${player.name} has left the room and been removed from the game.`);
        this.players.delete(memberNumber);
        this.turnOrder = this.turnOrder.filter(n => n !== memberNumber);

        if (this.players.size === 0) {
            this.bot.sendChat(`No players remaining. Resetting.`);
            this.resetGame();
        }
    }

    public onRoomSync(characters: any[]): void {
        this.roomMembers.clear();
        for (const char of characters) {
            if (char.MemberNumber !== undefined) {
                this.roomMembers.add(char.MemberNumber);
                const name = char.Nickname || char.Name;
                if (name) this.nameCache.set(char.MemberNumber, name);
                const pronouns = extractPronouns(char);
                if (pronouns) this.pronounsCache.set(char.MemberNumber, pronouns);
                this.seedItemStateCacheFromCharacter(char);
                this.cacheCharacterData(char);
            }
        }

        if (this.reconnectPending) {
            this.reconnectPending = false;
            this.reconcileAfterReconnect();
        }
        this.feedback.everyoneOnce();
    }

    // Called once the underlying connection has reconnected. Defers the
    // actual reconciliation until the next room sync confirms who's
    // actually present.
    public onReconnect(): void {
        this.reconnectPending = true;
    }

    // Runs once after a post-reconnect room sync. Anyone in the active game
    // who isn't in the room is treated like they left - placed into (or kept
    // in, without resetting their counter) their grace period - so the game
    // doesn't silently proceed as though they're still present.
    private reconcileAfterReconnect(): void {
        if (this.state === GameState.Idle || this.players.size === 0) return;

        const currentMemberNumber = this.getCurrentPlayer()?.memberNumber;
        let currentPlayerNewlyAbsent = false;

        for (const [memberNumber, player] of this.players) {
            if (this.roomMembers.has(memberNumber)) continue;
            if (player.pendingReturn) continue; // already in grace - leave counter as-is

            player.pendingReturn = true;
            player.leaveRoundsRemaining = 2;
            player.leaveTime = Date.now();
            player.missedTurnPending = false;
            player.missedSecondChance = false;
            this.secondChanceQueue = this.secondChanceQueue.filter(sc => sc.memberNumber !== memberNumber);
            this.bot.sendChat(`${player.name} was not found in the room after reconnect — they have 2 rounds to return.`);

            if (memberNumber === currentMemberNumber) currentPlayerNewlyAbsent = true;
        }

        const activeGameplay = this.state === GameState.Rolling ||
            this.state === GameState.WaitingRemove ||
            this.state === GameState.WaitingBondage ||
            this.state === GameState.Paused;

        if (this.pendingLoserPick) {
            const picker = this.players.get(this.pendingLoserPick.pickerNumber);
            if (!picker || picker.pendingReturn) {
                this.resolveLoserPickAtRandom(`${picker?.name ?? "The picker"} is away`);
            }
            return;
        }

        if (currentPlayerNewlyAbsent && activeGameplay) {
            this.clearTurnTimer();
            this.currentDiceMax = STARTING_DICE_MAX;
            this.advanceTurn();
        }
    }

    public onItemChange(data: any): void {
        const item = data?.Item;
        const target = item?.Target;
        if (typeof target !== "number" || !item?.Group) return;
        this.itemStateCache.set(`${target}:${item.Group}`, item);

        // Learn item configurations from how players set items up in the
        // room (many adjust the mode right after putting an item on). Skip
        // the bot's own applies so learned settings never self-reinforce.
        if (data.Source !== this.bot.getMemberNumber() &&
            typeof item.Group === "string" && item.Group.startsWith("Item") &&
            item.Name && item.Property) {
            this.recordItemSetting(item.Group, item.Name, item.Property, { increment: true, save: true });
        }
    }

    // BC sends ChatRoomSyncSingle as a full appearance snapshot for one
    // character whenever the server corrects their appearance — including
    // when it rejects an item update the bot just sent (the bot's own
    // ChatRoomCharacterItemUpdate emits never come back as ChatRoomSyncItem,
    // so this is the only signal that a lock apply was rejected).
    public onSyncSingle(data: any): void {
        const character = data?.Character;
        const memberNumber = character?.MemberNumber;
        if (typeof memberNumber !== "number" || !Array.isArray(character.Appearance)) return;

        this.seedItemStateCacheFromCharacter(character);
        this.cacheCharacterData(character);

        // Auto-detect a pending removal the instant BC confirms it, instead
        // of relying solely on !removed or a wardrobe open/close pair —
        // any drop below the Appearance count captured when the removal was
        // requested (see markAwaitingRemoval) counts as done, regardless of
        // whether it's currently this player's active turn (handleRemoved
        // credits it immediately either way — see its isBankedEarly path).
        const removalPlayer = this.players.get(memberNumber);
        if (removalPlayer && removalPlayer.pendingRemovalBaselineCount !== null &&
            character.Appearance.length < removalPlayer.pendingRemovalBaselineCount) {
            this.handleRemoved(memberNumber, removalPlayer.name);
        }

        for (const item of character.Appearance) {
            if (!item?.Group) continue;

            const key = `${memberNumber}:${item.Group}`;
            const pending = this.pendingLockApplyChecks.get(key);
            if (!pending) continue;

            const lockedByBot = item.Property?.LockedBy === "TimerPasswordPadlock" &&
                item.Property?.LockMemberNumber === this.bot.getMemberNumber();
            const stillApplied = item.Name === pending.itemName && lockedByBot;

            if (!stillApplied) {
                pending.onResult(true);
            }
        }
    }

    // Seeds itemStateCache with a character's full appearance, giving a
    // ground-truth baseline for removal/lock checks. Called from room sync,
    // member join, and ChatRoomSyncSingle handlers.
    private seedItemStateCacheFromCharacter(character: any): void {
        const memberNumber = character?.MemberNumber;
        if (typeof memberNumber !== "number" || !Array.isArray(character.Appearance)) return;

        const presentGroups = new Set<string>();
        for (const item of character.Appearance) {
            if (!item?.Group) continue;
            this.itemStateCache.set(`${memberNumber}:${item.Group}`, item);
            presentGroups.add(item.Group);
        }

        // ChatRoomSyncSingle is a complete snapshot — BC omits empty item slots
        // entirely rather than including them with Name:"". Clear stale cache entries
        // for any removal slot absent from this sync so verification sees them as gone.
        for (const group of REMOVAL_SLOTS) {
            if (!presentGroups.has(group)) {
                this.itemStateCache.delete(`${memberNumber}:${group}`);
            }
        }
    }

    // ============================================================
    // PUBLIC - command handlers
    // ============================================================

    // Commands shared by handleWhisper and handleChat (plus a few that are
    // restricted to one source via whisperOnly/chatOnly). Order matters for
    // prefix entries: more specific matches (e.g. "!feedback list") must
    // come before broader prefixes (e.g. "!feedback ").
    private readonly commandTable: Record<string, CommandDef> = {
        "!roll": { handler: (mn, name) => this.handleRoll(mn, name) },
        "!r": { handler: (mn, name) => this.handleRoll(mn, name) },
        "!rool": { handler: (mn, name) => this.handleRoll(mn, name) },
        "!rol": { handler: (mn, name) => this.handleRoll(mn, name) },
        "!oll": { handler: (mn, name) => this.handleRoll(mn, name) },
        "!teamgame": { handler: (mn, name) => this.handleTeamGame(mn, name) },
        "!teams": { handler: (mn) => this.handleTeams(mn) },
        "!join": { handler: (mn, name, _msg, message) => this.handleJoin(mn, name, message), prefix: true },
        "!start": { handler: (mn) => this.handleStart(mn) },
        "!cancel": { handler: (mn) => this.handleCancel(mn) },
        "!players ": { handler: (mn, _name, _msg, message) => this.handlePlayersCommand(mn, message), prefix: true },
        "!wearing": { handler: (mn) => this.startGuidedClothing(mn) },
        "!wearing ": { handler: (mn, _name, _msg, message) => this.handleWearing(mn, message), prefix: true },
        "!clothes": { handler: (mn) => this.handleClothes(mn, "") },
        "!clothes ": { handler: (mn, _name, _msg, message) => this.handleClothes(mn, message), prefix: true },
        "!naked": { handler: (mn) => this.handleNoWearing(mn) },
        "!same": { handler: (mn) => this.handleSame(mn) },
        "!settings sensitive yes": { handler: (mn) => this.handleSettingsSensitive(mn, true) },
        "!settings sensitive no": { handler: (mn) => this.handleSettingsSensitive(mn, false) },
        "!settings save": { handler: (mn, name) => this.handleSettingsSave(mn, name) },
        "!settings forget": { handler: (mn, name) => this.handleSettingsForget(mn, name) },
        "!settings": { handler: (mn) => this.handleSettingsShow(mn) },
        "!ready": { handler: (mn) => this.handleReady(mn) },
        "!locktime ": { handler: (mn, _name, _msg, message) => this.handleLockTime(mn, message), whisperOnly: true, prefix: true },
        "!lock10": { handler: (mn, name, msg) => this.handleLockPreset(mn, name, msg) },
        "!lock15": { handler: (mn, name, msg) => this.handleLockPreset(mn, name, msg) },
        "!lock20": { handler: (mn, name, msg) => this.handleLockPreset(mn, name, msg) },
        "!midgamejoin ": { handler: (mn, _name, _msg, message) => this.handleMidGameJoinToggle(mn, message), whisperOnly: true, prefix: true },
        "!testoutfit ": { handler: (mn, _name, _msg, message) => this.handleTestOutfit(mn, message), whisperOnly: true, prefix: true },
        "!setstatus ": { handler: (mn, _name, _msg, message) => this.feedback.setStatus(mn, message.trim().slice("!setstatus ".length)), whisperOnly: true, prefix: true },
        "!free ": { handler: (mn, _name, _msg, message) => this.handleFree(mn, message), whisperOnly: true, prefix: true },
        "!kick ": { handler: (mn, _name, _msg, message) => this.handleKick(mn, message), whisperOnly: true, prefix: true },
        "!feedback remove ": { handler: (mn, _name, _msg, message) => this.feedback.command(mn, message.trim().slice("!feedback ".length)), whisperOnly: true, prefix: true },
        "!feedback list": { handler: (mn) => this.feedback.list(mn), whisperOnly: true },
        "!feedback": { handler: (mn) => this.feedback.prompt(mn), whisperOnly: true },
        "!outfit ": { handler: (mn, name, _msg, message) => this.handleOutfitSubmission(mn, name, message), prefix: true },
        "!outfits": { handler: (mn) => this.handleOutfitsList(mn), whisperOnly: true },
        "!claim ": { handler: (mn, _name, _msg, message) => this.handleClaim(mn, message), whisperOnly: true, prefix: true },
        "!claim": { handler: (mn) => this.handleClaim(mn, ""), whisperOnly: true },
        "!swap": { handler: (mn) => this.handleSwap(mn), whisperOnly: true },
        "!safeword": { handler: (mn, name) => this.handleSafeword(mn, name) },
        "!pause": { handler: (mn, name) => this.handlePause(mn, name) },
        "!resume": { handler: (mn) => this.handleResume(mn) },
        "!reset": { handler: (mn) => this.handleReset(mn), whisperOnly: true },
        "!released": { handler: (mn) => this.handleLockReleaseConfirmation(mn, true) },
        "!stuck": { handler: (mn) => this.handleLockReleaseConfirmation(mn, false) },
        "!yes": { handler: (mn) => this.handleLockVerificationYes(mn) },
        "!no": { handler: (mn) => this.handleLockVerificationNo(mn) },
        "!help player": { handler: (mn) => this.handleHelpPlayer(mn) },
        "!help solo": { handler: (mn) => this.handleHelpSolo(mn) },
        "!help team": { handler: (mn) => this.handleHelpTeam(mn) },
        "!help admin": { handler: (mn) => this.handleHelpAdmin(mn) },
        "!help": { handler: (mn) => this.handleHelp(mn) },
        "!about": { handler: (mn) => this.handleAbout(mn) },
        "!solo race": { handler: (mn, name) => this.solo.start(mn, name, "race"), whisperOnly: true },
        "!solo survive": { handler: (mn, name) => this.solo.start(mn, name, "survive"), whisperOnly: true },
        "!solo": { handler: (mn) => this.bot.whisper(mn, "Usage: /bot solo race or /bot solo survive"), whisperOnly: true },
        "!solo_reset ": { handler: (mn, _name, _msg, message) => this.solo.handleReset(mn, message), whisperOnly: true, prefix: true },
        "!solo_reset": { handler: (mn) => this.solo.handleReset(mn, ""), whisperOnly: true },
        "!gamestats": { handler: (mn) => this.handleGameStats(mn), whisperOnly: true },
        "!scores me": { handler: (mn) => this.solo.handleScoresMe(mn) },
        "!scores race": { handler: (mn) => this.solo.handleScores(mn, "race") },
        "!scores survive": { handler: (mn) => this.solo.handleScores(mn, "survive") },
        "!scores": { handler: (mn) => this.solo.handleScores(mn) },
        "!leaderboard": { handler: (mn) => this.handleLeaderboard(mn) },
        "!lb": { handler: (mn) => this.handleLeaderboard(mn) },
        "!feedback ": { handler: (mn, _name, _msg, message) => this.feedback.command(mn, message.trim().slice("!feedback ".length)), whisperOnly: true, prefix: true },
        "!removed": { handler: (mn, name) => this.handleRemoved(mn, name) },
        "!changelog": { handler: (mn) => this.handleChangelog(mn) },
        "!friend": { handler: (mn, name) => this.handleFriendRequest(mn, name) },
        "!unfriend": { handler: (mn) => this.handleUnfriend(mn) },
        "!veto": { handler: (mn) => this.handleVeto(mn) },
        "!pick ": { handler: (mn, _name, _msg, message) => this.handlePickCommand(mn, message), prefix: true },
        "!pick": { handler: (mn) => this.handlePickCommand(mn, "") },
        "!accept": { handler: (mn) => this.handleVetoAccept(mn) },
        "!continue": { handler: (mn) => this.handleContinue(mn), chatOnly: true },
        "!debugroll ": { handler: (mn, _name, _msg, message) => this.handleDebugRoll(mn, message), whisperOnly: true, prefix: true },
        "!testbeep ": { handler: (mn, _name, _msg, message) => this.handleTestBeep(mn, message), whisperOnly: true, prefix: true },
        // Matchmaking pool. "!bd " (with the space) has to come first or the
        // bare form would swallow every subcommand. All of these work from
        // room chat as well as whisper — replies are always whispered — and
        // "!looking for a game" is a prefix match so the natural phrasing works.
        "!bd ": {
            handler: (mn, name, _msg, message) => this.matchmaking.handleCommand(mn, name, message.trim().slice("!bd".length)),
            prefix: true,
        },
        "!bd": { handler: (mn) => this.matchmaking.handleHelp(mn) },
        "!looking": { handler: (mn, name) => void this.matchmaking.handleLooking(mn, name), prefix: true },
        // Tournament — longer forms first so "!tournament register" isn't
        // swallowed by the bare "!tournament" status command. All of these work
        // from room chat as well as whisper (replies are always whispered);
        // only `setup` is whisper-only, because its follow-up answers are
        // free text and would be noise in chat.
        "!tournament setup": { handler: (mn) => this.tournament.handleSetup(mn), whisperOnly: true },
        "!tournament register": { handler: (mn, name) => this.tournament.handleRegister(mn, name) },
        "!tournament withdraw": { handler: (mn) => this.tournament.handleWithdraw(mn) },
        "!tournament advance": { handler: (mn) => this.tournament.handleAdvance(mn) },
        "!tournament resume": { handler: (mn) => this.tournament.handleResume(mn) },
        "!tournament cancel": { handler: (mn) => this.tournament.handleCancel(mn) },
        "!tournament pause": { handler: (mn) => this.tournament.handlePause(mn) },
        "!tournament status": { handler: (mn) => this.tournament.handleStatus(mn) },
        "!tournament play": { handler: (mn, name) => this.tournament.handlePlay(mn, name) },
        "!tournament serve": { handler: (mn) => this.tournament.handleServe(mn) },
        "!tournament stop": { handler: (mn) => this.tournament.handleStop(mn) },
        "!tournament rules": { handler: (mn) => this.tournament.handleRules(mn) },
        "!tournament": { handler: (mn) => this.tournament.handleStatus(mn) },
    };

    // "bot" is a `/bot <command>` (see handleBotCommand). It is private like a
    // whisper, and nobody else sees it, so it may run both whisper-only and
    // chat-only commands. Returns whether a command ran.
    private dispatchCommand(memberNumber: number, name: string, message: string, msg: string, source: "whisper" | "chat" | "bot"): boolean {
        for (const [command, def] of Object.entries(this.commandTable)) {
            const matches = def.prefix ? msg.startsWith(command) : msg === command;
            if (!matches) continue;
            if (def.whisperOnly && source === "chat") continue;
            if (def.chatOnly && source === "whisper") continue;
            def.handler(memberNumber, name, msg, message);
            return true;
        }
        return false;
    }

    private isCommand(msg: string): boolean {
        return Object.entries(this.commandTable).some(([command, def]) =>
            def.prefix ? msg.startsWith(command) : msg === command);
    }

    // `/bot <text>` is BC's own command for talking to bots: the player's
    // client sends it as a Hidden message ("ChatRoomBot <text>") to each
    // character in the room, so it never shows in room chat. That is the
    // point — "/bot roll" does what "!roll" does without the room seeing
    // the line. Every "!" command still works as before.
    //
    // The text is handled exactly like a whisper, so every prompt answer
    // works too ("/bot yes", "/bot 2", "/bot skip"). A leading "!" is added
    // when the text is a command ("/bot roll" -> "!roll"), except for the
    // yes/no answers and while the player owes a free-text reply, where the
    // raw text is what the prompt wants.
    public handleBotCommand(memberNumber: number, name: string, text: string): void {
        text = this.stripOocParens(text.trim());
        if (!text) {
            this.bot.whisper(memberNumber, "Try /bot help — any ! command works after /bot, e.g. /bot join or /bot roll.");
            return;
        }
        const lower = text.toLowerCase();
        // The safeword is never an answer, whatever is being asked.
        const isAnswer = lower !== "safeword" && (["yes", "y", "no", "n"].includes(lower) || this.expectsFreeText(memberNumber, lower));
        const message = !lower.startsWith("!") && !isAnswer && this.isCommand("!" + lower) ? "!" + text : text;
        log(`/bot from ${name} (#${memberNumber}): ${text}${message !== text ? ` -> ${message}` : ""}`);
        this.handleWhisper(memberNumber, name, message, "bot");
    }

    // True while this player's next whisper is free text a prompt is waiting
    // for, which "/bot" must pass through untouched.
    private expectsFreeText(memberNumber: number, text: string): boolean {
        // One word that's a command, like "/bot roll", isn't somebody's feedback.
        return (this.feedback.isWaiting(memberNumber) && /\s/.test(text))
            || this.tournament.isSettingUp(memberNumber)
            || this.solo.isAwaitingPrizeDescription(memberNumber)
            || this.pendingSlotConsent.has(memberNumber)
            || this.pendingWinner69Assignment?.winnerNumber === memberNumber;
    }

    // Reciprocate a friending so the player can see the room on their friend
    // list. BC has no friend-request event: picking "Add friend with
    // notification" makes their client send a Hidden ChatRoomFriendRequestAdd
    // chat message, which index.ts routes here. The silent option sends
    // nothing at all, so !friend exists as the manual path to the same place.
    public handleFriendRequest(memberNumber: number, name: string): void {
        if (this.bot.isFriend(memberNumber)) {
            this.bot.whisper(memberNumber,
                `You're already on my friend list! If you can't see me, add me from your own ` +
                `friend list too — BC only shows us to each other when we've both added.`
            );
            // Already friends but possibly mid-registration (e.g. they whispered
            // !friend twice) — let the tournament finish its handshake anyway.
            this.tournament.onFriendAdded(memberNumber, name);
            this.matchmaking.onFriendAdded(memberNumber);
            return;
        }

        this.bot.addFriend(memberNumber);
        logGameEvent(`Friend request from ${name} (#${memberNumber}) — added back.`);
        this.bot.whisper(memberNumber,
            `Added you back! 🎲 I'll now show up on your friend list whenever I'm online, ` +
            `with the room name and how many players are in it — so you can tell at a glance ` +
            `when a game is running. If you haven't added me on your side yet, do that and ` +
            `I'll appear. Type /bot unfriend any time to undo this.`
        );

        // Completes a tournament registration, or a matchmaking sign-up, that
        // was waiting on this link.
        this.tournament.onFriendAdded(memberNumber, name);
        this.matchmaking.onFriendAdded(memberNumber);
    }

    private handleUnfriend(memberNumber: number): void {
        if (!this.bot.removeFriend(memberNumber)) {
            this.bot.whisper(memberNumber, "You weren't on my friend list to begin with.");
            return;
        }
        // Their pool entry survives, but nothing can reach it — say so rather
        // than leaving them wondering why the beeps stopped.
        const poolNote = this.matchmaking.isRegistered(memberNumber)
            ? ` Heads up: you're still in the matchmaking pool, but beeps only go to friends — so you won't get game ` +
              `calls until you friend me again (or type /bot bd unregister to leave the pool for good).`
            : "";
        this.bot.whisper(memberNumber,
            `Removed you from my friend list — I won't show up there any more. ` +
            `Type /bot friend if you ever want me back.${poolNote}`
        );
    }

    // Yes/No confirmation for a pending !join. Shared by handleWhisper and
    // handleChat so a player can confirm from either channel. Returns true
    // if the message was consumed as a yes/no answer.
    private tryHandleYesNoJoin(memberNumber: number, name: string, msg: string): boolean {
        if (!this.pendingYesNoJoin.has(memberNumber)) return false;
        const pending = this.pendingYesNoJoin.get(memberNumber)!;

        // "Same settings as last time?" — SAME / CHANGE / CANCEL. A bare "no"
        // reads as "not these", so it goes to CHANGE (CANCEL is still there).
        if (pending.savedOffer) {
            const reply = msg.replace(/[^a-z0-9 ]/g, " ").replace(/\s+/g, " ").trim();
            if (/^(same|1|yes|y|yeah|yea|yep|yup|sure|ok|okay)( please)?$/.test(reply)) {
                this.pendingYesNoJoin.delete(memberNumber);
                logGameEvent(`[Settings] ${name} (#${memberNumber}) joined with saved settings`);
                this.completeJoin(memberNumber, name, pending.inlineMin, pending.inlineMax, pending.savedOffer.toysConsent, pending.savedOffer);
                return true;
            }
            if (/^(change|2|new|edit|no|n|nope|nah)$/.test(reply)) {
                pending.savedOffer = undefined;
                pending.toysConsent = true;
                this.sendJoinPrompt(memberNumber);
                return true;
            }
            if (/^(cancel|cancle|3|pass|no thanks)$/.test(reply)) {
                this.pendingYesNoJoin.delete(memberNumber);
                this.bot.whisper(memberNumber, "No problem! Come back anytime.");
                return true;
            }
            return false;
        }

        // Forgiving about how people actually type it, in chat or a whisper:
        // "Yes!", "yes.", "**yes**", "!yes", "yeah", "no toys please",
        // "cancel" (or "cancle"). Punctuation and emphasis are stripped first.
        const answer = msg.replace(/[^a-z0-9 ]/g, " ").replace(/\s+/g, " ").trim();
        const isYes = /^(1|yes|y|yeah|yea|yep|yup|sure|ok|okay)( please)?$/.test(answer);
        const isNoToys = /^(2|(yes )?(no toys?|notoys?|without toys|skip( the)? toys)( please)?)$/.test(answer);
        const isCancel = /^(3|no|n|nope|cancel|cancle|pass|no thanks)$/.test(answer);

        if (isYes) {
            this.pendingYesNoJoin.delete(memberNumber);
            pending.toysConsent = true;
            this.completeJoin(memberNumber, name, pending.inlineMin, pending.inlineMax, pending.toysConsent);
            return true;
        }
        if (isNoToys) {
            this.pendingYesNoJoin.delete(memberNumber);
            this.completeJoin(memberNumber, name, pending.inlineMin, pending.inlineMax, false);
            return true;
        }
        if (isCancel) {
            this.pendingYesNoJoin.delete(memberNumber);
            this.bot.whisper(memberNumber, "No problem! Come back anytime.");
            return true;
        }
        return false;
    }

    // Returning player's reply to "Same outfit this time?" (1/same or 2/new;
    // yes/no too). Shared by whisper and room chat. True if it was an answer.
    private tryHandleOutfitChoice(memberNumber: number, answer: string): boolean {
        const player = this.players.get(memberNumber);
        if (!player?.awaitingOutfitChoice) return false;
        if (answer === "1" || answer === "same" || answer === "yes") {
            player.awaitingOutfitChoice = false;
            // Saved settings + same outfit = nothing left to declare: ready them.
            this.handleSame(memberNumber, !!player.savedSettings);
            return true;
        }
        if (answer === "2" || answer === "new" || answer === "no") {
            player.awaitingOutfitChoice = false;
            this.bot.whisper(memberNumber,
                `Declare your outfit:\n` +
                `/bot wearing - go through it one item at a time (yes/no)\n` +
                `/bot wearing [items] - e.g. /bot wearing shoes socks top bottom bra panties\n` +
                `/bot naked - if you have nothing on\n` +
                `Type /bot ready when done.`
            );
            return true;
        }
        return false;
    }

    // A forgiving yes/no for answers typed in room chat: "Yes!", "yeah",
    // "ok", "nope". Takes text already reduced to letters, digits and spaces.
    // Null when it isn't a yes or a no, so ordinary chat is left alone.
    private parseYesNo(answer: string): boolean | null {
        if (/^(yes|y|yeah|yea|yep|yup|sure|ok|okay)( please)?$/.test(answer)) return true;
        if (/^(no|n|nope|nah)( thanks| thank you)?$/.test(answer)) return false;
        return null;
    }

    // Strips one layer of enclosing parens so BC's out-of-character
    // convention — e.g. "(!claim)" or "(help)" — parses the same as the
    // bare command. Only affects what the bot reads internally; the
    // player's own message still displays with the parens intact to
    // everyone else in the room. Ported from WD, which already had this —
    // BD never did, and it silently ate commands wrapped in parens (found
    // via a real !claim failure: a winner's "(!claim)" whisper never
    // matched the command table at all).
    private stripOocParens(text: string): string {
        const trimmed = text.trim();
        const match = trimmed.match(/^\(([\s\S]*)\)$/);
        return match ? match[1].trim() : trimmed;
    }

    public handleWhisper(memberNumber: number, name: string, message: string, source: "whisper" | "bot" = "whisper"): void {
        message = this.stripOocParens(message);
        const msg = message.toLowerCase();

        // Bare "!feedback" prompts the player to whisper their feedback next.
        // Their following whisper is collected as feedback unless it's itself
        // a command (starts with "!"), in which case it's processed normally.
        // The same for the yes/no of an admin writing it down for someone else.
        if (this.feedback.takes(memberNumber, message)) return;

        // Admin partway through the !tournament setup interview — their plain
        // whispers are answers ("1 hour", "yes"), so they must be intercepted
        // before command dispatch. Commands still work: an answer starting
        // with "!" falls through, and "cancel" aborts the interview.
        if (this.tournament.isSettingUp(memberNumber) && !msg.startsWith("!")) {
            if (this.tournament.handleSetupAnswer(memberNumber, message)) return;
        }

        // "Ready to serve your punishment?" yes/no, asked on entering the room.
        if (this.tournament.tryHandleServePrompt(memberNumber, msg)) return;

        // "Ready for your next tournament game?" yes/no, asked after finishing
        // one. Ahead of the solo clothing Q&A below, which also takes yes/no —
        // a player answering this prompt has no solo game running, so there's
        // no real ambiguity, but order makes that explicit.
        if (this.tournament.tryHandleNextGamePrompt(memberNumber, msg)) return;

        // Winner's 69 bonus assignment phase (before the lock-time vote) —
        // winner whispers a player name to give them 5 min, or "skip".
        if (this.tryHandleWinner69Assignment(memberNumber, msg)) return;

        // Pending lock-time vote (after a win/game-over, before end-game
        // locks go on) — accepts 1/2/3 from bound players and winner.
        if (this.tryHandleEndGameLockVote(memberNumber, msg)) return;

        // Guided clothing Q&A takes priority over other commands while active
        const player = this.players.get(memberNumber);
        if (player && player.clothingQuestionIndex !== null && (msg === "yes" || msg === "y" || msg === "no" || msg === "n")) {
            this.handleGuidedAnswer(memberNumber, msg);
            return;
        }

        // Pre-game toys consent question, while this player hasn't answered yet.
        if (this.awaitingToysConsent && player?.toysConsent === null && (msg === "yes" || msg === "y" || msg === "no" || msg === "n")) {
            this.recordToysConsentAnswer(memberNumber, msg === "yes" || msg === "y");
            return;
        }

        // Pre-game prize opt-in question, while this player hasn't answered yet.
        if (this.awaitingPrizeConsent && player?.prizeConsent === null && (msg === "yes" || msg === "y" || msg === "no" || msg === "n")) {
            this.recordPrizeConsentAnswer(memberNumber, msg === "yes" || msg === "y");
            return;
        }

        // Individual prize opt-in question for a late joiner, while pending.
        if (this.awaitingLatePrizeConsent.has(memberNumber) && (msg === "yes" || msg === "y" || msg === "no" || msg === "n")) {
            this.handleLatePrizeConsentAnswer(memberNumber, msg === "yes" || msg === "y");
            return;
        }

        // Toys consent question for a mid-game joiner, while pending.
        if (this.pendingLateJoinToysConsent.has(memberNumber) && (msg === "yes" || msg === "y" || msg === "no" || msg === "n")) {
            this.handleLateJoinToysConsentAnswer(memberNumber, msg === "yes" || msg === "y");
            return;
        }

        // Solo "sensitive items OK?" before the game starts.
        if (this.solo.isAwaitingSensitiveAnswer(memberNumber) && (msg === "yes" || msg === "y" || msg === "no" || msg === "n")) {
            this.solo.handleSensitiveAnswer(memberNumber, msg === "yes" || msg === "y");
            return;
        }

        // Themed bondage offer after a solo loss — !yes applies it, !no falls back to preset.
        if (this.solo.hasThemeOffer(memberNumber) && (msg === "!yes" || msg === "yes" || msg === "!no" || msg === "no")) {
            const accepted = msg === "!yes" || msg === "yes";
            if (accepted) this.solo.acceptThemeOffer(memberNumber);
            else this.solo.declineThemeOffer(memberNumber);
            return;
        }

        // Solo/tournament setup: "same outfit as last time?" — must be checked
        // before the yes/no clothing Q&A below, since it accepts yes/no too.
        if (this.solo.hasPendingOutfitChoice(memberNumber)) {
            if (this.solo.handleOutfitChoice(memberNumber, msg)) return;
        }

        // Solo game setup: guided clothing Q&A (yes/no), same as !wearing
        if (this.solo.hasPendingSetup(memberNumber) && (msg === "yes" || msg === "y" || msg === "no" || msg === "n")) {
            this.solo.handleClothingAnswer(memberNumber, msg);
            return;
        }

        // Solo game roll takes priority over the multiplayer !roll while active,
        // so it never interferes with multiplayer turn order.
        if (["!roll", "!r", "!rool", "!rol", "!oll"].includes(msg) && this.solo.hasGame(memberNumber)) {
            this.solo.handleRoll(memberNumber);
            return;
        }

        // Solo item-removal confirmation, while waiting on it. Only intercepts
        // when the solo game is actually pausing for it, so multiplayer's
        // !removed keeps working for players also in solo.
        if (msg === "!removed" && this.solo.isAwaitingRemoval(memberNumber)) {
            this.solo.handleRemoved(memberNumber);
            return;
        }

        // Solo prize question: yes/no after a solo game finishes.
        if (this.solo.isAwaitingPrizeQuestion(memberNumber) && (msg === "yes" || msg === "y" || msg === "no" || msg === "n")) {
            this.solo.handlePrizeQuestion(memberNumber, msg === "yes" || msg === "y");
            return;
        }

        // Solo prize description: free-form whisper captured as feedback.
        if (this.solo.isAwaitingPrizeDescription(memberNumber)) {
            this.solo.handlePrizeDescription(memberNumber, message);
            return;
        }

        // Returning player outfit choice: "same/1" or "new/2" reply to the
        // "same outfit this time?" whisper sent at join. Cleared once answered,
        // or implicitly bypassed if they use !wearing/!naked/!same directly.
        if (player?.awaitingOutfitChoice) {
            if (this.tryHandleOutfitChoice(memberNumber, msg)) return;
            // Any outfit command clears the flag and falls through normally.
            if (msg === "!wearing" || msg.startsWith("!wearing ") || msg === "!naked" || msg === "!same") {
                player.awaitingOutfitChoice = false;
            }
        }

        // "Normal or Pick-a-loser?" from the player starting a game.
        if (this.tryHandleGameModeChoice(memberNumber, msg)) return;

        // Yes/No confirmation for pending !join
        if (this.tryHandleYesNoJoin(memberNumber, name, msg)) return;

        // Team mode: host's numeric reply to "How many players per team?"
        if (this.tryHandleTeamSizeReply(memberNumber, msg)) return;

        // Team mode: active player's keep/drop parity vote
        if (this.tryHandleTeamParityVote(memberNumber, msg)) return;

        // Lock verification: accept bare "yes"/"no" too, so OOC responses
        // like "(yes)"/"(no)" (which strip down to just "yes"/"no") work
        // alongside "!yes"/"!no" and "(!yes)"/"(!no)" (handled by dispatchCommand).
        if (this.pendingLockVerifications.has(memberNumber)) {
            if (msg === "yes" || msg === "y") {
                this.handleLockVerificationYes(memberNumber);
                return;
            }
            if (msg === "no" || msg === "n") {
                this.handleLockVerificationNo(memberNumber);
                return;
            }
        }

        // Min/max reply from host during lobby setup — intercept any message
        // that starts with a digit so commands still fall through normally.
        // Scoped to the open lobby: once the game starts, a digit whisper from
        // the host must not be swallowed (e.g. a player-pick item number).
        if (this.awaitingMinMaxReply && this.lobbyOpen && memberNumber === this.hostMemberNumber && /^\d/.test(msg)) {
            this.awaitingMinMaxReply = false;
            const parts = msg.trim().split(/\s+/);
            const n1 = parseInt(parts[0], 10);
            const n2 = parts.length >= 2 ? parseInt(parts[1], 10) : n1;
            const error = this.validateMinMax(n1, n2);
            if (error) {
                this.awaitingMinMaxReply = true;
                this.bot.whisper(memberNumber, `${error} Please try again (e.g. '2 6').`);
                return;
            }
            this.minPlayers = n1;
            this.maxPlayers = n2;
            const hostName = this.players.get(memberNumber)?.name ?? name;
            this.announceGameStart(hostName);
            return;
        }

        // Bondage mode question ("outfit" or "pick"), while unanswered — either
        // the pre-game group question or a late joiner's individual question.
        if (player && player.bondageMode === null &&
            (this.awaitingBondageMode || this.awaitingLateBondageMode.has(memberNumber))) {
            if (this.tryHandleBondageModeAnswer(memberNumber, msg)) return;
        }

        // Pick-a-loser: the player who rolled the 1 choosing who loses.
        if (this.tryHandleLoserPick(memberNumber, message, false)) return;

        // Picker's slot/item choice for an in-flight player-pick selection.
        if (this.tryHandleBondagePickInput(memberNumber, message)) return;

        // Veto target's bare yes/no (aliases for !accept/!veto).
        if (this.tryHandleVetoYesNo(memberNumber, msg)) return;

        // Slot-consent answer (comma-separated slot list or "all"). Only
        // consumes non-command whispers, which would otherwise be ignored.
        if (this.pendingSlotConsent.has(memberNumber) && !msg.startsWith("!")) {
            this.handleSlotConsentAnswer(memberNumber, message);
            return;
        }

        // "Remember your answers?" after a first game. Last, so every other
        // pending yes/no question gets its answer first.
        if (this.tryHandleSaveOffer(memberNumber, name, msg, !msg.startsWith("!"))) return;

        const handled = this.dispatchCommand(memberNumber, name, message, msg, source);

        // Nothing else it could be: their answer to a reply we whispered them, perhaps.
        if (!handled && source === "whisper" && this.feedback.answers(memberNumber, message)) return;

        // A plain whisper that matches nothing stays unanswered (players chat
        // with the bot), but "/bot" is always addressed to it, so say so.
        if (!handled && source === "bot") {
            this.bot.whisper(memberNumber, `I don't know "/bot ${message}". Try /bot help.`);
        }
    }

    public handleChat(memberNumber: number, name: string, message: string): void {
        message = this.stripOocParens(message);
        const msg = message.toLowerCase();

        // Which of the bot's questions may be answered out loud was DW's call
        // (2026-11-16). Out loud: toys, prize, outfit-or-pick, same outfit
        // again, the lock-time vote and the locks-OK check. Private: clothing,
        // areas allowed, the picker's choice, the winner's 69 minutes, the
        // host's player count, the team keep/drop vote, tournament prompts.
        // Only something that looks like an answer is acted on, so ordinary
        // chat from someone with a question pending is left alone.
        const player = this.players.get(memberNumber);
        const answer = msg.replace(/[^a-z0-9 ]/g, " ").replace(/\s+/g, " ").trim();
        const yesNo = this.parseYesNo(answer);
        const yesNoWord = yesNo === null ? null : yesNo ? "yes" : "no";
        const keepItSecret = "🤫 Let's keep what you're wearing our little secret — whisper yes or no to just me (or /bot yes).";

        // Clothing (multiplayer !wearing Q&A): private, to keep the surprise.
        if (player && player.clothingQuestionIndex !== null && yesNo !== null) {
            this.bot.whisper(memberNumber, keepItSecret);
            return;
        }

        // Solo "sensitive items OK?" — out loud is fine, like toys and prize.
        if (this.solo.isAwaitingSensitiveAnswer(memberNumber) && yesNo !== null) {
            this.solo.handleSensitiveAnswer(memberNumber, yesNo);
            return;
        }

        // Solo "same outfit as last time?" — fine out loud. Ahead of the solo
        // clothing nudge below, which would otherwise catch the yes/no.
        if (this.solo.hasPendingOutfitChoice(memberNumber) && (["1", "2", "same", "new"].includes(answer) || yesNoWord)) {
            this.solo.handleOutfitChoice(memberNumber, yesNoWord ?? answer);
            return;
        }

        // Solo clothing Q&A: private, same as multiplayer.
        if (this.solo.hasPendingSetup(memberNumber) && yesNo !== null) {
            this.bot.whisper(memberNumber, keepItSecret);
            return;
        }

        // Pick-a-loser: choosing who loses is public by nature, so out loud is
        // fine. Only a real number or name counts; other chat is left alone.
        if (this.tryHandleLoserPick(memberNumber, message, true)) return;

        // Toys OK? (pre-game, and for a mid-game joiner) — out loud is fine.
        if (this.awaitingToysConsent && player?.toysConsent === null && yesNo !== null) {
            this.recordToysConsentAnswer(memberNumber, yesNo);
            return;
        }
        if (this.pendingLateJoinToysConsent.has(memberNumber) && yesNo !== null) {
            this.handleLateJoinToysConsentAnswer(memberNumber, yesNo);
            return;
        }

        // Be a prize? (pre-game, and for a late joiner) — out loud is fine.
        if (this.awaitingPrizeConsent && player?.prizeConsent === null && yesNo !== null) {
            this.recordPrizeConsentAnswer(memberNumber, yesNo);
            return;
        }
        if (this.awaitingLatePrizeConsent.has(memberNumber) && yesNo !== null) {
            this.handleLatePrizeConsentAnswer(memberNumber, yesNo);
            return;
        }

        // Same outfit this time? (multiplayer) — out loud is fine.
        if (player?.awaitingOutfitChoice && this.tryHandleOutfitChoice(memberNumber, yesNoWord ?? answer)) return;

        // Outfit or pick? — out loud is fine. tryHandleBondageModeAnswer only
        // takes real answers (pick/outfit/1/2) and ignores anything else.
        if (player && player.bondageMode === null &&
            (this.awaitingBondageMode || this.awaitingLateBondageMode.has(memberNumber))) {
            if (this.tryHandleBondageModeAnswer(memberNumber, answer)) return;
        }

        // Locks OK? check after the end-game locks — out loud is fine.
        if (this.pendingLockVerifications.has(memberNumber) && yesNo !== null) {
            if (yesNo) this.handleLockVerificationYes(memberNumber);
            else this.handleLockVerificationNo(memberNumber);
            return;
        }

        // Theme offer yes/no after a solo loss — out loud is fine.
        if (this.solo.hasThemeOffer(memberNumber) && yesNo !== null) {
            if (yesNo) this.solo.acceptThemeOffer(memberNumber);
            else this.solo.declineThemeOffer(memberNumber);
            return;
        }

        // Remember your answers? — out loud is fine, but only SAVE / NO SAVE.
        if (this.tryHandleSaveOffer(memberNumber, name, msg, false)) return;

        // Private answers typed in the room: nudge rather than ignore them.
        // Areas allowed (pick mode).
        if (this.pendingSlotConsent.has(memberNumber) &&
            (answer === "all" || answer.split(" ").some(t => t in CONSENT_TOKEN_GROUPS))) {
            this.bot.whisper(memberNumber, "Psst — send the areas you allow privately: whisper them to me, or /bot arms, legs, mouth... (or /bot all).");
            return;
        }
        // The picker's slot or item choice.
        if (this.pendingBondagePick?.pickerNumber === memberNumber &&
            this.pendingBondagePick.stage !== "veto" && /^\d+$/.test(answer)) {
            this.bot.whisper(memberNumber, `Psst — make your pick privately so it's a surprise: whisper ${answer} to me, or /bot ${answer}.`);
            return;
        }
        // The winner handing out their 69 minutes.
        if (this.pendingWinner69Assignment?.winnerNumber === memberNumber &&
            (["skip", "done", "0", "none", "no one"].includes(answer) ||
             this.pendingWinner69Assignment.boundPlayers.some(p => p.name.toLowerCase().startsWith(answer) && answer.length >= 2))) {
            this.bot.whisper(memberNumber, `Psst — hand out your 69 minutes privately: whisper the name to me, or /bot ${answer}.`);
            return;
        }

        // Solo game roll takes priority over the multiplayer !roll while active,
        // so a roll typed in room chat (instead of whispered) still counts and
        // doesn't get silently swallowed by the multiplayer roll handler.
        //
        // Tournament games are the exception: those rolls must be whispered.
        // A competitive match played out loud in the room lets everyone follow
        // an opponent's score live, and it's noise for anyone not in the
        // tournament. Nudge rather than roll, so the player doesn't burn a roll
        // by typing it in the wrong place.
        if (["!roll", "!r", "!rool", "!rol", "!oll"].includes(msg) && this.solo.hasGame(memberNumber)) {
            if (this.solo.isTournamentGame(memberNumber)) {
                this.bot.whisper(memberNumber,
                    "Psst — tournament rolls are private: type /bot roll (or whisper !roll to me). That one wasn't counted, so send it again.");
                return;
            }
            this.solo.handleRoll(memberNumber);
            return;
        }

        // Solo item-removal confirmation, while waiting on it (see handleWhisper).
        // Whisper-only during a tournament game for the same reason as !roll —
        // it reveals the player's progress through their outfit.
        if (msg === "!removed" && this.solo.isAwaitingRemoval(memberNumber)) {
            if (this.solo.isTournamentGame(memberNumber)) {
                this.bot.whisper(memberNumber,
                    "Psst — tournament games are private: type /bot removed (or whisper !removed to me).");
                return;
            }
            this.solo.handleRemoved(memberNumber);
            return;
        }

        // "Normal or Pick-a-loser?" — out loud is fine.
        if (this.tryHandleGameModeChoice(memberNumber, msg)) return;

        // Yes/No confirmation for pending !join — nothing sensitive here, so
        // accept it from chat the same as a whisper.
        if (this.tryHandleYesNoJoin(memberNumber, name, msg)) return;

        // Min/max reply from host during lobby setup is whisper-only — nudge
        // instead of silently dropping their digits.
        if (this.awaitingMinMaxReply && memberNumber === this.hostMemberNumber && /^\d/.test(msg)) {
            this.bot.whisper(memberNumber, "Psst — send your min and max privately, e.g. `/bot 2 6` (or whisper `2 6` to me).");
            return;
        }

        // Team mode: host's numeric reply to "How many players per team?" —
        // public setup, so accepted from chat the same as a whisper.
        if (this.tryHandleTeamSizeReply(memberNumber, msg)) return;

        // Team mode keep/drop parity vote is whisper-only — nudge instead of
        // silently dropping it.
        if (this.awaitingTeamParityVote && this.teamParityVoters.has(memberNumber) &&
            (msg === "keep" || msg === "drop")) {
            this.bot.whisper(memberNumber, "Psst — vote privately: /bot keep or /bot drop (or whisper it to me).");
            return;
        }

        // Lock-time vote (1/2/3) — out loud is fine. Only a bare 1, 2 or 3 is
        // passed on: the vote handler answers anything else from a voter with
        // "Please reply 1, 2 or 3", which would nag them for ordinary chat.
        if (this.pendingLockTimeVote?.allVoters.some(p => p.memberNumber === memberNumber) &&
            (answer === "1" || answer === "2" || answer === "3")) {
            this.tryHandleEndGameLockVote(memberNumber, answer);
            return;
        }

        // !solo / !solo race / !solo survive are whisper-only — nudge instead
        // of silently dropping the command.
        if (msg === "!solo" || msg.startsWith("!solo ")) {
            this.bot.whisper(memberNumber, "Solo games are private! Type `/bot solo race` or `/bot solo survive` to get started.");
            return;
        }

        // The restraint someone picked for you: a yes/no said out loud counts
        // too. Only the target's answer, and only during the veto window, so
        // nobody else saying "yes" in chat is taken as an answer.
        if (this.tryHandleVetoYesNo(memberNumber, msg)) return;

        // !feedback is whisper-only — nudge instead of silently dropping it.
        if (msg === "!feedback" || msg.startsWith("!feedback ")) {
            this.feedback.outLoud(memberNumber);
            return;
        }

        // A clothing list typed in the room still counts, but the room has
        // just seen it, so ask for privacy next time (DW, 2026-11-16).
        const declaredOutLoud = msg.startsWith("!wearing ") || msg === "!naked";
        const handled = this.dispatchCommand(memberNumber, name, message, msg, "chat");
        if (handled && declaredOutLoud) {
            this.bot.whisper(memberNumber,
                "🤫 Got it! Next time let's keep what you're wearing our little secret — whisper it to me, or type /bot wearing … so only I see it.");
        }
    }

    // ============================================================
    // COMMAND HANDLERS
    // ============================================================

    // Returns true if the player's permissions allow the bot to apply items.
    // On any failure, whispers the player a specific remediation message and
    // returns false so the caller can abort the join.
    private checkPlayerPermissions(memberNumber: number, name: string): boolean {
        const char = this.characterDataCache.get(memberNumber);
        if (!char) {
            log(`Permission pre-flight for ${name} (#${memberNumber}): no character data cached, skipping.`);
            return true;
        }

        const oss = char.OnlineSharedSettings;
        let passed = true;

        // AllowItem === false means the player has globally blocked item interactions.
        if (oss?.AllowItem === false) {
            this.bot.whisper(memberNumber,
                "⚠️ To play Strip Dice, you need to allow item interactions. " +
                "Go to Online Settings → Items and enable \"Allow others to add items\", then /bot join again."
            );
            log(`Permission pre-flight: ${name} (#${memberNumber}) has AllowItem=false.`);
            passed = false;
        }

        return passed;
    }

    private handleJoin(memberNumber: number, name: string, rawMessage: string = "", modeChosen: boolean = false): void {
        if (this.pendingLateJoinToysConsent.has(memberNumber)) {
            this.bot.whisper(memberNumber, "Please answer the toy consent question above first (yes/no).");
            return;
        }
        if (this.state === GameState.TeamSetup) {
            this.handleTeamJoin(memberNumber, name, rawMessage);
            return;
        }
        if (this.isTeamMode && !this.players.has(memberNumber)) {
            this.bot.whisper(memberNumber, "A team game is in progress — you're welcome to watch! Type /bot help for more info.");
            return;
        }
        if (this.state === GameState.Idle && Date.now() < this.gameCooldownUntil) {
            const remainingMin = Math.ceil((this.gameCooldownUntil - Date.now()) / 60000);
            this.bot.whisper(memberNumber,
                `⏳ We just wrapped up a game — give everyone a few minutes to confirm their locks released properly before the next one starts. Try /bot join again in about ${remainingMin} minute${remainingMin === 1 ? "" : "s"}.`
            );
            return;
        }
        if (this.state === GameState.Idle && this.checkPendingUpdate()) {
            return;
        }
        if (this.bondagePhaseStarted) {
            this.handleLateJoin(memberNumber, name);
            return;
        }

        const gameInProgress = this.state !== GameState.Idle && this.state !== GameState.Registration && this.state !== GameState.Countdown;
        const midGame = this.state === GameState.Rolling || this.state === GameState.WaitingRemove || this.state === GameState.WaitingBondage || this.state === GameState.PausedForJoin || this.state === GameState.Paused;

        if (gameInProgress && (!this.allowMidGameJoin || !midGame)) {
            this.bot.whisper(memberNumber, "Sorry, a game is already in progress. Wait for the next round!");
            return;
        }
        if (this.players.has(memberNumber)) {
            this.bot.whisper(memberNumber, "You've already joined! Type /bot wearing followed by your items, or /bot naked if you have nothing on.");
            return;
        }

        // Lobby max-player cap — check before double-confirm so a full game
        // doesn't waste a confirm slot on someone who can't join anyway.
        if (this.lobbyOpen && !midGame && this.players.size >= this.maxPlayers) {
            this.bot.whisper(memberNumber, `The game is currently full (${this.players.size}/${this.maxPlayers} players). Stick around and watch — you can jump in next game!`);
            return;
        }

        if (this.pendingYesNoJoin.has(memberNumber)) {
            this.bot.whisper(memberNumber, "You already have a pending join — reply Yes or No to my last message.");
            return;
        }

        // Whoever starts a fresh game chooses Normal or Pick-a-loser first.
        if (!modeChosen && this.state === GameState.Idle && this.players.size === 0 &&
            this.pendingYesNoJoin.size === 0 && !this.isTeamMode) {
            this.askGameMode(memberNumber, name, rawMessage);
            return;
        }

        // Parse optional inline min/max: "!join 3 5" or "!join 4"
        const parts = rawMessage.trim().split(/\s+/);
        let inlineMin: number | null = null;
        let inlineMax: number | null = null;
        if (parts.length >= 2) {
            const n1 = parseInt(parts[1], 10);
            if (!isNaN(n1)) { inlineMin = n1; inlineMax = n1; }
        }
        if (parts.length >= 3) {
            const n2 = parseInt(parts[2], 10);
            if (!isNaN(n2)) { inlineMax = n2; }
        }

        // Saved answers: question 1 of 2 is "same settings as last time?"
        // (question 2, the outfit, follows once they're in).
        const saved = this.savedSettingsFor(memberNumber);
        if (saved && this.hasCompleteSettings(saved)) {
            this.pendingYesNoJoin.set(memberNumber, { name, inlineMin, inlineMax, toysConsent: saved.toysConsent, savedOffer: saved });
            this.bot.whisper(memberNumber,
                `Welcome back! 🎲 Your saved settings:\n` +
                `${this.describeSettings(saved, false)}\n` +
                `If you lose everything you'll be bound for ~${this.lockDurationMinutes} min at the end.\n` +
                `1. ✅ SAME — join with these\n` +
                `2. ✏️ CHANGE — answer the questions again\n` +
                `3. ❌ CANCEL — pass this time\n` +
                `Say the number or the word in the room, or whisper it to me.`
            );
            return;
        }

        this.pendingYesNoJoin.set(memberNumber, { name, inlineMin, inlineMax, toysConsent: true });
        this.sendJoinPrompt(memberNumber);
    }

    private sendJoinPrompt(memberNumber: number): void {
        this.bot.whisper(memberNumber,
            `If you lose everything you'll be bound for ~${this.lockDurationMinutes} min at the end (everyone locked gets a small vote on the time). The winner may also add toys as a prize.\n` +
            `1. ✅ YES — join with the full experience\n` +
            `2. 🧸 NO TOYS — join, but skip the toys\n` +
            `3. ❌ CANCEL — pass this time\n` +
            `Say the number or the word in the room, or whisper it to me.`
        );
    }

    private completeJoin(memberNumber: number, name: string, inlineMin: number | null, inlineMax: number | null, toysConsent: boolean = true, saved: SavedSettings | null = null): void {
        if (!this.checkPlayerPermissions(memberNumber, name)) {
            return;
        }

        const midGame = this.state === GameState.Rolling || this.state === GameState.WaitingRemove || this.state === GameState.WaitingBondage || this.state === GameState.PausedForJoin || this.state === GameState.Paused;

        if (midGame && this.toysAllowed) {
            this.gateLateJoinOnToysConsent(memberNumber,
                () => this.finishCompleteJoin(memberNumber, name, inlineMin, inlineMax, midGame, toysConsent, saved),
                () => {} // declined — cancellation whisper already sent, don't add them as a player
            );
            return;
        }

        this.finishCompleteJoin(memberNumber, name, inlineMin, inlineMax, midGame, toysConsent, saved);
    }

    private finishCompleteJoin(memberNumber: number, name: string, inlineMin: number | null, inlineMax: number | null, midGame: boolean, toysConsent: boolean = true, saved: SavedSettings | null = null): void {
        const player: Player = {
            memberNumber,
            name,
            clothing: [],
            clothingRemoved: 0,
            bondageApplied: 0,
            isNaked: false,
            isFullyBound: false,
            missedTurnPending: false,
            missedSecondChance: false,
            ready: false,
            midGameJoin: midGame,
            joinedAfterPregameStart: !midGame && this.pregameFlowStarted,
            clothingQuestionIndex: null,
            pendingClothing: [],
            bondageOutfit: null,
            pendingReturn: false,
            leaveRoundsRemaining: 0,
            leaveTime: null,
            freePass: false,
            pendingPenaltySteps: 0,
            removalWarned: false,
            pendingRemovalKick: false,
            toysConsent: toysConsent,
            prizeConsent: null,
            bondageMode: null,
            allowedSlots: [...TIER1_SLOT_GROUPS],
            appliedBondageItems: [],
            lastLossSeq: this.lossSeqCounter, // stamp on entry = "just lost"; 0 at game start (roster equal), current back-of-line value for mid-game joiners so they can't instantly become the picker
            teamId: null,
            isGhost: false,
            pendingRemovalBaselineCount: null,
            awaitingOutfitChoice: false,
            savedSettings: saved,
        };
        this.players.set(memberNumber, player);

        if (midGame) {
            this.bot.sendChat(`${name} is joining mid-game! They'll enter the turn rotation once ready.`);
            if (this.state === GameState.PausedForJoin) {
                this.joinPauseActive.set(memberNumber, name);
                this.sendJoinPauseInstructions(memberNumber);
            } else {
                this.pendingJoinPauses.push({ memberNumber, name });
            }
        } else {
            const isFirstJoin = this.players.size === 1;
            this.state = GameState.Registration;

            if (isFirstJoin) {
                this.hostMemberNumber = memberNumber;
                this.lobbyOpen = true;
                this.gameStartTime = new Date().toISOString();
                this.gameEndLogged = false;

                if (inlineMin !== null && inlineMax !== null) {
                    const error = this.validateMinMax(inlineMin, inlineMax);
                    if (error) {
                        this.bot.whisper(memberNumber, `${error} Please type /bot join [min] [max] with valid values (e.g. /bot join 2 6).`);
                        this.players.delete(memberNumber);
                        this.state = GameState.Idle;
                        this.lobbyOpen = false;
                        this.hostMemberNumber = null;
                        return;
                    }
                    this.minPlayers = inlineMin;
                    this.maxPlayers = inlineMax;
                }
                // Always announce immediately — defaults are 2 min / 6 max.
                // Use !players [min] [max] to adjust before the game starts.
                this.announceGameStart(name);
                const onlyOneInRoom = [...this.roomMembers].filter(n => n !== this.bot.getMemberNumber()).length <= 1;
                if (onlyOneInRoom) {
                    this.bot.whisper(memberNumber, "You're the only one here right now — feel free to get your outfit ready with /bot wearing while you wait, or try a solo game.");
                }
            } else {
                this.bot.sendChat(`${name} has joined the game! (${this.players.size}/${this.maxPlayers})`);
                this.bot.whisper(memberNumber, `You're in! (${this.players.size}/${this.maxPlayers} players joined).${this.pickALoser ? " It's a 👉 Pick-a-loser game: roll a 1 and you pick who loses." : ""} Declare your outfit with /bot wearing or /bot naked, then type /bot ready when done.`);
            }
        }

        const last = this.lastClothing.get(memberNumber);
        if (last && last.length > 0) {
            player.awaitingOutfitChoice = true;
            this.bot.whisper(memberNumber,
                `${saved ? "Now your outfit" : "Welcome back! 🎲"} — last game you wore: ${last.join(", ")}.\n` +
                `1. 👗 SAME — wearing that again${saved ? " (you'll be ready straight away)" : ""}\n` +
                `2. ✏️ NEW — declare a different outfit\n` +
                `Say the number or the word in the room, or whisper it to me.`
            );
        } else {
            this.bot.whisper(memberNumber,
                `Welcome to Strip Dice! 🎲\n` +
                `Type /bot wearing and I'll ask about your outfit one item at a time (yes/no).\n` +
                `Or declare it all at once: /bot wearing shoes socks top bottom bra panties\n` +
                `Or type /bot naked if you have nothing on.\n` +
                `(Wrong clothing list? Type /bot clothes male or /bot clothes female to switch.)\n` +
                `Type /bot ready when done.`
            );
        }

        if (!midGame) this.checkAllJoined();
    }

    // Pre-game host command: !players [min] [max] or !players [exact]
    // Adjusts the player count for the current lobby without restarting it.
    private handlePlayersCommand(memberNumber: number, message: string): void {
        if (memberNumber !== this.hostMemberNumber) {
            this.bot.whisper(memberNumber, "Only the game host can adjust the player count.");
            return;
        }
        if (this.state !== GameState.Registration && this.state !== GameState.Countdown) {
            this.bot.whisper(memberNumber, "Player count can only be adjusted before the game starts.");
            return;
        }
        const parts = message.trim().replace(/^!players\s*/i, "").split(/\s+/);
        const n1 = parseInt(parts[0], 10);
        const n2 = parts.length >= 2 ? parseInt(parts[1], 10) : n1;
        if (isNaN(n1)) {
            this.bot.whisper(memberNumber, "Usage: /bot players [min] [max] — e.g. /bot players 2 6 or /bot players 4");
            return;
        }
        const error = this.validateMinMax(n1, n2);
        if (error) {
            this.bot.whisper(memberNumber, `${error} Try again — e.g. /bot players 2 6`);
            return;
        }
        this.minPlayers = n1;
        this.maxPlayers = n2;
        this.bot.sendChat(`Player count updated: ${n1 === n2 ? `exactly ${n1}` : `${n1}–${n2}`} players.`);
        this.checkAllJoined();
    }

    private validateMinMax(min: number, max: number): string | null {
        if (isNaN(min) || isNaN(max)) return "Invalid numbers.";
        if (min < 2) return "Minimum players must be at least 2.";
        if (max < min) return "Maximum must be >= minimum.";
        if (max > 10) return "Maximum players can be at most 10.";
        return null;
    }

    private announceGameStart(hostName: string): void {
        this.bot.sendChat(
            `🎲 ${hostName} has started a game! Looking for ${this.minPlayers === this.maxPlayers ? `exactly ${this.minPlayers}` : `${this.minPlayers}–${this.maxPlayers}`} players. Type /bot join to join!`
        );
        if (this.pickALoser) {
            this.bot.sendChat(`👉 It's a Pick-a-loser game: roll a 1 and YOU pick who loses that round.`);
        }
        this.bot.sendChat(
            `Lock duration: type /bot lock10, /bot lock15, or /bot lock20 to set the timer. Default is ${DEFAULT_LOCK_MINUTES} minutes.`
        );
        this.bot.sendChat(
            `You're the only player right now! A second player needs to join before the game can start, or you can go solo with /bot solo race.`
        );
        this.announcePlayerUpdates();
    }

    // Handles !join attempts after bondage penalties have already started for this game.
    // Players can join naked via the same double-confirm pattern as a normal !join,
    // skipping clothing declaration and going straight to bondage on their first loss.
    private handleLateJoin(memberNumber: number, name: string): void {
        if (this.players.has(memberNumber)) {
            this.bot.whisper(memberNumber, "You've already joined! Type /bot wearing followed by your items, or /bot naked if you have nothing on.");
            return;
        }

        const pendingTimer = this.pendingLateJoinConfirmations.get(memberNumber);
        if (!pendingTimer) {
            const timer = setTimeout(() => {
                this.pendingLateJoinConfirmations.delete(memberNumber);
                this.bot.whisper(memberNumber, "Join cancelled.");
            }, JOIN_CONFIRMATION_WINDOW_MS);
            this.pendingLateJoinConfirmations.set(memberNumber, timer);
            this.bot.whisper(memberNumber,
                "The game has already started. You can join naked (no starting clothes, straight to bondage penalties) — type /bot join again to confirm."
            );
            return;
        }

        clearTimeout(pendingTimer);
        this.pendingLateJoinConfirmations.delete(memberNumber);

        if (!this.checkPlayerPermissions(memberNumber, name)) {
            return;
        }

        this.gateLateJoinOnToysConsent(memberNumber,
            () => this.finishLateJoin(memberNumber, name),
            () => {} // declined — cancellation whisper already sent, don't add them as a player
        );
    }

    private finishLateJoin(memberNumber: number, name: string): void {
        const player: Player = {
            memberNumber,
            name,
            clothing: [],
            clothingRemoved: 0,
            bondageApplied: 0,
            isNaked: true,
            isFullyBound: false,
            missedTurnPending: false,
            missedSecondChance: false,
            ready: true,
            midGameJoin: false,
            joinedAfterPregameStart: false,
            clothingQuestionIndex: null,
            pendingClothing: [],
            bondageOutfit: null,
            pendingReturn: false,
            leaveRoundsRemaining: 0,
            leaveTime: null,
            freePass: false,
            pendingPenaltySteps: 0,
            removalWarned: false,
            pendingRemovalKick: false,
            toysConsent: null,
            prizeConsent: null,
            bondageMode: null, // resolved right after registering, via askLateBondageMode below
            allowedSlots: [...TIER1_SLOT_GROUPS],
            appliedBondageItems: [],
            lastLossSeq: this.lossSeqCounter, // stamp on entry = "just lost"; 0 at game start (roster equal), current back-of-line value for mid-game joiners so they can't instantly become the picker
            teamId: null,
            isGhost: false,
            pendingRemovalBaselineCount: null,
            awaitingOutfitChoice: false,
        };
        this.players.set(memberNumber, player);
        this.turnOrder.push(memberNumber);

        this.bot.sendChat(`${name} has joined the game naked — brave!`);
        this.askLatePrizeConsent(player);
        this.askLateBondageMode(player);
    }

    // Gate shared by both true mid-game join paths (clothed mid-game join and
    // the naked late join) and by Registration-phase joiners who arrive after
    // the original roster's own toys vote already resolved. If toys are
    // allowed for the current game, asks the joiner to verify they're OK
    // with it before letting them in; otherwise lets them straight through —
    // this never re-opens the toys vote itself, just checks this one player
    // against whatever the roster already decided. onDecline is only invoked
    // for an explicit "no" or a timeout — the "removed from queue" whisper is
    // sent here either way.
    private gateLateJoinOnToysConsent(memberNumber: number, onAccept: () => void, onDecline: () => void): void {
        if (!this.toysAllowed) {
            onAccept();
            return;
        }

        const timeout = setTimeout(() => {
            this.pendingLateJoinToysConsent.delete(memberNumber);
            this.bot.whisper(memberNumber, "No problem! You've been removed from the joining queue.");
            onDecline();
        }, TOYS_CONSENT_TIMEOUT_MS);

        this.pendingLateJoinToysConsent.set(memberNumber, { onAccept, onDecline, timeout });
        this.bot.whisper(memberNumber,
            "This is a toy game — the winner may add toys and touch players at the end. Are you OK with that? (yes/no)"
        );
    }

    private handleLateJoinToysConsentAnswer(memberNumber: number, accepted: boolean): void {
        const pending = this.pendingLateJoinToysConsent.get(memberNumber);
        if (!pending) return;
        clearTimeout(pending.timeout);
        this.pendingLateJoinToysConsent.delete(memberNumber);

        if (accepted) {
            pending.onAccept();
        } else {
            this.bot.whisper(memberNumber, "No problem! You've been removed from the joining queue.");
            pending.onDecline();
        }
    }

    // ============================================================
    // TEAM MODE - lobby
    // ============================================================

    private handleTeamGame(memberNumber: number, name: string): void {
        if (this.state !== GameState.Idle) {
            this.bot.whisper(memberNumber, "A game is already in progress.");
            return;
        }
        if (Date.now() < this.gameCooldownUntil) {
            const remainingMin = Math.ceil((this.gameCooldownUntil - Date.now()) / 60000);
            this.bot.whisper(memberNumber,
                `⏳ We just wrapped up a game — give everyone a few minutes before the next one starts. Try /bot teamgame again in about ${remainingMin} minute${remainingMin === 1 ? "" : "s"}.`
            );
            return;
        }
        if (this.checkPendingUpdate()) return;

        this.isTeamMode = true;
        this.teamRoster = { 1: [], 2: [] };
        this.state = GameState.TeamSetup;
        this.hostMemberNumber = memberNumber;
        this.awaitingTeamSizeReply = true;
        this.gameStartTime = new Date().toISOString();
        this.gameEndLogged = false;
        this.bot.sendChat(`🎲 ${name} wants to start a team game! How many players per team — 2 or 3?`);
        this.announcePlayerUpdates();
    }

    // Intercepts the host's numeric reply to "2 or 3?" from either whisper or
    // chat. Returns false (uninvolved) for anything that isn't a digit reply
    // from the host during the size-selection window, so normal commands
    // (e.g. !cancel) keep working.
    private tryHandleTeamSizeReply(memberNumber: number, msg: string): boolean {
        if (!this.awaitingTeamSizeReply || memberNumber !== this.hostMemberNumber) return false;
        if (!/^\d/.test(msg)) return false;

        const n = parseInt(msg.trim(), 10);
        if (n !== 2 && n !== 3) {
            this.bot.sendChat(`Please reply with 2 or 3.`);
            return true;
        }
        this.awaitingTeamSizeReply = false;
        this.teamSize = n;
        this.bot.sendChat(`Starting a ${n}v${n} team game! Type /bot join team1 or /bot join team2 to pick your side.`);
        return true;
    }

    private handleTeamJoin(memberNumber: number, name: string, rawMessage: string): void {
        if (this.players.has(memberNumber)) {
            this.bot.whisper(memberNumber, "You've already joined a team!");
            return;
        }
        if (!this.checkPlayerPermissions(memberNumber, name)) return;

        const parts = rawMessage.trim().toLowerCase().split(/\s+/);
        const teamArg = parts[1];
        let team: 1 | 2 | null = null;
        if (teamArg === "team1" || teamArg === "1") team = 1;
        else if (teamArg === "team2" || teamArg === "2") team = 2;

        if (team === null) {
            this.bot.sendChat(`${name}, type /bot join team1 or /bot join team2 to pick your side.`);
            return;
        }

        if (this.teamRoster[team].length >= this.teamSize) {
            const other: 1 | 2 = team === 1 ? 2 : 1;
            this.bot.sendChat(`Team ${team} is full — join Team ${other} instead.`);
            return;
        }

        const player: Player = {
            memberNumber,
            name,
            clothing: [],
            clothingRemoved: 0,
            bondageApplied: 0,
            isNaked: false,
            isFullyBound: false,
            missedTurnPending: false,
            missedSecondChance: false,
            ready: false,
            midGameJoin: false,
            joinedAfterPregameStart: false,
            clothingQuestionIndex: null,
            pendingClothing: [],
            bondageOutfit: null,
            pendingReturn: false,
            leaveRoundsRemaining: 0,
            leaveTime: null,
            freePass: false,
            pendingPenaltySteps: 0,
            removalWarned: false,
            pendingRemovalKick: false,
            toysConsent: null,
            prizeConsent: null,
            bondageMode: null,
            allowedSlots: [...TIER1_SLOT_GROUPS],
            appliedBondageItems: [],
            lastLossSeq: this.lossSeqCounter, // stamp on entry = "just lost"; 0 at game start (roster equal), current back-of-line value for mid-game joiners so they can't instantly become the picker
            teamId: team,
            isGhost: false,
            pendingRemovalBaselineCount: null,
            awaitingOutfitChoice: false,
        };
        this.players.set(memberNumber, player);
        this.teamRoster[team].push(memberNumber);

        this.announceTeamRosters();

        if (this.teamRoster[1].length >= this.teamSize && this.teamRoster[2].length >= this.teamSize) {
            this.lockTeamsAndBegin();
        }
    }

    private announceTeamRosters(): void {
        const t1 = this.teamRoster[1].map(n => this.getPlayerName(n));
        const t2 = this.teamRoster[2].map(n => this.getPlayerName(n));
        this.bot.sendChat(
            `Team 1: ${t1.length ? t1.join(", ") : "(empty)"} (${t1.length}/${this.teamSize}) | ` +
            `Team 2: ${t2.length ? t2.join(", ") : "(empty)"} (${t2.length}/${this.teamSize})`
        );
    }

    private lockTeamsAndBegin(): void {
        const t1 = this.teamRoster[1].map(n => this.getPlayerName(n));
        const t2 = this.teamRoster[2].map(n => this.getPlayerName(n));
        this.bot.sendChat(`Teams locked!\nTeam 1: ${t1.join(", ")}\nTeam 2: ${t2.join(", ")}\nGame starting!`);
        this.beginClothingDeclaration();
    }

    private handleTeams(memberNumber: number): void {
        if (!this.isTeamMode) {
            this.bot.whisper(memberNumber, "No team game is active. Try /bot teamgame to start one!");
            return;
        }
        const format = (team: 1 | 2): string => {
            const members = [...this.players.values()].filter(p => p.teamId === team);
            if (members.length === 0) return "(empty)";
            const names = members.map(p => p.isGhost ? `${p.name} 👻` : p.name).join(", ");
            return members.every(p => !p.isGhost) ? `${names} (all active)` : names;
        };
        this.bot.sendChat(`Team 1: ${format(1)} | Team 2: ${format(2)}`);
    }

    private handleStart(memberNumber: number): void {
        if (this.state === GameState.TeamSetup) {
            const need1 = Math.max(0, this.teamSize - this.teamRoster[1].length);
            const need2 = Math.max(0, this.teamSize - this.teamRoster[2].length);
            this.bot.whisper(memberNumber, `Teams aren't full yet — Team 1 needs ${need1} more, Team 2 needs ${need2} more.`);
            return;
        }
        if (this.state === GameState.Registration) {
            // Tailored to the sender — telling an already-ready player to
            // "whisper your clothing declaration" made them think their
            // declaration hadn't registered (found live 2026-07-18).
            const sender = this.players.get(memberNumber);
            const others = [...this.players.values()]
                .filter(p => !p.ready && p.memberNumber !== memberNumber)
                .map(p => p.name);
            if (sender && !sender.ready) {
                const also = others.length > 0 ? ` (Also waiting on: ${others.join(", ")}.)` : "";
                this.bot.whisper(memberNumber, `The game has already started — finish declaring your outfit and type /bot ready to join in!${also}`);
            } else if (others.length > 0) {
                this.bot.whisper(memberNumber, `The game has already started — waiting on ${others.join(", ")} to finish declaring.`);
            } else {
                this.bot.whisper(memberNumber, `Everyone's declared — the game should be starting shortly.`);
            }
            return;
        }
        if (this.state !== GameState.Countdown) {
            this.bot.whisper(memberNumber, "No game is waiting to start.");
            return;
        }
        if (this.players.size < this.minPlayers) {
            this.bot.whisper(memberNumber, `Need at least ${this.minPlayers} players to start. ${this.players.size} joined so far.`);
            return;
        }
        this.bot.sendChat(`${this.getPlayerName(memberNumber)} is starting the game early!`);
        this.clearCountdown();
        this.beginClothingDeclaration();
    }

    private handleCancel(memberNumber: number): void {
        if (this.state === GameState.PausedForJoin) {
            if (!this.players.has(memberNumber) && !this.isAdmin(memberNumber)) {
                this.bot.whisper(memberNumber, "You haven't joined the game yet! Type /bot join first.");
                return;
            }
            this.bot.sendChat(`${this.getPlayerName(memberNumber)} called /bot cancel — resuming the game now.`);
            this.resumeFromJoinPause();
            return;
        }

        if (this.state === GameState.TeamSetup) {
            const isHost = memberNumber === this.hostMemberNumber;
            if (!isHost && !this.isAdmin(memberNumber)) {
                this.bot.whisper(memberNumber, "Only the person who started the team game (or an admin) can cancel it.");
                return;
            }
            this.isTeamMode = false;
            this.teamRoster = { 1: [], 2: [] };
            this.awaitingTeamSizeReply = false;
            this.hostMemberNumber = null;
            this.players.clear();
            this.state = GameState.Idle;
            this.bot.sendChat(`Team game cancelled by ${this.getPlayerName(memberNumber)}. Type /bot join to start a new game, or /bot teamgame for another team game.`);
            return;
        }

        if (this.state !== GameState.Countdown) {
            this.bot.whisper(memberNumber, "No countdown is currently running.");
            return;
        }
        this.clearCountdown();
        this.state = GameState.Registration;
        this.bot.sendChat(`Countdown cancelled by ${this.getPlayerName(memberNumber)}. Waiting for more players. Type /bot start when ready.`);
    }

    // Auto-detects a member's clothing-question path from BC's Pronouns
    // appearance item — HeHim -> male, everything else (SheHer, TheyThem,
    // missing data) -> female, the pre-existing default. Deliberately does
    // NOT look at body/genital appearance items (e.g. the Pussy group's
    // Name, which can be "Penis") since this game supports hermaphrodite
    // characters — body data can't reliably imply which clothing list a
    // player wants.
    private detectClothingPath(memberNumber: number): ClothingPath {
        const char = this.characterDataCache.get(memberNumber);
        return extractPronouns(char) === "HeHim" ? "male" : "female";
    }

    // Resolves (and caches in clothingPathOverrides on first use) which
    // clothing list/aliases a member's !wearing/!clothes/!solo flow uses.
    // Keyed by memberNumber rather than Player so solo-only players (never
    // in the multiplayer roster) get the same resolution/override behavior.
    // Part of the GameHost contract so soloGame.ts can call it too.
    public resolveClothingPath(memberNumber: number): ClothingPath {
        let path = this.clothingPathOverrides.get(memberNumber);
        if (!path) {
            path = this.detectClothingPath(memberNumber);
            this.clothingPathOverrides.set(memberNumber, path);
        }
        return path;
    }

    private handleClothes(memberNumber: number, message: string): void {
        const arg = message.trim().toLowerCase().split(/\s+/)[1] ?? "";
        if (arg !== "male" && arg !== "female") {
            const current = this.resolveClothingPath(memberNumber);
            this.bot.whisper(memberNumber,
                `You're currently on the ${current} clothing list. Type /bot clothes male or /bot clothes female to switch.`
            );
            return;
        }

        this.clothingPathOverrides.set(memberNumber, arg);
        const saved = this.savedSettingsFor(memberNumber);
        if (saved) {
            saved.clothingPath = arg;
            this.storage.savePlayerSettings(this.playerSettings);
        }

        // Lists differ in length/items between paths, so any in-progress
        // multiplayer declaration is no longer valid — clear it and have
        // them redeclare. Solo mode always starts fresh via !solo, so there's
        // nothing to clear there.
        const player = this.players.get(memberNumber);
        if (player) {
            player.clothing = [];
            player.pendingClothing = [];
            player.clothingQuestionIndex = null;
            player.isNaked = false;
            player.ready = false;
        }

        this.bot.whisper(memberNumber, `Switched to the ${arg} clothing list. Type /bot wearing to declare your outfit.`);
    }

    private handleWearing(memberNumber: number, message: string): void {
        const player = this.requirePlayer(memberNumber);
        if (!player) return;

        const path = this.resolveClothingPath(memberNumber);
        const slots = clothingSlotsFor(path);
        const aliases = clothingAliasesFor(path);
        const parts = message.trim().toLowerCase().split(/\s+/).slice(1);
        const declared: string[] = [];

        const unrecognized: string[] = [];
        for (const part of parts) {
            const normalized = aliases[part] ?? part;
            if (slots.includes(normalized)) {
                if (!declared.includes(normalized)) declared.push(normalized);
            } else {
                unrecognized.push(part);
            }
        }

        if (declared.length === 0) {
            this.bot.whisper(memberNumber, `No valid items found. Valid items are: ${slots.join(", ")}`);
            return;
        }

        // Sort by game order
        player.clothing = slots.filter(slot => declared.includes(slot));
        player.isNaked = false;
        player.ready = false;
        player.clothingQuestionIndex = null;
        const unknownNote = unrecognized.length > 0
            ? `\n⚠️ Didn't recognize: ${unrecognized.join(", ")} — type /bot wearing to go through it one item at a time.`
            : "";
        this.bot.whisper(memberNumber,
            `Got it! Your clothing list in order: ${player.clothing.join(", ")}.${unknownNote}\n` +
            `Type /bot ready when done, or /bot wearing again to change.`
        );
    }

    private startGuidedClothing(memberNumber: number): void {
        const player = this.requirePlayer(memberNumber);
        if (!player) return;
        player.clothingQuestionIndex = 0;
        player.pendingClothing = [];
        player.ready = false;
        this.bot.whisper(memberNumber, "Let's go through your outfit one item at a time. Answer yes or no.");
        this.askClothingQuestion(memberNumber);
    }

    private askClothingQuestion(memberNumber: number): void {
        const player = this.players.get(memberNumber)!;
        const path = this.resolveClothingPath(memberNumber);
        const slots = clothingSlotsFor(path);
        const idx = player.clothingQuestionIndex!;

        if (idx >= slots.length) {
            player.clothing = slots.filter(slot => player.pendingClothing.includes(slot));
            player.isNaked = player.clothing.length === 0;
            player.clothingQuestionIndex = null;
            if (player.clothing.length > 0) {
                this.bot.whisper(memberNumber,
                    `Got it! Your clothing list: ${player.clothing.join(", ")}.\n` +
                    `Type /bot ready when done, or /bot wearing to redo this.`
                );
            } else {
                this.bot.whisper(memberNumber, "Got it — you're starting naked! /bot ready when done.");
            }
            return;
        }

        // Note which list we're on only for the first question — no need to
        // repeat it every time.
        const prefix = idx === 0
            ? `You're on the ${path} clothing list (type /bot clothes male or /bot clothes female to switch). `
            : "";
        this.bot.whisper(memberNumber, `${prefix}Do you have ${slots[idx]} on? (yes/no)`);
    }

    private handleGuidedAnswer(memberNumber: number, msg: string): void {
        const player = this.players.get(memberNumber)!;
        const slots = clothingSlotsFor(this.resolveClothingPath(memberNumber));
        const idx = player.clothingQuestionIndex!;
        const item = slots[idx];

        if (msg === "yes" || msg === "y") {
            player.pendingClothing.push(item);
        }

        player.clothingQuestionIndex = idx + 1;
        this.askClothingQuestion(memberNumber);
    }

    private handleSame(memberNumber: number, autoReady: boolean = false): void {
        const player = this.requirePlayer(memberNumber);
        if (!player) return;
        const last = this.lastClothing.get(memberNumber);
        if (!last || last.length === 0) {
            this.bot.whisper(memberNumber, "No previous outfit on record. Please type /bot wearing to declare your clothing.");
            return;
        }
        player.clothing = [...last];
        player.isNaked = false;
        player.ready = false;
        player.clothingQuestionIndex = null;
        if (autoReady) {
            this.bot.whisper(memberNumber,
                `Using your last outfit: ${player.clothing.join(", ")}. You're all set!\n` +
                `(Changed your mind? /bot wearing to redeclare.)`
            );
            this.handleReady(memberNumber);
            return;
        }
        this.bot.whisper(memberNumber,
            `Using your last outfit: ${player.clothing.join(", ")}.\n` +
            `Type /bot ready when done, or /bot wearing to change.`
        );
    }

    private handleNoWearing(memberNumber: number): void {
        const player = this.requirePlayer(memberNumber);
        if (!player) return;
        player.clothing = [];
        player.isNaked = true;
        player.ready = false;
        player.clothingQuestionIndex = null;
        this.bot.whisper(memberNumber, "Got it — you're starting naked! Bondage applies directly on your next loss. /bot ready when done.");
    }

    private handleReady(memberNumber: number): void {
        const player = this.requirePlayer(memberNumber);
        if (!player) return;

        if (player.clothing.length === 0 && !player.isNaked) {
            if (player.clothingQuestionIndex !== null) {
                // Mid-guided-flow, not just unstarted — "declare first" reads
                // as "you haven't done anything yet" and pushes people to
                // restart via !wearing, throwing away answers they already
                // gave (found live 2026-07-18: this is exactly what happened
                // — a player one question short of finishing had to redeclare
                // their whole outfit from scratch). Re-ask the pending
                // question instead so they know they're almost done.
                this.bot.whisper(memberNumber, "You're still declaring your outfit — I still need your answer to this one:");
                this.askClothingQuestion(memberNumber);
                return;
            }
            this.bot.whisper(memberNumber, "Please declare your clothing first with /bot wearing or /bot naked.");
            return;
        }

        player.ready = true;
        player.clothingQuestionIndex = null;
        if (player.clothing.length > 0) {
            this.setLastClothing(memberNumber, player.clothing);
        }

        if (player.midGameJoin) {
            // By the time a late joiner gets in, several rounds have usually
            // passed — 1 remaining item is treated as effectively naked so
            // they go straight to bondage on their first loss like everyone
            // else who's already lost almost everything.
            if (player.clothing.length <= 1) {
                player.isNaked = true;
            }

            player.midGameJoin = false;
            this.turnOrder.push(memberNumber);
            this.bot.whisper(memberNumber, "You're ready! You've been added to the turn rotation.");
            this.askLatePrizeConsent(player);
            this.askLateBondageMode(player);

            if (this.joinPauseActive.has(memberNumber)) {
                this.joinPauseActive.delete(memberNumber);
                this.joinPauseJoined.push({ memberNumber, name: player.name });
                if (this.joinPauseActive.size === 0) {
                    this.resumeFromJoinPause();
                }
            } else {
                this.bot.sendChat(`${player.name} has joined the game and entered the turn rotation!`);
            }
            return;
        }

        if (player.joinedAfterPregameStart) {
            // Joined during Registration after the original roster's own
            // toys/prize/bondage-mode Q&A already began (or resolved) — give
            // them their own individual versions instead of folding them
            // into a group question that's already moved on. Toys is a
            // verify against the already-decided answer (or skipped
            // outright if toys aren't part of this game); prize and
            // bondage mode always ask.
            player.joinedAfterPregameStart = false;
            this.bot.sendChat(`${player.name} is ready!`);
            this.gateLateJoinOnToysConsent(memberNumber,
                () => {
                    this.askLatePrizeConsent(player);
                    this.askLateBondageMode(player);
                },
                () => {
                    this.players.delete(memberNumber);
                    this.bot.sendChat(`${player.name} declined the toy consent question and has been removed from the game.`);
                }
            );
            return;
        }

        // One public line covers everyone: it confirms to the player, shows
        // the host the count, and tells the room who's still pending. (This
        // used to also send a personal whisper and a separate host whisper
        // with the same info — three messages for one event. The old host tip
        // "type !start whenever the others are ready" is gone on purpose:
        // !start no longer does anything during Registration, the game
        // proceeds automatically once everyone is ready.)
        const readyCount = [...this.players.values()].filter(p => p.ready).length;
        this.bot.sendChat(`${player.name} is ready! (${readyCount}/${this.players.size})`);
        if (this.players.size === 1) {
            this.bot.sendChat(
                `Waiting for a second player to join — the game will start automatically when they do! Or type /bot solo race to play solo right now.`
            );
        }
        this.checkAllReady();
    }

    public isAdmin(memberNumber: number): boolean {
        return secrets.adminMemberNumbers.includes(memberNumber) || memberNumber === this.bot.getMemberNumber();
    }

    // Looks up a player, whispering the standard "not joined" message and
    // returning null if they haven't joined the current game.
    private requirePlayer(memberNumber: number): Player | null {
        const player = this.players.get(memberNumber);
        if (!player) {
            this.bot.whisper(memberNumber, "You haven't joined the game yet! Type /bot join first.");
            return null;
        }
        return player;
    }

    // Whispers the standard "admin only" message and returns false if the
    // given member is not the game admin.
    public requireAdmin(memberNumber: number): boolean {
        if (!this.isAdmin(memberNumber)) {
            this.bot.whisper(memberNumber, "Only the game admin can use this command.");
            return false;
        }
        return true;
    }

    private handleDebugRoll(memberNumber: number, message: string): void {
        if (!this.requireAdmin(memberNumber)) return;
        const gameActive = this.state !== GameState.Idle || this.solo.activeCount() > 0;
        if (!gameActive) {
            this.bot.whisper(memberNumber, "No game in progress.");
            return;
        }
        const parts = message.trim().split(/\s+/);
        const n = parseInt(parts[1]);
        if (isNaN(n) || n < 1) {
            this.bot.whisper(memberNumber, "Usage: /bot debugroll <number>");
            return;
        }
        this.debugNextRoll = n;
        this.bot.whisper(memberNumber, `Next roll forced to ${n}. Will clear after use.`);
    }

    // Every incoming beep, routed from index.ts. Two kinds arrive: plain
    // human beeps, where Message is a string, and addon beeps (BeepType
    // "GGC_BEEP" and the like) where Message is a protocol object. Only the
    // former can be a reply to a matchmaking game call, which is why the
    // manager type-checks before acting on it.
    public onAccountBeep(data: any): void {
        const from = data?.MemberNumber ?? data?.MemberNumberFrom;
        const name = data?.MemberName ?? (typeof from === "number" ? this.getPlayerName(from) : "?");
        if (typeof from !== "number") return;
        this.matchmaking.onIncomingBeep(from, name, data?.Message);
    }

    // !testbeep <memberNumber|name> [message] — admin-only. Beeps the target so
    // we can confirm (a) beeps arrive at all and (b) the Message text rides
    // along. Beeps only reach players who are ONLINE, so this also doubles as
    // the way to check the offline case: beep someone who has logged off and
    // confirm nothing lands. Name lookup only works for people in the room —
    // pass a member number to reach anyone else.
    private handleTestBeep(memberNumber: number, message: string): void {
        if (!this.requireAdmin(memberNumber)) return;

        const tokens = message.trim().slice("!testbeep".length).trim().split(/\s+/).filter(Boolean);
        if (tokens.length === 0) {
            this.bot.whisper(memberNumber, "Usage: /bot testbeep <memberNumber|name> [message]");
            return;
        }

        const first = tokens[0].replace(/^@/, "");
        let target: number;
        let targetName: string;

        if (/^\d{3,}$/.test(first)) {
            target = Number(first);
            targetName = this.nameCache.get(target) ?? `#${target}`;
        } else {
            const match = this.matchRoomMemberByName(first);
            if (!match) {
                this.bot.whisper(memberNumber, `No one in the room matches "${first}" — pass a member number to beep someone outside the room.`);
                return;
            }
            target = match.memberNumber;
            targetName = match.name;
        }

        const text = tokens.slice(1).join(" ") || "StripDiceBot test beep — reply to this so we can check the incoming path.";
        this.bot.beep(target, text);

        const friendNote = this.bot.isFriend(target) ? "" : " (⚠️ not on my friend list — they may not see it)";
        this.bot.whisper(memberNumber, `Beeped ${targetName} (#${target})${friendNote}. Have them reply so we can see the incoming shape in the log.`);
        logGameEvent(`[TESTBEEP] admin #${memberNumber} → ${targetName} (#${target}): "${text}"`);
    }

    private handleLockTime(memberNumber: number, message: string): void {
        if (!this.isAdmin(memberNumber)) {
            this.bot.whisper(memberNumber, "Only the game admin can set the lock duration.");
            return;
        }
        const parts = message.trim().split(/\s+/);
        const minutes = parseInt(parts[1]);
        if (isNaN(minutes) || minutes < 1 || minutes > 720) {
            this.bot.whisper(memberNumber, "Invalid lock time. Type /bot locktime [minutes] (1-720).");
            return;
        }
        this.lockDurationMinutes = minutes;
        this.bot.whisper(memberNumber, `Lock duration set to ${minutes} minutes.`);
        this.bot.sendChat(`🔒 End game locks will be set to ${minutes} minutes.`);
    }

    private handleLockPreset(memberNumber: number, name: string, msg: string): void {
        if (!this.isAdmin(memberNumber)) {
            this.bot.whisper(memberNumber, "Only the game admin can change the lock duration.");
            return;
        }
        if (this.state === GameState.Rolling || this.state === GameState.WaitingRemove ||
            this.state === GameState.WaitingBondage || this.state === GameState.SafewordPause ||
            this.state === GameState.GameOver) {
            this.bot.whisper(memberNumber, "The game has already started — lock duration is locked in.");
            return;
        }
        const minutes = parseInt(msg.replace("!lock", ""), 10);
        this.lockDurationMinutes = minutes;
        this.bot.sendChat(`🔒 ${name} set the lock duration to ${minutes} minutes.`);
    }

    private handleMidGameJoinToggle(memberNumber: number, message: string): void {
        if (!this.isAdmin(memberNumber)) {
            this.bot.whisper(memberNumber, "Only the game admin can change this setting.");
            return;
        }
        const setting = message.trim().toLowerCase().split(/\s+/)[1];
        if (setting !== "on" && setting !== "off") {
            this.bot.whisper(memberNumber, "Invalid option. Type /bot midgamejoin on or /bot midgamejoin off.");
            return;
        }
        this.allowMidGameJoin = setting === "on";
        this.bot.whisper(memberNumber, `Mid-game joining is now ${this.allowMidGameJoin ? "ENABLED" : "DISABLED"}.`);
        this.bot.sendChat(`ℹ️ Mid-game joining has been turned ${this.allowMidGameJoin ? "ON" : "OFF"} by the admin.`);
    }

    private handleReset(memberNumber: number): void {
        if (!this.requireAdmin(memberNumber)) return;
        if (this.state === GameState.Idle && this.players.size === 0) {
            this.bot.whisper(memberNumber, "No game is currently running.");
            return;
        }

        this.clearCountdown();
        this.clearTurnTimer();

        let removalDelay = 0;
        for (const player of this.players.values()) {
            this.removeAllItems(player.memberNumber, removalDelay);
            removalDelay += REMOVAL_SLOTS.length * REMOVAL_SLOT_DELAY_MS;
        }

        // Clear prize state immediately on admin reset (don't wait for resetGame)
        this.awaitingPrizeConsent = false;
        if (this.prizeConsentTimer) { clearTimeout(this.prizeConsentTimer); this.prizeConsentTimer = null; }
        this.prizeWillingPlayers.clear();
        this.prizePasswords.clear();
        this.playerLockPasswords.clear();
        this.lastWinners.clear();
        if (this.pendingPrizeSwap) { clearTimeout(this.pendingPrizeSwap.timeout); this.pendingPrizeSwap = null; }

        this.bot.sendChat(`🛑 The game has been reset by an admin.`);
        this.resetGame();
    }

    // Lets winners retrieve lock passwords for willing prize players.
    // Team mode: any winner claiming delivers ALL passwords to ALL winners at once.
    // Solo mode: !claim lists prizes; !claim 1 2 delivers passwords by index.
    private handleClaim(memberNumber: number, message: string): void {
        const claimArgs = message.trim().replace(/^!claim\s*/i, "").trim();

        // End-game prizes take precedence — they're tied to a game that just
        // finished and expire quickly. Only when this player has none does
        // !claim mean the tournament's prisoners, so the two never fight over
        // the same command.
        if (!this.lastWinners.has(memberNumber)) {
            if (this.tournament.tryHandleClaim(memberNumber, claimArgs)) return;
            this.bot.whisper(memberNumber, "Only the most recent winner(s) can type /bot claim.");
            return;
        }

        // Purge expired prizes, then filter to only what this winner can claim.
        const now = Date.now();
        for (const [mn, entry] of this.prizePasswords.entries()) {
            if (now > entry.lockEndTime) this.prizePasswords.delete(mn);
        }

        const myPrizes = [...this.prizePasswords.entries()].filter(([, e]) => e.claimableBy.includes(memberNumber));

        if (myPrizes.length === 0) {
            this.bot.whisper(memberNumber, "No claimable prizes available — either no one opted in, their locks have expired, or you weren't the winner for that game.");
            return;
        }

        // Team mode: deliver every password to every winner on this winner's team simultaneously.
        if (this.isTeamMode) {
            const winnerNames = [...this.lastWinners]
                .filter(n => myPrizes.some(([, e]) => e.claimableBy.includes(n)))
                .map(n => this.nameCache.get(n) ?? "a winner")
                .join(", ");
            const teamWinners = [...this.lastWinners].filter(n => myPrizes.some(([, e]) => e.claimableBy.includes(n)));
            for (const winner of teamWinners) {
                for (const [, { name, password }] of myPrizes) {
                    this.bot.whisper(winner, `🔑 ${name}'s lock password: ${password}`);
                }
            }
            for (const [prizeMemberNumber] of myPrizes) {
                this.bot.whisper(prizeMemberNumber, `🔑 The winning team (${winnerNames}) has received your lock password.`);
                this.prizePasswords.delete(prizeMemberNumber);
            }
            return;
        }

        // Solo mode: list or select by index.
        const args = message.trim().replace(/^!claim\s*/i, "").trim();
        const entries = myPrizes;

        if (!args) {
            const lines = entries.map(([, { name, lockEndTime }], i) => {
                const minsLeft = Math.max(0, Math.ceil((lockEndTime - Date.now()) / 60000));
                return `${i + 1}. ${name} (${minsLeft} min remaining)`;
            }).join("\n");
            this.bot.whisper(memberNumber, `🏆 Claimable prizes:\n${lines}\nType /bot claim 1 (or /bot claim 1 2) to receive their password.`);
            return;
        }

        const indices = args.split(/\s+/).map(s => parseInt(s, 10)).filter(n => !isNaN(n));
        if (indices.length === 0) {
            this.bot.whisper(memberNumber, "Usage: /bot claim (list) or /bot claim 1 2 (get passwords by number).");
            return;
        }

        const winnerName = this.nameCache.get(memberNumber) ?? "the winner";
        let anyInvalid = false;
        for (const idx of indices) {
            if (idx < 1 || idx > entries.length) { anyInvalid = true; continue; }
            const [prizeMemberNumber, { name, password }] = entries[idx - 1];
            this.bot.whisper(memberNumber, `🔑 ${name}'s lock password: ${password}`);
            this.bot.whisper(prizeMemberNumber, `🔑 ${winnerName} has been given your lock password.`);
            this.prizePasswords.delete(prizeMemberNumber);
        }
        if (anyInvalid) {
            this.bot.whisper(memberNumber, `Invalid selection. There are ${entries.length} prize player(s).`);
        }
    }

    private handleTestOutfit(memberNumber: number, message: string): void {
        if (!this.requireAdmin(memberNumber)) return;
        const player = this.requirePlayer(memberNumber);
        if (!player) return;
        const requested = message.trim().slice("!testoutfit ".length).trim();
        const outfit = BONDAGE_OUTFITS.find(o => o.name.toLowerCase() === requested.toLowerCase());
        if (!outfit) {
            const names = BONDAGE_OUTFITS.map(o => o.name).join(", ");
            this.bot.whisper(memberNumber, `Unknown outfit "${requested}". Available outfits: ${names}`);
            return;
        }
        player.bondageOutfit = outfit;
        player.bondageApplied = 0;
        this.bot.whisper(memberNumber, `Your next bondage outfit has been forced to: ${outfit.name}`);
    }

    private handleFree(memberNumber: number, message: string): void {
        if (!this.requireAdmin(memberNumber)) return;

        const requested = message.trim().slice("!free ".length).trim();
        if (!requested) {
            this.bot.whisper(memberNumber, "Usage: /bot free [player name]");
            return;
        }

        const target = [...this.players.values()].find(p => p.name.toLowerCase().includes(requested.toLowerCase()));
        if (target) {
            this.removeAllItemsSafeword(target.memberNumber, target.name, memberNumber);

            const wasFullyBound = target.isFullyBound;
            target.bondageApplied = 0;
            target.isFullyBound = false;
            target.bondageOutfit = null;
            target.appliedBondageItems = [];

            if (wasFullyBound && !this.turnOrder.includes(target.memberNumber)) {
                this.turnOrder.push(target.memberNumber);
            }

            // If a player-pick selection was in flight for them, abandon it
            // and hand the turn back to the game.
            if (this.pendingBondagePick?.targetNumber === target.memberNumber) {
                this.cancelPendingBondagePick();
                this.currentDiceMax = STARTING_DICE_MAX;
                this.resolveCurrentTurn();
            }

            this.bot.sendChat(`Admin has freed ${target.name} from their restraints.`);
            return;
        }

        // Not in the active game roster - search everyone currently in the
        // room for anyone still wearing bot-applied locks (e.g. they left
        // the game but never got unlocked).
        let roomMatch: { memberNumber: number; name: string } | undefined;
        for (const roomMemberNumber of this.roomMembers) {
            const name = this.nameCache.get(roomMemberNumber);
            if (name && name.toLowerCase().includes(requested.toLowerCase())) {
                roomMatch = { memberNumber: roomMemberNumber, name };
                break;
            }
        }

        if (!roomMatch) {
            this.bot.whisper(memberNumber, `No player found matching '${requested}' in the game or room.`);
            return;
        }

        log(`!free: ${roomMatch.name} (#${roomMatch.memberNumber}) found in room but not in the active game - removing bot locks only.`);
        this.removeBotLocksFromRoomMember(roomMatch.memberNumber, roomMatch.name);
        this.bot.sendChat(`Admin has freed ${roomMatch.name} from their restraints.`);
    }

    // Removes any items the bot has padlocked (Property.LockedBy ===
    // "TimerPasswordPadlock", locked by this bot) from a room member who
    // isn't part of the active game - e.g. someone who left mid-game while
    // still wearing end-game locks. Unlike removeAllItemsSafeword(), this
    // leaves items that aren't bot-locked alone.
    private removeBotLocksFromRoomMember(targetMemberNumber: number, name: string): void {
        const botMemberNumber = this.bot.getMemberNumber();
        let foundLock = false;

        REMOVAL_SLOTS.forEach((group, index) => {
            const current = this.itemStateCache.get(`${targetMemberNumber}:${group}`);
            const lockedByBot = current?.Property?.LockedBy === "TimerPasswordPadlock" &&
                current?.Property?.LockMemberNumber === botMemberNumber;
            if (!lockedByBot) return;

            foundLock = true;
            setTimeout(() => {
                this.bot.applyItem(targetMemberNumber, group, current.Name, current.Color, cleanDecodedProperty(current.Property));
                setTimeout(() => this.bot.removeItem(targetMemberNumber, group), REMOVAL_UNLOCK_GAP_MS);
            }, index * REMOVAL_SLOT_DELAY_MS);
        });

        if (!foundLock) {
            log(`!free: ${name} (#${targetMemberNumber}) has no bot-applied locks to remove.`);
        }
    }

    // Admin-only: removes a player from the active game. The player keeps any
    // bondage they're currently wearing — this is a moderation/removal tool,
    // not a safeword.
    private handleKick(memberNumber: number, message: string): void {
        if (!this.requireAdmin(memberNumber)) return;

        if (!this.activeMultiplayer) {
            this.bot.whisper(memberNumber, "No active game to kick a player from.");
            return;
        }

        const requested = message.trim().slice("!kick ".length).trim();
        if (!requested) {
            this.bot.whisper(memberNumber, "Usage: /bot kick [player name]");
            return;
        }

        const target = [...this.players.values()].find(p => p.name.toLowerCase().includes(requested.toLowerCase()));
        if (!target) {
            this.bot.whisper(memberNumber, `${requested} not found in the current game.`);
            return;
        }

        const wasCurrentTurn = this.getCurrentPlayer()?.memberNumber === target.memberNumber;
        const wasLoserPicker = this.pendingLoserPick?.pickerNumber === target.memberNumber;

        // A pick targeting them is moot; a pick they were making resolves
        // via the pick timer's random fallback.
        let cancelledPickForKicked = false;
        if (this.pendingBondagePick?.targetNumber === target.memberNumber) {
            this.cancelPendingBondagePick();
            cancelledPickForKicked = true;
        }

        this.clearTurnTimer();
        this.secondChanceQueue = this.secondChanceQueue.filter(sc => sc.memberNumber !== target.memberNumber);
        if (this.activeSecondChance === target.memberNumber) {
            this.clearSecondChanceTimer();
            this.activeSecondChance = null;
        }
        const removedIndex = this.turnOrder.indexOf(target.memberNumber);
        this.players.delete(target.memberNumber);
        this.turnOrder = this.turnOrder.filter(n => n !== target.memberNumber);

        this.bot.sendChat(`👮 An admin removed ${target.name} from the game.`);

        if (this.players.size === 0) {
            this.bot.sendChat(`No players remaining. Resetting.`);
            this.resetGame();
            return;
        }

        if (removedIndex !== -1 && removedIndex < this.currentTurnIndex) {
            this.currentTurnIndex--;
        }
        if (this.currentTurnIndex >= this.turnOrder.length) {
            this.currentTurnIndex = 0;
        }

        if (this.checkGameEndCondition()) return;

        if (this.players.size === 1) {
            const winner = [...this.players.values()][0];
            this.bot.sendChat(`🏆 ${winner.name} wins! Not enough players remain to continue.`);
            this.finisherCount++; // winner counts as a finisher
            this.recordGameCompletion([winner.memberNumber]);
            this.logMultiplayerGameEnd("win", { winner: winner.name });
            this.applyEndGameLocks([winner]);
            return;
        }

        if (wasLoserPicker) {
            this.resolveLoserPickAtRandom(`${target.name} was removed`);
            return;
        }
        if (this.pendingLoserPick) return; // the pick restarts the round once it's made

        if (wasCurrentTurn || (cancelledPickForKicked && this.state === GameState.WaitingBondage)) {
            this.currentDiceMax = STARTING_DICE_MAX;
            this.resolveCurrentTurn();
        }
    }

    private handleSafeword(memberNumber: number, name: string): void {
        this.bot.sendChat(`🔴 SAFEWORD - ${name} has called safeword! Removing all restraints...`);
        this.bot.whisper(memberNumber, "Safeword acknowledged. Removing all restraints now.");
        this.removeAllItemsSafeword(memberNumber, name, memberNumber);

        const player = this.players.get(memberNumber);
        if (!player || this.state === GameState.Idle || this.state === GameState.Registration) return;

        // Reset player state
        player.bondageApplied = 0;
        player.isNaked = false;
        player.isFullyBound = false;
        player.bondageOutfit = null;
        player.appliedBondageItems = [];

        // Abandon any in-flight player-pick selection involving them (as
        // target or picker) — the safeword pause takes over the game state.
        let cancelledPick = false;
        if (this.pendingBondagePick &&
            (this.pendingBondagePick.targetNumber === memberNumber ||
             this.pendingBondagePick.pickerNumber === memberNumber)) {
            this.cancelPendingBondagePick();
            cancelledPick = true;
        }
        // A loser pick in progress is dropped; !continue starts a fresh round.
        this.cancelLoserPick();

        this.clearTurnTimer();

        // Team mode: safewording doesn't pause the game for a !continue vote —
        // the player becomes a ghost (auto-rolls 1 every turn) and the game
        // keeps going without interruption.
        if (this.isTeamMode) {
            this.handleTeamSafeword(player, cancelledPick);
            return;
        }

        this.safewordMember = memberNumber;
        this.state = GameState.SafewordPause;

        const others = [...this.players.values()].filter(p => p.memberNumber !== memberNumber);
        if (others.length === 0) {
            this.bot.sendChat(`Game ended. Type /bot join to start a new game.`);
            this.resetGame();
            return;
        }

        this.bot.sendChat(`Should the game continue without ${name}? Type /bot continue within 60 seconds, otherwise the game will end.`);
        this.turnTimer = setTimeout(() => {
            if (this.state === GameState.SafewordPause) {
                this.bot.sendChat(`No response — ending the game.`);
                this.resetGame();
            }
        }, 60000);
    }

    // ============================================================
    // TEAM MODE - safeword ghosting, parity vote, ghost drop
    // ============================================================

    // Converts a safewording team-mode player into a ghost instead of pausing
    // the game for a !continue vote. If it was their turn (or their pending
    // pick got cancelled mid-bondage), resumes the turn cycle immediately.
    private handleTeamSafeword(player: Player, cancelledPick: boolean): void {
        player.isGhost = true;
        player.ghostReason = "safeword";
        this.bot.sendChat(`${player.name} has used their safeword. 👻 Their turns will auto-roll 1.`);

        const wasCurrentTurn = this.getCurrentPlayer()?.memberNumber === player.memberNumber;

        this.checkTeamParity();

        if (wasCurrentTurn || (cancelledPick && this.state === GameState.WaitingBondage)) {
            this.currentDiceMax = STARTING_DICE_MAX;
            this.resolveCurrentTurn();
        }
    }

    // After a safeword ghosting, checks whether both teams' active
    // (non-ghost, non-fully-bound) player counts are now equal. If so, and
    // there's at least one ghost to vote about, offers every active player a
    // whisper vote: keep the ghost rolls as-is, or drop the ghost slot(s).
    private checkTeamParity(): void {
        const active = (team: 1 | 2) =>
            [...this.players.values()].filter(p => p.teamId === team && !p.isGhost && !p.isFullyBound);
        const activeT1 = active(1);
        const activeT2 = active(2);

        if (activeT1.length === 0 || activeT2.length === 0) return; // one side already out — win check handles it
        if (activeT1.length !== activeT2.length) return;
        if (![...this.players.values()].some(p => p.isGhost)) return;

        this.startTeamParityVote([...activeT1, ...activeT2]);
    }

    private startTeamParityVote(voters: Player[]): void {
        if (this.awaitingTeamParityVote) return; // a vote is already in progress
        this.awaitingTeamParityVote = true;
        this.teamParityResponses.clear();
        this.teamParityVoters = new Set(voters.map(p => p.memberNumber));

        const n = voters.length;
        for (const voter of voters) {
            this.bot.whisper(voter.memberNumber,
                `Teams are now even with ${n} active players each. Keep ghost rolls or drop them? Reply "keep" or "drop".`
            );
        }
        this.teamParityTimer = setTimeout(() => this.resolveTeamParityVote(), TOYS_CONSENT_TIMEOUT_MS);
    }

    // Intercepts a bare "keep"/"drop" whisper from an active voter. Returns
    // false for anything else so normal command dispatch keeps working.
    private tryHandleTeamParityVote(memberNumber: number, msg: string): boolean {
        if (!this.awaitingTeamParityVote || !this.teamParityVoters.has(memberNumber)) return false;
        if (msg !== "keep" && msg !== "drop") return false;

        this.teamParityResponses.set(memberNumber, msg);
        this.bot.whisper(memberNumber, `Vote recorded: ${msg}.`);

        if (this.teamParityResponses.size >= this.teamParityVoters.size) {
            this.resolveTeamParityVote();
        }
        return true;
    }

    // Majority of responses received decides; ties (including nobody
    // responding before the timeout) default to "keep" as the safer,
    // less-disruptive outcome.
    private resolveTeamParityVote(): void {
        if (!this.awaitingTeamParityVote) return;
        const votes = [...this.teamParityResponses.values()];
        const keepCount = votes.filter(v => v === "keep").length;
        const dropCount = votes.filter(v => v === "drop").length;
        this.clearTeamParityVote();

        if (dropCount > keepCount) {
            this.dropGhostSlots();
        } else {
            this.bot.sendChat(`Ghost rolls stay — the game continues as-is.`);
        }
    }

    private clearTeamParityVote(): void {
        this.awaitingTeamParityVote = false;
        this.teamParityResponses.clear();
        this.teamParityVoters.clear();
        if (this.teamParityTimer) {
            clearTimeout(this.teamParityTimer);
            this.teamParityTimer = null;
        }
    }

    // Drops every current ghost from turnOrder entirely (their Player record
    // stays in `players` for end-game display, but win-condition checks treat
    // anyone absent from turnOrder as "out" — see checkTeamGameEndCondition).
    // Rebuilds turnOrder maintaining team alternation from whoever's left.
    private dropGhostSlots(): void {
        const ghostNumbers = new Set(
            [...this.players.values()].filter(p => p.isGhost).map(p => p.memberNumber)
        );
        if (ghostNumbers.size === 0) return;

        const currentPlayerBefore = this.getCurrentPlayer();
        const remaining = this.turnOrder.filter(n => !ghostNumbers.has(n));

        const t1 = remaining.filter(n => this.players.get(n)?.teamId === 1);
        const t2 = remaining.filter(n => this.players.get(n)?.teamId === 2);
        const rebuilt: number[] = [];
        const max = Math.max(t1.length, t2.length);
        for (let i = 0; i < max; i++) {
            if (t1[i] !== undefined) rebuilt.push(t1[i]);
            if (t2[i] !== undefined) rebuilt.push(t2[i]);
        }
        this.turnOrder = rebuilt;

        const t1Names = t1.map(n => this.getPlayerName(n));
        const t2Names = t2.map(n => this.getPlayerName(n));
        this.bot.sendChat(
            `Ghost slots dropped. Continuing as ${t1.length}v${t2.length} — ` +
            `Team 1: ${t1Names.join(", ") || "(none)"} | Team 2: ${t2Names.join(", ") || "(none)"}`
        );
        if (t1.length === 1 && t2.length === 1) {
            this.bot.sendChat(`Down to 1v1 — this is now a standard duel!`);
        }

        if (currentPlayerBefore && this.turnOrder.includes(currentPlayerBefore.memberNumber)) {
            this.currentTurnIndex = this.turnOrder.indexOf(currentPlayerBefore.memberNumber);
        } else {
            this.currentTurnIndex = Math.min(this.currentTurnIndex, Math.max(0, this.turnOrder.length - 1));
        }

        this.checkGameEndCondition();
    }

    // Handler for BC's native SafewordUsed event (ChatRoomMessage with Type "Action",
    // Content matching the safeword pattern). Logs the event and notifies admins,
    // then delegates to handleSafeword for the same game behavior as !safeword.
    public handleBCSafewordEvent(memberNumber: number, name: string): void {
        if (this.state === GameState.Idle || !this.players.has(memberNumber)) return;

        const timestamp = centralTimestamp();
        log(`SAFEWORD EVENT: ${name} (#${memberNumber}) triggered BC safeword at ${timestamp}`);

        const line = `[${timestamp}] SAFEWORD EVENT: ${name} (#${memberNumber}) used their BC safeword.\n`;
        try {
            fs.appendFileSync(path.join(__dirname, "..", "feedback.log"), line, "utf8");
        } catch (err) {
            log("ERROR: Failed to write safeword event to feedback.log: " + err);
        }

        for (const adminNum of secrets.adminMemberNumbers) {
            this.bot.whisper(adminNum, `⚠️ SAFEWORD: ${name} (#${memberNumber}) triggered BC safeword at ${timestamp}.`);
        }

        this.handleSafeword(memberNumber, name);
    }

    private handlePause(memberNumber: number, name: string): void {
        if (this.pendingLoserPick) {
            this.bot.whisper(memberNumber, "Hang on: let the loser be picked first, then pause.");
            return;
        }
        if (this.state !== GameState.Rolling && this.state !== GameState.WaitingRemove) {
            this.bot.whisper(memberNumber, "The game can only be paused during an active turn.");
            return;
        }
        this.clearTurnTimer();
        this.prePauseState = this.state;
        this.state = GameState.Paused;
        this.bot.sendChat(`⏸️ ${name} has requested a quick pause. Type /bot resume when ready to continue.`);
    }

    private handleResume(memberNumber: number): void {
        if (this.state !== GameState.Paused || this.prePauseState === null) {
            this.bot.whisper(memberNumber, "No pause is active.");
            return;
        }

        const wasState = this.prePauseState;
        this.prePauseState = null;
        this.state = wasState;
        this.bot.sendChat(`▶️ Game resumed!`);

        if (wasState === GameState.Rolling) {
            this.announceCurrentTurn();
            this.startTurnTimer();
        } else if (wasState === GameState.WaitingRemove) {
            const current = this.getCurrentPlayer();
            if (current) {
                const nextItem = current.clothing[current.clothingRemoved];
                this.bot.sendChat(`${current.name}, please remove your ${nextItem ?? "item"} and type /bot removed when done.`);
                this.startTurnTimer(20000);
            }
        }
    }

    private handleContinue(memberNumber: number): void {
        if (this.state !== GameState.SafewordPause) return;
        if (!this.players.has(memberNumber)) return;

        const safeworded = this.safewordMember;
        this.safewordMember = null;
        this.clearTurnTimer();

        if (safeworded !== null) {
            const player = this.players.get(safeworded);
            if (player) {
                this.bot.sendChat(`${player.name} has been removed from the game. Continuing...`);
            }
            this.players.delete(safeworded);
            this.turnOrder = this.turnOrder.filter(n => n !== safeworded);
        }

        if (this.players.size === 0) {
            this.bot.sendChat(`No players remaining. Resetting.`);
            this.resetGame();
            return;
        }

        this.currentDiceMax = STARTING_DICE_MAX;
        // Make sure currentTurnIndex is still valid
        if (this.currentTurnIndex >= this.turnOrder.length) {
            this.currentTurnIndex = 0;
        }
        this.resolveCurrentTurn();
    }

    private handleAbout(memberNumber: number): void {
        this.bot.whisper(memberNumber,
            `=== About StripDiceBot ===\n` +
            `Version ${BOT_VERSION}\n` +
            `Created and owned by Missy 💕\n` +
            `Rules & guides: ${WIKI_URL}\n` +
            `Source code: https://github.com/Dwfreegethub/StripDiceBot\n` +
            `\n` +
            `Have a suggestion? Type /bot feedback and tell me — Missy reads every one 💌`
        );
    }

    // Finds a room member whose name matches the query, preferring an exact
    // (case-insensitive) name match and falling back to a prefix match.
    public matchRoomMemberByName(query: string): { memberNumber: number; name: string } | undefined {
        const lowerQuery = query.toLowerCase();
        let prefixMatch: { memberNumber: number; name: string } | undefined;
        for (const roomMemberNumber of this.roomMembers) {
            const name = this.nameCache.get(roomMemberNumber);
            if (!name) continue;
            const lowerName = name.toLowerCase();
            if (lowerName === lowerQuery) {
                return { memberNumber: roomMemberNumber, name };
            }
            if (!prefixMatch && lowerName.startsWith(lowerQuery)) {
                prefixMatch = { memberNumber: roomMemberNumber, name };
            }
        }
        return prefixMatch;
    }

    private handleOutfitSubmission(memberNumber: number, name: string, message: string): void {
        const description = message.trim().slice("!outfit ".length).trim();
        if (!description) {
            this.bot.whisper(memberNumber, "Please describe the outfit! e.g. /bot outfit Pink leotard with matching gloves");
            return;
        }

        const suggestions = this.storage.loadOutfitSuggestions();
        suggestions.push({
            memberNumber,
            name,
            description,
            timestamp: centralTimestamp(),
        });
        this.storage.saveOutfitSuggestions(suggestions);

        log(`Outfit submission from ${name}: ${description}`);
        this.bot.whisper(memberNumber, "Outfit submitted! It may appear as a penalty in a future game.");
    }

    private handleOutfitsList(memberNumber: number): void {
        if (!this.requireAdmin(memberNumber)) return;

        const suggestions = this.storage.loadOutfitSuggestions();
        if (suggestions.length === 0) {
            this.bot.whisper(memberNumber, "No outfit suggestions submitted yet.");
            return;
        }

        const lines = suggestions.map((s, i) =>
            `${i + 1}. ${s.name} (#${s.memberNumber}) [${s.timestamp}]: ${s.description}`
        );

        this.sendLongWhisper(memberNumber, `=== Submitted Outfits ===\n${lines.join("\n")}`);
    }

    // ============================================================
    // GAME ACTIVITY LOGGING
    // ============================================================

    // Logs a "[GAME END] multiplayer" line plus a game_log.json entry, and
    // marks this game's end as logged so resetGame() doesn't log it again
    // as a generic "reset".
    private logMultiplayerGameEnd(outcome: "win" | "all-bound" | "reset" | "aborted", options?: { winner?: string; logSuffix?: string }): void {
        const playerNames = [...this.players.values()].map(p => p.name).join(", ");
        const outcomeLabel = options?.logSuffix ? `${outcome} (${options.logSuffix})` : outcome;
        const winnerPart = options?.winner ? ` | winner: ${options.winner}` : "";
        const teamTag = this.isTeamMode ? ` | team: ${this.teamSize}v${this.teamSize}` : "";
        const modeTag = this.isPickALoserGame() ? " | pick-a-loser" : "";
        logGameEvent(`[GAME END] multiplayer${teamTag}${modeTag} | outcome: ${outcomeLabel}${winnerPart} | players: ${playerNames}`);

        const entry: GameLogEntry = {
            type: "multiplayer",
            mode: null,
            startTime: this.gameStartTime ?? new Date().toISOString(),
            endTime: new Date().toISOString(),
            players: [...this.players.values()].map(p => `${p.name}(#${p.memberNumber})`),
            outcome,
        };
        if (options?.winner) entry.winner = options.winner;
        if (this.isPickALoserGame()) entry.pickALoser = true;
        if (this.isTeamMode) {
            entry.isTeamMode = true;
            entry.teamSize = this.teamSize;
        }
        this.storage.appendGameLog(entry);
        this.gameEndLogged = true;

        if (outcome === "win" || outcome === "all-bound") {
            this.logOutfitCandidates();
        }

        if (outcome === "win" || outcome === "all-bound") {
            if (this.isTeamMode) {
                this.storage.incrementGameCount(this.teamSize === 3 ? "team_3v3" : "team_2v2");
            } else {
                this.storage.incrementGameCount("multiplayer");
            }
            // A finished game is the best moment to ask what someone thought.
            // Random per player, so nobody gets nudged every single round.
            for (const player of this.players.values()) {
                this.feedback.suggest(player.memberNumber);
            }
            this.rememberSettingsAfterGame();
        } else {
            this.storage.incrementGameCount("aborted");
        }
    }

    // ============================================================
    // SCORES & LEADERBOARDS
    // ============================================================

    private handleLeaderboard(memberNumber: number): void {
        const records = Object.values(this.playerRecords);
        const me = this.playerRecords[String(memberNumber)];
        const myWins = me?.gamesWon ?? 0;
        const myLosses = me?.gamesLost ?? 0;

        const topWinners = records.filter(r => r.gamesWon > 0).sort((a, b) => b.gamesWon - a.gamesWon).slice(0, 5);
        const topLosers = records.filter(r => r.gamesLost > 0).sort((a, b) => b.gamesLost - a.gamesLost).slice(0, 5);

        const lines: string[] = [`Your record: ${myWins}W / ${myLosses}L`];

        lines.push("─ Top 5 Winners ─");
        if (topWinners.length === 0) {
            lines.push("No wins recorded yet.");
        } else {
            topWinners.forEach((r, i) => lines.push(`${i + 1}. ${r.name} — ${r.gamesWon} wins`));
        }

        lines.push("─ Top 5 Losers ─");
        if (topLosers.length === 0) {
            lines.push("No losses recorded yet.");
        } else {
            topLosers.forEach((r, i) => lines.push(`${i + 1}. ${r.name} — ${r.gamesLost} losses`));
        }

        this.sendLongWhisper(memberNumber, lines.join("\n"));
    }

    // Whispers tend to get silently dropped by the BC server if they exceed
    // its max chat message length, so split long messages on line boundaries.
    public sendLongWhisper(memberNumber: number, text: string, maxLen: number = 900): void {
        if (text.length <= maxLen) {
            this.bot.whisper(memberNumber, text);
            return;
        }

        const chunks: string[] = [];
        let chunk = "";
        for (const line of text.split("\n")) {
            if (chunk && chunk.length + 1 + line.length > maxLen) {
                chunks.push(chunk);
                chunk = "";
            }
            chunk = chunk ? `${chunk}\n${line}` : line;
        }
        if (chunk) chunks.push(chunk);

        chunks.forEach((c, i) => {
            setTimeout(() => this.bot.whisper(memberNumber, c), i * 300);
        });
    }

    // Writes bot_state.json with the current multiplayer + solo activity (GameHost).
    public saveBotState(): void {
        this.storage.writeBotState(this.activeMultiplayer, this.solo.activeCount());
    }

    // Returns the admin-forced next roll (!debugroll) and clears it, or null (GameHost).
    public consumeDebugRoll(): number | null {
        const roll = this.debugNextRoll;
        this.debugNextRoll = null;
        return roll;
    }

    // ============================================================
    // PLAYER TRACKING
    // ============================================================

    // Picks the right welcome message based on whether a multiplayer game is
    // running, whether it's still joinable, and whether solo games are active.
    // Everything a player is told on walking in, as ONE whisper. It used to be
    // up to three (welcome, matchmaking nudge, changelog nudge) arriving back
    // to back, which reads as spam and gets skimmed — so the same information
    // is assembled here and sent once: where the room is up to, the three ways
    // to play, whatever is currently new, and a changelog nudge if they've been
    // away. Anything genuinely personal still whispers separately — feedback
    // status, or whatever a subsystem owes one particular player. Those are
    // about them, not about the room.
    private sendWelcomeWhisper(memberNumber: number, name: string, isNewPlayer: boolean): void {
        const lines: string[] = [this.welcomeOpening(memberNumber, name)];

        lines.push(this.waysToPlayLine());

        const matchmaking = this.matchmakingLine(memberNumber);
        if (matchmaking) lines.push(matchmaking);

        // Only when something shipped since their last !changelog — not a
        // standing banner, so it stays.
        const changelog = this.changelogNudgeLine(memberNumber, isNewPlayer);
        if (changelog) lines.push(changelog);

        lines.push(...WELCOME_NEWS);

        this.sendLongWhisper(memberNumber, lines.join("\n"));
    }

    // The first line: what the room is doing right now, which is the only part
    // that changes what they'd want to do next.
    private welcomeOpening(memberNumber: number, name: string): string {
        if (this.state !== GameState.Idle) {
            return this.isMultiplayerJoinable()
                ? `Welcome, ${name}! 🎲 A game is on right now — type /bot join to get in.`
                : `Welcome, ${name}! 🎲 A game is running and it's too late to join this one, ` +
                  `but a solo game starts whenever you like.`;
        }
        const others = this.getRoomMembers().filter(n => n !== memberNumber).length;
        if (this.solo.activeCount() > 0) {
            return `Welcome, ${name}! 🎲 A few solo games are running — start your own any time, ` +
                `or call a multiplayer game and see who joins.`;
        }
        return others > 0
            ? `Welcome, ${name}! 🎲 No game running at the moment — start one whenever you're ready.`
            : `Welcome, ${name}! 🎲 Quiet in here right now.`;
    }

    // The three ways to play, on one line. Trimmed once a game is up: !join is
    // already in the opening line if it's still open, and a team game can't
    // start against a running one either way.
    private waysToPlayLine(): string {
        const solo = `/bot solo race or /bot solo survive — a private game of your own`;
        const help = `/bot help — the rules`;
        if (this.state !== GameState.Idle) return `${solo} · ${help}`;
        return `/bot join — multiplayer strip dice · /bot teamgame — 2v2 or 3v3 teams · ${solo} · ${help}`;
    }

    // Matchmaking, for whoever would use it right now: how to join the pool,
    // or, for a registered player alone in the room, how to call people in.
    private matchmakingLine(memberNumber: number): string | null {
        if (this.matchmaking.isRegistered(memberNumber)) {
            const alone = !this.getRoomMembers().some(n => n !== memberNumber);
            return alone
                ? `Nobody to play with? Type /bot looking and I'll beep everyone registered and online. 📣`
                : null;
        }
        return `Empty room? Type /bot bd register and I'll beep you whenever someone's here wanting a game.`;
    }

    // The "I've been updated" nudge, folded into the welcome rather than
    // arriving as its own whisper a moment later. Shows only to returning
    // players who haven't read the newest !changelog entry yet.
    private changelogNudgeLine(memberNumber: number, isNewPlayer: boolean): string | null {
        if (isNewPlayer) return null;
        const latest = this.latestChangelogVersion();
        if (!latest) return null;
        if (this.playerRecords[String(memberNumber)]?.lastChangelogVersion === latest) return null;
        return `📋 I've been updated since your last visit — type /bot changelog to see what changed.`;
    }

    // The version a returning player is compared against — null when nothing
    // has shipped yet, which suppresses the nudge entirely.
    private latestChangelogVersion(): string | null {
        const entries = this.storage.loadChangelog();
        return entries.length ? entries[entries.length - 1].version : null;
    }

    // True if a normal !join would currently be accepted (i.e. not the
    // "naked late join" path, which !join handles separately).
    private isMultiplayerJoinable(): boolean {
        if (this.isTeamMode) return false; // no mid-game joins into a team game — see handleJoin
        if (this.state === GameState.Registration || this.state === GameState.Countdown) return true;
        const midGame = this.state === GameState.Rolling || this.state === GameState.WaitingRemove || this.state === GameState.WaitingBondage;
        return midGame && this.allowMidGameJoin && !this.bondagePhaseStarted;
    }

    private loadPlayerRecords(): void {
        this.playerRecords = this.storage.loadPlayerRecords();

        for (const record of Object.values(this.playerRecords)) {
            if (this.hasGivenFeedback(record.memberNumber)) record.feedbackGiven = true;
        }

        // Backfill gamesLost for records saved before the field existed.
        for (const record of Object.values(this.playerRecords)) {
            record.gamesLost ??= 0;
        }
    }

    private savePlayerRecords(): void {
        this.storage.savePlayerRecords(this.playerRecords);
    }

    private hasGivenFeedback(memberNumber: number): boolean {
        return this.inFeedbackLog.has(memberNumber) || this.feedback.hasGiven(memberNumber);
    }

    // Sets the feedbackGiven flag on a player's persistent record.
    private markFeedbackGiven(memberNumber: number): void {
        const record = this.playerRecords[String(memberNumber)];
        if (record && !record.feedbackGiven) {
            record.feedbackGiven = true;
            this.savePlayerRecords();
        }
    }

    // Records a shipped update so !changelog can report it later. Called from
    // index.ts on startup, once, for a pending_update.txt version this bot
    // hasn't recorded before.
    public recordUpdate(entry: ChangelogEntry): void {
        this.storage.appendChangelogEntry(entry);
    }

    // !changelog: the last few shipped updates, newest first. (The welcome
    // whisper no longer nudges returning players about it: WELCOME_NEWS in
    // constants.ts carries whatever is worth announcing.)
    private handleChangelog(memberNumber: number): void {
        const entries = this.storage.loadChangelog();
        if (!entries.length) {
            this.bot.whisper(memberNumber, "No changes recorded yet — you're up to date!");
            return;
        }

        const shown = entries.slice(-CHANGELOG_ENTRIES_SHOWN).reverse();
        const lines = shown.map(entry => {
            const date = entry.version.split("T")[0] || entry.version;
            const release = entry.release ? `v${entry.release} · ` : "";
            const detail = entry.detail ? `\n${entry.detail}` : "";
            return `— ${release}${date} —\n${entry.headline}${detail}`;
        });

        const older = entries.length - shown.length;
        const footer = older > 0 ? `\n\n(${older} older ${older === 1 ? "change" : "changes"} not shown.)` : "";

        this.sendLongWhisper(memberNumber,
            `=== What's New in Strip Dice ===\n\n${lines.join("\n\n")}${footer}`
        );

        // Mark caught up so the join nudge stops until the next update ships.
        const record = this.playerRecords[String(memberNumber)];
        if (record) {
            record.lastChangelogVersion = entries[entries.length - 1].version;
            this.savePlayerRecords();
        }
    }

    private recordPlayerSeen(memberNumber: number, name: string): void {
        const key = String(memberNumber);
        const now = centralTimestamp();
        const existing = this.playerRecords[key];
        if (existing) {
            existing.name = name;
            existing.lastSeen = now;
        } else {
            this.playerRecords[key] = {
                memberNumber,
                name,
                firstSeen: now,
                lastSeen: now,
                gamesPlayed: 0,
                gamesWon: 0,
                gamesLost: 0,
                feedbackGiven: this.hasGivenFeedback(memberNumber),
            };
        }
        this.savePlayerRecords();
    }

    // Called once a game reaches its conclusion (either winner(s) are found
    // or everyone is bound), crediting every participant with a completed game.
    private recordGameCompletion(winnerMemberNumbers: number[] | null): void {
        for (const player of this.players.values()) {
            const record = this.playerRecords[String(player.memberNumber)];
            if (!record) continue;
            record.gamesPlayed++;
            if (winnerMemberNumbers !== null && winnerMemberNumbers.includes(player.memberNumber)) {
                record.gamesWon++;
            } else if (player.isFullyBound) {
                record.gamesLost++;
            }
        }
        this.savePlayerRecords();
    }

    private helpContext(memberNumber: number): HelpContext {
        return {
            isAdmin: this.isAdmin(memberNumber),
            tournamentRunning: this.tournament.hasTournament(),
            teamGameRunning: this.isTeamMode,
        };
    }

    // The help pages are built from src/help.ts, the same table the wiki's
    // Commands page comes from. Edit the wording there, not here.
    private handleHelp(memberNumber: number): void {
        this.sendLongWhisper(memberNumber, renderSection(HELP_MENU, this.helpContext(memberNumber)));
    }

    private handleHelpTeam(memberNumber: number): void {
        this.sendLongWhisper(memberNumber, renderSection(HELP_TEAM, this.helpContext(memberNumber)));
    }

    private handleHelpPlayer(memberNumber: number): void {
        this.sendLongWhisper(memberNumber, renderSection(HELP_PLAYER, this.helpContext(memberNumber)));
    }

    private handleHelpSolo(memberNumber: number): void {
        this.sendLongWhisper(memberNumber, renderSection(HELP_SOLO, this.helpContext(memberNumber)));
    }

    private handleHelpAdmin(memberNumber: number): void {
        if (!this.requireAdmin(memberNumber)) return;
        const ctx = this.helpContext(memberNumber);
        const text = [
            renderSection(HELP_ADMIN, ctx, { note: false }),
            `--- Matchmaking ---`,
            renderSection(HELP_MATCHMAKING, ctx, { header: false, adminEntriesOnly: true, note: false }),
            `--- Tournament ---`,
            renderSection(HELP_TOURNAMENT, ctx, { header: false, adminEntriesOnly: true }),
        ].join("\n");
        this.sendLongWhisper(memberNumber, text);
    }

    private handleGameStats(memberNumber: number): void {
        if (!this.requireAdmin(memberNumber)) return;
        const counts = this.storage.loadGameCounts();
        const total = counts.multiplayer + counts.solo_strip + counts.solo_bondage + counts.aborted + counts.team_2v2 + counts.team_3v3;
        this.bot.whisper(memberNumber,
            `=== Game Stats ===\n` +
            `Multiplayer: ${counts.multiplayer}\n` +
            `Team 2v2: ${counts.team_2v2}\n` +
            `Team 3v3: ${counts.team_3v3}\n` +
            `Solo (strip): ${counts.solo_strip}\n` +
            `Solo (bondage): ${counts.solo_bondage}\n` +
            `Aborted: ${counts.aborted}\n` +
            `Total: ${total}\n` +
            `Last updated: ${counts.lastUpdated}`
        );
    }

    private handleRoll(memberNumber: number, name: string): void {
        if (this.state === GameState.WaitingRemove) {
            const removingPlayer = this.getCurrentPlayer();
            if (removingPlayer && removingPlayer.memberNumber !== memberNumber) {
                this.bot.sendChat(`⚠️ Waiting for ${removingPlayer.name} to remove an item first — hang tight, ${name}!`);
            } else {
                this.bot.sendChat(`⚠️ ${name}, please remove your item first and type /bot removed before rolling!`);
            }
            return;
        }
        if (this.state !== GameState.Rolling) return;

        // Pick-a-loser: nobody rolls while the loser is being picked.
        if (this.pendingLoserPick) {
            const picker = this.players.get(this.pendingLoserPick.pickerNumber);
            this.bot.whisper(memberNumber, `Hang on: ${picker?.name ?? "someone"} is picking who loses.`);
            return;
        }

        // Late joiners must answer the bondage mode question before their
        // first roll — holds their turn instead of racing the question.
        if (this.awaitingLateBondageMode.has(memberNumber)) {
            this.bot.whisper(memberNumber, "Please answer the bondage mode question above first (outfit/pick) before rolling.");
            return;
        }

        // Second chance takes priority: only the active second-chance player can roll.
        if (this.activeSecondChance !== null) {
            if (memberNumber === this.activeSecondChance) {
                this.handleSecondChanceRoll(memberNumber, name);
            }
            return;
        }

        const currentPlayer = this.getCurrentPlayer();
        if (!currentPlayer || currentPlayer.memberNumber !== memberNumber) {
            this.bot.sendChat(`It's not your turn, ${name}!`);
            return;
        }

        this.clearTurnTimer();

        let roll: number;
        if (this.debugNextRoll !== null) {
            roll = this.debugNextRoll;
            this.debugNextRoll = null;
        } else {
            roll = Math.floor(Math.random() * this.currentDiceMax) + 1;
        }
        this.bot.sendChat(`🎲 ${this.teamLabel(currentPlayer)}${name} rolls a D${this.currentDiceMax}... and gets ${roll}!`);

        const isD100 = this.currentDiceMax === STARTING_DICE_MAX;
        this.emitBonusRollCommentary(roll, this.currentDiceMax);

        if (this.isPickALoserGame()) {
            this.continuePickALoserRoll(currentPlayer, roll, isD100, () => this.advanceTurn());
            return;
        }

        if (isD100 && roll === 100) {
            currentPlayer.freePass = true;
            this.bot.sendChat(`🎟️ ${name} rolled 100 — free pass! They can skip their next required roll.`);
            this.advanceTurn();
            return;
        }

        if (isD100 && roll === 1) {
            this.handleDoublePenalty(currentPlayer);
            return;
        }

        if (roll === 1) {
            this.handleLoss(currentPlayer);
        } else {
            this.currentDiceMax = roll;
            this.advanceTurn();
        }
    }

    // Bonus flavor commentary fired after a roll's result is known — repeated
    // same-number streaks and a 69 easter egg. The 69 also accumulates a lock
    // bonus for the rolling player in active multiplayer games (+10 on D100,
    // +5 otherwise). Losers keep their own bonus; winners assign theirs to
    // bound players before the end-game lock vote.
    private emitBonusRollCommentary(roll: number, diceMax: number): void {
        this.totalRollsThisGame++;
        const isFirstRoll = this.totalRollsThisGame === 1;

        if (roll === 69 && !isFirstRoll) {
            this.bot.sendChat(pickRandomMessage(SIXTY_NINE_MESSAGES));
            this.lastRollValue = null;
            this.rollStreakCount = 0;

            // Accumulate lock bonus in active multiplayer games.
            if (this.activeMultiplayer) {
                const currentPlayer = this.getCurrentPlayer();
                if (currentPlayer) {
                    const bonus = diceMax === 100 ? 10 : 5;

                    if (this.isTeamMode) {
                        // Team mode: pool added to every losing player's lock at end game.
                        if (this.teamSixtyNineBonus >= StripDiceGame.TEAM_69_CAP) {
                            // Already capped — announce the cap flavor.
                            this.bot.sendChat(pickRandomMessage(TEAM_69_CAP_MESSAGES));
                        } else {
                            const prev = this.teamSixtyNineBonus;
                            this.teamSixtyNineBonus = Math.min(prev + bonus, StripDiceGame.TEAM_69_CAP);
                            const added = this.teamSixtyNineBonus - prev; // may be less than bonus if we hit the cap
                            const msg = pickRandomMessage(TEAM_69_MESSAGES)
                                .replace("{bonus}", String(added))
                                .replace("{total}", String(this.teamSixtyNineBonus));
                            this.bot.sendChat(msg);
                            if (this.teamSixtyNineBonus === StripDiceGame.TEAM_69_CAP) {
                                this.bot.sendChat(`⚠️ The losing team's 69 pool has hit the 30-min cap — no more 69 time will be added.`);
                            }
                            log(`[LOCK TIME] Team 69 pool: +${added} → ${this.teamSixtyNineBonus}/${StripDiceGame.TEAM_69_CAP} min`);
                        }
                    } else {
                        // Standard mode: per-player bonus, winner distributes to bound players.
                        const prev = this.sixtyNineBonuses.get(currentPlayer.memberNumber) ?? 0;
                        this.sixtyNineBonuses.set(currentPlayer.memberNumber, prev + bonus);
                        const tag = diceMax === 100 ? " 🎰 D100 double bonus!" : "";
                        this.bot.sendChat(
                            `🎰 ${currentPlayer.name} earns +${bonus} min lock bonus for that 69.${tag} ` +
                            `(running total: ${prev + bonus} min — applied to their lock if they lose)`
                        );
                    }
                }
            }
            return;
        }

        if (this.lastRollValue === roll) {
            this.rollStreakCount++;
        } else {
            this.lastRollValue = roll;
            this.rollStreakCount = 1;
        }

        if (this.rollStreakCount >= 2 && Math.pow(1 / diceMax, this.rollStreakCount - 1) < 0.01) {
            this.bot.sendChat(formatStreakMessage(roll));
        }
    }

    public handleWardrobeOpen(memberNumber: number): void {
        if (this.state !== GameState.WaitingRemove) return;
        const currentPlayer = this.getCurrentPlayer();
        if (!currentPlayer || currentPlayer.memberNumber !== memberNumber) return;
        // They opened their wardrobe — cancel the 15s nudge and wait for them to close it
        this.clearTurnTimer();
    }

    public handleWardrobe(memberNumber: number, name: string): void {
        if (this.solo.isAwaitingRemoval(memberNumber)) {
            this.solo.handleRemoved(memberNumber);
            return;
        }

        const player = this.players.get(memberNumber);
        if (!player) return;

        const isLiveTurn = this.state === GameState.WaitingRemove && this.getCurrentPlayer()?.memberNumber === memberNumber;
        if (!isLiveTurn && !player.pendingRemovalKick) return;

        this.handleRemoved(memberNumber, name);
    }

    // Confirms a removal either (a) live, during this player's active
    // WaitingRemove turn, or (b) "banked" early/out of turn — a player whose
    // removal window was skipped (pendingRemovalKick) gets credited the
    // moment they confirm, rather than being forced to wait for their next
    // turn's re-prompt (see resolveCurrentTurn's pendingRemovalKick branch).
    // That gap used to silently reject any !removed/wardrobe-close sent
    // while it wasn't their exact current turn, with no way to recover
    // before the kick timer ran out — see wd_todo-equivalent bug notes.
    private handleRemoved(memberNumber: number, name: string): void {
        const player = this.players.get(memberNumber);
        if (!player) return;

        const isLiveTurn = this.state === GameState.WaitingRemove && this.getCurrentPlayer()?.memberNumber === memberNumber;
        const isBankedEarly = !isLiveTurn && player.pendingRemovalKick;

        if (!isLiveTurn && !isBankedEarly) {
            this.bot.whisper(memberNumber, "Got it — I'll be watching for your wardrobe to close, no need to send /bot removed right now.");
            return;
        }

        if (isLiveTurn) this.clearTurnTimer();
        player.removalWarned = false;
        player.pendingRemovalKick = false;
        player.pendingRemovalBaselineCount = null;
        player.clothingRemoved++;

        this.bot.sendChat(`✅ ${name} has removed their item.`);

        if (isBankedEarly) {
            // Not their active turn — don't touch game flow (another
            // player's turn is in progress). Clearing pendingRemovalKick
            // above is enough; resolveCurrentTurn will let them roll
            // normally instead of re-prompting when it cycles back to them.
            this.bot.whisper(memberNumber, "Got it — you're all set, no need to do anything else.");
            return;
        }

        if (player.pendingPenaltySteps > 0) {
            player.pendingPenaltySteps--;
            this.applyPendingPenaltyStep(player, name);
            return;
        }

        this.bot.sendChat(`Continuing the game...`);

        // Loser rolls first next round with fresh D100
        this.currentDiceMax = STARTING_DICE_MAX;

        if (this.maybeStartJoinPause(() => this.resumeRollsFirst(name))) return;
        this.resumeRollsFirst(name);
    }

    // Puts the current player back in the Rolling state to take the
    // "loser rolls first" turn after a removal (or after a join pause
    // for that turn finishes).
    private resumeRollsFirst(name: string): void {
        this.state = GameState.Rolling;
        this.startTurnTimer();
        this.bot.sendChat(`🎲 ${name} rolls first — /bot roll (D${this.currentDiceMax})`);
    }

    // ============================================================
    // GAME FLOW
    // ============================================================

    private checkAllJoined(): void {
        const nonBotMembers = [...this.roomMembers].filter(n => n !== this.bot.getMemberNumber());
        const joinedCount = this.players.size;

        if (joinedCount < this.minPlayers) return;

        const roomFull = joinedCount >= nonBotMembers.length && nonBotMembers.length > 0;
        const maxReached = this.lobbyOpen && joinedCount >= this.maxPlayers;

        if (roomFull || maxReached) {
            this.startCountdown();
        }
    }

    private startCountdown(): void {
        this.state = GameState.Countdown;
        // "All players" was misleading when only the minimum had joined
        // (e.g. 2 of 6) — players read it as "no one else can join".
        const headline = this.players.size >= this.maxPlayers
            ? "All player slots are filled"
            : `Enough players to start (${this.players.size}/${this.maxPlayers} joined)`;
        this.bot.sendChat(`${headline}! 🎲 Game starts in 30 seconds... Type /bot start to begin early or /bot cancel to wait for more players.`);

        let seconds = 30;
        this.countdownTimer = setInterval(() => {
            seconds -= 10;
            if (seconds === 20 || seconds === 10) {
                this.bot.sendChat(`Game starting in ${seconds} seconds...`);
            }
            if (seconds <= 0) {
                this.clearCountdown();
                this.beginClothingDeclaration();
            }
        }, 10000);
    }

    private clearCountdown(): void {
        if (this.countdownTimer) {
            clearInterval(this.countdownTimer);
            this.countdownTimer = null;
        }
    }

    private beginClothingDeclaration(): void {
        this.state = GameState.Registration;
        this.bot.sendChat(`Please declare your clothing! Type /bot help player for how.`);

        // Warn any already-joined player whose permissions may have changed
        // since they used !join (e.g. they toggled AllowItem off, or the bot
        // was updated and now has a version gap with one of them). This is a
        // soft warning — they stay in the game so they can fix the setting.
        for (const [, player] of this.players) {
            const char = this.characterDataCache.get(player.memberNumber);
            if (!char) continue;
            const oss = char.OnlineSharedSettings;
            if (oss?.AllowItem === false) {
                this.bot.whisper(player.memberNumber,
                    "⚠️ Heads up: your item permission is currently blocking interactions. " +
                    "Enable \"Allow others to add items\" in Online Settings → Items or bondage penalties won't apply."
                );
            }
        }

        for (const [, player] of this.players) {
            if (player.ready) continue;
            // Mid-guided-declaration players already have a pending yes/no
            // question on their screen — a generic "finish declaring" nag on
            // top of it reads like the bot lost their progress (found live
            // 2026-07-18, made a player restart from scratch). Stay quiet.
            if (player.clothingQuestionIndex !== null) continue;
            if (player.clothing.length > 0 || player.isNaked) {
                this.bot.whisper(player.memberNumber,
                    `Game is starting soon — your outfit is declared, just type /bot ready to join in!`
                );
            } else {
                this.bot.whisper(player.memberNumber,
                    `Game is starting soon — declare your outfit (/bot wearing or /bot naked) and type /bot ready to join in!`
                );
            }
        }
    }

    private checkAllReady(): void {
        if (this.players.size === 0) return;
        if (this.players.size < this.minPlayers) return;
        if (this.awaitingToysConsent) return;
        if (this.awaitingPrizeConsent) return;
        if (this.awaitingBondageMode) return;
        if (this.awaitingSlotConsent) return;
        for (const [, player] of this.players) {
            if (!player.ready) return;
        }

        // Resume the pregame consent pipeline from wherever it left off,
        // rather than restarting from toys consent every time. A player can
        // un-ready mid-pipeline (e.g. whispering !wearing again) and then
        // re-ready, which re-triggers this function — found live 2026-07-18
        // that re-running beginToysConsent() from scratch re-armed a full 60s
        // timeout even though both players had already answered toys consent
        // and there was nobody left to ask, silently stalling the game for a
        // full minute (twice, in that incident) with no visible progress.
        if (!this.toysConsentResolved) {
            this.beginToysConsent();
        } else if (!this.prizeConsentResolved) {
            this.beginPrizeConsent();
        } else if (!this.bondageModeResolved) {
            this.beginBondageModeSelection();
        } else if (!this.slotConsentResolved) {
            // Bondage modes resolved but the slot-consent stage never got to
            // run — happens when resolveBondageModeSelection() bailed at its
            // not-ready guard (someone un-readied during the mode Q&A) before
            // reaching beginSlotConsentPhase. Without this branch the final
            // else would start the game with player-pick players never asked
            // which slots they consent to.
            const pickers = [...this.players.values()]
                .filter(p => !p.joinedAfterPregameStart && p.bondageMode === "player-pick");
            if (pickers.length > 0) {
                this.beginSlotConsentPhase(pickers);
            } else {
                this.slotConsentResolved = true;
                this.tryStartIfEveryoneReady();
            }
        } else {
            this.tryStartIfEveryoneReady();
        }
    }

    // The moment the game would normally start: every ready player is asked,
    // simultaneously, whether the eventual winner may add toys/touch them.
    // The game doesn't actually start until everyone has answered or the
    // window times out (unanswered players are then treated as "no").
    private beginToysConsent(): void {
        this.pregameFlowStarted = true;
        clearTimeout(this.toysConsentTimer);
        this.toysConsentTimer = null;
        this.awaitingToysConsent = true;
        let askedAnyone = false;
        for (const player of this.players.values()) {
            // Anyone who joined after this Q&A already started for the rest
            // of the roster gets their own individual gate later (in
            // handleReady), not this group vote — skip them here so a
            // re-trigger of this function doesn't re-ask (or silently
            // reset) players already handled.
            if (player.joinedAfterPregameStart) continue;
            // Players who answered toys consent at join time are already set —
            // don't re-ask or reset them.
            if (player.toysConsent !== null) {
                logGameEvent(`[ToysConsent] ${player.name} (#${player.memberNumber}) already answered at join (${player.toysConsent}) — skipping.`);
                continue;
            }
            askedAnyone = true;
            this.bot.whisper(player.memberNumber,
                "Before we start — is it OK for the winner to add toys and touch you at the end of the game? (yes/no — 60s, no answer = no toys)"
            );
            logGameEvent(`[ToysConsent] Sent question to ${player.name} (#${player.memberNumber})`);
        }
        // Everyone already answered at join time — nothing to wait on, so
        // resolve immediately instead of arming a needless 60s timeout (found
        // live 2026-07-18: this was silently stalling the game a full minute
        // whenever every player had already answered "yes" at !join).
        if (!askedAnyone) {
            this.resolveToysConsent();
            return;
        }
        this.toysConsentTimer = setTimeout(() => this.resolveToysConsent(), TOYS_CONSENT_TIMEOUT_MS);
    }

    // Records one player's answer to the pre-game toys question and starts
    // the game immediately once everyone still in the lobby has answered.
    private recordToysConsentAnswer(memberNumber: number, accepted: boolean): void {
        const player = this.players.get(memberNumber);
        if (!player || player.toysConsent !== null) return;
        player.toysConsent = accepted;
        logGameEvent(`[ToysConsent] ${player.name} (#${player.memberNumber}) answered: ${accepted ? "yes" : "no"}`);
        if (!accepted) this.storage.incrementToysDeclineCount();

        if ([...this.players.values()].filter(p => !p.joinedAfterPregameStart).every(p => p.toysConsent !== null)) {
            this.resolveToysConsent();
        }
    }

    // Finalizes toysAllowed from however many players answered (anyone still
    // unanswered when this fires — i.e. the 60s window expired — counts as
    // "no") and starts the game.
    private resolveToysConsent(): void {
        if (!this.awaitingToysConsent) return;
        this.toysConsentResolved = true;
        const roster = [...this.players.values()].filter(p => !p.joinedAfterPregameStart);
        for (const player of roster) {
            logGameEvent(`[ToysConsent] Resolving — ${player.name}: ${player.toysConsent}`);
        }
        this.awaitingToysConsent = false;
        if (this.toysConsentTimer) {
            clearTimeout(this.toysConsentTimer);
            this.toysConsentTimer = null;
        }

        for (const player of roster) {
            if (player.toysConsent === null) player.toysConsent = false;
        }
        // Decided by the original roster only — late joiners aren't asked to
        // vote, only to verify (see gateLateJoinOnToysConsent in handleReady).
        this.toysAllowed = roster.every(p => p.toysConsent === true);
        logGameEvent(`[ToysConsent] Result: toysAllowed=${this.toysAllowed}`);

        if (this.toysAllowed) {
            this.bot.sendChat("All players have agreed — the winner may add toys at the end of the game! 🎉");
        } else {
            this.bot.sendChat("Not everyone agreed to toys this round — toys will not be part of this game.");
        }

        // The 60s wait gives a window for someone new to join the lobby (or an
        // existing player to un-ready via !wearing) before the game actually
        // starts. If that happened, hold off — the next !ready re-runs
        // checkAllReady() and we'll re-evaluate from there.
        if (this.players.size < this.minPlayers || [...this.players.values()].some(p => !p.ready)) {
            return;
        }

        this.beginPrizeConsent();
    }

    // Asks each original-roster player whether they want to be a potential
    // prize if they lose. In team mode, all players on a team must say yes
    // for that team's prize consent to count.
    private beginPrizeConsent(): void {
        // Expire any prize passwords from previous games whose locks have run out.
        // Active prizes (lock not yet expired) survive so winners can still claim them
        // even after a new game starts. lastWinners is kept for the same reason.
        const now = Date.now();
        for (const [mn, entry] of this.prizePasswords.entries()) {
            if (now > entry.lockEndTime) this.prizePasswords.delete(mn);
        }
        this.prizeWillingPlayers.clear();
        this.prizeConsentTeams.clear();

        this.awaitingPrizeConsent = true;
        let askedAnyone = false;
        for (const player of this.players.values()) {
            if (player.joinedAfterPregameStart) continue;
            if (player.savedSettings?.prizeConsent !== undefined) {
                player.prizeConsent = player.savedSettings.prizeConsent;
                logGameEvent(`[PrizeConsent] ${player.name} (#${player.memberNumber}) saved answer: ${player.prizeConsent}`);
                continue;
            }
            askedAnyone = true;
            player.prizeConsent = null;
            const teamNote = this.isTeamMode
                ? " All players on your team must agree for the prize system to activate for your team."
                : "";
            this.bot.whisper(player.memberNumber,
                `🏆 Prize opt-in: Would you like to be a potential prize for the winning team if your team loses? If you say yes, you agree to be claimed — the winners will receive your lock password and a leash to take you wherever they like.${teamNote} (yes/no)`
            );
            logGameEvent(`[PrizeConsent] Sent question to ${player.name} (#${player.memberNumber})`);
        }
        if (!askedAnyone) {
            this.resolvePrizeConsent();
            return;
        }
        this.prizeConsentTimer = setTimeout(() => this.resolvePrizeConsent(), TOYS_CONSENT_TIMEOUT_MS);
    }

    // Records one player's answer to the prize opt-in question and resolves
    // early once everyone on the original roster has answered.
    private recordPrizeConsentAnswer(memberNumber: number, agreed: boolean): void {
        const player = this.players.get(memberNumber);
        if (!player || player.prizeConsent !== null) return;
        player.prizeConsent = agreed;
        logGameEvent(`[PrizeConsent] ${player.name} (#${player.memberNumber}) answered: ${agreed ? "yes" : "no"}`);

        const roster = [...this.players.values()].filter(p => !p.joinedAfterPregameStart);
        if (roster.every(p => p.prizeConsent !== null)) {
            this.resolvePrizeConsent();
        }
    }

    // Finalizes prize consent (unanswered players default to false) and
    // announces the result before proceeding to bondage-mode selection.
    // In team mode, checks for unanimous per-team consent and a possible
    // beneficial swap before moving on.
    private resolvePrizeConsent(): void {
        if (!this.awaitingPrizeConsent) return;
        this.prizeConsentResolved = true;
        if (this.prizeConsentTimer) {
            clearTimeout(this.prizeConsentTimer);
            this.prizeConsentTimer = null;
        }
        this.awaitingPrizeConsent = false;

        const roster = [...this.players.values()].filter(p => !p.joinedAfterPregameStart);
        for (const player of roster) {
            if (player.prizeConsent === null) player.prizeConsent = false;
        }
        for (const player of roster) {
            logGameEvent(`[PrizeConsent] Resolving — ${player.name}: ${player.prizeConsent}`);
        }

        if (this.isTeamMode) {
            // Per-team unanimous check
            const t1 = roster.filter(p => p.teamId === 1);
            const t2 = roster.filter(p => p.teamId === 2);
            if (t1.length > 0 && t1.every(p => p.prizeConsent === true)) this.prizeConsentTeams.add(1);
            if (t2.length > 0 && t2.every(p => p.prizeConsent === true)) this.prizeConsentTeams.add(2);

            logGameEvent(`[PrizeConsent] Team mode — T1 unanimous: ${this.prizeConsentTeams.has(1)}, T2 unanimous: ${this.prizeConsentTeams.has(2)}`);

            if (this.prizeConsentTeams.size > 0) {
                this.bot.sendChat("🏆 Prize system active — if a consenting team loses, they'll become prizes for the winners!");
            }

            // Check if a swap would unlock prize for an otherwise-split team
            this.checkPrizeSwapOpportunity(roster);
            return; // checkPrizeSwapOpportunity calls beginBondageModeSelection when done
        }

        const optedIn = roster.filter(p => p.prizeConsent === true);
        if (optedIn.length > 0) {
            this.bot.sendChat("Some players have opted in as potential prizes — the winner will be notified at game end! 🏆");
        }

        this.beginBondageModeSelection();
    }

    // In team mode, looks for a pair of players (one from each team) whose
    // swap would make at least one team unanimous yes. If found, announces the
    // opportunity and waits 30 s for both players to confirm with !swap.
    private checkPrizeSwapOpportunity(roster: Player[]): void {
        const t1 = roster.filter(p => p.teamId === 1);
        const t2 = roster.filter(p => p.teamId === 2);

        // Find the first (noPlayer∈T1, yesPlayer∈T2) or (yesPlayer∈T1, noPlayer∈T2)
        // pair where swapping makes at least one team all-yes.
        const findSwap = (): { p1: Player; p2: Player } | null => {
            for (const a of t1) {
                for (const b of t2) {
                    if (a.prizeConsent === b.prizeConsent) continue; // same answer, swap won't help
                    // Simulate swap
                    const t1After = t1.map(p => (p === a ? b : p));
                    const t2After = t2.map(p => (p === b ? a : p));
                    if (t1After.every(p => p.prizeConsent === true) || t2After.every(p => p.prizeConsent === true)) {
                        return { p1: a, p2: b };
                    }
                }
            }
            return null;
        };

        const swap = findSwap();
        if (!swap) {
            this.beginBondageModeSelection();
            return;
        }

        const { p1, p2 } = swap;
        this.bot.sendChat(
            `🔀 Prize tip: if ${p1.name} (Team ${p1.teamId}) and ${p2.name} (Team ${p2.teamId}) swap teams, ` +
            `the prize system can activate! Both players type /bot swap within 30 seconds to confirm.`
        );
        logGameEvent(`[PrizeSwap] Suggesting swap: ${p1.name} (#${p1.memberNumber}) T${p1.teamId} ↔ ${p2.name} (#${p2.memberNumber}) T${p2.teamId}`);

        const timeout = setTimeout(() => {
            if (!this.pendingPrizeSwap) return;
            this.pendingPrizeSwap = null;
            this.bot.sendChat("⏰ Swap window expired — continuing with current teams.");
            this.recomputeTeamPrizeConsent();
            this.beginBondageModeSelection();
        }, 30 * 1000);

        this.pendingPrizeSwap = {
            player1: { memberNumber: p1.memberNumber, fromTeam: p1.teamId as 1 | 2 },
            player2: { memberNumber: p2.memberNumber, fromTeam: p2.teamId as 1 | 2 },
            confirmed: new Set(),
            timeout,
        };
    }

    // Re-runs the unanimous per-team check after a swap (or swap timeout).
    private recomputeTeamPrizeConsent(): void {
        this.prizeConsentTeams.clear();
        const roster = [...this.players.values()].filter(p => !p.joinedAfterPregameStart);
        const t1 = roster.filter(p => p.teamId === 1);
        const t2 = roster.filter(p => p.teamId === 2);
        if (t1.length > 0 && t1.every(p => p.prizeConsent === true)) this.prizeConsentTeams.add(1);
        if (t2.length > 0 && t2.every(p => p.prizeConsent === true)) this.prizeConsentTeams.add(2);
        logGameEvent(`[PrizeConsent] After swap — T1 unanimous: ${this.prizeConsentTeams.has(1)}, T2 unanimous: ${this.prizeConsentTeams.has(2)}`);
    }

    // Handles !swap during the pending prize swap window.
    private handleSwap(memberNumber: number): void {
        const swap = this.pendingPrizeSwap;
        if (!swap) {
            this.bot.whisper(memberNumber, "No team swap is pending right now.");
            return;
        }
        if (memberNumber !== swap.player1.memberNumber && memberNumber !== swap.player2.memberNumber) {
            this.bot.whisper(memberNumber, "You're not one of the players in the suggested swap.");
            return;
        }
        if (swap.confirmed.has(memberNumber)) {
            this.bot.whisper(memberNumber, "You've already confirmed the swap — waiting for the other player.");
            return;
        }
        swap.confirmed.add(memberNumber);

        if (swap.confirmed.size < 2) {
            const other = memberNumber === swap.player1.memberNumber ? swap.player2.memberNumber : swap.player1.memberNumber;
            const otherName = this.nameCache.get(other) ?? "the other player";
            this.bot.whisper(memberNumber, `Swap confirmed your side — waiting for ${otherName} to also type /bot swap.`);
            return;
        }

        // Both confirmed — execute the swap
        clearTimeout(swap.timeout);
        this.pendingPrizeSwap = null;

        const p1 = this.players.get(swap.player1.memberNumber);
        const p2 = this.players.get(swap.player2.memberNumber);
        if (!p1 || !p2) {
            this.bot.sendChat("Swap failed — one of the players is no longer in the game.");
            this.beginBondageModeSelection();
            return;
        }

        const oldTeam1 = p1.teamId as 1 | 2;
        const oldTeam2 = p2.teamId as 1 | 2;
        p1.teamId = oldTeam2;
        p2.teamId = oldTeam1;

        // Update teamRoster arrays
        this.teamRoster[oldTeam1] = this.teamRoster[oldTeam1].filter(n => n !== p1.memberNumber);
        this.teamRoster[oldTeam2] = this.teamRoster[oldTeam2].filter(n => n !== p2.memberNumber);
        this.teamRoster[oldTeam2].push(p1.memberNumber);
        this.teamRoster[oldTeam1].push(p2.memberNumber);

        const t1Names = this.teamRoster[1].map(n => this.getPlayerName(n)).join(", ");
        const t2Names = this.teamRoster[2].map(n => this.getPlayerName(n)).join(", ");
        this.bot.sendChat(`🔀 Swap confirmed! New teams:\nTeam 1: ${t1Names}\nTeam 2: ${t2Names}`);
        logGameEvent(`[PrizeSwap] Executed — ${p1.name} T${oldTeam1}→T${oldTeam2}, ${p2.name} T${oldTeam2}→T${oldTeam1}`);

        this.recomputeTeamPrizeConsent();
        if (this.prizeConsentTeams.size > 0) {
            this.bot.sendChat("🏆 Prize system active with new teams — consenting team members become prizes if they lose!");
        }
        this.beginBondageModeSelection();
    }

    // Alternating turn order [T1P1, T2P1, T1P2, T2P2, ...], players within
    // each team kept in join order (not shuffled).
    private buildTeamTurnOrder(): number[] {
        const t1 = this.teamRoster[1];
        const t2 = this.teamRoster[2];
        const order: number[] = [];
        const max = Math.max(t1.length, t2.length);
        for (let i = 0; i < max; i++) {
            if (t1[i] !== undefined) order.push(t1[i]);
            if (t2[i] !== undefined) order.push(t2[i]);
        }
        return order;
    }

    private startGame(): void {
        this.state = GameState.Rolling;
        this.lobbyOpen = false;
        this.awaitingMinMaxReply = false; // lobby sizing is settled once play begins
        this.pendingSlotConsent.clear(); // players who never answered keep the tier-1 defaults

        // Generate password
        this.gamePassword = TEST_MODE ? TEST_PASSWORD : generatePassword();
        log(`Game password: ${this.gamePassword} (TEST_MODE: ${TEST_MODE})`);

        // Build turn order: alternating team1/team2 in team mode, random otherwise.
        this.turnOrder = this.isTeamMode ? this.buildTeamTurnOrder() : [...this.players.keys()];
        if (!this.isTeamMode) this.shuffleArray(this.turnOrder);
        this.currentTurnIndex = 0;
        this.currentDiceMax = STARTING_DICE_MAX;
        this.lastRollValue = null;
        this.rollStreakCount = 0;
        this.totalRollsThisGame = 0;

        this.activeMultiplayer = true;
        const playerNames = [...this.players.values()].map(p => p.name).join(", ");
        const teamTag = this.isTeamMode ? ` | team: ${this.teamSize}v${this.teamSize}` : "";
        const modeTag = this.isPickALoserGame() ? " | pick-a-loser" : "";
        logGameEvent(`[GAME START] multiplayer${teamTag}${modeTag} | players: ${playerNames} | lock: ${this.lockDurationMinutes}min`);
        this.saveBotState();

        const orderNames = this.turnOrder
            .map(n => {
                const p = this.players.get(n);
                return p ? `${this.teamLabel(p)}${p.name}` : this.getPlayerName(n);
            })
            .join(" → ");
        this.bot.sendChat(`🎲 === STRIP DICE BEGINS === 🎲`);
        this.bot.sendChat(`Turn order: ${orderNames}`);
        this.bot.sendChat(`Lock duration: ${this.lockDurationMinutes} minutes`);
        if (this.isPickALoserGame()) {
            this.bot.sendChat(`👉 Pick-a-loser: roll a 1 and you pick who loses. Roll 100 on the D100 and nobody can pick you next time.`);
        }

        for (const [, player] of this.players) {
            if (player.isNaked) {
                this.bot.sendChat(`${player.name}: Starting naked 😈`);
            } else {
                // Item count only: what each player has on stays a surprise
                // until it comes off ("Remove your bra!"). DW, 2026-11-16.
                const n = player.clothing.length;
                this.bot.sendChat(`${player.name}: ${n} item${n === 1 ? "" : "s"} on 👗`);
            }
        }

        this.announceCurrentTurn();
        this.startTurnTimer();
    }

    private announceCurrentTurn(): void {
        const player = this.getCurrentPlayer();
        if (!player) return;
        this.bot.whisper(player.memberNumber, `${player.name} roll your (D${this.currentDiceMax}) dice with /bot roll`);
    }

    private advanceTurn(): void {
        this.currentTurnIndex = (this.currentTurnIndex + 1) % this.turnOrder.length;

        // Decrement all pending second-chance countdowns.
        for (const sc of this.secondChanceQueue) {
            sc.countdown--;
        }

        // Fire the first ready second chance (if any) before starting the next regular turn.
        const readyIdx = this.secondChanceQueue.findIndex(sc => sc.countdown <= 0);
        if (readyIdx !== -1) {
            const sc = this.secondChanceQueue.splice(readyIdx, 1)[0];
            const candidate = this.players.get(sc.memberNumber);
            if (candidate && !candidate.isFullyBound && !candidate.pendingReturn) {
                this.fireSecondChance(sc.memberNumber);
                return;
            }
            // Player gone or in leave-grace — skip and fall through to regular turn.
            if (candidate) {
                candidate.missedTurnPending = false;
                candidate.missedSecondChance = false;
            }
        }

        this.resolveCurrentTurn();
    }

    // Starts the current player's turn, unless they're in their post-leave
    // grace period. Grace-period players have their turn skipped and their
    // remaining grace rounds decremented; once a grace period expires the
    // player is removed and we move on to whoever is current next. Returns
    // false if removing an expired player ended the game (caller should stop).
    private resolveCurrentTurn(): boolean {
        while (true) {
            const player = this.getCurrentPlayer();
            if (!player) return true;

            if (player.isGhost) {
                this.resolveGhostTurn(player);
                return true;
            }

            if (player.pendingReturn) {
                player.leaveRoundsRemaining--;
                if (player.leaveRoundsRemaining <= 0) {
                    if (this.isWithinMinReturnWindow(player)) {
                        this.deferLeftPlayerRemoval(player);
                        this.currentTurnIndex = (this.currentTurnIndex + 1) % this.turnOrder.length;
                        continue;
                    }
                    if (this.removeLeftPlayer(player)) return false;
                    continue;
                }
                const roundsWord = player.leaveRoundsRemaining === 1 ? "round" : "rounds";
                this.bot.sendChat(`⏭️ ${player.name} is still away — skipping their turn (${player.leaveRoundsRemaining} ${roundsWord} left to return).`);
                this.currentTurnIndex = (this.currentTurnIndex + 1) % this.turnOrder.length;
                continue;
            }

            if (player.freePass) {
                player.freePass = false;
                this.bot.sendChat(`🎟️ ${player.name} uses their free pass!`);
                this.currentTurnIndex = (this.currentTurnIndex + 1) % this.turnOrder.length;
                continue;
            }

            // Missed second chance last round — fire penalty immediately instead of rolling.
            if (player.missedSecondChance) {
                player.missedSecondChance = false;
                this.handleLoss(player, this.isPickALoserGame() ? "missed their roll" : undefined);
                return true;
            }

            // Player skipped a removal last round — give them 20 seconds to confirm or be kicked.
            if (player.pendingRemovalKick) {
                this.state = GameState.WaitingRemove;
                this.bot.sendChat(`⚠️ ${player.name}, you still need to remove your item! Type /bot removed within 20 seconds or you'll be removed from the game.`);
                this.startTurnTimer(20000);
                return true;
            }

            if (this.maybeStartJoinPause(() => this.resolveCurrentTurn())) return true;

            this.state = GameState.Rolling;
            this.announceCurrentTurn();
            this.startTurnTimer();
            return true;
        }
    }

    // ============================================================
    // TEAM MODE - ghost turns
    // ============================================================

    // A ghost (safeworded/disconnected team-mode player) auto-rolls a 1 every
    // turn instead of waiting for input. Goes through the exact same
    // handleLoss() path a real roll of 1 would. Clothing removal normally
    // waits on a "!removed" whisper, which a ghost will never send — that
    // one step is auto-confirmed below. Bondage application (outfit mode)
    // is already fully automatic and needs no ghost-specific handling.
    private resolveGhostTurn(player: Player): void {
        this.bot.sendChat(`👻 ${player.name} (ghost) rolls... 1!`);
        this.handleLoss(player);

        if (this.state === GameState.WaitingRemove && this.getCurrentPlayer()?.memberNumber === player.memberNumber) {
            setTimeout(() => this.autoConfirmGhostRemoval(player), 800);
        }
    }

    // Stands in for a ghost's "!removed" confirmation. Mirrors handleRemoved()'s
    // bookkeeping, then resumes the turn cycle — which re-enters the ghost
    // check above if this same ghost is still up (e.g. "loser rolls first"
    // after a clothing removal, or a queued double-penalty step).
    private autoConfirmGhostRemoval(player: Player): void {
        if (this.state !== GameState.WaitingRemove || this.getCurrentPlayer()?.memberNumber !== player.memberNumber) {
            return;
        }
        this.clearTurnTimer();
        player.removalWarned = false;
        player.pendingRemovalKick = false;
        player.clothingRemoved++;
        this.bot.sendChat(`✅ ${player.name} (ghost) auto-removes their item.`);

        if (player.pendingPenaltySteps > 0) {
            player.pendingPenaltySteps--;
            this.applyPendingPenaltyStep(player, player.name);
            if (this.state === GameState.WaitingRemove && this.getCurrentPlayer()?.memberNumber === player.memberNumber) {
                setTimeout(() => this.autoConfirmGhostRemoval(player), 800);
            }
            return;
        }

        this.currentDiceMax = STARTING_DICE_MAX;
        setTimeout(() => this.resolveCurrentTurn(), 500);
    }

    // True if a player whose 2-round grace period just ran out hasn't yet
    // been away for the full MIN_RETURN_WINDOW_MS - i.e. removal should be
    // deferred rather than happening immediately (other players may have
    // resolved their turns quickly, cutting the grace period short in wall-
    // clock terms).
    private isWithinMinReturnWindow(player: Player): boolean {
        const elapsed = Date.now() - (player.leaveTime ?? 0);
        return elapsed < MIN_RETURN_WINDOW_MS;
    }

    // Schedules removeLeftPlayer() for whenever the 90s minimum return window
    // actually closes, instead of removing the player right away. A no-op if
    // a timer is already pending for this player. Cancelled on rejoin via
    // cancelPendingLeaveRemoval().
    private deferLeftPlayerRemoval(player: Player): void {
        const memberNumber = player.memberNumber;
        if (this.pendingLeaveRemovalTimers.has(memberNumber)) return;

        const elapsed = Date.now() - (player.leaveTime ?? 0);
        const remaining = Math.max(0, MIN_RETURN_WINDOW_MS - elapsed);
        const remainingSeconds = Math.round(remaining / 1000);
        const secondsWord = remainingSeconds === 1 ? "second" : "seconds";
        this.bot.sendChat(`${player.name} hasn't had long to return — we'll give them ${remainingSeconds} more ${secondsWord} before the game moves on.`);

        const timer = setTimeout(() => {
            this.pendingLeaveRemovalTimers.delete(memberNumber);
            const current = this.players.get(memberNumber);
            if (!current || !current.pendingReturn) return;
            this.removeLeftPlayer(current);
        }, remaining);
        this.pendingLeaveRemovalTimers.set(memberNumber, timer);
    }

    // Cancels a pending deferred-removal timer for a player, if any. Called
    // when they rejoin the room before the 90s window closes.
    private cancelPendingLeaveRemoval(memberNumber: number): void {
        const timer = this.pendingLeaveRemovalTimers.get(memberNumber);
        if (!timer) return;
        clearTimeout(timer);
        this.pendingLeaveRemovalTimers.delete(memberNumber);
    }

    // Removes a player whose post-leave grace period has expired. Returns
    // true if the game ended as a result of the removal.
    private removeLeftPlayer(player: Player): boolean {
        this.cancelPendingLeaveRemoval(player.memberNumber);
        this.bot.sendChat(`${player.name} did not return in time and has been removed from the game.`);

        this.secondChanceQueue = this.secondChanceQueue.filter(sc => sc.memberNumber !== player.memberNumber);

        // A pick targeting them is moot; a pick they were making resolves
        // via the pick timer's random fallback.
        let cancelledPickForRemoved = false;
        if (this.pendingBondagePick?.targetNumber === player.memberNumber) {
            this.cancelPendingBondagePick();
            cancelledPickForRemoved = true;
        }

        const removedIndex = this.turnOrder.indexOf(player.memberNumber);
        this.players.delete(player.memberNumber);
        this.turnOrder = this.turnOrder.filter(n => n !== player.memberNumber);

        if (this.players.size === 0) {
            this.bot.sendChat(`No players remaining. Resetting.`);
            this.resetGame();
            return true;
        }

        if (removedIndex !== -1 && removedIndex < this.currentTurnIndex) {
            this.currentTurnIndex--;
        }
        if (this.currentTurnIndex >= this.turnOrder.length) {
            this.currentTurnIndex = 0;
        }

        const ended = this.checkGameEndCondition();
        // If we cancelled a pick that had the game parked in WaitingBondage
        // (deferred leave-removal timer path — resolveCurrentTurn isn't
        // driving), restart the turn cycle ourselves.
        if (!ended && cancelledPickForRemoved && this.state === GameState.WaitingBondage) {
            this.currentDiceMax = STARTING_DICE_MAX;
            this.resolveCurrentTurn();
        }
        return ended;
    }

    // Snapshots this player's current Appearance.length (from
    // characterDataCache, updated on every ChatRoomSyncSingle/room sync) as
    // the baseline onSyncSingle compares future syncs against — the moment
    // that count drops, the removal is auto-confirmed without waiting on
    // !removed or a wardrobe open/close pair. Null baseline (no cached data
    // yet) just disables auto-detection for this prompt; manual !removed
    // and wardrobe-close still work as always.
    private markAwaitingRemoval(player: Player): void {
        player.pendingRemovalBaselineCount = this.characterDataCache.get(player.memberNumber)?.Appearance?.length ?? null;
    }

    // `cause` finishes "<name> ... ! Remove your X!": a Pick-a-loser victim
    // didn't roll the 1 themselves.
    private handleLoss(player: Player, cause: string = "rolled a 1"): void {
        this.clearTurnTimer();
        this.noteRoundLoser(player);

        if (player.isNaked) {
            this.applyNextBondageItem(player);
        } else {
            const nextItem = player.clothing[player.clothingRemoved];
            if (nextItem) {
                this.state = GameState.WaitingRemove;
                this.markAwaitingRemoval(player);
                this.bot.sendChat(`😳 ${this.teamLabel(player)}${player.name} ${cause}! Remove your ${nextItem}!`);
                this.startTurnTimer(20000);

                if (player.clothingRemoved + 1 >= player.clothing.length) {
                    player.isNaked = true;
                    this.bot.sendChat(`${player.name} will be naked after this! Bondage starts next loss... 😈`);
                }
            } else {
                player.isNaked = true;
                this.applyNextBondageItem(player);
            }
        }
    }

    // Rolling a 1 on the D100 applies two penalty steps instead of one. The
    // first step is applied immediately below; the second is queued via
    // pendingPenaltySteps and picked up by applyPendingPenaltyStep() once the
    // first step resolves (after !removed, or after the first bondage item locks).
    private handleDoublePenalty(player: Player, cause: string = "rolled a 1"): void {
        this.clearTurnTimer();
        this.noteRoundLoser(player);

        if (player.isNaked) {
            this.bot.sendChat(`💀 ${player.name} ${cause} — double penalty! Two bondage items will be applied!`);
            player.pendingPenaltySteps = 1;
            this.applyNextBondageItem(player);
            return;
        }

        const remaining = player.clothing.length - player.clothingRemoved;
        if (remaining >= 2) {
            const item1 = player.clothing[player.clothingRemoved];
            const item2 = player.clothing[player.clothingRemoved + 1];
            this.bot.sendChat(`💀 ${player.name} ${cause} — double penalty! Remove your ${item1} and ${item2}!`);
            player.pendingPenaltySteps = 1;
            this.state = GameState.WaitingRemove;
            this.markAwaitingRemoval(player);
            this.startTurnTimer(20000);
        } else {
            const item1 = player.clothing[player.clothingRemoved];
            this.bot.sendChat(`💀 ${player.name} ${cause} — double penalty! Remove your ${item1} — bondage starts immediately after!`);
            player.pendingPenaltySteps = 1;
            player.isNaked = true;
            this.state = GameState.WaitingRemove;
            this.markAwaitingRemoval(player);
            this.startTurnTimer(20000);
        }
    }

    // Applies the second step of a double penalty once the first step has
    // resolved (called from handleRemoved after pendingPenaltySteps is consumed).
    private applyPendingPenaltyStep(player: Player, name: string): void {
        if (player.isNaked) {
            this.applyNextBondageItem(player);
            return;
        }

        const nextItem = player.clothing[player.clothingRemoved];
        if (nextItem) {
            this.state = GameState.WaitingRemove;
            this.markAwaitingRemoval(player);
            this.bot.sendChat(`😳 ${name}, remove your ${nextItem} too!`);
            this.startTurnTimer(20000);

            if (player.clothingRemoved + 1 >= player.clothing.length) {
                player.isNaked = true;
                this.bot.sendChat(`${name} will be naked after this! Bondage starts next loss... 😈`);
            }
        } else {
            player.isNaked = true;
            this.applyNextBondageItem(player);
        }
    }

    // Builds the Property object for a padlocked bondage item, used both
    // when applying a fresh bondage item mid-game and when locking everyone
    // up at the end of the game.
    public buildLockedItemProperty(
        item: BondageItem,
        options: { hint: string; removeItem: boolean; showTimer: boolean; removeTimer: number; password?: string }
    ): any {
        return {
            ...item.property,
            Difficulty: 50,
            Effect: [...(item.property.Effect || []), "Lock"],
            LockedBy: "TimerPasswordPadlock",
            LockMemberNumber: this.bot.getMemberNumber(),
            LockMemberName: "GameBot",
            // options.password is an explicit override; otherwise this is
            // resolved per player by the caller via lockPasswordFor().
            Password: options.password ?? this.gamePassword,
            Hint: options.hint,
            LockSet: true,
            RemoveItem: options.removeItem,
            ShowTimer: options.showTimer,
            EnableRandomInput: false,
            MemberNumberList: [],
            RemoveTimer: options.removeTimer
        };
    }

    private applyNextBondageItem(player: Player): void {
        if (player.bondageMode === "player-pick") {
            this.beginPlayerPickBondage(player);
            return;
        }

        if (!player.bondageOutfit) {
            const pool = this.getEligibleOutfits(player.memberNumber);
            if (pool.length === 0) {
                this.bot.sendChat("Sorry, no eligible outfits available — game cannot continue.");
                this.logMultiplayerGameEnd("aborted", { logSuffix: "no outfits" });
                this.resetGame();
                return;
            }
            player.bondageOutfit = pool[Math.floor(Math.random() * pool.length)];
            log(`${player.name} assigned bondage outfit: ${this.getBondageOutfitName(player.bondageOutfit)}`);
            this.bondagePhaseStarted = true;
        }

        const item = player.bondageOutfit.items[player.bondageApplied];

        if (!item) {
            player.isFullyBound = true;
            this.bot.sendChat(`🔒 ${player.name} is fully bound!`);
            this.checkGameEndCondition();
            return;
        }

        this.state = GameState.WaitingBondage;
        this.bot.sendChat(`⛓️ ${player.name} is naked! Applying bondage item ${player.bondageApplied + 1}...`);

        // Apply item
        this.bot.applyItem(
            player.memberNumber,
            item.group,
            item.name,
            item.color,
            item.property
        );

        // Mid-game locking disabled — restraints stay unlocked during play and
        // are only locked at game end, in applyEndGameLocks(). Kept commented
        // out (rather than deleted) in case we want to revert.
        // this.bot.applyItem(
        //     player.memberNumber,
        //     item.group,
        //     item.name,
        //     item.color,
        //     this.buildLockedItemProperty(item, {
        //         hint: "Game in progress...",
        //         removeItem: false,
        //         showTimer: false,
        //         removeTimer: Date.now() + (24 * 60 * 60 * 1000)
        //     })
        // );
        // this.verifyLockApplied(player, item.group, item.name);

        setTimeout(() => {
            player.bondageApplied++;
            const becameFullyBound = player.bondageApplied >= player.bondageOutfit!.items.length;
            this.continueAfterBondageApply(player, becameFullyBound);
        }, 500);
    }

    // Shared continuation after a bondage item lands (preset outfit or
    // player-pick): announces the result, chains double-penalty items, and
    // hands the turn back to the game.
    private continueAfterBondageApply(player: Player, becameFullyBound: boolean): void {
        if (becameFullyBound) {
            player.isFullyBound = true;
            this.finisherCount++; // track every player who finishes fully bound
            this.turnOrder = this.turnOrder.filter(n => n !== player.memberNumber);
            if (this.isTeamMode && player.teamId !== null) {
                const remaining = [...this.players.values()]
                    .filter(p => p.teamId === player.teamId && !p.isFullyBound && this.turnOrder.includes(p.memberNumber));
                this.bot.sendChat(`🔒 ${player.name} has been captured! Team ${player.teamId} fights on with ${remaining.length} player${remaining.length === 1 ? "" : "s"} still free.`);
            } else {
                this.bot.sendChat(`🔒 ${player.name} is fully bound and out of the game!`);
            }
        } else {
            const followUp = player.pendingPenaltySteps > 0
                ? `Applying the second item from their double penalty...`
                : `Back to the game...`;
            this.bot.sendChat(`✅ ${player.name} has been restrained! ${followUp}`);
        }

        // Double penalty: apply the second bondage item immediately, unless
        // the first one already fully bound the player (nothing left to apply).
        if (player.pendingPenaltySteps > 0 && !becameFullyBound) {
            player.pendingPenaltySteps--;
            this.applyNextBondageItem(player);
            return;
        }
        player.pendingPenaltySteps = 0;

        if (becameFullyBound) {
            if (this.checkGameEndCondition()) return;

            if (this.currentTurnIndex >= this.turnOrder.length) {
                this.currentTurnIndex = 0;
            }
            this.currentDiceMax = STARTING_DICE_MAX;
            this.resolveCurrentTurn();
        } else {
            this.currentTurnIndex = this.turnOrder.indexOf(player.memberNumber);
            this.currentDiceMax = STARTING_DICE_MAX;
            this.resolveCurrentTurn();
        }
    }

    // ============================================================
    // PICK-A-LOSER MODE
    // ============================================================

    // The mode question goes to whoever starts a fresh game, before the join
    // prompt. Anyone else joining meanwhile waits in gameModeQueue and is
    // brought in once the choice is made.
    private askGameMode(memberNumber: number, name: string, rawMessage: string): void {
        if (this.gameModeChooser && this.gameModeChooser.memberNumber !== memberNumber) {
            if (!this.gameModeQueue.some(q => q.memberNumber === memberNumber)) {
                this.gameModeQueue.push({ memberNumber, name, rawMessage });
            }
            this.bot.whisper(memberNumber, `${this.gameModeChooser.name} is choosing what kind of game to play. I'll bring you in as soon as they have.`);
            return;
        }
        if (!this.gameModeChooser) {
            const timer = setTimeout(() => this.resolveGameModeChoice(false, true), GAME_MODE_CHOICE_TIMEOUT_MS);
            this.gameModeChooser = { memberNumber, name, rawMessage, timer };
        }
        this.bot.whisper(memberNumber,
            `What kind of game? 🎲\n` +
            `1. 🎲 NORMAL — roll a 1 and you lose\n` +
            `2. 👉 PICK-A-LOSER — roll a 1 and you pick who loses\n` +
            `3. ❌ CANCEL — pass this time\n` +
            `Say the number or the word in the room, or whisper it to me.`
        );
    }

    private tryHandleGameModeChoice(memberNumber: number, msg: string): boolean {
        if (this.gameModeChooser?.memberNumber !== memberNumber) return false;
        const reply = msg.replace(/[^a-z0-9 ]/g, " ").replace(/\s+/g, " ").trim();
        if (/^(normal|1|regular|classic|normal game)$/.test(reply)) {
            this.resolveGameModeChoice(false, false);
            return true;
        }
        if (/^(pick a loser|pickaloser|picka loser|pick the loser|pick loser|loser|pick|2)$/.test(reply)) {
            this.resolveGameModeChoice(true, false);
            return true;
        }
        if (/^(cancel|cancle|3|pass|no thanks)$/.test(reply)) {
            this.cancelGameModeChoice(memberNumber, true);
            return true;
        }
        return false;
    }

    private resolveGameModeChoice(pickALoser: boolean, timedOut: boolean): void {
        const chooser = this.gameModeChooser;
        if (!chooser) return;
        clearTimeout(chooser.timer);
        this.gameModeChooser = null;
        const queue = this.gameModeQueue;
        this.gameModeQueue = [];

        // A team game opened while they were choosing: join that instead.
        if (this.state !== GameState.Idle || this.players.size > 0) {
            for (const p of [chooser, ...queue]) {
                this.bot.whisper(p.memberNumber, "Another game opened while the mode was being chosen. Type /bot join to join it.");
            }
            return;
        }

        this.pickALoser = pickALoser;
        logGameEvent(`[GameMode] ${chooser.name} (#${chooser.memberNumber}) chose ${pickALoser ? "pick-a-loser" : "normal"}${timedOut ? " (no answer)" : ""}`);
        if (timedOut) this.bot.whisper(chooser.memberNumber, "No answer, so it's a normal game.");
        this.handleJoin(chooser.memberNumber, chooser.name, chooser.rawMessage, true);
        for (const q of queue) {
            if (!this.roomMembers.has(q.memberNumber)) continue;
            this.bot.whisper(q.memberNumber, pickALoser
                ? `${chooser.name} chose 👉 Pick-a-loser: roll a 1 and you pick who loses.`
                : `${chooser.name} chose a normal game.`);
            this.handleJoin(q.memberNumber, q.name, q.rawMessage, true);
        }
    }

    // The chooser cancelled or left. The first player waiting (if any) is
    // asked instead; the rest wait for them.
    private cancelGameModeChoice(memberNumber: number, saidCancel: boolean): void {
        const chooser = this.gameModeChooser;
        if (!chooser || chooser.memberNumber !== memberNumber) return;
        clearTimeout(chooser.timer);
        this.gameModeChooser = null;
        if (saidCancel) this.bot.whisper(memberNumber, "No problem! Come back anytime.");
        const queue = this.gameModeQueue;
        this.gameModeQueue = [];
        for (const q of queue) {
            if (!this.roomMembers.has(q.memberNumber)) continue;
            this.handleJoin(q.memberNumber, q.name, q.rawMessage);
        }
    }

    private isPickALoserGame(): boolean {
        return this.pickALoser && !this.isTeamMode;
    }

    // A roll in a Pick-a-loser game. 100 on the D100 gives immunity instead
    // of a free pass, and a 1 (any die) starts the loser pick. `next` is how
    // the caller moves the turn on (advanceTurn, or resolveCurrentTurn after
    // a second-chance roll).
    private continuePickALoserRoll(player: Player, roll: number, isD100: boolean, next: () => void): void {
        if (isD100 && roll === 100) {
            player.loserImmune = true;
            this.bot.sendChat(`🛡️ ${player.name} rolled 100 — immune! Nobody can pick them the next time someone rolls a 1.`);
            next();
            return;
        }
        if (roll === 1) {
            this.beginLoserPick(player, isD100);
            return;
        }
        this.currentDiceMax = roll;
        next();
    }

    // Still in the game, here, and not out: the only players a loser can be.
    private isPickableLoser(player: Player | undefined): boolean {
        return !!player && this.players.has(player.memberNumber) && this.turnOrder.includes(player.memberNumber) &&
            !player.isFullyBound && !player.pendingReturn && !player.isGhost;
    }

    private beginLoserPick(picker: Player, double: boolean): void {
        this.clearTurnTimer();
        const eligible = this.turnOrder
            .map(n => this.players.get(n))
            .filter(p => p && p.memberNumber !== picker.memberNumber && this.isPickableLoser(p)) as Player[];
        const notImmune = eligible.filter(p => !p.loserImmune);
        const immune = eligible.filter(p => p.loserImmune);
        // Immunity lasts for one pick, whoever makes it.
        for (const p of this.players.values()) p.loserImmune = false;
        const pool = notImmune.length > 0 ? notImmune : eligible;
        const doubleNote = double ? " It was on the D100, so it's a double penalty!" : "";
        logGameEvent(`[PickALoser] ${picker.name} (#${picker.memberNumber}) rolled a 1${double ? " on the D100" : ""} | can pick: ${pool.map(p => p.name).join(", ") || "nobody"}`);

        if (pool.length === 0) {
            this.bot.sendChat(`🎯 ${picker.name} rolled a 1, but there's nobody to pick right now. New round!`);
            this.restartRoundAfterLoserPick(picker.memberNumber);
            return;
        }

        if (immune.length > 0) {
            const names = immune.map(p => p.name).join(" and ");
            this.bot.sendChat(notImmune.length > 0
                ? `🛡️ ${names} ${immune.length === 1 ? "is" : "are"} immune this time.`
                : `🛡️ Everyone left is immune, so immunity doesn't count this time.`);
        }

        if (pool.length === 1) {
            this.bot.sendChat(`🎯 ${picker.name} rolled a 1!${doubleNote} Only ${pool[0].name} can be picked.`);
            this.applyLoserPick(pool[0], double);
            return;
        }

        const list = pool.map((p, i) => `${i + 1}. ${p.name}`).join(", ");
        this.bot.sendChat(
            `🎯 ${picker.name} rolled a 1 and picks who loses!${doubleNote} ${list}. ` +
            `${picker.name}, say a number or a name (or /bot pick 1). ${LOSER_PICK_TIMEOUT_MS / 1000} seconds, then the dice pick.`
        );
        this.pendingLoserPick = {
            pickerNumber: picker.memberNumber,
            candidates: pool.map(p => p.memberNumber),
            double,
            timer: setTimeout(() => {
                const name = this.players.get(picker.memberNumber)?.name ?? picker.name;
                this.resolveLoserPickAtRandom(`${name} didn't pick in time`);
            }, LOSER_PICK_TIMEOUT_MS),
        };
    }

    // The picker's answer, typed in the room (fromChat) or whispered / sent
    // as /bot pick N. In the room only a real number or name counts, so
    // ordinary chat is left alone; a whisper that isn't one gets the list.
    private tryHandleLoserPick(memberNumber: number, text: string, fromChat: boolean): boolean {
        const pending = this.pendingLoserPick;
        if (!pending || pending.pickerNumber !== memberNumber) return false;
        const raw = text.trim().toLowerCase();
        const isPickCommand = /^!?pick\b/.test(raw);
        if (raw.startsWith("!") && !isPickCommand) return false; // another command
        const reply = raw.replace(/^!?pick\b/, "").replace(/[.!?,]+$/, "").trim();

        const candidates = pending.candidates
            .map(n => this.players.get(n))
            .filter(p => !!p) as Player[];
        let choice: Player | undefined;
        if (/^\d+$/.test(reply)) {
            choice = candidates[parseInt(reply, 10) - 1];
        } else if (reply.length >= 2) {
            const exact = candidates.filter(p => p.name.toLowerCase() === reply);
            const starts = candidates.filter(p => p.name.toLowerCase().startsWith(reply));
            const contains = candidates.filter(p => p.name.toLowerCase().includes(reply));
            choice = exact.length === 1 ? exact[0]
                : starts.length === 1 ? starts[0]
                : contains.length === 1 ? contains[0]
                : undefined;
        }

        if (!choice) {
            if (fromChat && !isPickCommand) return false;
            const list = candidates.map((p, i) => `${i + 1}. ${p.name}`).join(", ");
            this.bot.whisper(memberNumber, `Pick who loses by number or name: ${list}.`);
            return true;
        }

        if (!this.isPickableLoser(choice)) {
            pending.candidates = pending.candidates.filter(n => n !== choice!.memberNumber);
            if (pending.candidates.length === 0) {
                this.resolveLoserPickAtRandom(`${choice.name} can't be picked now`);
                return true;
            }
            this.bot.whisper(memberNumber, `${choice.name} can't be picked right now. Pick someone else.`);
            return true;
        }

        clearTimeout(pending.timer);
        this.pendingLoserPick = null;
        const pickerName = this.players.get(memberNumber)?.name ?? "The picker";
        logGameEvent(`[PickALoser] ${pickerName} (#${memberNumber}) picked ${choice.name} (#${choice.memberNumber})`);
        this.bot.sendChat(`👉 ${pickerName} picks ${choice.name}!`);
        this.applyLoserPick(choice, pending.double);
        return true;
    }

    // /bot pick with no pick to make (a pending pick is caught earlier, in
    // handleWhisper / handleChat).
    private handlePickCommand(memberNumber: number, _message: string): void {
        if (this.pendingLoserPick) {
            const picker = this.players.get(this.pendingLoserPick.pickerNumber);
            this.bot.whisper(memberNumber, `It's ${picker?.name ?? "someone else"}'s pick this time.`);
            return;
        }
        this.bot.whisper(memberNumber, "There's no loser to pick right now. In a Pick-a-loser game, whoever rolls a 1 picks who loses.");
    }

    private resolveLoserPickAtRandom(reason: string): void {
        const pending = this.pendingLoserPick;
        if (!pending) return;
        clearTimeout(pending.timer);
        this.pendingLoserPick = null;
        const pool = pending.candidates
            .map(n => this.players.get(n))
            .filter(p => this.isPickableLoser(p)) as Player[];
        if (pool.length === 0) {
            this.bot.sendChat(`🎯 ${reason}, and there's nobody left to pick. New round!`);
            this.restartRoundAfterLoserPick(pending.pickerNumber);
            return;
        }
        const victim = pool[Math.floor(Math.random() * pool.length)];
        logGameEvent(`[PickALoser] ${reason} | dice picked ${victim.name} (#${victim.memberNumber})`);
        this.bot.sendChat(`⏰ ${reason}, so the dice pick ${victim.name}!`);
        this.applyLoserPick(victim, pending.double);
    }

    // The victim takes the loss exactly as if they'd rolled the 1, and so
    // rolls first next round (handleRemoved / continueAfterBondageApply
    // start the round from the current player).
    private applyLoserPick(victim: Player, double: boolean): void {
        this.clearTurnTimer();
        const idx = this.turnOrder.indexOf(victim.memberNumber);
        if (idx !== -1) this.currentTurnIndex = idx;
        this.currentDiceMax = STARTING_DICE_MAX;
        if (double) this.handleDoublePenalty(victim, "is the loser");
        else this.handleLoss(victim, "is the loser");
    }

    // Nobody could be picked: the roller starts a fresh round.
    private restartRoundAfterLoserPick(pickerNumber: number): void {
        const idx = this.turnOrder.indexOf(pickerNumber);
        if (idx !== -1) this.currentTurnIndex = idx;
        else if (this.currentTurnIndex >= this.turnOrder.length) this.currentTurnIndex = 0;
        this.currentDiceMax = STARTING_DICE_MAX;
        this.resolveCurrentTurn();
    }

    private cancelLoserPick(): void {
        if (!this.pendingLoserPick) return;
        clearTimeout(this.pendingLoserPick.timer);
        this.pendingLoserPick = null;
    }


    // ============================================================
    // PLAYER-PICK BONDAGE MODE
    // ============================================================

    // Captures who lost this round. Each loss stamps the loser with the
    // current loss sequence number — picker selection favors the player
    // who has gone longest without rolling a 1 (lowest stamp; 0 = never).
    private noteRoundLoser(player: Player): void {
        this.lastRoundLoser = player.memberNumber;
        this.lossSeqCounter++;
        player.lastLossSeq = this.lossSeqCounter;
    }

    // --- pre-game mode selection -------------------------------

    private beginBondageModeSelection(): void {
        if (BC_ITEM_CATALOG.size === 0) {
            // Catalog unavailable — player-pick mode can't work, skip the question.
            for (const player of this.players.values()) player.bondageMode = "outfit";
            this.gameBondageMode = "outfit";
            this.bondageModeResolved = true;
            this.slotConsentResolved = true;
            this.tryStartIfEveryoneReady();
            return;
        }

        if (this.bondageModeTimer) {
            clearTimeout(this.bondageModeTimer);
            this.bondageModeTimer = null;
        }
        this.awaitingBondageMode = true;
        let askedAnyone = false;
        for (const player of this.players.values()) {
            // Late-registration joiners get their own individual question
            // once they're ready (handleReady) — see beginToysConsent.
            if (player.joinedAfterPregameStart) continue;
            if (player.savedSettings?.bondageMode) {
                player.bondageMode = player.savedSettings.bondageMode;
                logGameEvent(`[BondageMode] ${player.name} (#${player.memberNumber}) saved answer: ${player.bondageMode}`);
                continue;
            }
            askedAnyone = true;
            player.bondageMode = null;
            this.sendBondageModeQuestion(player.memberNumber);
            logGameEvent(`[BondageMode] Sent question to ${player.name} (#${player.memberNumber})`);
        }
        if (!askedAnyone) {
            this.resolveBondageModeSelection();
            return;
        }
        this.bondageModeTimer = setTimeout(() => this.resolveBondageModeSelection(), BONDAGE_MODE_TIMEOUT_MS);
    }

    private sendBondageModeQuestion(memberNumber: number): void {
        this.bot.whisper(memberNumber,
            "How should your bondage penalties be chosen?\n" +
            "1. pick — another player picks your restraints piece by piece (you'll choose which slots are OK next, and can veto items)\n" +
            "2. outfit — I apply one of my predefined outfits (classic — no more questions)\n" +
            "Reply \"1/pick\" or \"2/outfit\". (60s — no answer counts as pick)"
        );
    }

    // Individual version of beginPrizeConsent() for a late joiner (mid-game
    // join, or Registration-phase join after the original roster's own
    // prize question already resolved). Prize consent is a personal opt-in,
    // not a group-decided policy — unlike toys, there's no "verify against
    // what was already decided" here, every late joiner just gets asked.
    // Team mode skips it entirely, same as the original roster's version.
    private askLatePrizeConsent(player: Player): void {
        if (this.isTeamMode) return;

        if (player.savedSettings?.prizeConsent !== undefined) {
            player.prizeConsent = player.savedSettings.prizeConsent;
            logGameEvent(`[PrizeConsent] ${player.name} (#${player.memberNumber}) saved answer: ${player.prizeConsent} [late join]`);
            return;
        }

        const existingTimer = this.latePrizeConsentTimers.get(player.memberNumber);
        if (existingTimer) clearTimeout(existingTimer);

        player.prizeConsent = null;
        this.awaitingLatePrizeConsent.add(player.memberNumber);
        this.bot.whisper(player.memberNumber,
            "🏆 Prize opt-in: Would you like to be a potential prize for the winner if you lose? If you say yes, you agree to be the winner's prize to do with as they choose — they'll receive your lock password and a leash to take you wherever they like. (yes/no)"
        );
        logGameEvent(`[PrizeConsent] Sent question to ${player.name} (#${player.memberNumber}) [late join]`);

        const timer = setTimeout(() => this.resolveLatePrizeConsent(player.memberNumber), TOYS_CONSENT_TIMEOUT_MS);
        this.latePrizeConsentTimers.set(player.memberNumber, timer);
    }

    // Timeout fallback for askLatePrizeConsent — no answer defaults to false,
    // same as the original roster's resolvePrizeConsent.
    private resolveLatePrizeConsent(memberNumber: number): void {
        if (!this.awaitingLatePrizeConsent.has(memberNumber)) return;
        this.awaitingLatePrizeConsent.delete(memberNumber);
        const timer = this.latePrizeConsentTimers.get(memberNumber);
        if (timer) {
            clearTimeout(timer);
            this.latePrizeConsentTimers.delete(memberNumber);
        }
        const player = this.players.get(memberNumber);
        if (player && player.prizeConsent === null) player.prizeConsent = false;
        logGameEvent(`[PrizeConsent] Timed out [late join] — ${player?.name ?? memberNumber}: defaulted to false`);
    }

    private handleLatePrizeConsentAnswer(memberNumber: number, agreed: boolean): void {
        if (!this.awaitingLatePrizeConsent.has(memberNumber)) return;
        this.awaitingLatePrizeConsent.delete(memberNumber);
        const timer = this.latePrizeConsentTimers.get(memberNumber);
        if (timer) {
            clearTimeout(timer);
            this.latePrizeConsentTimers.delete(memberNumber);
        }

        const player = this.players.get(memberNumber);
        if (player) player.prizeConsent = agreed;
        logGameEvent(`[PrizeConsent] ${player?.name ?? memberNumber} (#${memberNumber}) answered [late join]: ${agreed ? "yes" : "no"}`);

        this.bot.whisper(memberNumber, agreed ? "Got it — you're a potential prize if you lose!" : "Got it — you won't be offered as a prize.");
    }

    // Asks a single late joiner (mid-game joiner once clothing is confirmed,
    // a naked late joiner right after registering, or a Registration-phase
    // joiner who arrived after the original roster's own Q&A already began)
    // the same mode question, scoped to just this player since the group
    // question has already gone out to (or resolved for) everyone else.
    private askLateBondageMode(player: Player): void {
        if (BC_ITEM_CATALOG.size === 0) {
            // Catalog unavailable — player-pick mode can't work, skip the question.
            player.bondageMode = "outfit";
            this.tryStartIfEveryoneReady();
            return;
        }

        if (player.savedSettings?.bondageMode) {
            player.bondageMode = player.savedSettings.bondageMode;
            if (player.bondageMode === "player-pick" && player.savedSettings.allowedSlots) {
                player.allowedSlots = [...player.savedSettings.allowedSlots];
            }
            logGameEvent(`[BondageMode] ${player.name} (#${player.memberNumber}) saved answer: ${player.bondageMode} [late join]`);
            this.tryStartIfEveryoneReady();
            return;
        }

        const existingTimer = this.lateBondageModeTimers.get(player.memberNumber);
        if (existingTimer) clearTimeout(existingTimer);

        player.bondageMode = null;
        this.awaitingLateBondageMode.add(player.memberNumber);
        this.sendBondageModeQuestion(player.memberNumber);
        logGameEvent(`[BondageMode] Sent question to ${player.name} (#${player.memberNumber}) [late join]`);

        const timer = setTimeout(() => this.resolveLateBondageMode(player.memberNumber), BONDAGE_MODE_TIMEOUT_MS);
        this.lateBondageModeTimers.set(player.memberNumber, timer);
    }

    private resolveLateBondageMode(memberNumber: number): void {
        if (!this.awaitingLateBondageMode.has(memberNumber)) return;
        this.awaitingLateBondageMode.delete(memberNumber);
        const timer = this.lateBondageModeTimers.get(memberNumber);
        if (timer) {
            clearTimeout(timer);
            this.lateBondageModeTimers.delete(memberNumber);
        }
        const player = this.players.get(memberNumber);
        if (player && player.bondageMode === null) player.bondageMode = "player-pick";
        // A late-registration joiner may have been the last thing blocking
        // game start (the original roster's Q&A already resolved without
        // waiting on them) — check now that their own answer is in.
        this.tryStartIfEveryoneReady();
    }

    private tryHandleBondageModeAnswer(memberNumber: number, msg: string): boolean {
        let mode: BondageMode | null = null;
        if (["pick", "p", "player-pick", "playerpick", "player pick", "player", "1"].includes(msg)) mode = "player-pick";
        else if (["outfit", "o", "preset", "2"].includes(msg)) mode = "outfit";
        if (!mode) return false;

        const player = this.players.get(memberNumber);
        if (!player || player.bondageMode !== null) return false;
        player.bondageMode = mode;
        logGameEvent(`[BondageMode] ${player.name} (#${memberNumber}) answered: ${mode}`);
        this.bot.whisper(memberNumber, mode === "outfit"
            ? "Preset outfit it is!"
            : "Player-pick it is — your restraints will be chosen piece by piece. 😈");

        if (this.awaitingLateBondageMode.has(memberNumber)) {
            this.resolveLateBondageMode(memberNumber);
        } else if ([...this.players.values()].filter(p => !p.joinedAfterPregameStart).every(p => p.bondageMode !== null)) {
            this.resolveBondageModeSelection();
        }
        return true;
    }

    private resolveBondageModeSelection(): void {
        if (!this.awaitingBondageMode) return;
        this.bondageModeResolved = true;
        this.awaitingBondageMode = false;
        if (this.bondageModeTimer) {
            clearTimeout(this.bondageModeTimer);
            this.bondageModeTimer = null;
        }

        const roster = [...this.players.values()].filter(p => !p.joinedAfterPregameStart);
        for (const player of roster) {
            if (player.bondageMode === null) player.bondageMode = "player-pick";
        }

        const pickers = roster.filter(p => p.bondageMode === "player-pick");
        this.gameBondageMode = pickers.length === 0
            ? "outfit"
            : (pickers.length === roster.length ? "player-pick" : "mixed");
        logGameEvent(`[BondageMode] Result: ${this.gameBondageMode}`);

        if (this.gameBondageMode === "player-pick") {
            this.bot.sendChat("Everyone chose player-pick — all restraints will be chosen piece by piece! 😈");
        } else if (this.gameBondageMode === "mixed") {
            this.bot.sendChat(`${pickers.map(p => p.name).join(", ")} chose player-pick restraints; everyone else gets preset outfits.`);
        }

        // Same guard as resolveToysConsent, scoped to the original roster —
        // late-registration joiners are handled individually (handleReady)
        // and don't block this stage; tryStartIfEveryoneReady is the final
        // gate that waits on them before the game actually starts.
        if (this.players.size < this.minPlayers || roster.some(p => !p.ready)) {
            return;
        }

        // Only player-pick players get the slot-consent question; a pure
        // outfit game has nothing more to ask.
        if (pickers.length > 0) {
            this.beginSlotConsentPhase(pickers);
        } else {
            this.slotConsentResolved = true;
            this.tryStartIfEveryoneReady();
        }
    }

    // Asks each player-pick player which slots they consent to, then starts
    // the game once everyone answered or the window times out (unanswered
    // players keep the tier-1 defaults).
    private beginSlotConsentPhase(pickers: Player[]): void {
        if (this.slotConsentTimer) {
            clearTimeout(this.slotConsentTimer);
            this.slotConsentTimer = null;
        }
        this.awaitingSlotConsent = true;
        let askedAnyone = false;
        for (const player of pickers) {
            if (player.savedSettings?.allowedSlots) {
                player.allowedSlots = [...player.savedSettings.allowedSlots];
                logGameEvent(`[SlotConsent] ${player.name} (#${player.memberNumber}) saved answer: ${player.allowedSlots.join(",") || "(none)"}`);
                continue;
            }
            askedAnyone = true;
            this.sendSlotConsentQuestion(player.memberNumber);
            logGameEvent(`[SlotConsent] Sent question to ${player.name} (#${player.memberNumber})`);
        }
        if (!askedAnyone) {
            this.resolveSlotConsentPhase();
            return;
        }
        this.slotConsentTimer = setTimeout(() => this.resolveSlotConsentPhase(), TOYS_CONSENT_TIMEOUT_MS);
    }

    private resolveSlotConsentPhase(): void {
        if (!this.awaitingSlotConsent) return;
        this.slotConsentResolved = true;
        this.awaitingSlotConsent = false;
        if (this.slotConsentTimer) {
            clearTimeout(this.slotConsentTimer);
            this.slotConsentTimer = null;
        }

        for (const memberNumber of this.pendingSlotConsent) {
            this.bot.whisper(memberNumber, "No answer — using the default slots (all non-sensitive).");
        }
        this.pendingSlotConsent.clear();

        if (this.players.size < this.minPlayers || [...this.players.values()].filter(p => !p.joinedAfterPregameStart).some(p => !p.ready)) {
            return;
        }

        this.tryStartIfEveryoneReady();
    }

    // Final gate before startGame(): confirms every current player — the
    // original roster plus any late-registration joiners — is ready and has
    // answered their bondage-mode question (and, if a late joiner, isn't
    // still mid toys-verify). Called both when the original roster's own
    // Q&A chain finishes, and again whenever a late joiner's individual
    // answer comes in, so a slow latecomer can't be left behind or force a
    // re-ask of everyone who already answered.
    private tryStartIfEveryoneReady(): void {
        if (this.state !== GameState.Registration) return;
        if (this.awaitingToysConsent || this.awaitingBondageMode || this.awaitingSlotConsent) return;
        if (this.awaitingLateBondageMode.size > 0) return;
        if (this.pendingLateJoinToysConsent.size > 0) return;
        if (this.players.size < this.minPlayers) return;
        if ([...this.players.values()].some(p => !p.ready || p.bondageMode === null)) return;

        this.startGame();
    }

    // --- slot consent ------------------------------------------

    private sendSlotConsentQuestion(memberNumber: number): void {
        if (BC_ITEM_CATALOG.size === 0) return; // player-pick disabled, don't bother
        this.pendingSlotConsent.add(memberNumber);
        this.sendLongWhisper(memberNumber,
            "Which bondage slots do you consent to having items applied to?\n" +
            "Reply with a comma-separated list, or \"all\" for everything. Pick at least 6 different areas.\n" +
            "Slots: Arms, Legs, Feet, Torso, Hands, Head, Hood, Neck, Mouth, Nipples, Breast, Pelvis, Boots\n" +
            "Sensitive slots (Pelvis, Nipples, Breast) are OFF by default — include them explicitly if you want them available.\n" +
            "(60s — no answer keeps the defaults: all non-sensitive slots.)"
        );
    }

    private handleSlotConsentAnswer(memberNumber: number, message: string): void {
        const player = this.players.get(memberNumber);
        if (!player) {
            this.pendingSlotConsent.delete(memberNumber);
            return;
        }

        const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, "");
        const tokens = message.split(/[,\s]+/).map(norm).filter(t => t.length > 0);

        const groups = new Set<string>();
        const ignored: string[] = [];
        let recognized = false;
        for (const token of tokens) {
            if (token === "all" || token === "everything") {
                for (const g of [...TIER1_SLOT_GROUPS, ...TIER2_SLOT_GROUPS]) groups.add(g);
                recognized = true;
            } else if (token === "none") {
                recognized = true; // explicit empty consent
            } else if (token === "default" || token === "defaults" || token === "skip") {
                for (const g of TIER1_SLOT_GROUPS) groups.add(g);
                recognized = true;
            } else if (token === "vulva" || token === "butt") {
                ignored.push(`${token} (not available yet)`); // tier 3 — higher-stakes mode not built
            } else if (CONSENT_TOKEN_GROUPS[token]) {
                for (const g of CONSENT_TOKEN_GROUPS[token]) groups.add(g);
                recognized = true;
            } else {
                ignored.push(token);
            }
        }

        if (!recognized) {
            this.bot.whisper(memberNumber,
                "I didn't recognize any slots there. Reply with slot names separated by commas (e.g. \"Arms, Legs, Mouth\"), or \"all\" for everything.");
            return;
        }

        // Player-pick needs room for the full game (7 items) — require at
        // least MIN_CONSENT_AREAS distinct areas. Mouth holds up to 3 gags
        // and "Torso" covers both torso layers, so 6 areas is enough.
        const areaCount = PICK_SLOTS.filter(s => groups.has(s.group)).length;
        if (areaCount < MIN_CONSENT_AREAS) {
            this.bot.whisper(memberNumber,
                `That's only ${areaCount} area${areaCount === 1 ? "" : "s"} — the game needs room for up to 7 items, ` +
                `so please pick at least ${MIN_CONSENT_AREAS} different areas. ` +
                `(Mouth can take up to 3 gags, and Torso covers both torso layers.) Send your full list again.`);
            return;
        }

        player.allowedSlots = [...groups];
        this.pendingSlotConsent.delete(memberNumber);
        logGameEvent(`[SlotConsent] ${player.name} (#${memberNumber}) -> ${player.allowedSlots.join(",") || "(none)"}`);

        const displays = PICK_SLOTS.filter(s => groups.has(s.group)).map(s => s.display);
        let reply = groups.size === 0
            ? "Got it — no bondage slots allowed. Pickers won't be able to choose items for you."
            : `Got it — pickable slots for you: ${displays.join(", ")}.`;
        if (ignored.length > 0) reply += ` (Ignored: ${ignored.join(", ")})`;
        this.bot.whisper(memberNumber, reply);

        if (this.awaitingSlotConsent && this.pendingSlotConsent.size === 0) {
            this.resolveSlotConsentPhase();
        }
    }

    // --- pick flow ---------------------------------------------

    // Entry point when bondage is due for a player-pick-mode player.
    private beginPlayerPickBondage(target: Player): void {
        this.state = GameState.WaitingBondage;
        this.bondagePhaseStarted = true;

        const slots = this.availablePickSlots(target);
        if (slots.length === 0) {
            // Nothing consented and unfilled remains — nothing more can be applied.
            this.bot.sendChat(`🔒 ${target.name} has no remaining slots to fill!`);
            target.pendingPenaltySteps = 0;
            this.continueAfterBondageApply(target, true);
            return;
        }

        const picker = this.choosePickerFor(target);
        this.pickerHistory.push(picker.memberNumber);
        this.pendingBondagePick = {
            pickerNumber: picker.memberNumber,
            targetNumber: target.memberNumber,
            stage: "slot",
            slotDisplay: null,
            slotGroup: null,
            options: [],
            optionsAll: [],
            optionsPage: 0,
            chosenItem: null,
            vetoedItems: [],
            timer: null,
        };

        if (picker.memberNumber === target.memberNumber) {
            this.bot.sendChat(`⛓️ ${target.name} is naked — and gets to pick their own restraint!`);
        } else {
            this.bot.sendChat(`⛓️ ${target.name} is naked! ${picker.name} is picking their next restraint...`);
        }
        this.bot.whisper(picker.memberNumber, this.slotPromptText(target));
        this.startPickTimer();
    }

    // The picker is whoever has gone longest without rolling a 1 (lowest
    // lastLossSeq; 0 = present from the start and never lost, which outranks
    // everyone). A mid-game joiner is stamped with the current lossSeqCounter
    // on entry (see the Player creation sites), i.e. treated as if they just
    // lost, so they land at the back of the pick order instead of instantly
    // becoming the picker. Ties — including round 1, where nobody has lost
    // yet — resolve randomly among the tied.
    // The target never picks their own items, and ghosts never pick (they
    // don't respond to anything). In team mode, an opposing-team member is
    // preferred when one's available; otherwise falls back to anyone eligible.
    private choosePickerFor(target: Player): Player {
        const basePool = (includeAway: boolean) => [...this.players.values()].filter(p =>
            p.memberNumber !== target.memberNumber && !p.isFullyBound && !p.isGhost && (includeAway || !p.pendingReturn));

        let pool = basePool(false);
        if (pool.length === 0) {
            // Everyone else is away — let an away player pick; the 60s pick
            // timer auto-picks if they don't respond.
            pool = basePool(true);
        }

        if (this.isTeamMode) {
            const opposing = pool.filter(p => p.teamId !== target.teamId);
            if (opposing.length > 0) pool = opposing;
        }

        if (pool.length === 0) return target; // unreachable in practice: game would already be over

        const oldestLoss = Math.min(...pool.map(p => p.lastLossSeq));
        const tied = pool.filter(p => p.lastLossSeq === oldestLoss);
        return tied[Math.floor(Math.random() * tied.length)];
    }

    private slotPromptText(target: Player): string {
        return `It's your turn to pick a bondage item for ${target.name}. Choose a slot:\n` +
            `${this.formatSlotList(target)}\nType a number.`;
    }

    // Numbered slot list, flagging any slot where nothing in the catalog can
    // draw on this target — e.g. Breast on a flat chest, where all 12 items
    // require breasts. The slot stays choosable; the picker just knows.
    private formatSlotList(target: Player): string {
        const traits = this.bodyTraitsFor(target.memberNumber);
        return this.availablePickSlots(target).map((s, i) => {
            const actual = s.group === "ItemMouth" ? this.resolveMouthGroup(target) : s.group;
            const dead = actual && !this.slotHasFittingItem(actual, traits);
            const marker = dead ? SLOT_NOTHING_FITS_MARKER.replace("{name}", target.name) : "";
            return `${i + 1}. ${s.display}${marker}`;
        }).join("\n");
    }

    // Slots the picker may choose for this target: consented, not already
    // filled (Mouth counts as free while any of its overflow layers is), and
    // present in the item catalog.
    private availablePickSlots(target: Player): { display: string; group: string }[] {
        return PICK_SLOTS.filter(s => {
            if (!target.allowedSlots.includes(s.group)) return false;
            const actual = s.group === "ItemMouth"
                ? this.resolveMouthGroup(target)
                : (this.isSlotFilled(target, s.group) ? null : s.group);
            if (!actual) return false;
            return (BC_ITEM_CATALOG.get(actual) ?? []).length > 0;
        });
    }

    // ============================================================
    // BODY-FIT CHECKS - which items will actually DRAW on a given target.
    // A restraint whose body prerequisite fails still applies and still eats
    // one of the 7 bondage slots, but shows nothing (reported live by players
    // as being "poorly bound"). We surface that to the picker rather than
    // filtering it, so nobody's choice is silently taken away.
    // ============================================================

    // Body traits for a member, or null when no appearance data is cached —
    // in which case nothing gets marked, rather than marking everything.
    private bodyTraitsFor(memberNumber: number): Set<string> | null {
        return extractBodyTraits(this.characterDataCache.get(memberNumber));
    }

    // Why picking `item` would be wasted, as player-facing text, or null if
    // it's a good pick (or we can't tell). Covers two cases: the item doesn't
    // exist in vanilla BC at all, or its body prerequisites don't hold for
    // this target. The first is body-independent, so it's checked even when
    // we have no appearance data.
    private itemFitProblem(group: string, item: string, traits: Set<string> | null): string | null {
        if (BC_ITEM_UNKNOWN.get(group)?.has(item)) return ITEM_UNKNOWN_LABEL;
        if (!traits) return null;
        const required = BC_ITEM_BODY_REQS.get(group)?.get(item);
        if (!required || required.length === 0) return null;
        const unmet = required.filter(r => !traits.has(r));
        if (unmet.length === 0) return null;
        return unmet.map(r => BODY_REQ_LABELS[r] ?? r).join(" + ");
    }

    // True if at least one item in the slot can draw on this target. Used to
    // flag dead slots (e.g. every Breast item requires breasts).
    private slotHasFittingItem(group: string, traits: Set<string> | null): boolean {
        const items = BC_ITEM_CATALOG.get(group) ?? [];
        return items.some(n => !this.itemFitProblem(group, n, traits));
    }

    // First free layer of Mouth/Mouth2/Mouth3, or null if all are filled.
    private resolveMouthGroup(target: Player): string | null {
        return MOUTH_OVERFLOW_GROUPS.find(g => !this.isSlotFilled(target, g)) ?? null;
    }

    private isSlotFilled(target: Player, group: string): boolean {
        if (target.appliedBondageItems.some(e => e.slot === group)) return true;
        // Also respect anything already on the character (pre-existing items).
        const cached = this.itemStateCache.get(`${target.memberNumber}:${group}`);
        return !!cached?.Name;
    }

    // Whisper input from the active picker (slot name, option number, or
    // free-text item name). Returns true if the message was consumed.
    private tryHandleBondagePickInput(memberNumber: number, message: string): boolean {
        const pending = this.pendingBondagePick;
        if (!pending || memberNumber !== pending.pickerNumber) return false;
        const input = message.trim();
        if (input.startsWith("!")) return false; // let commands through

        if (pending.stage === "slot") {
            this.handleSlotChoice(input);
            return true;
        }
        if (pending.stage === "item") {
            this.handleItemChoice(input);
            return true;
        }
        return false;
    }

    // The veto target's answer, as aliases for !accept/!veto, whispered or
    // said out loud. Forgiving about how it's typed: "Yes!", "ok", "nope",
    // "accept", "veto", "no thanks". Only the target, only in the veto window.
    private tryHandleVetoYesNo(memberNumber: number, msg: string): boolean {
        const pending = this.pendingBondagePick;
        if (!pending || pending.stage !== "veto" || memberNumber !== pending.targetNumber) return false;
        const reply = msg.replace(/[^a-z ]/g, " ").replace(/\s+/g, " ").trim();
        const yesNo = this.parseYesNo(reply);
        if (yesNo === true || /^(i )?(accept|accepted|accept it)$/.test(reply)) {
            this.handleVetoAccept(memberNumber);
            return true;
        }
        if (yesNo === false || /^(i )?(veto|veto it|decline|refuse)$/.test(reply)) {
            this.handleVeto(memberNumber);
            return true;
        }
        return false;
    }

    private handleSlotChoice(input: string): void {
        const pending = this.pendingBondagePick;
        if (!pending) return;
        const target = this.players.get(pending.targetNumber);
        if (!target) {
            this.cancelPendingBondagePick();
            return;
        }

        const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, "");
        const q = norm(input);
        const slots = this.availablePickSlots(target);

        let match: { display: string; group: string } | undefined;
        if (/^\d+$/.test(input.trim())) {
            const idx = parseInt(input.trim(), 10);
            match = (idx >= 1 && idx <= slots.length) ? slots[idx - 1] : undefined;
        } else {
            match = slots.find(s =>
                norm(s.display) === q || norm(s.group) === q ||
                (s.group === "ItemTorso2" && q === "torso2")
            );
        }

        if (!match) {
            this.bot.whisper(pending.pickerNumber,
                `That's not a valid slot for ${target.name}. Choose one:\n${this.formatSlotList(target)}\nType a number.`);
            return;
        }

        const actualGroup = match.group === "ItemMouth" ? this.resolveMouthGroup(target) : match.group;
        if (!actualGroup) {
            this.bot.whisper(pending.pickerNumber, `That slot is already filled — pick a different one.`);
            return;
        }

        const { options, all } = this.buildPickList(actualGroup, this.vetoedItemsFor(pending, actualGroup), pending.targetNumber);
        if (options.length === 0) {
            this.bot.whisper(pending.pickerNumber, `No items are available for that slot — pick a different one.`);
            return;
        }

        pending.slotDisplay = match.display;
        pending.slotGroup = actualGroup;
        pending.options = options;
        pending.optionsAll = all;
        pending.optionsPage = 0;
        pending.stage = "item";
        const totalPages = Math.ceil(all.length / PICK_LIST_TOP_N);
        this.sendLongWhisper(pending.pickerNumber, this.formatPickList(match.display, options, 0, totalPages, actualGroup, pending.targetNumber));
        this.startPickTimer();
    }

    private handleItemChoice(input: string): void {
        const pending = this.pendingBondagePick;
        if (!pending || !pending.slotGroup) return;

        let chosen: string | null = null;
        const trimmed = input.trim();

        // "M" or "m" — advance to the next page of the item list.
        if (trimmed.toLowerCase() === "m") {
            const allOpts = pending.optionsAll;
            const totalPages = Math.ceil(allOpts.length / PICK_LIST_TOP_N);
            if (totalPages <= 1) {
                this.bot.whisper(pending.pickerNumber, "There are no more options for this slot.");
                return;
            }
            pending.optionsPage = (pending.optionsPage + 1) % totalPages;
            const start = pending.optionsPage * PICK_LIST_TOP_N;
            pending.options = allOpts.slice(start, start + PICK_LIST_TOP_N);
            this.sendLongWhisper(pending.pickerNumber, this.formatPickList(pending.slotDisplay!, pending.options, pending.optionsPage, totalPages, pending.slotGroup!, pending.targetNumber));
            this.startPickTimer();
            return;
        }

        if (/^\d+$/.test(trimmed)) {
            const idx = parseInt(trimmed, 10);
            if (idx >= 1 && idx <= pending.options.length) {
                chosen = pending.options[idx - 1];
            } else {
                this.bot.whisper(pending.pickerNumber, `Pick a number 1-${pending.options.length} or type an item name.`);
                return;
            }
        } else {
            const result = this.fuzzyMatchItem(pending.slotGroup, trimmed, this.vetoedItemsFor(pending, pending.slotGroup));
            if (result.match) {
                chosen = result.match;
            } else if (result.candidates) {
                this.bot.whisper(pending.pickerNumber,
                    `Multiple matches: ${result.candidates.slice(0, 8).join(", ")} — be more specific.`);
                return;
            } else {
                const totalPages = Math.ceil(pending.optionsAll.length / PICK_LIST_TOP_N);
                const moreHint = totalPages > 1 ? " Type M to browse more options, or" : "";
                this.bot.whisper(pending.pickerNumber,
                    `No item matching "${trimmed}" in this slot.${moreHint} type more of the name.`);
                return;
            }
        }

        pending.chosenItem = chosen;
        this.beginVetoStage();
    }

    private vetoedItemsFor(pending: PendingBondagePick, group: string): string[] {
        return pending.vetoedItems.filter(v => v.group === group).map(v => v.item);
    }

    // Returns `all` — the full sorted catalog list for this slot (pinned →
    // popular → outfit-bootstrap → shuffled remainder) — and `options`, which
    // is the first PICK_LIST_TOP_N entries. The full list is stored in
    // pendingBondagePick so "M for more" can page through it without
    // re-randomising. Excluded items (vetoed) are filtered out of both lists.
    //
    // Items that can't draw on `targetNumber`'s body sink below the ones that
    // can, keeping their relative order. They stay in the list (and stay
    // pickable) — they just stop occupying the first page, which is what the
    // picker actually reads. This also keeps the shuffled-remainder "variety"
    // picks from routinely surfacing items that would show nothing.
    private buildPickList(group: string, excluded: string[], targetNumber: number): { options: string[]; all: string[] } {
        const catalogItems = BC_ITEM_CATALOG.get(group) ?? [];
        const usage = this.bondageUsage[group] ?? {};

        // Pin any new items for this slot to the front (see NEW_ITEMS) so
        // players always see the latest gear regardless of usage history.
        const pinned: string[] = [...NEW_ITEMS].filter(
            n => catalogItems.includes(n) && !excluded.includes(n)
        );

        // All items with recorded usage, sorted by popularity (descending).
        const popularSorted: string[] = Object.entries(usage)
            .filter(([name, count]) => count > 0 && !excluded.includes(name) && catalogItems.includes(name) && !pinned.includes(name))
            .sort((a, b) => b[1] - a[1])
            .map(([name]) => name);

        // Bootstrap fill from outfits.json — items listed in preset outfits
        // that haven't been covered yet (stable order, no randomness).
        const bootstrapSeen = new Set([...pinned, ...popularSorted]);
        const bootstrap: string[] = [];
        for (const outfit of BONDAGE_OUTFITS) {
            for (const item of outfit.items) {
                if (item.group !== group || bootstrapSeen.has(item.name) || excluded.includes(item.name)) continue;
                if (!bootstrap.includes(item.name)) bootstrap.push(item.name);
                bootstrapSeen.add(item.name);
            }
        }

        // Remaining catalog items shuffled once — stable for the lifetime of
        // this deal so M for more pages through the same order.
        const rest = catalogItems.filter(n => !bootstrapSeen.has(n) && !excluded.includes(n));
        const shuffled = [...rest].sort(() => Math.random() - 0.5);

        const ranked = [...pinned, ...popularSorted, ...bootstrap, ...shuffled];

        // Stable partition: fits first, then the rest, each keeping the order
        // above. With no body data this is a no-op (itemFitProblem returns
        // null for everything), so the list is exactly as it was before.
        const traits = this.bodyTraitsFor(targetNumber);
        const fits: string[] = [];
        const doesNotFit: string[] = [];
        for (const name of ranked) {
            (this.itemFitProblem(group, name, traits) ? doesNotFit : fits).push(name);
        }

        const all = [...fits, ...doesNotFit];
        const options = all.slice(0, PICK_LIST_TOP_N);

        return { options, all };
    }

    private formatPickList(
        slotDisplay: string, options: string[], page: number, totalPages: number,
        group: string, targetNumber: number,
    ): string {
        const pageNote = totalPages > 1 ? ` (page ${page + 1} of ${totalPages})` : "";
        const lines = [`Slot: ${slotDisplay} — pick one:${pageNote}`];

        const traits = this.bodyTraitsFor(targetNumber);
        const targetName = this.players.get(targetNumber)?.name ?? "them";
        let dividerShown = false;

        options.forEach((name, i) => {
            const fitProblem = this.itemFitProblem(group, name, traits);
            // buildPickList sinks non-fitting items to the end, so the first
            // one on a page marks the boundary. Pages after the boundary are
            // entirely non-fitting and don't repeat the divider.
            if (fitProblem && !dividerShown) {
                lines.push(PICK_LIST_FIT_DIVIDER.replace("{name}", targetName));
                dividerShown = true;
            }
            const newMarker = NEW_ITEMS.has(name) ? " 🆕 new!" : "";
            const fitMarker = fitProblem ? ` (${fitProblem})` : "";
            lines.push(`${i + 1}. ${name}${newMarker}${fitMarker}`);
        });

        if (page + 1 < totalPages) lines.push("M. More");
        lines.push("Or type any item name from this slot.");
        return lines.join("\n");
    }

    // Case-insensitive fuzzy match against the slot's catalog: exact (spaces
    // stripped), then startsWith, then includes. Multiple hits ask the picker
    // to clarify.
    private fuzzyMatchItem(group: string, input: string, excluded: string[]): { match?: string; candidates?: string[] } {
        const norm = (s: string) => s.toLowerCase().replace(/[\s_-]/g, "");
        const q = norm(input);
        if (!q) return {};
        const items = (BC_ITEM_CATALOG.get(group) ?? []).filter(n => !excluded.includes(n));

        const exact = items.filter(n => norm(n) === q);
        if (exact.length >= 1) return { match: exact[0] };
        const starts = items.filter(n => norm(n).startsWith(q));
        if (starts.length === 1) return { match: starts[0] };
        if (starts.length > 1) return { candidates: starts };
        const includes = items.filter(n => norm(n).includes(q));
        if (includes.length === 1) return { match: includes[0] };
        if (includes.length > 1) return { candidates: includes };
        return {};
    }

    // --- veto flow ---------------------------------------------

    private beginVetoStage(): void {
        const pending = this.pendingBondagePick;
        if (!pending || !pending.chosenItem) return;
        this.clearPickTimer();
        pending.stage = "veto";

        const target = this.players.get(pending.targetNumber);
        if (!target) {
            this.cancelPendingBondagePick();
            return;
        }

        // No veto step for self-picks, or when vetoes are disabled
        // (higher-stakes mode hook — not built yet).
        if (!this.allowVeto || pending.pickerNumber === pending.targetNumber) {
            this.applyPickedItem();
            return;
        }

        this.bot.whisper(target.memberNumber,
            `You are about to have ${pending.chosenItem} applied to your ${pending.slotDisplay}. ` +
            `Say yes to accept or no to veto — out loud in the room is fine — or /bot accept / /bot veto. (30s, then it's accepted.)`);
        pending.timer = setTimeout(() => this.applyPickedItem(), VETO_TIMEOUT_MS);
    }

    private handleVeto(memberNumber: number): void {
        const pending = this.pendingBondagePick;
        if (!pending || pending.stage !== "veto" || pending.targetNumber !== memberNumber) {
            this.bot.whisper(memberNumber, "Nothing to veto right now.");
            return;
        }
        this.clearPickTimer();

        const target = this.players.get(pending.targetNumber);
        if (!target) {
            this.cancelPendingBondagePick();
            return;
        }

        const vetoed = pending.chosenItem!;
        pending.vetoedItems.push({ group: pending.slotGroup!, item: vetoed });
        pending.chosenItem = null;
        const pickerName = this.getPlayerName(pending.pickerNumber);

        const { options, all } = this.buildPickList(pending.slotGroup!, this.vetoedItemsFor(pending, pending.slotGroup!), pending.targetNumber);
        if (options.length === 0) {
            // Every item in this slot has been vetoed — back to slot choice.
            pending.stage = "slot";
            pending.slotDisplay = null;
            pending.slotGroup = null;
            pending.options = [];
            pending.optionsAll = [];
            pending.optionsPage = 0;
            this.bot.whisper(pending.pickerNumber,
                `${target.name} vetoed ${vetoed}, and no other items are available for that slot. ${this.slotPromptText(target)}`);
            this.bot.whisper(target.memberNumber, `Vetoed! ${pickerName} is choosing a different slot.`);
            this.startPickTimer();
            return;
        }

        pending.stage = "item";
        pending.options = options;
        pending.optionsAll = all;
        pending.optionsPage = 0;
        const totalPages = Math.ceil(all.length / PICK_LIST_TOP_N);
        this.sendLongWhisper(pending.pickerNumber,
            `${target.name} vetoed ${vetoed} — pick a different item.\n` +
            this.formatPickList(pending.slotDisplay!, options, 0, totalPages, pending.slotGroup!, pending.targetNumber));
        this.bot.whisper(target.memberNumber, `Vetoed! ${pickerName} is picking another item.`);
        this.startPickTimer();
    }

    private handleVetoAccept(memberNumber: number): void {
        const pending = this.pendingBondagePick;
        if (!pending || pending.stage !== "veto" || pending.targetNumber !== memberNumber) {
            this.bot.whisper(memberNumber, "Nothing to accept right now.");
            return;
        }
        this.applyPickedItem();
    }

    // --- application -------------------------------------------

    private applyPickedItem(): void {
        const pending = this.pendingBondagePick;
        if (!pending || !pending.chosenItem || !pending.slotGroup) return;
        this.clearPickTimer();
        this.pendingBondagePick = null;

        const target = this.players.get(pending.targetNumber);
        if (!target) return;

        const itemName = pending.chosenItem;
        const group = pending.slotGroup;
        const pickerName = this.getPlayerName(pending.pickerNumber);

        // Apply with the most popular learned configuration for this item
        // (restraining mode etc.); {} = BC default mode if nothing learned yet.
        const setting = this.pickItemSetting(group, itemName);

        this.bot.sendChat(`⛓️ ${pickerName} chose ${itemName} for ${target.name}'s ${pending.slotDisplay}!`);
        this.bot.applyItem(target.memberNumber, group, itemName, "Default", setting);

        target.appliedBondageItems.push({ slot: group, item: itemName });
        // Mirror the pick into a synthesized outfit so the end-game lock /
        // verify / release machinery works unchanged for player-pick players
        // (and re-locks keep the same configuration).
        if (!target.bondageOutfit) {
            target.bondageOutfit = { name: "Player picks", items: [] };
        }
        target.bondageOutfit.items.push({ group, name: itemName, color: "Default", property: setting });

        this.incrementBondageUsage(group, itemName);

        setTimeout(() => {
            target.bondageApplied++;
            const becameFullyBound = target.bondageApplied >= this.bondageItemLimit
                || this.availablePickSlots(target).length === 0;
            this.continueAfterBondageApply(target, becameFullyBound);
        }, 500);
    }

    // --- timers ------------------------------------------------

    private startPickTimer(): void {
        const pending = this.pendingBondagePick;
        if (!pending) return;
        this.clearPickTimer();
        pending.timer = setTimeout(() => this.handlePickTimeout(), PICKER_RESPONSE_TIMEOUT_MS);
    }

    private clearPickTimer(): void {
        const pending = this.pendingBondagePick;
        if (pending?.timer) {
            clearTimeout(pending.timer);
            pending.timer = null;
        }
    }

    private cancelPendingBondagePick(): void {
        this.clearPickTimer();
        this.pendingBondagePick = null;
    }

    // Picker went quiet — pick randomly so the game keeps moving. The target
    // still gets their veto window.
    private handlePickTimeout(): void {
        const pending = this.pendingBondagePick;
        if (!pending) return;
        pending.timer = null;

        const target = this.players.get(pending.targetNumber);
        if (!target) {
            this.cancelPendingBondagePick();
            return;
        }

        if (pending.stage === "slot") {
            const slots = this.availablePickSlots(target);
            if (slots.length === 0) {
                this.cancelPendingBondagePick();
                this.beginPlayerPickBondage(target); // re-enters the no-slots path
                return;
            }
            const slot = slots[Math.floor(Math.random() * slots.length)];
            const actualGroup = slot.group === "ItemMouth" ? this.resolveMouthGroup(target) : slot.group;
            if (!actualGroup) {
                this.cancelPendingBondagePick();
                this.beginPlayerPickBondage(target);
                return;
            }
            const { options } = this.buildPickList(actualGroup, this.vetoedItemsFor(pending, actualGroup), pending.targetNumber);
            if (options.length === 0) {
                this.cancelPendingBondagePick();
                this.beginPlayerPickBondage(target);
                return;
            }
            pending.slotDisplay = slot.display;
            pending.slotGroup = actualGroup;
            pending.options = options;
            pending.chosenItem = options[Math.floor(Math.random() * options.length)];
            this.bot.whisper(pending.pickerNumber, `Time's up — I picked ${pending.chosenItem} (${slot.display}) for you.`);
            this.beginVetoStage();
            return;
        }

        if (pending.stage === "item") {
            pending.chosenItem = pending.options[Math.floor(Math.random() * pending.options.length)];
            this.bot.whisper(pending.pickerNumber, `Time's up — I picked ${pending.chosenItem} for you.`);
            this.beginVetoStage();
        }
    }

    // --- item settings library ---------------------------------

    private saveItemSettings(): void {
        this.storage.saveItemSettings(this.itemSettings);
    }

    // Preloads configurations from the preset outfits so common items have a
    // known-good restraining mode before any room observations come in. Adds
    // only missing variants — never inflates counts across restarts.
    private seedItemSettingsFromOutfits(): void {
        let added = false;
        for (const outfit of BONDAGE_OUTFITS) {
            for (const item of outfit.items) {
                if (this.recordItemSetting(item.group, item.name, item.property, { increment: false, save: false })) {
                    added = true;
                }
            }
        }
        if (added) this.saveItemSettings();
    }

    // Records one observed configuration for an item. Returns true if the
    // library changed. increment=false only adds unseen variants (seeding).
    private recordItemSetting(group: string, name: string, rawProperty: any, opts: { increment: boolean; save: boolean }): boolean {
        const property = cleanDecodedProperty(rawProperty);
        if (!isLearnableProperty(property)) return false;

        const key = `${group}:${name}`;
        const canon = canonicalJson(property);
        const variants = this.itemSettings[key] ?? (this.itemSettings[key] = []);
        const existing = variants.find(v => canonicalJson(v.property) === canon);

        let changed = false;
        if (existing) {
            if (opts.increment) {
                existing.count++;
                changed = true;
            }
        } else {
            variants.push({ property: deepClone(property), count: 1 });
            if (variants.length > MAX_SETTING_VARIANTS_PER_ITEM) {
                variants.sort((a, b) => b.count - a.count);
                variants.length = MAX_SETTING_VARIANTS_PER_ITEM;
            }
            changed = true;
        }

        if (changed && opts.save) this.saveItemSettings();
        return changed;
    }

    // Chooses the configuration to apply for a picked item, per
    // ITEM_SETTING_STRATEGY. Returns {} when nothing has been learned yet
    // (item applies in its BC default mode).
    private pickItemSetting(group: string, name: string): any {
        const variants = this.itemSettings[`${group}:${name}`];
        if (!variants || variants.length === 0) return {};

        if (ITEM_SETTING_STRATEGY === "random") {
            return deepClone(variants[Math.floor(Math.random() * variants.length)].property);
        }
        if (ITEM_SETTING_STRATEGY === "weighted") {
            const total = variants.reduce((sum, v) => sum + v.count, 0);
            let roll = Math.random() * total;
            for (const v of variants) {
                roll -= v.count;
                if (roll <= 0) return deepClone(v.property);
            }
            return deepClone(variants[variants.length - 1].property);
        }

        const best = Math.max(...variants.map(v => v.count));
        const top = variants.filter(v => v.count === best);
        return deepClone(top[Math.floor(Math.random() * top.length)].property);
    }

    // --- popularity tracking & candidate logging ---------------

    private saveBondageUsage(): void {
        this.storage.saveBondageUsage(this.bondageUsage);
    }

    private incrementBondageUsage(group: string, itemName: string): void {
        if (!this.bondageUsage[group]) this.bondageUsage[group] = {};
        this.bondageUsage[group][itemName] = (this.bondageUsage[group][itemName] ?? 0) + 1;
        this.saveBondageUsage();
    }

    // Appends this game's player-pick selections to outfit_candidates.json
    // (gitignored) for periodic manual review / promotion into outfits.json.
    private logOutfitCandidates(): void {
        const pickPlayers = [...this.players.values()]
            .filter(p => p.bondageMode === "player-pick" && p.appliedBondageItems.length > 0);
        if (pickPlayers.length === 0) return;

        const entry = {
            date: new Date().toISOString(),
            players: [...this.players.values()].map(p => p.name),
            selections: pickPlayers.flatMap(p =>
                p.appliedBondageItems.map(e => ({ slot: e.slot, item: e.item, appliedTo: p.name }))),
        };

        if (this.storage.appendOutfitCandidate(entry) >= 0) {
            log(`Logged ${entry.selections.length} player-pick selection(s) to outfit_candidates.json`);
        }
    }

    private checkGameEndCondition(): boolean {
        if (this.isTeamMode) return this.checkTeamGameEndCondition();

        const activePlayers = [...this.players.values()].filter(p => !p.isFullyBound);

        if (activePlayers.length === 0) {
            this.recordGameCompletion(null);
            this.logMultiplayerGameEnd("all-bound");
            this.endGame();
            return true;
        } else if (this.players.size === 1 && activePlayers.length === 1) {
            // Everyone else left or was removed — not a win, just end the game.
            this.bot.sendChat(`Only one player remaining — not enough to continue. Ending the game, no winner this time.`);
            this.logMultiplayerGameEnd("aborted", { logSuffix: "not enough players" });
            this.resetGame();
            return true;
        } else if (activePlayers.length === 1 && this.players.size > 1) {
            const winner = activePlayers[0];
            this.bot.sendChat(`🏆 ${winner.name} wins! Everyone else is bound!`);
            this.finisherCount++; // winner also counts as a finisher
            this.recordGameCompletion([winner.memberNumber]);
            this.logMultiplayerGameEnd("win", { winner: winner.name });
            this.applyEndGameLocks([winner]);
            return true;
        }
        return false;
    }

    // Team mode win condition: a team is eliminated once every one of its
    // members is fully bound. The other team (its still-unbound members) wins.
    // A team member is "out" once fully bound, or once dropped from turnOrder
    // via a parity-vote ghost drop (dropGhostSlots) — their Player record
    // stays around for end-game display, but they no longer block their
    // team's win/loss condition.
    private checkTeamGameEndCondition(): boolean {
        const team1 = [...this.players.values()].filter(p => p.teamId === 1);
        const team2 = [...this.players.values()].filter(p => p.teamId === 2);
        const isOut = (p: Player) => p.isFullyBound || !this.turnOrder.includes(p.memberNumber);
        const team1AllOut = team1.length > 0 && team1.every(isOut);
        const team2AllOut = team2.length > 0 && team2.every(isOut);

        if (team1AllOut && team2AllOut) {
            this.recordGameCompletion(null);
            this.logMultiplayerGameEnd("all-bound");
            this.endGame();
            return true;
        }
        if (team1AllOut) {
            // The whole winning team is freed (see finalizeEndGameLocks) — even
            // any member who got fully bound. Survivors (still unbound) are the
            // ones that count as "finishers" for the lock-time formula/display.
            const winningTeam = team2;
            const survivors = team2.filter(p => !isOut(p));
            this.bot.sendChat(`🔒 Team 1 is fully bound! Team 2 wins! 🎉`);
            this.finisherCount += survivors.length; // finishers = still-unbound winners
            this.recordGameCompletion(winningTeam.map(p => p.memberNumber));
            this.logMultiplayerGameEnd("win", { winner: `Team 2 (${survivors.map(p => p.name).join(", ")})` });
            this.applyEndGameLocks(winningTeam);
            return true;
        }
        if (team2AllOut) {
            const winningTeam = team1;
            const survivors = team1.filter(p => !isOut(p));
            this.bot.sendChat(`🔒 Team 2 is fully bound! Team 1 wins! 🎉`);
            this.finisherCount += survivors.length; // finishers = still-unbound winners
            this.recordGameCompletion(winningTeam.map(p => p.memberNumber));
            this.logMultiplayerGameEnd("win", { winner: `Team 1 (${survivors.map(p => p.name).join(", ")})` });
            this.applyEndGameLocks(winningTeam);
            return true;
        }
        return false;
    }

    private endGame(): void {
        this.state = GameState.GameOver;
        this.bot.sendChat(`🎲 === GAME OVER === 🎲`);
        this.bot.sendChat(`All players are fully bound! Settling the final lock duration...`);
        this.applyEndGameLocks();
    }

    // winners: unbound player(s) whose partial bondage items need stripping
    // (their slots join the same staggered burst as everyone else's lock
    // application). Omitted when every player is fully bound (endGame()) —
    // nothing to strip. A single-player standard win passes a one-element
    // array; a team-mode win passes every surviving member of the winning team.
    // Kicks off a 30-second lock-time vote among the bound players about to
    // be locked (see startEndGameLockVote) before actually applying anything
    // — the vote's finalize step calls finalizeEndGameLocks with the same
    // winners once lockDurationMinutes has (maybe) been nudged.
    private applyEndGameLocks(winners?: Player[]): void {
        let boundPlayers = [...this.players.values()].filter(p => p.isFullyBound);

        // In team mode, bound players on the winning team get freed, not locked —
        // their team won even though they personally got bound mid-game.
        if (this.isTeamMode && winners && winners.length > 0) {
            const winnerTeamId = winners[0].teamId as 1 | 2;
            const boundWinners = boundPlayers.filter(p => p.teamId === winnerTeamId);
            boundPlayers = boundPlayers.filter(p => p.teamId !== winnerTeamId);

            if (boundWinners.length > 0) {
                const names = boundWinners.map(p => p.name).join(", ");
                this.bot.sendChat(`🎉 ${names} — your team won! Removing your bondage now.`);
                let freeStagger = 0;
                for (const p of boundWinners) {
                    REMOVAL_SLOTS.forEach((group) => {
                        setTimeout(() => this.removeSlotVerified(p.memberNumber, group),
                            freeStagger * END_GAME_EMIT_STAGGER_MS);
                        freeStagger++;
                    });
                }
            }
        }

        if (boundPlayers.length === 0) {
            this.finalizeEndGameLocks(winners);
            return;
        }
        // If the winner rolled 69 and accumulated bonus minutes, let them
        // assign those minutes (in 5-min chunks) to bound players before
        // the lock vote. Team mode skipped — winner assignment is complex
        // with multiple winners, just apply bonuses as-is.
        const winner = winners?.length === 1 ? winners[0] : undefined;
        const winnerBonus = winner ? (this.sixtyNineBonuses.get(winner.memberNumber) ?? 0) : 0;
        if (winnerBonus > 0 && winner) {
            this.startWinner69Assignment(winner, winnerBonus, winners, boundPlayers);
        } else {
            this.startEndGameLockVote(winners, boundPlayers);
        }
    }

    // Sends the numbered pick menu to the winner. `header` replaces the intro
    // line when the menu loops after a pick; omit it for the opening message.
    private send69Menu(winnerNumber: number, remainingMinutes: number, boundPlayers: Player[], header?: string): void {
        const intro = header ?? `🎰 You rolled 69 — you have ${remainingMinutes} bonus minutes to hand out!\nEach pick adds 5 minutes to that player's lock.`;
        const lines = boundPlayers.map((p, i) => `${i + 1}. ${p.name}`).join("\n");
        this.bot.whisper(winnerNumber, `${intro}\n\n${lines}\n0. Skip — don't assign the remaining time`);
    }

    // Shows the numbered menu and starts the 30-second window. Timer resets
    // after each valid pick so the winner has 30s per decision, not 30s total.
    private startWinner69Assignment(winner: Player, totalBonusMinutes: number, winners: Player[] | undefined, boundPlayers: Player[]): void {
        this.send69Menu(winner.memberNumber, totalBonusMinutes, boundPlayers);
        const timeout = setTimeout(() => {
            const phase = this.pendingWinner69Assignment;
            if (!phase) return;
            this.pendingWinner69Assignment = null;
            this.bot.whisper(winner.memberNumber, "Time's up — moving on with whatever was assigned.");
            this.startEndGameLockVote(phase.winners, phase.boundPlayers);
        }, 30 * 1000);
        this.pendingWinner69Assignment = { winners, winnerNumber: winner.memberNumber, remainingMinutes: totalBonusMinutes, boundPlayers, timeout };
    }

    // Handles the winner's numbered reply during the 69 bonus assignment phase.
    // Returns true if the message was consumed by this phase.
    private tryHandleWinner69Assignment(memberNumber: number, msg: string): boolean {
        const phase = this.pendingWinner69Assignment;
        if (!phase || phase.winnerNumber !== memberNumber) return false;

        const msgTrimmed = msg.trim();
        const msgLower = msgTrimmed.toLowerCase();

        // 0 or skip keywords — abandon remaining minutes.
        if (msgTrimmed === "0" || msgLower === "skip" || msgLower === "done" || msgLower === "no one" || msgLower === "none") {
            clearTimeout(phase.timeout);
            this.pendingWinner69Assignment = null;
            this.bot.whisper(memberNumber, `Got it — skipping your remaining ${phase.remainingMinutes} minutes. On to the lock vote!`);
            this.startEndGameLockVote(phase.winners, phase.boundPlayers);
            return true;
        }

        const idx = parseInt(msgTrimmed, 10);
        if (isNaN(idx) || idx < 1 || idx > phase.boundPlayers.length) {
            this.bot.whisper(memberNumber, `Pick a number 1–${phase.boundPlayers.length}, or 0 to skip.`);
            return true;
        }

        const target = phase.boundPlayers[idx - 1];
        const prev = this.sixtyNineBonuses.get(target.memberNumber) ?? 0;
        this.sixtyNineBonuses.set(target.memberNumber, prev + 5);
        phase.remainingMinutes -= 5;

        if (phase.remainingMinutes <= 0) {
            clearTimeout(phase.timeout);
            this.pendingWinner69Assignment = null;
            this.bot.whisper(memberNumber, `+5 min added to ${target.name}. All bonus minutes assigned — on to the lock vote!`);
            this.startEndGameLockVote(phase.winners, phase.boundPlayers);
            return true;
        }

        // Reset the 30-second window and loop the menu with updated remaining.
        clearTimeout(phase.timeout);
        phase.timeout = setTimeout(() => {
            if (!this.pendingWinner69Assignment) return;
            this.pendingWinner69Assignment = null;
            this.bot.whisper(memberNumber, "Time's up — moving on with whatever was assigned.");
            this.startEndGameLockVote(phase.winners, phase.boundPlayers);
        }, 30 * 1000);

        this.send69Menu(
            memberNumber, phase.remainingMinutes, phase.boundPlayers,
            `+5 min added to ${target.name}. ${phase.remainingMinutes} minutes left to assign.`
        );
        return true;
    }

    // Give every bound player AND the winner(s) a 30-second window to vote
    // on the proposed lock duration. The proposal = max(lockDurationMinutes,
    // playerCount + 5) + (finisherCount × 2 min). Majority rules: if more
    // votes are "more" than "less" → +5 total; more "less" → -5 total; tie
    // or all accept → no change. Missing votes count as "accept".
    private startEndGameLockVote(winners: Player[] | undefined, boundPlayers: Player[]): void {
        const playerFloor = Math.max(this.lockDurationMinutes, this.players.size + 5);
        const finisherBonus = this.finisherCount * 2;
        const suggestedMinutes = playerFloor + finisherBonus;
        const allVoters = [...boundPlayers, ...(winners ?? [])];

        log(`[LOCK TIME] floor=${playerFloor} (setting=${this.lockDurationMinutes}, players=${this.players.size}+5), ` +
            `finishers=${this.finisherCount}×2=${finisherBonus}, proposed=${suggestedMinutes} min`);

        const timeout = setTimeout(() => this.finalizeEndGameLockVote(), 30 * 1000);
        this.pendingLockTimeVote = { winners, boundPlayers, allVoters, suggestedMinutes, votes: new Map(), timeout };

        for (const player of allVoters) {
            const isWinner = winners?.some(w => w.memberNumber === player.memberNumber) ?? false;
            const roleHint = isWinner ? " (you're the winner — your vote counts too!)" : "";
            this.bot.whisper(player.memberNumber,
                `⏱️ Lock time vote: ${suggestedMinutes} min proposed` +
                ` (base ${playerFloor} + ${finisherBonus} min for ${this.finisherCount} finishers).${roleHint}\n` +
                `1. less (−5 min)\n` +
                `2. accept\n` +
                `3. more (+5 min)\n` +
                `Majority wins. 30 seconds.`
            );
        }
    }

    // Dispatches a vote reply from any eligible voter (bound players + winner).
    // Returns true if the message was consumed by this phase.
    private tryHandleEndGameLockVote(memberNumber: number, msg: string): boolean {
        const vote = this.pendingLockTimeVote;
        if (!vote || !vote.allVoters.some(p => p.memberNumber === memberNumber)) return false;
        if (vote.votes.has(memberNumber)) return true;

        if (msg !== "1" && msg !== "2" && msg !== "3") {
            this.bot.whisper(memberNumber, `Please reply 1 (less), 2 (accept), or 3 (more).`);
            return true;
        }

        vote.votes.set(memberNumber, Number(msg) as 1 | 2 | 3);

        if (vote.votes.size === vote.allVoters.length) {
            clearTimeout(vote.timeout);
            this.finalizeEndGameLockVote();
        }
        return true;
    }

    // Tallies votes — missing = accept — applies majority (+5/-5/0 total),
    // logs the breakdown, and proceeds to applying locks. Guards against
    // running twice by clearing pendingLockTimeVote first.
    private finalizeEndGameLockVote(): void {
        const vote = this.pendingLockTimeVote;
        if (!vote) return;
        clearTimeout(vote.timeout);
        this.pendingLockTimeVote = null;

        let lessCount = 0;
        let moreCount = 0;
        for (const player of vote.allVoters) {
            const choice = vote.votes.get(player.memberNumber) ?? 2;
            if (choice === 1) lessCount++;
            else if (choice === 3) moreCount++;
        }

        const voteDelta = moreCount > lessCount ? 5 : (lessCount > moreCount ? -5 : 0);
        this.lockDurationMinutes = Math.max(5, vote.suggestedMinutes + voteDelta);

        const voteDesc = voteDelta > 0 ? `+${voteDelta}` : voteDelta < 0 ? `${voteDelta}` : "no change";
        this.bot.sendChat(`⏱️ Vote: ${moreCount} more / ${lessCount} less → ${voteDesc} → ${this.lockDurationMinutes} min base lock.`);
        log(`[LOCK TIME] vote: more=${moreCount} less=${lessCount} delta=${voteDelta}, final base=${this.lockDurationMinutes} min`);

        // Log per-player 69 bonuses that will be added on top of the base.
        if (this.isTeamMode && this.teamSixtyNineBonus > 0) {
            log(`[LOCK TIME] team 69 pool: +${this.teamSixtyNineBonus} min applied to each loser`);
            this.bot.sendChat(`🎰 Team 69 pool: +${this.teamSixtyNineBonus} min added to every losing player's lock.`);
        }
        const playerBonuses = vote.boundPlayers
            .map(p => ({ name: p.name, bonus: this.sixtyNineBonuses.get(p.memberNumber) ?? 0 }))
            .filter(e => e.bonus > 0);
        if (playerBonuses.length > 0) {
            const bonusLog = playerBonuses.map(e => `${e.name}: +${e.bonus} min`).join(", ");
            log(`[LOCK TIME] per-player 69 bonuses: ${bonusLog}`);
            this.bot.sendChat(`🎰 Individual 69 bonuses: ${bonusLog}.`);
        }

        this.finalizeEndGameLocks(vote.winners);
    }

    // Picks the most popular ItemNeck (collar) item from learned usage data
    // (the same popularity tracking the player-pick bondage picker uses),
    // falling back to a preset outfit's collar, then any catalog entry.
    // Used to give a prize player a collar before leashing them if they
    // aren't already wearing one — a leash has nothing to attach to
    // otherwise.
    private pickTopCollarName(): string {
        const usage = this.bondageUsage["ItemNeck"] ?? {};
        const catalogItems = BC_ITEM_CATALOG.get("ItemNeck") ?? [];
        const ranked = Object.entries(usage)
            .filter(([name, count]) => count > 0 && catalogItems.includes(name))
            .sort((a, b) => b[1] - a[1]);
        if (ranked.length > 0) return ranked[0][0];

        for (const outfit of BONDAGE_OUTFITS) {
            const collar = outfit.items.find(item => item.group === "ItemNeck");
            if (collar) return collar.name;
        }

        return catalogItems[0] ?? "LeatherCollar";
    }

    // Actually applies the end-game locks. lockDurationMinutes is the shared
    // base (settled by the vote). Each bound player's final lock time may be
    // longer if they accumulated a 69-roll bonus during the game.
    // The password a given player's end-game locks must use. Prize players get
    // their own (so !claim hands out one key that opens everything on them);
    // everyone else uses the shared game password.
    private lockPasswordFor(memberNumber: number): string {
        return this.playerLockPasswords.get(memberNumber) ?? this.gamePassword;
    }

    // Decides which bound players become claimable prizes and mints each one a
    // password, registering it in playerLockPasswords so the main lock burst
    // uses it directly. Returns the prize players so Phase 3 only has to add
    // the collar and leash — it no longer re-locks anything, which removes both
    // the duplicate emit burst and the window where a retry could revert a
    // prize player to the shared game password.
    private planEndGamePrizes(winners: Player[] | undefined, boundPlayers: Player[]): {
        prizePlayers: Player[];
        winnerLabel: string;
    } {
        this.playerLockPasswords.clear();

        const hasWinners = !!winners && winners.length > 0;
        if (!hasWinners) return { prizePlayers: [], winnerLabel: "" };

        const isTeamPrize = this.isTeamMode && (() => {
            const losingTeamId = boundPlayers[0]?.teamId as 1 | 2 | undefined;
            return losingTeamId !== undefined && this.prizeConsentTeams.has(losingTeamId);
        })();
        const isSoloPrize = !this.isTeamMode && winners!.length === 1;
        if (!isTeamPrize && !isSoloPrize) return { prizePlayers: [], winnerLabel: "" };

        const winnerNumbers = winners!.map(w => w.memberNumber);
        const prizePlayers = isTeamPrize
            ? boundPlayers.filter(p => p.prizeConsent === true)
            : boundPlayers.filter(p => p.prizeConsent === true && p.memberNumber !== winners![0].memberNumber);

        this.prizeWillingPlayers.clear();
        for (const w of winners!) this.lastWinners.add(w.memberNumber);

        for (const prizePlayer of prizePlayers) {
            this.prizeWillingPlayers.add(prizePlayer.memberNumber);
            const password = generatePassword();
            this.playerLockPasswords.set(prizePlayer.memberNumber, password);

            // Same duration formula as the main lock loop, including the team
            // 69 pool — the prize path used to omit teamSixtyNineBonus, which
            // gave prize players a shorter timer than everyone else in team mode.
            const prizeBonus = this.sixtyNineBonuses.get(prizePlayer.memberNumber) ?? 0;
            const lockMinutes = this.lockDurationMinutes + prizeBonus + this.teamSixtyNineBonus;
            const lockEndTime = Date.now() + (lockMinutes * 60 * 1000);

            this.prizePasswords.set(prizePlayer.memberNumber, {
                name: prizePlayer.name,
                password,
                lockEndTime,
                claimableBy: winnerNumbers,
            });
            log(`[PRIZE] ${prizePlayer.name} (#${prizePlayer.memberNumber}) password=${password} — all their end-game locks use it`);
        }

        const winnerLabel = isTeamPrize
            ? `the winning team (${winners!.map(w => w.name).join(", ")})`
            : winners![0].name;
        return { prizePlayers, winnerLabel };
    }

    private finalizeEndGameLocks(winners?: Player[]): void {
        // Winners are freed, never locked — even a member of the winning team
        // who happened to get fully bound during the game (team mode). Without
        // this exclusion such a player would fall into boundPlayers and get
        // locked like a loser, leaving the winning team not fully unbound.
        const winnerNumbers = new Set((winners ?? []).map(w => w.memberNumber));
        const boundPlayers = [...this.players.values()].filter(p => p.isFullyBound && !winnerNumbers.has(p.memberNumber));

        if (winners && this.toysAllowed) {
            for (const winner of winners) {
                this.bot.whisper(winner.memberNumber,
                    "Reminder: you may add toys and touch the other players — but please, no locks on any toys."
                );
            }
        }

        this.bot.sendChat(`🔒 Hold still everyone — applying everyone's end-game locks now, this'll take a few moments!`);

        // Work out who the prizes are and mint their passwords BEFORE a single
        // lock goes on, so every item that lands on a prize player carries the
        // same password !claim will hand out. This has to happen up front: once
        // a lock is applied with the wrong password, every later correction is
        // a race against the verification retries.
        const prizePlan = this.planEndGamePrizes(winners, boundPlayers);

        // Shared stagger counter: every emit in this end-game burst (winners'
        // item removal + each bound player's lock application) gets its own
        // slot on one timeline, so the combined burst stays under the BC
        // server's per-second rate limit.
        let stagger = 0;

        for (const winner of winners ?? []) {
            if (winner.bondageApplied === 0) continue;
            REMOVAL_SLOTS.forEach((group) => {
                const delay = stagger * END_GAME_EMIT_STAGGER_MS;
                setTimeout(() => {
                    this.removeSlotVerified(winner.memberNumber, group);
                }, delay);
                stagger++;
            });
        }

        // Phase 1: apply every player's locks first. Verification for all of
        // them happens afterward in Phase 2, once the apply burst has landed.
        const pendingVerifications: { player: Player; item: BondageItem; lockEndTime: number }[] = [];

        for (const player of boundPlayers) {
            const pool = this.getEligibleOutfits(player.memberNumber);
            if (pool.length === 0 || !player.bondageOutfit || player.bondageOutfit.items.length === 0) {
                if (player.bondageMode === "player-pick") {
                    // Player-pick player bound with nothing applied (e.g. no
                    // consented slots) — nothing to lock, skip them.
                    continue;
                }
                this.bot.sendChat("Sorry, no eligible outfits available — game cannot continue.");
                // Prizes were planned before this loop, so drop them — nothing
                // is being locked, and leaving the entries would advertise
                // claimable players who were never actually bound.
                this.prizePasswords.clear();
                this.prizeWillingPlayers.clear();
                this.playerLockPasswords.clear();
                this.resetGame();
                return;
            }

            // Per-player final lock duration = base + any 69-roll bonus earned/assigned
            // + the team 69 pool (team mode only, flat add to every loser).
            const playerBonus = this.sixtyNineBonuses.get(player.memberNumber) ?? 0;
            const playerLockMinutes = this.lockDurationMinutes + playerBonus + this.teamSixtyNineBonus;
            const playerLockEndTime = Date.now() + (playerLockMinutes * 60 * 1000);

            for (let i = 0; i < player.bondageApplied; i++) {
                const storedItem = player.bondageOutfit?.items[i];
                if (!storedItem) continue;

                // Prefer whatever the player is actually currently wearing on
                // this slot over the outfit's originally-assigned item/color —
                // if they manually recolored it or swapped it for a different
                // item via BC's own wardrobe UI mid-game, the end-game lock
                // should preserve that instead of silently reverting it back
                // to what the bot first applied.
                const cached = this.itemStateCache.get(`${player.memberNumber}:${storedItem.group}`);
                const item: BondageItem = (cached && cached.Name)
                    ? { group: storedItem.group, name: cached.Name, color: cached.Color, property: cached.Property ?? storedItem.property }
                    : storedItem;

                const delay = stagger * END_GAME_EMIT_STAGGER_MS;
                setTimeout(() => {
                    this.bot.applyItem(
                        player.memberNumber,
                        item.group,
                        item.name,
                        item.color,
                        this.buildLockedItemProperty(item, {
                            hint: `Released in ${playerLockMinutes} minutes`,
                            removeItem: true,
                            showTimer: true,
                            removeTimer: playerLockEndTime,
                            // Prize players are locked with their own password
                            // from the very first apply, so no later correction
                            // is needed and nothing can leave them mismatched.
                            password: this.lockPasswordFor(player.memberNumber),
                        })
                    );
                }, delay);
                stagger++;

                pendingVerifications.push({ player, item, lockEndTime: playerLockEndTime });
            }

            if (playerBonus > 0) {
                this.bot.sendChat(`🔒 ${player.name} locked for ${playerLockMinutes} min (base ${this.lockDurationMinutes} + ${playerBonus} 🎰 bonus)!`);
                log(`[LOCK TIME] ${player.name}: base=${this.lockDurationMinutes}, 69bonus=${playerBonus}, total=${playerLockMinutes} min`);
            } else {
                this.bot.sendChat(`🔒 ${player.name} locked for ${playerLockMinutes} minutes!`);
            }

            this.scheduleLockReleaseCheck(player, playerLockMinutes);
            this.activeLockEndTimes.set(player.memberNumber, playerLockEndTime);
        }

        // Phase 2: after a gap, verify every lock that was just applied.
        stagger++; // gap slot between the apply burst and the verify burst

        let lastVerifyDelay = 0;
        for (const { player, item, lockEndTime: pLockEnd } of pendingVerifications) {
            const delay = stagger * END_GAME_EMIT_STAGGER_MS;
            lastVerifyDelay = delay;
            setTimeout(() => {
                this.verifyEndGameLockApplied(player, item, pLockEnd, 0);
            }, delay);
            stagger++;
        }

        // The "did you receive your bondage and locks correctly?" whisper must
        // wait until every Phase 2 verification has run (each one checks the
        // cache after its own LOCK_VERIFY_DELAY_MS delay) — otherwise players
        // are asked before the bot has finished checking.
        const allVerificationsCompleteDelay = pendingVerifications.length > 0
            ? lastVerifyDelay + LOCK_VERIFY_DELAY_MS
            : 0;

        for (const player of boundPlayers) {
            if (player.bondageApplied === 0) continue; // nothing was locked on them
            const playerBonus2 = this.sixtyNineBonuses.get(player.memberNumber) ?? 0;
            const playerLockMinutes2 = this.lockDurationMinutes + playerBonus2;
            const playerLockEnd2 = Date.now() + (playerLockMinutes2 * 60 * 1000);
            this.sendLockVerificationWhisper(player, playerLockEnd2, allVerificationsCompleteDelay, playerLockMinutes2);
        }

        // Phase 3: prize leash. Every prize player's bondage was ALREADY locked
        // with their own password in Phase 1 (see planEndGamePrizes), so all
        // that's left here is the collar and leash that mark them as claimable.
        //
        // This used to re-apply their whole outfit a second time to swap the
        // password over, which doubled the emit burst and — worse — left a
        // window in which a verification retry could put the shared game
        // password back on some items. That's how a prize player ended up with
        // two different passwords and a claimer got a key that didn't work.
        for (const prizePlayer of prizePlan.prizePlayers) {
            const entry = this.prizePasswords.get(prizePlayer.memberNumber);
            if (!entry) continue;
            const { password, lockEndTime } = entry;
            const minutesLeft = Math.max(1, Math.round((lockEndTime - Date.now()) / 60000));

            // The collar and leash carry the same password and timer as the
            // rest of their locks, so everything releases together.
            const neckLockProperty = {
                Difficulty: 20,
                Effect: ["Lock"],
                LockedBy: "TimerPasswordPadlock",
                LockMemberNumber: this.bot.getMemberNumber(),
                LockMemberName: "GameBot",
                Password: password,
                Hint: `Prize for ${prizePlan.winnerLabel} — released in ${minutesLeft} min`,
                LockSet: true,
                RemoveItem: true,
                ShowTimer: true,
                EnableRandomInput: false,
                MemberNumberList: [],
                RemoveTimer: lockEndTime,
            };

            // A leash needs a collar in ItemNeck to attach to — if they aren't
            // already wearing one, add the most popular collar first. Never
            // overwrites an existing collar (including one they were bound in,
            // which Phase 1 already locked under this same password).
            const hasCollar = this.characterDataCache.get(prizePlayer.memberNumber)?.Appearance
                ?.some((item: any) => item?.Group === "ItemNeck" && item?.Name);
            if (!hasCollar) {
                const collarDelay = stagger * END_GAME_EMIT_STAGGER_MS;
                setTimeout(() => {
                    this.bot.applyItem(prizePlayer.memberNumber, "ItemNeck", this.pickTopCollarName(), "Default", neckLockProperty);
                }, collarDelay);
                stagger++;
            }

            const leashDelay = stagger * END_GAME_EMIT_STAGGER_MS;
            setTimeout(() => {
                this.bot.applyItem(
                    prizePlayer.memberNumber,
                    "ItemNeckRestraints",
                    "CollarLeash",
                    "#808080",
                    neckLockProperty
                );
            }, leashDelay);
            stagger++;

            this.bot.sendChat(`🔒 ${prizePlayer.name} is leashed as a willing prize for ${prizePlan.winnerLabel}.`);
        }

        if (prizePlan.prizePlayers.length > 0) {
            const prizeNames = prizePlan.prizePlayers.map(p => p.name).join(", ");
            for (const winner of winners ?? []) {
                this.bot.whisper(winner.memberNumber,
                    `🏆 Willing prizes: ${prizeNames}. Type /bot claim to see the list and get their lock passwords.`
                );
            }
        }


        // Pause before the next game starts, so players have time to confirm
        // their end-game locks released/applied correctly.
        this.gameCooldownUntil = Date.now() + GAME_COOLDOWN_MS;

        // Give the staggered burst time to land before resetGame() clears
        // player state.
        const resetDelay = stagger * END_GAME_EMIT_STAGGER_MS + 2000;
        setTimeout(() => {
            this.resetGame();
        }, resetDelay);
    }

    // ============================================================
    // LOCK VERIFICATION
    // ============================================================

    // Applies one end-game lock item and starts its verification window.
    private applyEndGameLockItem(player: Player, item: BondageItem, lockEndTime: number, attempt: number = 1): void {
        const remainingMinutes = Math.max(1, Math.round((lockEndTime - Date.now()) / 60000));
        this.bot.applyItem(
            player.memberNumber,
            item.group,
            item.name,
            item.color,
            this.buildLockedItemProperty(item, {
                hint: `Released in ${remainingMinutes} minutes`,
                removeItem: true,
                showTimer: true,
                removeTimer: lockEndTime,
                // Must match what the first apply used, or a retry would
                // silently swap a prize player back to the game password.
                password: this.lockPasswordFor(player.memberNumber),
            })
        );
        this.verifyEndGameLockApplied(player, item, lockEndTime, attempt);
    }

    // BC never echoes the bot's own ChatRoomCharacterItemUpdate back as a
    // ChatRoomSyncItem, so silence during the verification window means the
    // lock was accepted. If the server rejects it, it broadcasts a
    // ChatRoomSyncSingle correcting the character's appearance — caught by
    // onSyncSingle, which calls onResult(true) for this key.
    private verifyEndGameLockApplied(player: Player, item: BondageItem, lockEndTime: number, attempt: number): void {
        const key = `${player.memberNumber}:${item.group}`;

        const existing = this.pendingLockApplyChecks.get(key);
        if (existing) this.pendingLockApplyChecks.delete(key);

        const finish = (rejected: boolean) => {
            if (!this.pendingLockApplyChecks.has(key)) return;
            this.pendingLockApplyChecks.delete(key);

            if (!rejected) {
                log(`Lock verification: ${player.name} (#${player.memberNumber}) ${item.group}/${item.name} confirmed (no rejection received).`);
                return;
            }

            log(`Lock verification: BC rejected lock for ${player.name} (#${player.memberNumber}) on ${item.group}/${item.name} (attempt ${attempt}/${MAX_END_GAME_LOCK_RETRIES}).`);

            if (attempt >= MAX_END_GAME_LOCK_RETRIES) {
                log(`LOCK VERIFY FAILED: giving up on ${player.name} (#${player.memberNumber}) ${item.group}/${item.name} after ${attempt} attempts`);
                this.bot.whisper(player.memberNumber, "⚠️ One or more locks may not have applied correctly — please check your items.");
                return;
            }

            const retry = () => this.applyEndGameLockItem(player, item, lockEndTime, attempt + 1);
            if (this.bot.isReconnecting()) {
                log(`Reconnect in progress — delaying lock retry for ${player.name} (#${player.memberNumber}) ${item.group}/${item.name} until reconnected.`);
                this.bot.onceConnected(retry);
            } else {
                retry();
            }
        };

        this.pendingLockApplyChecks.set(key, { itemName: item.name, onResult: finish });
        setTimeout(() => finish(false), LOCK_VERIFY_DELAY_MS);
    }

    private scheduleLockReleaseCheck(player: Player, lockMinutes: number = this.lockDurationMinutes): void {
        const memberNumber = player.memberNumber;
        const name = player.name;
        const items = (player.bondageOutfit?.items ?? []).slice(0, player.bondageApplied).map(i => i.name);

        // Small buffer added so the BC server has time to process the RemoveTimer before we ask.
        const delay = (lockMinutes * 60 * 1000) + 10000;

        setTimeout(() => {
            this.activeLockEndTimes.delete(memberNumber);
            this.pendingLockConfirmations.set(memberNumber, { name, items });
            this.bot.whisper(memberNumber,
                `Your locks should have been released — did your bondage items come off? Reply /bot released or /bot stuck so we can track any issues.`
            );
        }, delay);
    }

    private handleLockReleaseConfirmation(memberNumber: number, released: boolean): void {
        const pending = this.pendingLockConfirmations.get(memberNumber);
        if (!pending) {
            this.bot.whisper(memberNumber, "No lock release confirmation is pending for you right now.");
            return;
        }
        this.pendingLockConfirmations.delete(memberNumber);

        const status = released ? "released" : "stuck";
        const timestamp = centralTimestamp();
        const itemList = pending.items.length > 0 ? pending.items.join(", ") : "(none)";
        const line = `[${timestamp}] ${pending.name} (#${memberNumber}): items=[${itemList}] status=${status}\n`;
        const filePath = path.join(__dirname, "..", "lock_release_log.txt");
        try {
            fs.appendFileSync(filePath, line, "utf8");
        } catch (err) {
            log("ERROR: Failed to write lock_release_log.txt: " + err);
        }

        if (released) {
            this.bot.whisper(memberNumber, "Great, glad everything came off! Thanks for confirming. 💕");
        } else {
            this.bot.whisper(memberNumber, "Thanks for letting us know — we've logged the stuck item(s) so we can investigate. Sorry about that!");
        }
    }

    // ============================================================
    // POST-LOCK VERIFICATION
    // ============================================================

    // Schedules the "did everything apply correctly?" whisper once all of
    // this end-game burst's Phase 2 verifications have had time to land.
    private sendLockVerificationWhisper(player: Player, lockEndTime: number, allVerificationsCompleteDelay: number, lockMinutes: number = this.lockDurationMinutes): void {
        const memberNumber = player.memberNumber;
        const name = player.name;
        const bondageApplied = player.bondageApplied;
        const bondageOutfit = player.bondageOutfit;
        const lockDurationMinutes = lockMinutes;

        const sendDelay = allVerificationsCompleteDelay + 1500;
        setTimeout(() => {
            const timeout = setTimeout(() => {
                this.pendingLockVerifications.delete(memberNumber);
                log(`Lock verification: ${name} (#${memberNumber}) confirmed locks OK`);
            }, 60000);

            this.pendingLockVerifications.set(memberNumber, {
                name, bondageApplied, bondageOutfit, lockDurationMinutes, lockEndTime, timeout
            });

            this.bot.whisper(memberNumber, "Did you receive your bondage and locks correctly? Say yes or no — out loud is fine, or whisper it.");
        }, sendDelay);
    }

    private handleLockVerificationYes(memberNumber: number): void {
        const pending = this.pendingLockVerifications.get(memberNumber);
        if (!pending) return;

        clearTimeout(pending.timeout);
        this.pendingLockVerifications.delete(memberNumber);
        log(`Lock verification: ${pending.name} (#${memberNumber}) confirmed locks OK`);
    }

    private handleLockVerificationNo(memberNumber: number): void {
        const pending = this.pendingLockVerifications.get(memberNumber);
        if (!pending) return;

        clearTimeout(pending.timeout);
        this.pendingLockVerifications.delete(memberNumber);

        const outfitJson = JSON.stringify(pending.bondageOutfit);
        const attemptedItems = (pending.bondageOutfit?.items ?? []).slice(0, pending.bondageApplied);
        const lockEndIso = new Date(pending.lockEndTime).toISOString();

        log(`LOCK FAILURE REPORTED: ${pending.name} (#${memberNumber}) bondageApplied=${pending.bondageApplied} outfit=${outfitJson} lockEnd=${lockEndIso}`);
        log(`Lock failure details for ${pending.name} (#${memberNumber}): lockDurationMinutes=${pending.lockDurationMinutes}, attemptedItems=${JSON.stringify(attemptedItems)}`);

        this.bot.whisper(memberNumber, "Got it — attempting to reapply your locks now.");

        const retryDelay = this.retryLockApplication(memberNumber, pending);

        setTimeout(() => {
            this.bot.whisper(memberNumber, "Locks reapplied. Please check again and let an admin know if there's still an issue.");
            log(`LOCK RETRY attempted for ${pending.name} (#${memberNumber})`);
        }, retryDelay);
    }

    // Reapplies and re-locks the items a player's bondage outfit had reached,
    // using the same Property shape applyEndGameLocks() uses. Returns the
    // delay (ms) after which all applyItem calls should have landed.
    private retryLockApplication(memberNumber: number, pending: PendingLockVerification): number {
        const outfit = pending.bondageOutfit;
        if (!outfit || pending.bondageApplied === 0) {
            return 500;
        }

        const newLockEndTime = Date.now() + (pending.lockDurationMinutes * 60 * 1000);

        for (let i = 0; i < pending.bondageApplied; i++) {
            const item = outfit.items[i];
            if (!item) continue;

            setTimeout(() => {
                this.bot.applyItem(
                    memberNumber,
                    item.group,
                    item.name,
                    item.color,
                    this.buildLockedItemProperty(item, {
                        hint: `Released in ${pending.lockDurationMinutes} minutes`,
                        removeItem: true,
                        showTimer: true,
                        removeTimer: newLockEndTime,
                        // Same reason as applyEndGameLockItem: a player-reported
                        // lock failure must not change their password.
                        password: this.lockPasswordFor(memberNumber),
                    })
                );
            }, i * 300);
        }

        return pending.bondageApplied * 300 + 500;
    }

    private resetGame(): void {
        if (this.state !== GameState.Idle && !this.gameEndLogged && this.players.size > 0) {
            this.logMultiplayerGameEnd("reset");
        }
        this.gameEndLogged = false;
        this.activeMultiplayer = false;
        this.saveBotState();

        this.state = GameState.Idle;
        for (const player of this.players.values()) {
            player.toysConsent = null;
        }
        this.players.clear();
        this.turnOrder = [];
        this.currentTurnIndex = 0;
        this.currentDiceMax = STARTING_DICE_MAX;
        this.lastRollValue = null;
        this.rollStreakCount = 0;
        this.totalRollsThisGame = 0;
        this.safewordMember = null;
        this.prePauseState = null;
        this.bondagePhaseStarted = false;
        this.pregameFlowStarted = false;
        this.lockDurationMinutes = DEFAULT_LOCK_MINUTES;
        if (this.pendingLockTimeVote) {
            clearTimeout(this.pendingLockTimeVote.timeout);
            this.pendingLockTimeVote = null;
        }
        if (this.pendingWinner69Assignment) {
            clearTimeout(this.pendingWinner69Assignment.timeout);
            this.pendingWinner69Assignment = null;
        }
        this.sixtyNineBonuses.clear();
        this.teamSixtyNineBonus = 0;
        this.finisherCount = 0;
        this.activeLockEndTimes.clear();
        this.minPlayers = 2;
        this.maxPlayers = 6;
        this.lobbyOpen = false;
        this.hostMemberNumber = null;
        this.awaitingMinMaxReply = false;
        this.toysAllowed = false;
        this.awaitingToysConsent = false;
        this.toysConsentResolved = false;
        if (this.toysConsentTimer) {
            clearTimeout(this.toysConsentTimer);
            this.toysConsentTimer = null;
        }
        // Prize consent phase cleanup (prizePasswords/lastWinners intentionally
        // survive the reset so winners can still use !claim in the new lobby)
        if (this.pendingPrizeSwap) { clearTimeout(this.pendingPrizeSwap.timeout); this.pendingPrizeSwap = null; }
        this.prizeConsentTeams.clear();
        this.awaitingPrizeConsent = false;
        this.prizeConsentResolved = false;
        if (this.prizeConsentTimer) {
            clearTimeout(this.prizeConsentTimer);
            this.prizeConsentTimer = null;
        }
        this.prizeWillingPlayers.clear();
        // NOT cleared here: playerLockPasswords and prizePasswords. resetGame()
        // runs while a prize player is still locked and still claimable, so
        // wiping their password would strand them — !claim would hand out
        // nothing and any lock retry would fall back to a game password that
        // has already been regenerated for the next game. Both are cleared on
        // admin !reset, which genuinely ends everything.
        for (const pending of this.pendingLateJoinToysConsent.values()) {
            clearTimeout(pending.timeout);
        }
        this.pendingLateJoinToysConsent.clear();
        for (const timer of this.pendingLateJoinConfirmations.values()) {
            clearTimeout(timer);
        }
        this.pendingLateJoinConfirmations.clear();
        for (const timer of this.pendingLeaveRemovalTimers.values()) {
            clearTimeout(timer);
        }
        this.pendingLeaveRemovalTimers.clear();
        for (const pending of this.pendingLockVerifications.values()) {
            clearTimeout(pending.timeout);
        }
        this.pendingLockVerifications.clear();
        this.pendingLockApplyChecks.clear();
        this.clearCountdown();
        this.clearTurnTimer();
        this.clearSecondChanceTimer();
        this.activeSecondChance = null;
        this.secondChanceQueue = [];
        this.pendingTurnTimerBonusMs = 0;
        if (this.joinPauseTimer) {
            clearTimeout(this.joinPauseTimer);
            this.joinPauseTimer = null;
        }
        this.joinPauseActive.clear();
        this.joinPauseJoined = [];
        this.pendingTurnResume = null;
        this.pendingJoinPauses = [];
        this.pendingYesNoJoin.clear();
        this.cancelPendingBondagePick();
        this.cancelLoserPick();
        this.pickALoser = false;
        this.lastRoundLoser = null;
        this.lossSeqCounter = 0;
        this.pickerHistory = [];
        this.gameBondageMode = "outfit";
        this.awaitingBondageMode = false;
        this.bondageModeResolved = false;
        if (this.bondageModeTimer) {
            clearTimeout(this.bondageModeTimer);
            this.bondageModeTimer = null;
        }
        this.awaitingSlotConsent = false;
        this.slotConsentResolved = false;
        if (this.slotConsentTimer) {
            clearTimeout(this.slotConsentTimer);
            this.slotConsentTimer = null;
        }
        this.pendingSlotConsent.clear();
        this.awaitingLateBondageMode.clear();
        for (const timer of this.lateBondageModeTimers.values()) clearTimeout(timer);
        this.lateBondageModeTimers.clear();
        this.awaitingLatePrizeConsent.clear();
        for (const timer of this.latePrizeConsentTimers.values()) clearTimeout(timer);
        this.latePrizeConsentTimers.clear();

        this.isTeamMode = false;
        this.teamSize = 2;
        this.teamRoster = { 1: [], 2: [] };
        this.awaitingTeamSizeReply = false;
        this.clearTeamParityVote();

        this.bot.sendChat(`Game reset! Type /bot join to start a new game. 🎲`);
    }

    // ============================================================
    // GRACEFUL UPDATE / REBOOT
    // ============================================================

    // Posts player_updates.txt to the room if it exists. Called when a lobby
    // first opens so players see what's new before a game starts. The file is
    // NOT consumed — it stays until an admin removes it.
    private announcePlayerUpdates(): void {
        const updatesPath = path.join(__dirname, "..", "player_updates.txt");
        if (!fs.existsSync(updatesPath)) return;
        try {
            const content = fs.readFileSync(updatesPath, "utf8").trim();
            if (content) {
                this.bot.sendChat(content);
            }
        } catch (err) {
            log(`Failed to read player_updates.txt: ${err}`);
        }
    }

    private checkPendingUpdate(): boolean {
        // Already announced and waiting on the 2s exit — don't announce twice
        // if another idle check lands in that window.
        if (this.updateRestartPending) return true;

        const current = readPendingUpdate();
        if (!current) return false;
        if (current.version === getSeenVersion()) return false;

        // If any players still have active locks, skip the update this cycle.
        // BC timer locks will self-release without the bot, but we want to stay
        // online to answer !free requests and handle lock-release confirmations.
        const now = Date.now();
        const lockedPlayers = [...this.activeLockEndTimes.entries()]
            .filter(([, endTime]) => endTime > now);
        if (lockedPlayers.length > 0) {
            const maxEnd = Math.max(...lockedPlayers.map(([, t]) => t));
            const minutesLeft = Math.ceil((maxEnd - now) / 60000);
            log(`Pending update skipped — ${lockedPlayers.length} player(s) still locked (up to ${minutesLeft} min remaining). Will retry when idle.`);
            return false;
        }

        // Only the headline goes to room chat. Using `note` (headline + full
        // detail) put the whole update in one message, which BC silently drops
        // once it passes ~900 characters — so a long update announced nothing
        // at all. The detail is what !changelog is for.
        const headline = current.headline;
        const message = headline
            ? `⚙️ Update incoming (${headline}) — StripDiceBot will be right back!`
            : `⚙️ Update incoming — StripDiceBot will be right back!`;

        this.bot.sendChat(message);
        log(`Pending update detected (version ${current.version})${headline ? ` (${headline})` : ""}. Restarting...`);

        // Deliberately does NOT mark the version seen. index.ts marks it on the
        // way back up, and that same comparison is what records the changelog
        // entry and posts the headline. Marking it here made the restarted
        // process think it had already handled the update, so the changelog
        // entry and the announcement were both silently skipped — which is why
        // the 2026-07-29 update never appeared in changelog.json despite the
        // seen-marker naming it. An in-memory flag prevents a double
        // announcement during the 2s exit window instead.
        this.updateRestartPending = true;

        setTimeout(() => {
            process.exit(0);
        }, 2000);

        return true;
    }

    // startDelay lets callers stagger removal across multiple players so their
    // slot-removal emits don't all flood the server at once.
    public removeAllItems(memberNumber: number, startDelay: number = 0): void {
        REMOVAL_SLOTS.forEach((group, index) => {
            setTimeout(() => {
                this.removeSlotVerified(memberNumber, group);
            }, startDelay + index * REMOVAL_SLOT_DELAY_MS);
        });
    }

    // Removes whatever is in a slot, unlocking it first if needed, then
    // re-checks the cached item state and retries until the slot is clear.
    private removeSlotVerified(memberNumber: number, group: string, attempt: number = 1): void {
        if (attempt > 1) this.bot.tellEcho(memberNumber);   // in case it came back because their Echo never heard it
        const current = this.itemStateCache.get(`${memberNumber}:${group}`);

        if (current?.Property?.LockedBy) {
            this.bot.applyItem(memberNumber, group, current.Name, current.Color, cleanDecodedProperty(current.Property));
            setTimeout(() => this.bot.removeItem(memberNumber, group), REMOVAL_UNLOCK_GAP_MS);
        } else {
            this.bot.removeItem(memberNumber, group);
        }

        setTimeout(() => {
            const after = this.itemStateCache.get(`${memberNumber}:${group}`);
            if (!after?.Name) return;

            if (attempt < MAX_REMOVAL_ATTEMPTS) {
                this.removeSlotVerified(memberNumber, group, attempt + 1);
            } else {
                log(`REMOVAL_FAILED: memberNumber=${memberNumber} group=${group} after ${MAX_REMOVAL_ATTEMPTS} attempts`);
                this.bot.whisper(memberNumber,
                    `⚠️ I wasn't able to remove your ${after.Name} automatically. You may need to remove it manually or ask someone to help.`
                );
            }
        }, REMOVAL_RETRY_DELAY_MS);
    }

    // !safeword / !free - removes every restraint from a player, verifying
    // each slot actually cleared and retrying with backoff so a dropped
    // removal emit doesn't leave the player stuck.
    private removeAllItemsSafeword(memberNumber: number, name: string, callerMemberNumber: number): void {
        REMOVAL_SLOTS.forEach((group, index) => {
            setTimeout(() => {
                this.removeItemSafewordVerified(memberNumber, name, group, callerMemberNumber);
            }, index * REMOVAL_SLOT_DELAY_MS);
        });
    }

    private removeItemSafewordVerified(
        memberNumber: number,
        name: string,
        group: string,
        callerMemberNumber: number,
        attempt: number = 1
    ): void {
        const current = this.itemStateCache.get(`${memberNumber}:${group}`);
        if (!current?.Name) return;
        if (attempt > 1) this.bot.tellEcho(memberNumber);

        if (current.Property?.LockedBy) {
            this.bot.applyItem(memberNumber, group, current.Name, current.Color, cleanDecodedProperty(current.Property));
            setTimeout(() => this.bot.removeItem(memberNumber, group), REMOVAL_UNLOCK_GAP_MS);
        } else {
            this.bot.removeItem(memberNumber, group);
        }

        setTimeout(() => {
            const after = this.itemStateCache.get(`${memberNumber}:${group}`);
            const stillOn = !!after?.Name && !!after?.Property?.LockedBy;
            if (!stillOn) return;

            if (attempt <= SAFEWORD_RETRY_DELAYS_MS.length) {
                log(`SAFEWORD RETRY: ${name} item ${group} still present after removal attempt ${attempt}`);
                setTimeout(() => {
                    this.removeItemSafewordVerified(memberNumber, name, group, callerMemberNumber, attempt + 1);
                }, SAFEWORD_RETRY_DELAYS_MS[attempt - 1]);
            } else {
                log(`SAFEWORD REMOVAL FAILED: ${name} (#${memberNumber}) item ${group} still present after 3 retries`);
                this.bot.whisper(callerMemberNumber,
                    `⚠️ Could not remove ${after?.Name} from ${name} after 3 attempts — you may need to remove it manually.`
                );
            }
        }, SAFEWORD_VERIFY_DELAY_MS);
    }

    // ============================================================
    // TURN TIMER
    // ============================================================

    private startTurnTimer(ms?: number): void {
        this.clearTurnTimer();
        const player = this.getCurrentPlayer();
        if (!player) return;

        const bonus = this.pendingTurnTimerBonusMs;
        this.pendingTurnTimerBonusMs = 0;
        const timeout = (ms ?? 35000) + bonus; // Default roll-turn window, +5s over the original 30s
        this.turnTimer = setTimeout(() => {
            if (this.state === GameState.WaitingRemove) {
                this.handleRemoveTimeout(player);
            } else {
                this.handleTurnTimeout(player);
            }
        }, timeout);
    }

    private clearTurnTimer(): void {
        if (this.turnTimer) {
            clearTimeout(this.turnTimer);
            this.turnTimer = null;
        }
    }

    private handleRemoveTimeout(player: Player): void {
        if (player.pendingRemovalKick) {
            // Back for their next turn and still no response — remove them.
            this.kickForFailedRemoval(player);
        } else if (player.removalWarned) {
            // Second window (15s) also expired — skip to next player.
            player.removalWarned = false;
            player.pendingRemovalKick = true;
            this.bot.whisper(player.memberNumber,
                `Skipping your turn — open your wardrobe and remove the item or type /bot removed before your next roll.`
            );
            this.advanceTurn();
        } else {
            // First window (20s) expired — send a visible reminder and give 15 more seconds.
            player.removalWarned = true;
            this.bot.sendChat(`⏰ ${player.name}, you still need to remove your item! 15 seconds or your turn is skipped.`);
            this.startTurnTimer(15000);
        }
    }

    private kickForFailedRemoval(player: Player): void {
        this.bot.sendChat(`❌ ${player.name} didn't remove their item and has been removed from the game.`);

        this.secondChanceQueue = this.secondChanceQueue.filter(sc => sc.memberNumber !== player.memberNumber);
        const removedIndex = this.turnOrder.indexOf(player.memberNumber);
        this.players.delete(player.memberNumber);
        this.turnOrder = this.turnOrder.filter(n => n !== player.memberNumber);

        if (this.players.size === 0) {
            this.bot.sendChat(`No players remaining. Resetting.`);
            this.resetGame();
            return;
        }

        if (removedIndex !== -1 && removedIndex < this.currentTurnIndex) {
            this.currentTurnIndex--;
        }
        if (this.currentTurnIndex >= this.turnOrder.length) {
            this.currentTurnIndex = 0;
        }

        if (!this.checkGameEndCondition()) {
            this.resolveCurrentTurn();
        }
    }

    private handleTurnTimeout(player: Player): void {
        // Silent skip: queue a second chance for end-of-round.
        player.missedTurnPending = true;
        this.secondChanceQueue.push({ memberNumber: player.memberNumber, countdown: this.turnOrder.length });
        this.advanceTurn();
    }

    private fireSecondChance(memberNumber: number): void {
        const player = this.players.get(memberNumber);
        if (!player) {
            this.resolveCurrentTurn();
            return;
        }
        this.activeSecondChance = memberNumber;
        this.state = GameState.Rolling;
        this.bot.whisper(memberNumber,
            `⚠️ You missed your turn! This is your second chance — type /bot roll now (${SECOND_CHANCE_TIMER_MS / 1000}s).`
        );
        this.secondChanceTimer = setTimeout(() => {
            this.handleSecondChanceTimeout(memberNumber);
        }, SECOND_CHANCE_TIMER_MS);
    }

    private handleSecondChanceTimeout(memberNumber: number): void {
        this.secondChanceTimer = null;
        this.activeSecondChance = null;
        const player = this.players.get(memberNumber);
        if (player) {
            player.missedTurnPending = false;
            player.missedSecondChance = true;
        }
        this.resolveCurrentTurn();
    }

    private handleSecondChanceRoll(memberNumber: number, name: string): void {
        this.clearSecondChanceTimer();
        this.activeSecondChance = null;

        const player = this.players.get(memberNumber);
        if (!player) {
            this.resolveCurrentTurn();
            return;
        }
        player.missedTurnPending = false;

        let roll: number;
        if (this.debugNextRoll !== null) {
            roll = this.debugNextRoll;
            this.debugNextRoll = null;
        } else {
            roll = Math.floor(Math.random() * this.currentDiceMax) + 1;
        }
        this.bot.sendChat(`🎲 ${name} catches up on their missed turn — D${this.currentDiceMax}... and gets ${roll}!`);

        const isD100 = this.currentDiceMax === STARTING_DICE_MAX;
        this.emitBonusRollCommentary(roll, this.currentDiceMax);

        if (this.isPickALoserGame()) {
            this.continuePickALoserRoll(player, roll, isD100, () => this.resolveCurrentTurn());
            return;
        }

        if (isD100 && roll === 100) {
            player.freePass = true;
            this.bot.sendChat(`🎟️ ${name} rolled 100 — free pass! They can skip their next required roll.`);
            this.resolveCurrentTurn();
            return;
        }

        if (isD100 && roll === 1) {
            this.handleDoublePenalty(player);
            return;
        }

        if (roll === 1) {
            this.handleLoss(player);
            return;
        }

        this.currentDiceMax = roll;
        this.resolveCurrentTurn();
    }

    private clearSecondChanceTimer(): void {
        if (this.secondChanceTimer) {
            clearTimeout(this.secondChanceTimer);
            this.secondChanceTimer = null;
        }
    }

    // ============================================================
    // MID-GAME JOIN PAUSE
    // ============================================================

    // Called right before the next turn would start. If a mid-game joiner is
    // still waiting to get into rotation, pauses the game for them instead of
    // starting the next turn. Returns true if a pause was started (caller
    // should not proceed); onResume is invoked once the pause ends.
    private maybeStartJoinPause(onResume: () => void): boolean {
        while (this.pendingJoinPauses.length > 0) {
            const joiner = this.pendingJoinPauses.shift()!;
            const player = this.players.get(joiner.memberNumber);
            if (!player || !player.midGameJoin) continue; // already in rotation, or left
            this.beginJoinPause(joiner, onResume);
            return true;
        }
        return false;
    }

    // Starts the single shared pause window. Any other joiners already queued
    // in pendingJoinPauses are pulled into this same window (and share its
    // timer) instead of starting their own pauses later.
    private beginJoinPause(joiner: { memberNumber: number; name: string }, onResume: () => void): void {
        this.clearTurnTimer();
        this.joinPauseActive.clear();
        this.joinPauseJoined = [];
        this.pendingTurnResume = onResume;
        this.state = GameState.PausedForJoin;

        this.joinPauseActive.set(joiner.memberNumber, joiner.name);
        this.bot.sendChat(`⏸️ ${joiner.name} is joining — game paused for up to 60 seconds.`);
        this.sendJoinPauseInstructions(joiner.memberNumber);

        while (this.pendingJoinPauses.length > 0) {
            const extra = this.pendingJoinPauses.shift()!;
            const player = this.players.get(extra.memberNumber);
            if (!player || !player.midGameJoin) continue;
            this.joinPauseActive.set(extra.memberNumber, extra.name);
            this.sendJoinPauseInstructions(extra.memberNumber);
        }

        this.joinPauseTimer = setTimeout(() => this.handleJoinPauseTimeout(), JOIN_PAUSE_TIMEOUT_MS);
    }

    private sendJoinPauseInstructions(memberNumber: number): void {
        this.bot.whisper(memberNumber,
            `⏸️ The game is paused for you to get set up (up to 60 seconds). The dice is currently down to D${this.currentDiceMax}. ` +
            `Finish declaring your outfit (/bot wearing / /bot naked) and type /bot ready to join this round's rotation — ` +
            `if the pause ends before you're ready, you'll join the rotation as soon as you are.`
        );
    }

    private handleJoinPauseTimeout(): void {
        if (this.state !== GameState.PausedForJoin) return;
        this.joinPauseTimer = null;
        this.resumeFromJoinPause();
    }

    // Ends the join pause window and resumes the turn it interrupted, announcing
    // which joiners made it into the rotation and which didn't.
    private resumeFromJoinPause(): void {
        if (this.joinPauseTimer) {
            clearTimeout(this.joinPauseTimer);
            this.joinPauseTimer = null;
        }

        const notCompleted = [...this.joinPauseActive.values()];
        this.joinPauseActive.clear();

        const joined = this.joinPauseJoined.map(j => j.name);
        this.joinPauseJoined = [];

        this.bot.sendChat(this.buildJoinPauseResumeMessage(joined, notCompleted));

        const resume = this.pendingTurnResume;
        this.pendingTurnResume = null;
        if (resume) resume();
    }

    private buildJoinPauseResumeMessage(joined: string[], notCompleted: string[]): string {
        const joinedList = this.formatNameList(joined);
        const notCompletedList = this.formatNameList(notCompleted);

        if (joined.length > 0 && notCompleted.length === 0) {
            return `Game resuming — ${joinedList} ${joined.length === 1 ? "has" : "have"} joined the rotation!`;
        }
        if (joined.length > 0 && notCompleted.length > 0) {
            return `Game resuming — ${joinedList} joined, ${notCompletedList} did not complete in time and will be able to join next round.`;
        }
        if (notCompleted.length > 0) {
            return `Game resuming — ${notCompletedList} did not complete in time and will be able to join next round.`;
        }
        return `Game resuming.`;
    }

    // Joins names as "A", "A and B", or "A, B and C".
    private formatNameList(names: string[]): string {
        if (names.length <= 1) return names[0] ?? "";
        return `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`;
    }

    // ============================================================
    // HELPERS
    // ============================================================

    private getCurrentPlayer(): Player | undefined {
        if (this.turnOrder.length === 0) return undefined;
        const memberNumber = this.turnOrder[this.currentTurnIndex];
        return this.players.get(memberNumber);
    }

    // GameHost: the multiplayer game's outfit memory, shared with solo and
    // tournament games so a player only declares their outfit once per session
    // whichever mode they're in.
    public getLastClothing(memberNumber: number): string[] | undefined {
        const last = this.lastClothing.get(memberNumber);
        return last && last.length > 0 ? [...last] : undefined;
    }

    public setLastClothing(memberNumber: number, clothing: string[]): void {
        if (clothing.length === 0) return;
        this.lastClothing.set(memberNumber, [...clothing]);
        // Players who agreed to saving keep their outfit across restarts.
        const saved = this.savedSettingsFor(memberNumber);
        if (saved) {
            saved.clothing = [...clothing];
            saved.clothingPath = this.resolveClothingPath(memberNumber);
            saved.updatedAt = centralTimestamp();
            this.storage.savePlayerSettings(this.playerSettings);
        }
    }

    // ============================================================
    // SAVED SETTINGS (player_settings.json)
    // ============================================================
    // Asked once, after a player's first finished multiplayer game: "may I
    // save your answers?" With a yes, /bot join shows them and one SAME
    // joins with them (question 1), then the outfit is offered (question 2).
    // Team games don't use them; solo games reuse the saved outfit.

    private loadPlayerSettings(): void {
        this.playerSettings = this.storage.loadPlayerSettings();
        for (const [key, entry] of Object.entries(this.playerSettings)) {
            if (!entry.saveAllowed) continue;
            const mn = Number(key);
            if (entry.clothing && entry.clothing.length > 0) this.lastClothing.set(mn, [...entry.clothing]);
            if (entry.clothingPath) this.clothingPathOverrides.set(mn, entry.clothingPath);
            if (entry.soloSensitiveOK !== undefined) this.soloSensitiveOK.set(mn, entry.soloSensitiveOK);
        }
    }

    // GameHost: solo "sensitive items OK?" — session memory, saved with
    // permission.
    public getSoloSensitiveOK(memberNumber: number): boolean | undefined {
        return this.soloSensitiveOK.get(memberNumber);
    }

    public setSoloSensitiveOK(memberNumber: number, ok: boolean): void {
        this.soloSensitiveOK.set(memberNumber, ok);
        const saved = this.savedSettingsFor(memberNumber);
        if (saved) {
            saved.soloSensitiveOK = ok;
            saved.updatedAt = centralTimestamp();
            this.storage.savePlayerSettings(this.playerSettings);
        }
    }

    private handleSettingsSensitive(memberNumber: number, ok: boolean): void {
        this.setSoloSensitiveOK(memberNumber, ok);
        logGameEvent(`[SoloSensitive] #${memberNumber} set to ${ok ? "yes" : "no"} via /bot settings`);
        this.bot.whisper(memberNumber, ok
            ? "Done — solo bondage may include sensitive items (nipple clamps, chastity, tail plugs)."
            : "Done — solo bondage leaves sensitive items out.");
    }

    // The player's saved settings, or null if nothing is saved for them
    // (never asked, or they said no).
    private savedSettingsFor(memberNumber: number): SavedSettings | null {
        const entry = this.playerSettings[String(memberNumber)];
        return entry?.saveAllowed ? entry : null;
    }

    // Enough to skip every pre-game question: toys, prize, outfit-or-pick,
    // and (for pick) the areas allowed.
    private hasCompleteSettings(s: SavedSettings): boolean {
        if (s.toysConsent === undefined || s.prizeConsent === undefined || !s.bondageMode) return false;
        return s.bondageMode !== "player-pick" || Array.isArray(s.allowedSlots);
    }

    private describeSettings(s: SavedSettings, includeOutfit: boolean = true): string {
        const lines: string[] = [];
        if (s.toysConsent !== undefined) lines.push(`• Toys from the winner: ${s.toysConsent ? "OK" : "no toys"}`);
        if (s.prizeConsent !== undefined) lines.push(`• Be a prize if you lose: ${s.prizeConsent ? "yes" : "no"}`);
        if (s.bondageMode === "player-pick") {
            const areas = PICK_SLOTS.filter(p => (s.allowedSlots ?? []).includes(p.group)).map(p => p.display);
            lines.push(`• Restraints: picked by the other players`);
            lines.push(`• Areas allowed: ${areas.length > 0 ? areas.join(", ") : "none"}`);
        } else if (s.bondageMode === "outfit") {
            lines.push(`• Restraints: one of my preset outfits`);
        }
        if (includeOutfit && s.clothing && s.clothing.length > 0) lines.push(`• Outfit: ${s.clothing.join(", ")}`);
        return lines.join("\n");
    }

    // This game's answers for one player, ready to save.
    private snapshotSettings(player: Player): SavedSettings {
        const s: SavedSettings = { name: player.name, saveAllowed: true, updatedAt: centralTimestamp() };
        if (player.toysConsent !== null) s.toysConsent = player.toysConsent;
        if (player.prizeConsent !== null) s.prizeConsent = player.prizeConsent;
        if (player.bondageMode) s.bondageMode = player.bondageMode;
        if (player.bondageMode === "player-pick") s.allowedSlots = [...player.allowedSlots];
        const clothing = this.lastClothing.get(player.memberNumber);
        if (clothing && clothing.length > 0) s.clothing = [...clothing];
        s.clothingPath = this.resolveClothingPath(player.memberNumber);
        const solo = this.soloSensitiveOK.get(player.memberNumber);
        if (solo !== undefined) s.soloSensitiveOK = solo;
        return s;
    }

    // End of a finished (non-team) game: update the settings of players who
    // agreed to saving; ask everyone not yet asked, a little later.
    private rememberSettingsAfterGame(): void {
        if (this.isTeamMode) return;
        let changed = false;
        for (const player of this.players.values()) {
            const key = String(player.memberNumber);
            const entry = this.playerSettings[key];
            const snapshot = this.snapshotSettings(player);
            if (entry?.saveAllowed) {
                this.playerSettings[key] = { ...entry, ...snapshot };
                changed = true;
            } else if (!entry) {
                this.offerToSaveSettings(player.memberNumber, snapshot);
            }
        }
        if (changed) this.storage.savePlayerSettings(this.playerSettings);
    }

    private offerToSaveSettings(memberNumber: number, snapshot: SavedSettings): void {
        this.pendingSaveOffers.set(memberNumber, { snapshot, expiresAt: Date.now() + SAVE_SETTINGS_ASK_DELAY_MS + SAVE_SETTINGS_OFFER_TTL_MS });
        setTimeout(() => {
            if (!this.pendingSaveOffers.has(memberNumber) || !this.roomMembers.has(memberNumber)) return;
            this.bot.whisper(memberNumber,
                `💾 Want me to remember your answers for next time? Then /bot join just shows them, and one SAME gets you in.\n` +
                `💾 SAVE — remember them\n` +
                `🚫 NO SAVE — ask me fresh every game\n` +
                `You can change your mind anytime with /bot settings.`
            );
            logGameEvent(`[Settings] Asked #${memberNumber} whether to save their settings`);
        }, SAVE_SETTINGS_ASK_DELAY_MS);
    }

    // Answer to "remember your answers?". A plain yes/no counts only when
    // allowYesNo (whispers, after every other yes/no question had its turn);
    // out loud it takes the SAVE / NO SAVE words, so a cheer isn't a yes.
    private tryHandleSaveOffer(memberNumber: number, name: string, msg: string, allowYesNo: boolean): boolean {
        const offer = this.pendingSaveOffers.get(memberNumber);
        if (!offer) return false;
        if (Date.now() > offer.expiresAt) {
            this.pendingSaveOffers.delete(memberNumber);
            return false;
        }
        const reply = msg.replace(/[^a-z ]/g, " ").replace(/\s+/g, " ").trim();
        let agreed: boolean | null = null;
        if (/^(yes )?(save|save them|save please|please save)$/.test(reply)) agreed = true;
        else if (/^(no save|nosave|don t save|dont save|do not save|no saving)$/.test(reply)) agreed = false;
        else if (allowYesNo) agreed = this.parseYesNo(reply);
        if (agreed === null) return false;

        this.pendingSaveOffers.delete(memberNumber);
        if (agreed) {
            this.playerSettings[String(memberNumber)] = { ...offer.snapshot, name, saveAllowed: true, updatedAt: centralTimestamp() };
            this.bot.whisper(memberNumber,
                `Saved! 💾 Next time you /bot join I'll show you:\n${this.describeSettings(offer.snapshot)}\n` +
                `/bot settings shows them anytime; /bot settings forget wipes them.`
            );
        } else {
            this.playerSettings[String(memberNumber)] = { name, saveAllowed: false, updatedAt: centralTimestamp() };
            this.bot.whisper(memberNumber, "No problem — I won't save anything. (If you change your mind: /bot settings save.)");
        }
        logGameEvent(`[Settings] ${name} (#${memberNumber}) ${agreed ? "agreed to" : "declined"} saving settings`);
        this.storage.savePlayerSettings(this.playerSettings);
        return true;
    }

    private handleSettingsShow(memberNumber: number): void {
        const saved = this.savedSettingsFor(memberNumber);
        const solo = this.soloSensitiveOK.get(memberNumber);
        const soloLine = solo === undefined ? "" :
            `\nSolo: sensitive items ${solo ? "allowed" : "left out"} (/bot settings sensitive ${solo ? "no" : "yes"} to change).`;
        if (!saved) {
            this.bot.whisper(memberNumber,
                "I don't have any settings saved for you. Type /bot settings save and I'll remember your answers after your next game." + soloLine);
            return;
        }
        const summary = this.describeSettings(saved) + soloLine;
        this.bot.whisper(memberNumber,
            `Your saved settings:\n${summary || "(nothing yet — they fill in after your next game)"}\n` +
            `They update after each game you finish. /bot settings forget wipes them.`
        );
    }

    private handleSettingsSave(memberNumber: number, name: string): void {
        const key = String(memberNumber);
        this.pendingSaveOffers.delete(memberNumber);
        if (this.playerSettings[key]?.saveAllowed) {
            this.bot.whisper(memberNumber, "Already on — your answers are saved after each game. /bot settings shows them.");
            return;
        }
        this.playerSettings[key] = { name, saveAllowed: true, updatedAt: centralTimestamp() };
        const solo = this.soloSensitiveOK.get(memberNumber);
        if (solo !== undefined) this.playerSettings[key].soloSensitiveOK = solo;
        this.storage.savePlayerSettings(this.playerSettings);
        logGameEvent(`[Settings] ${name} (#${memberNumber}) turned saving on`);
        this.bot.whisper(memberNumber, "Saving's on 💾 — I'll remember your answers after your next game.");
    }

    private handleSettingsForget(memberNumber: number, name: string): void {
        this.pendingSaveOffers.delete(memberNumber);
        this.playerSettings[String(memberNumber)] = { name, saveAllowed: false, updatedAt: centralTimestamp() };
        this.storage.savePlayerSettings(this.playerSettings);
        logGameEvent(`[Settings] ${name} (#${memberNumber}) wiped their saved settings`);
        this.bot.whisper(memberNumber, "Done — your saved settings are gone, and I won't save new ones. (/bot settings save turns it back on.)");
    }

    // GameHost: tournament ⇄ solo bridge. The two managers never import each
    // other; the game owns both and passes messages between them.
    public startTournamentGame(memberNumber: number, name: string, ctx: TournamentGameContext): string | null {
        return this.solo.startTournamentGame(memberNumber, name, ctx);
    }

    public reportTournamentGame(memberNumber: number, score: number, durationMs: number): void {
        this.tournament.recordGameResult(memberNumber, score, durationMs);
        // A finished game is also an activity tick — it may be the thing that
        // closes out a round whose deadline quietly passed.
        this.tournament.checkSchedule();
    }

    public tournamentPunishMs(memberNumber: number): number {
        return this.tournament.punishMsFor(memberNumber);
    }

    // GameHost: bind a player for tournament punishment. The final look is
    // still undecided (design_tournament.md), so this reuses the solo themed
    // bondage sets for now — one random theme, locked for the sentence. When
    // a dedicated tournament outfit exists, only this method changes.
    public applyTournamentPunishment(memberNumber: number, durationMs: number, password: string): void {
        const minutes = Math.max(1, Math.ceil(durationMs / 60000));
        this.solo.applyTournamentBondage(memberNumber, minutes, password);
    }

    // GameHost: free a player from tournament punishment. removeAllItems
    // already covers ItemNeck/ItemNeckRestraints, so the claim leash and any
    // collar the bot added come off with everything else.
    public releaseTournamentPunishment(memberNumber: number): void {
        this.removeAllItems(memberNumber);
    }

    // GameHost: leash a claimed prisoner. Same collar-then-leash sequence the
    // end-game prize path uses, on the same lock/password as the rest of their
    // punishment so it all releases together. Never overwrites an existing
    // collar — if they're already wearing one, the leash just attaches to it.
    public attachTournamentLeash(memberNumber: number, password: string, lockEndTime: number): void {
        const minutesLeft = Math.max(1, Math.ceil((lockEndTime - Date.now()) / 60000));
        const neckLockProperty = {
            Difficulty: 20, Effect: ["Lock"], LockedBy: "TimerPasswordPadlock",
            LockMemberNumber: this.bot.getMemberNumber(), LockMemberName: "GameBot",
            Password: password, Hint: `Tournament prisoner — released in ${minutesLeft} min`,
            LockSet: true, RemoveItem: true, ShowTimer: true, EnableRandomInput: false,
            MemberNumberList: [], RemoveTimer: lockEndTime,
        };

        const hasCollar = this.characterDataCache.get(memberNumber)?.Appearance
            ?.some((item: any) => item?.Group === "ItemNeck" && item?.Name);

        let stagger = 0;
        if (!hasCollar) {
            setTimeout(() => {
                this.bot.applyItem(memberNumber, "ItemNeck", this.pickTopCollarName(), "Default", neckLockProperty);
            }, stagger * END_GAME_EMIT_STAGGER_MS);
            stagger++;
        }
        setTimeout(() => {
            this.bot.applyItem(memberNumber, "ItemNeckRestraints", "CollarLeash", "#808080", neckLockProperty);
        }, stagger * END_GAME_EMIT_STAGGER_MS);
    }

    // GameHost: is this member currently in the room? Out-of-room messaging is
    // whisper-if-present, beep-if-not (and beeps only reach online players).
    public isInRoom(memberNumber: number): boolean {
        return this.roomMembers.has(memberNumber);
    }

    // GameHost: everyone in the room except the bot itself.
    public getRoomMembers(): number[] {
        return [...this.roomMembers].filter(n => n !== this.bot.getMemberNumber());
    }

    public getNameFor(memberNumber: number): string | undefined {
        return this.players.get(memberNumber)?.name ?? this.nameCache.get(memberNumber);
    }

    public getPlayerName(memberNumber: number): string {
        return this.getNameFor(memberNumber) ?? `Player #${memberNumber}`;
    }

    // "[Team 1] " prefix for chat announcements in team mode; empty string otherwise.
    private teamLabel(player: Player): string {
        if (!this.isTeamMode || player.teamId === null) return "";
        return `[Team ${player.teamId}] `;
    }

    private getBondageOutfitName(outfit: BondageOutfit): string {
        return outfit.name;
    }

    // TODO: Once a moderation/selection process exists, mix player-submitted
    // outfits from outfit_suggestions.json (see loadOutfitSuggestions) into
    // the eligible pool below.
    //
    // Players who have set their pronouns to HeHim get outfits without
    // breast-targeted items (e.g. a chastity bra), falling back to the full
    // pool if no such outfit is defined.
    public getEligibleOutfits(memberNumber: number): BondageOutfit[] {
        if (this.pronounsCache.get(memberNumber) === "HeHim") {
            const maleFriendly = BONDAGE_OUTFITS.filter(o => !o.items.some(i => i.group === "ItemBreast"));
            if (maleFriendly.length > 0) return maleFriendly;
        }
        return BONDAGE_OUTFITS;
    }

    private shuffleArray<T>(array: T[]): void {
        for (let i = array.length - 1; i > 0; i--) {
            const j = Math.floor(Math.random() * (i + 1));
            [array[i], array[j]] = [array[j], array[i]];
        }
    }
}