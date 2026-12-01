// L3 — GEB
// Input: Room settings, seat inventory or public solver progress from a browser.
// Output: Validate room settings, seat inventories, frozen formations, search progress, and locked-team receipts.
// Pos: [Map](L2.md); validated before the Durable Object persists any player data.
// Effects/Dependencies: Validates JSON values without reading storage or making requests.
import { roomVerificationSampleCount, type RoomSettings } from "../src/lib/team-builder/room-settings";
type JsonObject = Record<string, unknown>;
type Check = (value: unknown) => boolean;
type Fields = Record<string, Check>;
const object = (v: unknown): v is JsonObject => typeof v === "object" && v !== null && !Array.isArray(v);
function shape(required: Fields, optional: Fields = {}): Check {
  return (v) =>
    object(v) &&
    Object.entries(required).every(([key, check]) => Object.hasOwn(v, key) && check(v[key])) &&
    Object.entries(v).every(
      ([key, value]) => Object.hasOwn(required, key) || (Object.hasOwn(optional, key) && optional[key]!(value)),
    );
}
const integer =
  (min = 0, max = Number.MAX_SAFE_INTEGER): Check =>
  (v) =>
    typeof v === "number" && Number.isSafeInteger(v) && v >= min && v <= max;
const number: Check = (v) => typeof v === "number" && Number.isFinite(v) && v >= 0;
const rate: Check = (v) => number(v) && (v as number) <= 1;
const boolean: Check = (v) => typeof v === "boolean";
const oneOf =
  (...options: string[]): Check =>
  (v) =>
    typeof v === "string" && options.includes(v);
const nullable =
  (check: Check): Check =>
  (v) =>
    v === null || check(v);
const list =
  (check: Check, min: number, max = min): Check =>
  (v) =>
    Array.isArray(v) && v.length >= min && v.length <= max && v.every(check);
const text: Check = (v) => typeof v === "string" && v.length > 0 && v.length <= 256;
const growth = nullable(integer());
const lookup: Check = (v) => object(v) && Object.entries(v).every(([id, n]) => /^\d{1,10}$/u.test(id) && growth(n));
const difficulty = integer(0, 10);
const difficulties = list(difficulty, 1, 11);
export const validRoomDifficulties = (v: unknown): v is number[] => difficulties(v);
const skillRoleMissions = list(integer(1, 3), 0, 3);
export const validRoomMissions = (v: unknown): v is number[] => skillRoleMissions(v);
const seed = integer(0, 0xffffffff);
const instance = { key: text, cardId: integer(1) };
const member = shape(instance, {
  level: growth,
  awake: growth,
  rank: growth,
  liveSkillLevel: growth,
  gekisoSkillLevel: growth,
  maximize: boolean,
});
const snap = shape(instance, { level: growth, rank: growth, maximize: boolean });
const player = shape(
  {},
  {
    characterRanks: lookup,
    characterTotalRank: growth,
    bandItems: lookup,
    vipRank: growth,
    characterMemory: lookup,
    musicMemory: lookup,
  },
);
const keys = list(text, 0, 5000);
const roleRange = list(integer(0, 5), 2);
const roles = shape({ count: roleRange, window: roleRange, conversion: roleRange, score: roleRange });
const binding: Check = (v) => Array.isArray(v) && v.length === 2 && text(v[0]) && nullable(text)(v[1]);
const constraints = shape(
  {},
  {
    requiredMembers: keys,
    excludedMembers: keys,
    requiredSnaps: keys,
    excludedSnaps: keys,
    leader: nullable(text),
    bindings: list(binding, 0, 5000),
    noSnaps: boolean,
    minBonusPercent: nullable(number),
    minMissionMembers: list(integer(0, 5), 3),
    skillRoles: shape({ member: roles, snap: roles }),
    skillRoleMissions: list(integer(), 0, 32),
  },
);
const accuracy = shape({ just: rate, great: rate, missEvery: integer() });
const liveBoost: Check = (v) => integer(0, 5)(v) || v === 10;
const eventSetup = shape({ eventId: integer(1, 2147483647), boost: liveBoost });
const gradeRequirement = shape({ minimumRank: integer(2, 7), minimumRatePercent: integer(0, 100) });
const settingsShape = shape(
  {
    server: oneOf("jp", "intl"),
    releaseId: text,
    song: shape({ songId: integer(1), difficulty }),
    objective: oneOf("meanScore", "seatMeanScore", "ssRate", "eventPoints", "eventBadges"),
  },
  {
    sourceId: text,
    event: eventSetup,
    targetSeatId: nullable(integer(1, 5)),
    gradeRequirement,
    sampling: shape({ seed, count: integer(1, 4096), skillOrders: oneOf("fixed", "uniform") }),
  },
);
export const validRoomSettings = (v: unknown): v is RoomSettings => {
  if (!settingsShape(v)) return false;
  const { objective, event, targetSeatId, gradeRequirement } = v as RoomSettings;
  if (objective === "eventPoints" || objective === "eventBadges") return event !== undefined;
  return event === undefined && gradeRequirement === undefined &&
    (objective === "seatMeanScore" ? typeof targetSeatId === "number" : targetSeatId === undefined);
};
const playerShape = shape(
  {
    members: list(member, 5, 5000),
    snaps: list(snap, 0, 5000),
    player,
    unknownPolicy: oneOf("min", "max"),
    difficulty,
    constraints,
  },
  {
    lockedTeam: shape({ leader: text, members: list(text, 5), snaps: list(nullable(text), 5) }),
    seed: integer(-2147483648, 2147483647),
    orderIndex: integer(0, 119),
    accuracy,
    boost: liveBoost,
    allowedDifficulties: difficulties,
    accuracyProfiles: list(accuracy, 1, 16),
  },
);
export const validRoomPlayer = (v: unknown, event: boolean): v is { difficulty: number; boost?: number } =>
  playerShape(v) && (!Object.hasOwn(v as JsonObject, "boost") || event);
const reward = shape({ boost: liveBoost, points: number, badges: number, cp: number, pointsBonus: number, badgeBonus: number });
const publicTeam = (event: boolean) => shape({
  leader: integer(1),
  members: list(integer(1), 5),
  snaps: list(nullable(integer(1)), 5),
  power: number,
  score: number,
  meanScore: number,
  ...(event ? { reward } : {}),
});
type GradeCount = { hits: number; total: number };
type SeatReward = { boost: number; points: number; badges: number; cp: number; pointsBonus: number; badgeBonus: number };
type CheckedGrade = GradeCount & { rewards: SeatReward[]; rateWilson95?: [number, number] };
export type CurrentCheck = {
  id: string; work: number; search: GradeCount; searchRewards: SeatReward[]; verification: CheckedGrade | null;
};
type CombinationCount = number | string;
export type SeatFormation = { leader: number; members: number[]; snaps: (number | null)[] };
export type RoomResultPayload = {
  phase: string;
  teams: (SeatFormation & { reward?: SeatReward })[] | null;
  sampleCount: number;
  gradeEvidence?: { search: GradeCount | null; verification: GradeCount | null };
  candidateCounts?: number[];
  totalCombinations?: CombinationCount | null;
  pruned?: CombinationCount;
  verificationSamples?: { completed: number; total: number };
};

const combinationCount: Check = (v) => integer()(v) || (typeof v === "string" && /^\d{1,64}$/u.test(v));
const verificationSamples = shape({ completed: integer(0, 4096), total: integer(1, 4096) });
const gradeCount = (optional?: Fields, required?: Fields): Check => {
  const counts = shape({ hits: integer(0, 4096), total: integer(1, 4096), ...required }, optional);
  return (v) => {
    if (!counts(v)) return false;
    const { hits, total } = v as GradeCount;
    return hits <= total;
  };
};
const searchGrade = gradeCount();
const interval = list(rate, 2);
const wilson95: Check = (v) => interval(v) && (v as [number, number])[0] <= (v as [number, number])[1];
const gradeEvidence = (seats: number) => shape({
  search: nullable(searchGrade),
  verification: nullable(gradeCount({ rewards: list(reward, seats), rateWilson95: wilson95 })),
});

export function validCurrentVerification(v: unknown, rewards: SeatReward[]): v is CheckedGrade {
  if (!gradeCount({ rateWilson95: wilson95 }, { rewards: list(reward, rewards.length) })(v)) return false;
  const verification = v as CheckedGrade;
  return verification.total === roomVerificationSampleCount &&
    verification.rewards.every((row, index) => row.boost === rewards[index]!.boost);
}

export function validRoomResult(v: unknown, seats: number, settings: RoomSettings, complete: boolean): v is RoomResultPayload {
  const event = settings.event !== undefined;
  const requirement = settings.gradeRequirement;
  if (!shape({
    phase: text,
    evaluated: combinationCount,
    upperBound: event ? nullable(number) : number,
    teams: nullable(list(publicTeam(event), seats)),
    meanTotal: nullable(number),
    ssHits: nullable(integer()),
    ssRate: nullable(rate),
    sampleCount: integer(0, 4096),
    ssThreshold: nullable(number),
    ...(requirement ? { gradeEvidence: gradeEvidence(seats) } : {}),
  }, {
    candidateCounts: list(integer(), seats),
    totalCombinations: nullable(combinationCount),
    pruned: combinationCount,
    ...(requirement ? { verificationSamples } : {}),
  })(v)) return false;
  if (!requirement) return true;
  const { teams, sampleCount, gradeEvidence: evidence, verificationSamples: draws } = v as RoomResultPayload;
  const { search, verification } = evidence!;
  if (teams === null) return search === null && verification === null && draws === undefined;
  if (draws && draws.completed > draws.total) return false;
  return search !== null && search.total === sampleCount &&
    search.hits * 100 >= search.total * requirement.minimumRatePercent && complete === (verification !== null);
}

export function ownedFormation(team: SeatFormation, player: { members: { cardId: number }[]; snaps: { cardId: number }[] }) {
  const members = new Set(player.members.map(card => card.cardId));
  const snaps = new Set(player.snaps.map(card => card.cardId));
  const equipped = team.snaps.filter(id => id !== null);
  return members.size === player.members.length && snaps.size === player.snaps.length &&
    team.members.includes(team.leader) && new Set(team.members).size === team.members.length &&
    new Set(equipped).size === equipped.length &&
    team.members.every(id => members.has(id)) && equipped.every(id => snaps.has(id));
}

export function sameRoomFormation(first: SeatFormation[], second: SeatFormation[]) {
  return first.length === second.length && first.every((team, index) => {
    const other = second[index]!;
    return team.leader === other.leader
      && team.members.every((member, slot) => member === other.members[slot] && team.snaps[slot] === other.snaps[slot]);
  });
}
