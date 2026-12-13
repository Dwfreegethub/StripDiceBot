// ============================================================
// GAME CONSTANTS - every tuning knob in one place. Values only;
// no I/O and no game logic. Depends only on types.ts.
// ============================================================
import { FeedbackItemStatus } from "./types";

export const GAME_LOG_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;

// How many past updates changelog.json keeps, and how many of those !changelog
// whispers back. Showing fewer than we keep means a player returning after a
// long absence gets the recent highlights rather than a wall of history.
export const CHANGELOG_MAX_ENTRIES = 40;
export const CHANGELOG_ENTRIES_SHOWN = 5;

// The player wiki, linked from the welcome whisper and !about.
export const WIKI_URL = "https://github.com/Dwfreegethub/StripDiceBot/wiki";

// The news lines at the end of every welcome whisper. Keep them current: a
// banner that sits unchanged for months stops being read (the old "Missy has
// been hypnotized" line ran from August to November). Set to [] when there is
// nothing to say.
export const WELCOME_NEWS: string[] = [
    `👉 NEW: Pick-a-loser! Start a game with /bot join and choose it: roll a 1 and YOU pick who loses. They strip, and they roll first next round. Roll 100 on the D100 and nobody can pick you next time.`,
    `🔢 Menus are numbered now: answer with the number or the word.`,
    `✨ Every rule, explained: ${WIKI_URL} (or just type /bot help).`,
];

// The line under the room's name in Bondage Club's room list. Sent when the
// room is created and on every restart (makeRoomPublic). BC allows 300
// characters, but the list shows only about the first 90.
export const ROOM_DESCRIPTION = "Strip Dice 🎲 NEW: Pick-a-loser! Roll a 1 and YOU pick who loses. Type /bot join to play!";

// ============================================================
// TEST MODE - set to false for production
// ============================================================
export const TEST_MODE = false;
export const TEST_PASSWORD = "TEST1234";
export const DEFAULT_LOCK_MINUTES = 10;
export const JOIN_CONFIRMATION_WINDOW_MS = 60 * 1000;
export const STARTING_DICE_MAX = 100;

// How long a missed player has to roll during their end-of-round second chance.
export const SECOND_CHANCE_TIMER_MS = 30 * 1000;

// Pick-a-loser games: how long the player who rolled the 1 has to choose who
// loses before the dice choose at random.
export const LOSER_PICK_TIMEOUT_MS = 30 * 1000;

// How long the player starting a game has to answer "Normal or Pick-a-loser?"
// before it goes ahead as a normal game.
export const GAME_MODE_CHOICE_TIMEOUT_MS = 60 * 1000;

// How long a mid-game join pause can run before the game resumes without the
// joining player (they can still join the rotation later via !ready).
export const JOIN_PAUSE_TIMEOUT_MS = 60 * 1000;

// Minimum time a player who left mid-game gets before they're actually
// removed, even if their 2-round skip allowance runs out sooner (e.g. other
// players resolve their turns quickly).
export const MIN_RETURN_WINDOW_MS = 90 * 1000;

// How long players get to answer the pre-game toys consent question (or a
// late joiner has to answer the same question) before being treated as "no".
export const TOYS_CONSENT_TIMEOUT_MS = 60 * 1000;

// How long after a finished game a first-time player is asked whether their
// answers may be saved for next time — late enough to clear the lock-time
// vote and the locks-OK check, which also take yes/no.
export const SAVE_SETTINGS_ASK_DELAY_MS = 3 * 60 * 1000;

// How long that "save your answers?" question stays answerable.
export const SAVE_SETTINGS_OFFER_TTL_MS = 30 * 60 * 1000;

// How long an admin has to confirm a proxied !feedback (submitted on behalf
// of another room member) before it's auto-cancelled.
export const ADMIN_FEEDBACK_PROXY_TIMEOUT_MS = 60 * 1000;

// ============================================================
// SOLO GAME MODE
// ============================================================
export const SOLO_BRACKET_MIN = 3;
export const SOLO_BRACKET_MAX = 7; // 7 = FEMALE_CLOTHING_SLOTS.length (the longer of the two clothing paths — see below); male path (6 items) just never fills bracket 7
export const SOLO_DEFAULT_TARGET = 8; // Used when no daily record exists yet for a bracket
export const SOLO_BASE_PENALTY_MINUTES = 10;
export const SOLO_DICE_MAX = 100;
export const SOLO_INACTIVITY_TIMEOUT_MS = 3 * 60 * 1000;
// How long to wait for the player to close their Wardrobe (detected via
// handleWardrobe) before nudging them with the !removed fallback.
export const SOLO_REMOVAL_REMINDER_MS = 60 * 1000;
// Brief pause after wardrobe-close before applying the end-of-game bondage penalty.
export const SOLO_BONDAGE_DELAY_MS = 10 * 1000;

// ============================================================
// ITEM REMOVAL - end-of-game bondage cleanup
// ============================================================
export const REMOVAL_SLOTS = [
    "ItemFeet",
    "ItemBoots",
    "ItemLegs",
    "ItemPelvis",
    "ItemBreast",
    "ItemTorso",
    "ItemTorso2",
    "ItemArms",
    "ItemHands",
    "ItemNeck",
    "ItemNeckRestraints",
    "ItemMouth",
    "ItemMouth2",
    "ItemMouth3",
    "ItemHead",
    "ItemHood",
    "ItemNipples",
];
export const REMOVAL_SLOT_DELAY_MS = 1000; // Stagger between each slot's removal attempt
export const REMOVAL_UNLOCK_GAP_MS = 750; // Gap between unlocking an item and removing it
export const REMOVAL_RETRY_DELAY_MS = 1000;
export const MAX_REMOVAL_ATTEMPTS = 5;

// ============================================================
// SAFEWORD / !free - retry logic for removing locked bondage items
// ============================================================
export const SAFEWORD_VERIFY_DELAY_MS = 500; // Delay before checking if a removal landed
export const SAFEWORD_RETRY_DELAYS_MS = [500, 1000, 1500];

// ============================================================
// END-GAME LOCK VERIFICATION - confirm the 10-minute timer refresh landed
// ============================================================
export const LOCK_VERIFY_DELAY_MS = 1500;
export const MAX_END_GAME_LOCK_RETRIES = 2;

// ============================================================
// END-GAME LOCK BURST PACING - every emit in the end-game burst (winner's
// item removal + each bound player's lock application) shares one staggered
// timeline so the combined burst stays well under the BC server's per-second
// rate limit. Baseline ~125ms (~8/sec, 40% of the 20/sec limit) x1.5 safety
// margin.
// ============================================================
export const END_GAME_EMIT_STAGGER_MS = 1000;

// Pause between games so players have time to confirm their end-game locks
// released/applied correctly before the next bondage phase begins.
export const GAME_COOLDOWN_MS = 5 * 60 * 1000;

// ============================================================
// CLOTHING SLOTS - ordered loss sequence
//
// Two parallel slot lists, chosen per-player via ClothingPath (see
// detectClothingPath() in game.ts, driven by the BC Pronouns appearance
// item — HeHim -> male, everything else -> female, the existing default).
// The removal/scoring logic (player.clothing, clothingRemoved, etc.) is
// already fully generic over whatever list a player ends up with, so
// adding the male list required no changes there — only the declaration
// flow (handleWearing/askClothingQuestion in game.ts, and soloGame.ts's
// parallel copy) needed to become path-aware.
// ============================================================
export type ClothingPath = "male" | "female";

export const FEMALE_CLOTHING_SLOTS = ["shoes", "socks", "jacket", "top", "bottom", "bra", "panties"];
export const MALE_CLOTHING_SLOTS = ["shoes", "socks", "jacket", "shirt", "pants", "underwear"];

export function clothingSlotsFor(path: ClothingPath): string[] {
    return path === "male" ? MALE_CLOTHING_SLOTS : FEMALE_CLOTHING_SLOTS;
}

export const FEMALE_CLOTHING_ALIASES: Record<string, string> = {
    // jacket
    "coat": "jacket", "cardigan": "jacket", "blazer": "jacket",
    // top
    "shirt": "top", "tshirt": "top", "t-shirt": "top", "blouse": "top",
    "tank": "top", "tanktop": "top", "tank-top": "top", "sweater": "top",
    "hoodie": "top", "dress": "top", "corset": "top",
    // bottom
    "shorts": "bottom", "pants": "bottom", "jeans": "bottom", "skirt": "bottom",
    "leggings": "bottom", "trousers": "bottom",
    // shoes
    "shoe": "shoes", "heels": "shoes", "boots": "shoes", "sneakers": "shoes",
    "sandals": "shoes", "flats": "shoes",
    // socks
    "sock": "socks", "stockings": "socks", "tights": "socks",
    // bra
    "bikini": "bra", "bralette": "bra",
    // panties
    "underwear": "panties", "thong": "panties", "panty": "panties",
    "knickers": "panties", "briefs": "panties",
};

export const MALE_CLOTHING_ALIASES: Record<string, string> = {
    // jacket
    "coat": "jacket", "cardigan": "jacket", "blazer": "jacket",
    // shirt
    "top": "shirt", "tshirt": "shirt", "t-shirt": "shirt", "tee": "shirt",
    "tank": "shirt", "tanktop": "shirt", "tank-top": "shirt", "sweater": "shirt",
    "hoodie": "shirt", "polo": "shirt",
    // pants
    "bottom": "pants", "shorts": "pants", "jeans": "pants", "trousers": "pants",
    // shoes
    "shoe": "shoes", "boots": "shoes", "sneakers": "shoes", "sandals": "shoes",
    // socks
    "sock": "socks", "stockings": "socks", "tights": "socks",
    // underwear (bra/panties fold into the single male "underwear" slot too,
    // so declaring either still works rather than being silently rejected)
    "boxers": "underwear", "briefs": "underwear", "boxer-briefs": "underwear",
    "trunks": "underwear", "bra": "underwear", "panties": "underwear",
};

export function clothingAliasesFor(path: ClothingPath): Record<string, string> {
    return path === "male" ? MALE_CLOTHING_ALIASES : FEMALE_CLOTHING_ALIASES;
}

// ============================================================
// PLAYER-PICK BONDAGE MODE - a designated picker chooses items
// slot-by-slot from the BC catalog instead of a preset outfit.
// ============================================================

// Picker-facing display names mapped to BC item groups.
export const PICK_SLOTS: { display: string; group: string }[] = [
    { display: "Arms", group: "ItemArms" },
    { display: "Legs", group: "ItemLegs" },
    { display: "Feet", group: "ItemFeet" },
    { display: "Torso", group: "ItemTorso" },
    { display: "Torso (upper)", group: "ItemTorso2" },
    { display: "Hands", group: "ItemHands" },
    { display: "Head", group: "ItemHead" },
    { display: "Hood", group: "ItemHood" },
    { display: "Neck", group: "ItemNeck" },
    { display: "Mouth", group: "ItemMouth" },
    { display: "Boots", group: "ItemBoots" },
    { display: "Nipples", group: "ItemNipples" },
    { display: "Breast", group: "ItemBreast" },
    { display: "Pelvis", group: "ItemPelvis" },
];

// Consent tiers. Tier 1 is on by default; tier 2 requires explicit consent.
// Tier 3 (Vulva, Butt) additionally requires the higher-stakes game mode,
// which is not built yet — the constant exists as a code hook only.
export const TIER1_SLOT_GROUPS = [
    "ItemArms", "ItemLegs", "ItemFeet", "ItemTorso", "ItemTorso2",
    "ItemHands", "ItemHead", "ItemHood", "ItemNeck", "ItemMouth", "ItemBoots",
];
export const TIER2_SLOT_GROUPS = ["ItemNipples", "ItemBreast", "ItemPelvis"];
export const TIER3_SLOT_GROUPS = ["ItemVulva", "ItemButt"]; // code hook — not selectable yet

// Solo bondage leaves items in these groups out unless the player said
// sensitive items are OK (asked before each solo game, or saved).
export const SOLO_SENSITIVE_GROUPS = [
    ...TIER2_SLOT_GROUPS, ...TIER3_SLOT_GROUPS, "ItemNipplesPiercings", "ItemVulvaPiercings",
];

// ItemMouth2/ItemMouth3 are overflow layers of Mouth: used automatically when
// ItemMouth is already filled, never exposed as separate picker options.
export const MOUTH_OVERFLOW_GROUPS = ["ItemMouth", "ItemMouth2", "ItemMouth3"];

// Consent-answer token -> BC groups it grants. "torso" covers both layers.
export const CONSENT_TOKEN_GROUPS: Record<string, string[]> = {
    arms: ["ItemArms"],
    legs: ["ItemLegs"],
    feet: ["ItemFeet"],
    torso: ["ItemTorso", "ItemTorso2"],
    hands: ["ItemHands"],
    head: ["ItemHead"],
    hood: ["ItemHood"],
    neck: ["ItemNeck"],
    mouth: ["ItemMouth"],
    boots: ["ItemBoots"],
    nipples: ["ItemNipples"],
    breast: ["ItemBreast"],
    breasts: ["ItemBreast"],
    pelvis: ["ItemPelvis"],
};

// Game ends for a player-pick player once this many items are applied.
// 7 = median item count of the outfits in outfits.json (6/8/7/8/6).
export const DEFAULT_BONDAGE_ITEM_LIMIT = 7;
// How many popular items to list per slot (plus one random wildcard).
export const PICK_LIST_TOP_N = 9;
// Recently-added BC items (by asset codename) to spotlight: they're pinned to
// the top of their slot's pick list with a 🆕 marker regardless of usage, since
// players like trying new gear and a zero-usage item would otherwise never
// rank. Remove a codename here once it's no longer "new". Only affects display
// ordering — real usage stats are untouched.
export const NEW_ITEMS: ReadonlySet<string> = new Set<string>([
    "CybertechMask", // R130 — ItemHood/ItemHead
    "ModularVulvaPiercings", // R130 "Chastity Tunnel Piercings" — ItemVulvaPiercings (verified in-game 2026-07-19)
]);
// ============================================================
// BODY-FIT MARKING - a restraint whose body prerequisite fails still applies
// and still burns one of the player's 7 bondage slots, but draws nothing. The
// picker sees which items those are (they stay pickable — we mark, not filter).
// Requirements come from item_body_requirements.json; the tests behind them
// are BODY_PREREQ_TESTS in util.ts.
// ============================================================

// Shown beside an item that won't draw on the target. Keys are BC prerequisite
// names; anything unmapped falls back to the raw prerequisite name.
export const BODY_REQ_LABELS: Record<string, string> = {
    HasBreasts: "needs breasts",
    HasFlatChest: "needs a flat chest",
    HasVagina: "needs a vagina",
    HasPenis: "needs a penis",
};

// Shown beside a catalog entry that vanilla BC has no asset for (see
// BC_ITEM_UNKNOWN) — picking it wastes the turn entirely.
export const ITEM_UNKNOWN_LABEL = "not in this BC version";

// Separator placed above the first item in a pick list that won't draw.
// "{name}" is replaced with the target's name.
export const PICK_LIST_FIT_DIVIDER = "—— below here won't show on {name}'s body ——";

// Appended to a slot in the slot-choice list when NOTHING in that slot can
// draw on the target (e.g. Breast on a flat-chested character — all 12 items
// require breasts). Without this the picker burns their turn on a dead slot.
export const SLOT_NOTHING_FITS_MARKER = " ⚠ nothing shows on {name}";

// Minimum distinct areas a player-pick player must consent to (Mouth counts
// as one area even though it holds up to 3 gag layers).
export const MIN_CONSENT_AREAS = 6;
export const BONDAGE_MODE_TIMEOUT_MS = 60 * 1000;   // mode question window; unanswered = outfit
export const PICKER_RESPONSE_TIMEOUT_MS = 60 * 1000; // picker slot/item window; then bot picks randomly
export const VETO_TIMEOUT_MS = 30 * 1000;            // target's veto window; then auto-accept

// ============================================================
// ITEM SETTINGS LIBRARY - tuning for learned per-item configurations.
// ============================================================
export const MAX_SETTING_VARIANTS_PER_ITEM = 10; // keep the most popular N configs per item
// How to choose among learned settings when applying a picked item:
// "popular" = most-seen config (ties random); "random" = any learned config;
// "weighted" = random, biased by popularity.
export const ITEM_SETTING_STRATEGY: "popular" | "random" | "weighted" = "popular";

// ============================================================
// FEEDBACK STATUS LABELS
// ============================================================
export const FEEDBACK_STATUS_LABELS: Record<FeedbackItemStatus, string> = {
    pending: "⏳ Pending review",
    reviewing: "🔍 Reviewing",
    testing: "🧪 Testing",
    researching: "🔬 Researching — we're looking into this!",
    implemented: "✅ Implemented",
    declined: "❌ Declined",
    partly_implemented: "🔧 Partly implemented",
    // For compliments: "implemented" would read oddly next to "great game!".
    thanks: "💕 Thank you — that made our day!",
    // A bug we couldn't reproduce: neither fixed nor turned down.
    closed: "📁 Closed — we couldn't make it happen again. If it does, tell us with /bot feedback!",
};

// Statuses that count as "resolved" - shown to the submitter only once.
export const RESOLVED_FEEDBACK_STATUSES: ReadonlySet<FeedbackItemStatus> = new Set([
    "implemented",
    "declined",
    "partly_implemented",
    "thanks",
    "closed",
]);

// Statuses that are still "in progress" - covered by the single bundled
// "we're reviewing it" ack rather than a per-item whisper.
export const REVIEWING_FEEDBACK_STATUSES: ReadonlySet<FeedbackItemStatus> = new Set([
    "pending",
    "reviewing",
    "researching",
    "testing",
]);

// Every status !setstatus accepts. Must stay in step with FeedbackItemStatus:
// omitting one means an admin can't set it at all without hand-editing
// feedback_status.json (which is exactly how "declined" went missing).
export const FEEDBACK_VALID_STATUSES: FeedbackItemStatus[] = [
    "pending",
    "reviewing",
    "testing",
    "researching",
    "implemented",
    "partly_implemented",
    "declined",
    "thanks",
    "closed",
];

// Chance (0-1) that finishing an activity earns a one-line !feedback nudge.
// Random so regulars aren't prompted after every game — SlaveParking uses the
// same 1-in-5 rate across its own exit points.
export const FEEDBACK_NUDGE_CHANCE = 0.20;

// ============================================================
// MATCHMAKING POOL - the opt-in list of players who agree to be
// beeped when someone is at the room wanting a game. Values match
// WinnersDice's pool exactly (see its design_matchmaking.md) so a
// player who knows the rules there knows them here.
// ============================================================
// Minimum gap between one player's !looking calls. Admins are exempt.
export const LOOKING_COOLDOWN_MS = 30 * 60 * 1000;
// How long after a !looking call the bot keeps relaying beep-replies back to
// the seeker. Longer than the stay timer — people reply a few minutes late.
export const LOOKING_RELAY_WINDOW_MS = 10 * 60 * 1000;
// How long a seeker is expected to stay in the room after calling !looking.
// Leaving before this expires is an early leave (a strike); staying the whole
// window is good behaviour and decays one strike.
export const LOOKING_STAY_MS = 3 * 60 * 1000;
// When to whisper the seeker "looks like nobody made it over". Deliberately
// just after LOOKING_STAY_MS so the nudge can't arrive while they're still
// expected to wait.
export const LOOKING_NO_RESPONSE_MS = 3.5 * 60 * 1000;
// Strikes before a player is dropped from the pool. Only an admin
// (!bd unblock) can put them back.
export const LOOKING_STRIKE_LIMIT = 4;

// ============================================================
// TOURNAMENT MODE - format defaults. Every *duration* is chosen by
// the admin during !tournament setup (so a rehearsal can use 1-hour
// rounds); only the structural defaults live here.
// ============================================================
export const TOURNAMENT_DEFAULT_GAMES_PER_MATCH = 3;
export const TOURNAMENT_DEFAULT_CLOTHING = 6;      // fixed clothing count for tournament games
export const TOURNAMENT_DEFAULT_MIN_PLAYERS = 6;   // below this the tournament won't start
export const TOURNAMENT_DEFAULT_GRACE_ROUNDS = 1;  // rounds where losing costs nothing
// How long an admin has to answer each !tournament setup question.
export const TOURNAMENT_SETUP_TIMEOUT_MS = 5 * 60 * 1000;
// How long the bot holds a tournament registration open while waiting for the
// player to send the friend request that completes it.
export const TOURNAMENT_FRIEND_WAIT_MS = 10 * 60 * 1000;
// How long a tournament game is held open when its player leaves the room
// mid-game. Return inside this window and the game resumes exactly where it
// was; miss it and the game is discarded entirely (no score recorded) and
// must be replayed from the start. Sized to cover an ordinary BC reconnect.
export const TOURNAMENT_RESUME_GRACE_MS = 10 * 60 * 1000;
// How long the "ready to serve your punishment?" prompt stays open when a
// player who owes time enters the room.
export const TOURNAMENT_SERVE_PROMPT_MS = 2 * 60 * 1000;
// How long before a player who re-enters the room gets their tournament round
// status whispered again. Stops a flapping connection producing a wall of
// whispers, while still reminding someone who genuinely comes back later.
export const TOURNAMENT_ENTRY_STATUS_COOLDOWN_MS = 15 * 60 * 1000;

// How often the tournament re-checks its own schedule. Round advancement used
// to happen only on room activity (a member joining, a tournament game ending),
// which meant a quiet room with everyone already present could sit past a
// deadline indefinitely — including the very first "start Round 1" transition.
export const TOURNAMENT_TICK_MS = 60 * 1000;

// How long the "ready for your next tournament game?" prompt stays open after
// a player finishes one. They have to get dressed again first, so this is
// generous — missing it just means using !tournament play instead.
export const TOURNAMENT_NEXT_GAME_PROMPT_MS = 5 * 60 * 1000;
