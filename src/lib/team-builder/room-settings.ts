// L3 — GEB
// Input: Fixed catalogue identity, chart and objective selected by the room host.
// Output: Settings shared by the browser and the room service.
// Pos: [Map](L2-2.md); a target seat is a room ID, independent of solver input order.
// Effects/Dependencies: Type declarations only.
export type RoomRewardObjective = "eventPoints" | "eventBadges";
export type RoomEvent = { eventId: number; boost: number };

export interface RoomSettings {
  server: "jp" | "intl";
  releaseId: string;
  sourceId?: string;
  song: { songId: number; difficulty: number };
  objective: "meanScore" | "seatMeanScore" | "ssRate" | RoomRewardObjective;
  targetSeatId?: number;
  event?: RoomEvent;
  sampling?: { seed: number; count: number; skillOrders: "fixed" | "uniform" };
}
