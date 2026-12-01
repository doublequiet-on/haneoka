// L3 — GEB
// Input: 当前账号的持久卡库、同一房间版本的有序席位与目标下标、演奏条件、固定区服版本、活动条件、首选阵容的排除项、冻结的搜索策略和累计工作量。
// Output: 玩家可提交的卡库、按席位排序的阵容、固定样本均分、SS 达标率或逐席奖励、搜索及独立复验的命中数与奖励、可续算的候选、组合和独立复验进度。
// Pos: [Map](L2-2.md)，激奏联机房与 Rust 联合搜索的浏览器接口。
// Effects/Dependencies: 读取固定版本资料和谱面，独占一个引擎 Worker，取消时释放。
import { throwIfAborted } from "../request-scope";
import type { TeamBuilderData } from "./data";
import { fetchTeamBuilderData } from "./data/fetch";
import type { ConstraintInput, SongRef, TeamSpec } from "./engine/api";
import type { MemberInput, PlayerInput, SnapInput, UnknownPolicy } from "./engine/box";
import { EngineClient } from "./engine/client";
import type { RoomEvent, RoomRewardObjective, RoomSearchStrategy, RoomSettings } from "./room-settings";
import { readSkillRoleLimits } from "./skill-roles";
import { engineInputs, type BoxView, type OwnedMember, type OwnedSnap } from "./sync/box-view";

export type { RoomEvent, RoomGradeRequirement, RoomRewardObjective, RoomSettings } from "./room-settings";
export type EventRoomDraft = { event: RoomEvent; objective: RoomRewardObjective; songs: SongRef[] };
export type RoomReward = {
  points: number; badges: number; cp: number; boost: number; pointsBonus: number; badgeBonus: number;
};

export interface RoomPlayerOptions {
  difficulty: number;
  boost?: number;
  accuracy: { just: number; great: number; missEvery: number };
  constraints: ConstraintInput;
  unknownPolicy: UnknownPolicy;
  lockedTeam?: TeamSpec;
  seed?: number;
  orderIndex?: number;
}
export interface RoomPlayer extends RoomPlayerOptions {
  members: MemberInput[];
  snaps: SnapInput[];
  player: PlayerInput;
}
export type RoomSearchInput = Pick<RoomSettings, "song" | "objective" | "event" | "gradeRequirement"> & {
  sampling?: NonNullable<RoomSettings["sampling"]> & { stream?: "validation" };
  players: RoomPlayer[];
  targetPlayerIndex?: number;
  excludeFormation?: TeamSpec[];
  searchStrategy?: RoomSearchStrategy;
};
type Phase = "inventory" | "bounds" | "search" | "complete";

export type RoomCombinationCount = number | string;
type RoomSearchCounts = {
  evaluated: RoomCombinationCount;
  candidateCounts?: number[];
  totalCombinations?: RoomCombinationCount | null;
  pruned?: RoomCombinationCount;
};
export type RoomVerificationSamples = { completed: number; total: number };
const VERIFICATION_SAMPLE_COUNT = 64;
export interface RoomSearchSlice extends RoomSearchCounts {
  release: string;
  searchId: number;
  searchStrategy?: RoomSearchStrategy;
  stepWork: number;
  complete: boolean;
  phase: Phase;
  upperBound: number | null;
  ss: { roomThreshold?: number };
  teams: { team: TeamSpec; power: number; score: number; reward?: Omit<RoomReward, "boost"> }[] | null;
  statistics: { meanTotal: number; meanScores: number[]; ssHits: number | null; ssRate: number | null } | null;
  sampleProgress: { sampleCount: number; completedForCurrentCombination: number };
  gradeResult?: { hits: number | null; sampleCount: number; rateWilson95?: [number, number] };
}
export type RoomGradeSample = { hits: number; total: number };
export type RoomGradeVerification = RoomGradeSample & { rewards?: RoomReward[]; rateWilson95?: [number, number] };
export type RoomResultTeam = {
  leader: number; members: number[]; snaps: (number | null)[];
  power: number; score: number; meanScore: number; reward?: RoomReward;
};

export interface RoomResult extends RoomSearchCounts {
  phase: Phase | "verification";
  verificationSamples?: RoomVerificationSamples;
  gradeEvidence?: { search: RoomGradeSample | null; verification: RoomGradeVerification | null };
  upperBound: number | null;
  sampleCount: number;
  ssThreshold: number | null;
  teams: RoomResultTeam[] | null;
  meanTotal: number | null;
  ssHits: number | null;
  ssRate: number | null;
}
export interface RoomCheckpoint { work: number; complete: boolean; result: RoomResult }

export function exportRoomPlayer(view: BoxView, options: RoomPlayerOptions): RoomPlayer {
  const { members, snaps } = engineInputs(view, true);
  const { leader, bindings, noSnaps, minMissionMembers, skillRoles, skillRoleMissions } = options.constraints;
  const limits = options.constraints;
  const participation = (owned: Iterable<OwnedMember | OwnedSnap>, prefix: "m" | "s", required: string[], excluded: string[]) => {
    const keys = new Set<string>(), locks = new Set(required), skipped = new Set(excluded);
    for (const card of owned) {
      const key = prefix + card.cardId;
      keys.add(key);
      if (!card.use) skipped.add(key);
      else if (card.lock) locks.add(key);
    }
    return { keys, required: [...locks], excluded: [...skipped].filter(key => keys.has(key)) };
  };
  const member = participation(view.members.values(), "m", limits.requiredMembers, limits.excludedMembers);
  const snap = participation(view.snaps.values(), "s", limits.requiredSnaps, limits.excludedSnaps);
  const locked = options.lockedTeam;
  // The workspace draft may refer to a planning card, even though it cannot enter an owned room seat.
  const usedMembers = [...member.required, leader, ...bindings.map(pair => pair[0]), ...(locked?.members ?? []), locked?.leader];
  const usedSnaps = [...snap.required, ...bindings.map(pair => pair[1]), ...(locked?.snaps ?? [])];
  if (usedMembers.some(key => key != null && !member.keys.has(key)) || usedSnaps.some(key => key != null && !snap.keys.has(key)))
    throw new Error("room-unowned-constraint");
  const constraints: ConstraintInput = {
    requiredMembers: member.required, requiredSnaps: snap.required,
    excludedMembers: member.excluded, excludedSnaps: snap.excluded,
    leader, bindings: bindings.map(([member, snap]) => [member, snap]), noSnaps, minBonusPercent: null,
    ...(minMissionMembers ? { minMissionMembers: [...minMissionMembers] as [number, number, number] } : {}),
    ...(skillRoles ? { skillRoles: readSkillRoleLimits(skillRoles) } : {}),
    ...(skillRoleMissions ? { skillRoleMissions: [...skillRoleMissions] } : {}),
  };
  const { characterRanks, characterTotalRank, bandItems, vipRank, characterMemory, musicMemory } = view.player;
  const { just, great, missEvery } = options.accuracy;
  return {
    members, snaps, constraints,
    player: { characterRanks: { ...characterRanks }, characterTotalRank, bandItems: { ...bandItems }, vipRank,
      characterMemory: { ...characterMemory }, musicMemory: { ...musicMemory } },
    unknownPolicy: options.unknownPolicy, difficulty: options.difficulty, accuracy: { just, great, missEvery },
    ...(options.boost === undefined ? {} : { boost: options.boost }),
    ...(locked ? { lockedTeam: { leader: locked.leader, members: [...locked.members], snaps: [...locked.snaps] } } : {}),
    ...(options.orderIndex !== undefined ? { orderIndex: options.orderIndex } : {}),
    ...(options.seed !== undefined ? { seed: options.seed } : {}),
  };
}

export function assertRoomRelease(data: TeamBuilderData, settings: RoomSettings): void {
  const { server, releaseId, sourceId } = data.identity;
  if (server !== settings.server || releaseId !== settings.releaseId || settings.sourceId && sourceId !== settings.sourceId)
    throw new Error("room-release-mismatch");
}

/** The normal workspace can merge both servers or include planning cards. A room uses its immutable public catalog. */
async function roomData(data: TeamBuilderData, settings: RoomSettings, signal: AbortSignal): Promise<TeamBuilderData> {
  if (data.identity.server !== settings.server) throw new Error("room-release-mismatch");
  if (!data.crossServer && data.identity.releaseId === settings.releaseId) {
    assertRoomRelease(data, settings);
    return data;
  }
  const sourceId = settings.sourceId ?? (data.identity.releaseId === settings.releaseId ? data.identity.sourceId : undefined);
  if (!sourceId) throw new Error("room-release-mismatch");
  const pinned = await fetchTeamBuilderData(settings.server, signal, fetch, { server: settings.server, releaseId: settings.releaseId, sourceId });
  assertRoomRelease(pinned, settings);
  return pinned;
}

function roomResult(slice: RoomSearchSlice, cards: { members: Map<string, number>; snaps: Map<string, number>; boost?: number }[]): RoomResult {
  const { phase, evaluated, candidateCounts, totalCombinations, pruned, upperBound, statistics } = slice;
  const id = (keys: Map<string, number>, key: string) => {
    const value = keys.get(key);
    if (value === undefined) throw new Error("room-result-card-missing");
    return value;
  };
  return {
    phase, evaluated, candidateCounts, totalCombinations, pruned, upperBound,
    ...(slice.gradeResult ? {
      gradeEvidence: {
        search: gradeSample(slice.gradeResult),
        verification: null,
      },
    } : {}),
    sampleCount: slice.sampleProgress.sampleCount, ssThreshold: slice.ss.roomThreshold ?? null,
    teams: slice.teams?.map(({ team, power, score, reward }, index) => {
      const seat = cards[index]!;
      return { leader: id(seat.members, team.leader), members: team.members.map(key => id(seat.members, key)),
        snaps: team.snaps.map(key => key === null ? null : id(seat.snaps, key)), power, score, meanScore: statistics!.meanScores[index]!, ...(reward ? { reward: { ...reward, boost: seat.boost! } } : {}) };
    }) ?? null,
    meanTotal: statistics?.meanTotal ?? null, ssHits: statistics?.ssHits ?? null, ssRate: statistics?.ssRate ?? null,
  };
}

function gradeSample(result: NonNullable<RoomSearchSlice["gradeResult"]>): RoomGradeSample | null {
  return result.hits === null ? null : { hits: result.hits, total: result.sampleCount };
}

function exclusionFor(players: RoomPlayer[], teams: RoomResultTeam[]): TeamSpec[] {
  function keys(cards: readonly { cardId: number; key: string }[]) {
    const byId = new Map(cards.map(card => [card.cardId, card.key]));
    if (byId.size !== cards.length) throw new Error("room-ambiguous-card-identity");
    return (id: number) => {
      const key = byId.get(id);
      if (key === undefined) throw new Error("room-result-card-missing");
      return key;
    };
  }
  return teams.map(({ leader, members, snaps }, index) => {
    const memberKey = keys(players[index]!.members);
    const snapKey = keys(players[index]!.snaps);
    return { leader: memberKey(leader), members: members.map(memberKey),
      snaps: snaps.map(id => id === null ? null : snapKey(id)) };
  });
}

/** A new browser session reconstructs the native cursor from the same seat order and seed up to the saved unit count. */
export async function* runRoomSearch(data: TeamBuilderData, settings: RoomSettings, players: RoomPlayer[], resumeWork: number,
  signal: AbortSignal, targetPlayerIndex?: number, excludedTeams?: RoomResultTeam[],
  searchStrategy?: RoomSearchStrategy): AsyncGenerator<RoomCheckpoint> {
  throwIfAborted(signal);
  if (!Number.isSafeInteger(resumeWork) || resumeWork < 0) throw new Error("invalid-room-checkpoint");
  const pinned = await roomData(data, settings, signal);
  throwIfAborted(signal);
  const cards = players.map(player => ({ boost: player.boost ?? settings.event?.boost, members: new Map(player.members.map(card => [card.key, card.cardId])),
    snaps: new Map(player.snaps.map(card => [card.key, card.cardId])) }));
  const engine = new EngineClient(pinned, undefined, { maxWorkers: 1 });
  const dispose = () => engine.dispose();
  signal.addEventListener("abort", dispose, { once: true });
  try {
    const { song, objective, sampling, event, gradeRequirement } = settings;
    const request: RoomSearchInput = { song, objective, sampling, event, gradeRequirement, targetPlayerIndex, players };
    let work = 0;
    let selected: RoomResult | undefined;
    const search = excludedTeams ? { ...request, excludeFormation: exclusionFor(players, excludedTeams) } : request;
    let slice = await engine.roomSearchStart(searchStrategy ? { ...search, searchStrategy } : search, 0, 0);
    while (true) {
      throwIfAborted(signal);
      if (slice.release !== settings.releaseId) throw new Error("room-release-mismatch");
      if (slice.searchStrategy !== (selected ? undefined : searchStrategy)) throw new Error("room-search-strategy-mismatch");
      work += slice.stepWork;
      if (!Number.isSafeInteger(work)) throw new Error("invalid-room-checkpoint");
      const startVerification = !selected && slice.complete && !!gradeRequirement && !!slice.teams;
      let result: RoomResult;
      if (selected) {
        let verification: RoomGradeVerification | null = null;
        if (slice.complete) {
          const grade = slice.gradeResult && gradeSample(slice.gradeResult);
          if (!grade || !slice.teams) throw new Error("room-grade-verification-missing");
          const { rateWilson95 } = slice.gradeResult!;
          verification = { ...grade, rateWilson95, rewards: slice.teams.map(({ reward }, index) => ({
            ...reward!, boost: cards[index]!.boost!,
          })) };
        }
        const { sampleCount: total, completedForCurrentCombination } = slice.sampleProgress;
        result = {
          ...selected,
          phase: slice.complete ? "complete" : "verification",
          verificationSamples: { total, completed: slice.complete ? total : completedForCurrentCombination },
          gradeEvidence: { search: selected.gradeEvidence!.search, verification },
        };
      } else {
        result = roomResult(slice, cards);
        if (startVerification) {
          result.phase = "verification";
          result.verificationSamples = { completed: 0, total: VERIFICATION_SAMPLE_COUNT };
        }
      }
      const complete = slice.complete && !startVerification;
      if (complete && work < resumeWork) throw new Error("invalid-room-checkpoint");
      if (work > resumeWork || complete) yield { work, complete, result };
      if (complete) return;
      throwIfAborted(signal);
      if (startVerification) {
        selected = result;
        slice = await engine.roomSearchStart({
          ...request,
          sampling: {
            seed: sampling?.seed ?? 0, count: VERIFICATION_SAMPLE_COUNT,
            skillOrders: sampling?.skillOrders ?? "uniform", stream: "validation",
          },
          players: players.map((player, index) => ({ ...player, lockedTeam: slice.teams![index]!.team })),
        }, 0, 0);
      } else {
        const budget = work < resumeWork ? Math.min(16384, resumeWork - work) : 16384;
        slice = await engine.roomSearchStep(slice.searchId, budget, 160);
        if (slice.stepWork === 0 && !slice.complete) throw new Error("room-search-stalled");
      }
    }
  } finally {
    signal.removeEventListener("abort", dispose);
    dispose();
  }
}
