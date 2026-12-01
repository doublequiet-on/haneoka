// L3 — GEB
// Input: Fixed catalogue identity, chart and objective selected by the room host.
// Output: Settings and search identifiers shared by the browser and the room service.
// Pos: [Map](L2-2.md); a target seat is a room ID, independent of solver input order.
// Effects/Dependencies: No dependencies or side effects.
export const rewardRoomSearchStrategy = "rewardProbesV1";
export const roomSearchStrategyHeader = "X-Haneoka-Room-Search-Strategy";
export const roomAlternateIdHeader = "X-Haneoka-Room-Alternate-Id";
export const roomVerificationSampleCount = 64;
export type RoomSearchStrategy = typeof rewardRoomSearchStrategy;

export type RoomRewardObjective = "eventPoints" | "eventBadges";
export type RoomGradeRequirement = { minimumRank: number; minimumRatePercent: number };
export type RoomEvent = { eventId: number; boost: number };

export interface RoomSettings {
  server: "jp" | "intl";
  releaseId: string;
  sourceId?: string;
  song: { songId: number; difficulty: number };
  objective: "meanScore" | "seatMeanScore" | "ssRate" | RoomRewardObjective;
  /** In an event room, null means the player chosen for rewards has left. */
  targetSeatId?: number | null;
  gradeRequirement?: RoomGradeRequirement;
  event?: RoomEvent;
  sampling?: { seed: number; count: number; skillOrders: "fixed" | "uniform" };
}
