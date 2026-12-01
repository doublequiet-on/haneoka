// L3 — GEB
// Input: Room URL, this browser's seat token and the room service responses.
// Output: Current round, seat readiness, frozen inputs and alternate source, and both search and manual verification streams.
// Pos: [Map](../L2-2.md); network and recovery state for the co-op room panel.
// Effects/Dependencies: Stores seat credentials locally, polls the room, serializes host checkpoints and coordinates alternate calculation across tabs with Web Locks.
import type { RoomSettings, RoomPlayer, RoomCheckpoint, RoomFormation, RoomGradeSample, RoomGradeVerification, RoomReward } from "../../lib/team-builder/cooperative-room";
import { roomAlternateIdHeader, roomSearchStrategyHeader, type RoomSearchStrategy } from "../../lib/team-builder/room-settings";

export type RoomSearchKind = "primary" | "alternate";
export type CurrentRoomCheck = {
  id: string;
  work: number;
  search: RoomGradeSample;
  searchRewards: RoomReward[];
  verification: (RoomGradeVerification & { rewards: RoomReward[] }) | null;
};
export type RoomRunProgress = Omit<RoomCheckpoint, "result"> & {
  result: RoomCheckpoint["result"] | null;
  searchControl?: { epoch: number; state: "paused" | "active" };
  currentCheck?: CurrentRoomCheck;
};
type RoomAlternateProgress = RoomRunProgress & {
  source?: { id: string; work: number; epoch: number; checkId: string; teams: RoomFormation[] };
};
type RoomRun = RoomRunProgress & { id: string; revision: number; searchStrategy?: RoomSearchStrategy; alternate?: RoomAlternateProgress };

export function roomCheckpoint(run: RoomView["run"] | undefined, kind: RoomSearchKind): RoomRunProgress | null | undefined {
  return kind === "alternate" ? run?.alternate : run;
}

export function roomSearchStamp(run: RoomRun, kind: RoomSearchKind) {
  return {
    revision: run.revision, runId: run.id, searchStrategy: run.searchStrategy,
    kind, searchEpoch: roomCheckpoint(run, kind)?.searchControl?.epoch,
    alternateId: kind === "alternate" ? run.alternate?.source?.id : undefined,
  };
}

function olderCheckpoint(previous?: RoomRunProgress | null, incoming?: RoomRunProgress | null) {
  if (!previous) return false;
  if (!incoming || incoming.work < previous.work || previous.complete && !incoming.complete) return true;
  const oldEpoch = previous.searchControl?.epoch ?? 0, newEpoch = incoming.searchControl?.epoch ?? 0;
  if (oldEpoch > newEpoch) return true;
  if (incoming.work !== previous.work) return false;
  if (previous.result !== null && incoming.result === null) return true;
  const check = previous.currentCheck;
  return oldEpoch === newEpoch && !incoming.complete && !!check &&
    (!incoming.currentCheck || incoming.currentCheck.work < check.work ||
      check.id === incoming.currentCheck.id && !!check.verification && !incoming.currentCheck.verification);
}

function olderAlternate(previous: RoomRun | null, incoming: RoomRun | null) {
  const oldAlternate = previous?.alternate, nextAlternate = incoming?.alternate;
  if (oldAlternate && oldAlternate.source?.id !== nextAlternate?.source?.id) {
    return !oldAlternate.source || (incoming?.searchControl?.epoch ?? 0) <= (previous?.searchControl?.epoch ?? 0);
  }
  return olderCheckpoint(oldAlternate, nextAlternate);
}

export interface RoomView {
  roomId: string;
  settings: RoomSettings;
  seatId: number;
  host: boolean;
  revision: number;
  round: number;
  seats: { id: number; ready: boolean; version: number; difficulty?: number | null }[];
  newRunSearchStrategy?: RoomSearchStrategy;
  run: RoomRun | null;
  expiresAt: number;
}
interface SeatKey {
  token: string;
  pending?: "create" | "join";
  settings?: RoomSettings;
}
export class RoomRequestError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}
export const roomIdValid = (id: string) =>
  /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/iu.test(id);
const seatKey = (id: string) => "haneoka.gekiso-room.seat." + id;
const lastKey = (server: string) => "haneoka.gekiso-room.last." + server;
const pollIntervalMs = 1800;
export function lastRoomId(server: string) {
  return localStorage.getItem(lastKey(server)) ?? "";
}

export class RoomConnection {
  view: RoomView | null = null;
  id = "";
  offline = false;
  pending = false;
  failure = "";
  private server = "";
  private key: SeatKey | null = null;
  private scope = new AbortController();
  private timer?: number;
  private requestNumber = 0;
  private acceptedRequest = 0;
  constructor(private readonly changed: () => void) {}

  get signal() {
    return this.scope.signal;
  }
  get hasSeat() {
    return this.key !== null;
  }
  close() {
    this.scope.abort();
    clearTimeout(this.timer);
    this.key = null;
    this.view = null;
    this.id = "";
    this.pending = false;
    this.failure = "";
    this.offline = false;
    this.acceptedRequest = 0;
    this.requestNumber = 0;
  }
  open(id: string, server: string) {
    this.close();
    this.scope = new AbortController();
    this.id = id;
    this.server = server;
    if (!id) return;
    if (!roomIdValid(id)) {
      this.failure = "invalid_link";
      return;
    }
    const saved = localStorage.getItem(seatKey(id));
    if (saved) {
      try {
        const key: SeatKey = JSON.parse(saved);
        if (roomIdValid(key.token)) this.key = key;
      } catch {
        this.failure = "invalid_seat";
      }
    }
    if (this.key) void this.sync();
  }
  private save(key: SeatKey) {
    localStorage.setItem(seatKey(this.id), JSON.stringify(key));
    localStorage.setItem(lastKey(this.server), this.id);
    this.key = key;
  }
  forget() {
    localStorage.removeItem(seatKey(this.id));
    if (lastRoomId(this.server) === this.id) localStorage.removeItem(lastKey(this.server));
    this.close();
  }
  async enter(settings?: RoomSettings) {
    if (this.key) return this.sync();
    const stored = localStorage.getItem(seatKey(this.id));
    if (stored) {
      const key: SeatKey = JSON.parse(stored);
      if (roomIdValid(key.token)) {
        this.key = key;
        return this.sync();
      }
    }
    this.save({ token: crypto.randomUUID(), pending: settings ? "create" : "join", ...(settings ? { settings } : {}) });
    await this.sync();
  }

  async request<T>(path: string, method = "GET", body?: unknown, signal = this.signal,
    inputHeaders?: { searchStrategy?: RoomSearchStrategy; alternateId?: string }): Promise<T> {
    if (!this.key) throw new RoomRequestError("invalid_seat", "Missing seat");
    const res = await fetch("/api/gekiso-rooms/" + this.id + path, {
      method,
      signal,
      cache: "no-store",
      credentials: "omit",
      headers: {
        Authorization: "Bearer " + this.key.token,
        ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
        ...(inputHeaders?.searchStrategy ? { [roomSearchStrategyHeader]: inputHeaders.searchStrategy } : {}),
        ...(inputHeaders?.alternateId ? { [roomAlternateIdHeader]: inputHeaders.alternateId } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    if (!res.ok) {
      const payload = await res.json().catch(() => null);
      throw new RoomRequestError(payload?.error?.code ?? String(res.status), payload?.error?.message ?? res.statusText);
    }
    return res.json();
  }
  private accept(view: RoomView, sequence: number) {
    if (view.roomId !== this.id || sequence < this.acceptedRequest) return;
    const previous = this.view;
    if (
      previous &&
      (view.revision < previous.revision ||
        (view.revision === previous.revision &&
          (olderCheckpoint(previous.run, view.run) ||
            olderAlternate(previous.run, view.run))))
    )
      return;
    this.acceptedRequest = sequence;
    this.view = view;
    this.offline = false;
    this.failure = "";
    this.changed();
  }
  private handle(error: unknown) {
    this.offline = !(error instanceof RoomRequestError);
    this.failure = this.offline ? "reconnecting" : (error as RoomRequestError).code;
    if (["room_missing", "room_expired", "invalid_seat"].includes(this.failure)) this.view = null;
    this.changed();
  }
  private schedule() {
    clearTimeout(this.timer);
    if (
      this.signal.aborted ||
      !this.key ||
      ["room_expired", "room_missing", "invalid_seat", "room_full"].includes(this.failure)
    )
      return;
    this.timer = window.setTimeout(() => void this.sync(), this.offline ? 3500 : pollIntervalMs);
  }
  async sync() {
    if (!this.key || this.pending) return;
    this.pending = true;
    const { signal } = this,
      seq = ++this.requestNumber;
    const { pending, settings } = this.key;
    try {
      const view = pending
        ? await this.request<RoomView>("/" + pending, "POST", pending === "create" ? { settings } : {})
        : await this.request<RoomView>("");
      if (signal.aborted) return;
      if (pending) this.save({ token: this.key!.token });
      this.accept(view, seq);
    } catch (error) {
      if (!signal.aborted && seq === this.requestNumber) this.handle(error);
    } finally {
      if (!signal.aborted) {
        this.pending = false;
        this.schedule();
        this.changed();
      }
    }
  }
  async mutate(path: string, method: string, body: unknown, signal = this.signal) {
    const seq = ++this.requestNumber;
    const view = await this.request<RoomView>(path, method, body, signal);
    if (!signal.aborted) this.accept(view, seq);
    return view;
  }
  async withAlternateCalculation(view: RoomView, signal: AbortSignal, calculate: (current: RoomView) => Promise<void>) {
    const run = view.run, alternate = run?.alternate;
    if (!view.host || !run || !alternate || alternate.complete) return;
    const { searchEpoch, alternateId } = roomSearchStamp(run, "alternate");
    const calculateCurrent = async () => {
      if (signal.aborted) return;
      const seq = ++this.requestNumber;
      const fresh = await this.request<RoomView>("", "GET", undefined, signal);
      if (signal.aborted) return;
      this.accept(fresh, seq);
      const current = this.view;
      const currentRun = current?.run, currentAlternate = currentRun?.alternate;
      if (!current?.host || current.roomId !== view.roomId || current.round !== view.round ||
        currentRun?.id !== run.id || currentRun.revision !== run.revision || !currentAlternate || currentAlternate.complete ||
        currentAlternate.source?.id !== alternateId || currentAlternate.searchControl?.epoch !== searchEpoch) return;
      await calculate(current);
    };
    const locks = navigator.locks;
    if (!locks) return calculateCurrent();
    const name = `haneoka.gekiso-room.alternate.${view.roomId}.${run.revision}.${run.id}.${alternateId ?? "legacy"}`;
    await locks.request(name, { ifAvailable: true }, async lock => {
      if (lock) await calculateCurrent();
    });
  }
  progressWriter(run: RoomRun, signal: AbortSignal, stopCalculation: () => void, alternate = false) {
    let pending: RoomCheckpoint | undefined;
    let writing: Promise<void> | undefined;
    let failure: { error: unknown } | undefined;
    const checkpoint = roomCheckpoint(run, alternate ? "alternate" : "primary");
    const { searchEpoch, alternateId } = roomSearchStamp(run, alternate ? "alternate" : "primary");
    let sentTeam = !!checkpoint?.result?.teams;
    let nextReport: number | undefined;

    const send = (flush = false) => {
      if (!pending || writing || failure || signal.aborted) return;
      const firstTeam = !sentTeam && !!pending.result.teams;
      const now = performance.now();
      nextReport ??= now + pollIntervalMs;
      if (!flush && !firstTeam && !pending.complete && now < nextReport) return;
      const step = pending;
      pending = undefined;
      sentTeam ||= firstTeam;
      nextReport = now + pollIntervalMs;
      writing = this.mutate(alternate ? "/alternate-progress" : "/progress", "PUT", {
        revision: run.revision, runId: run.id, searchStrategy: run.searchStrategy, searchEpoch, alternateId, ...step,
      }, signal)
        .then(() => {}, (error: unknown) => {
          failure = { error };
          stopCalculation();
        })
        .finally(() => {
          writing = undefined;
          send();
        });
    };
    return {
      offer(step: RoomCheckpoint) {
        pending = step;
        send();
      },
      async flush() {
        while (!signal.aborted && !failure && (writing || pending)) {
          send(true);
          await writing;
        }
        if (failure && !signal.aborted) throw failure.error;
      },
    };
  }
  submission(signal: AbortSignal) {
    return this.request<{ version: number; player: RoomPlayer | null }>("/submission", "GET", undefined, signal);
  }
  inputs(signal: AbortSignal, searchStrategy?: RoomSearchStrategy, alternateId?: string) {
    return this.request<{ revision: number; runId: string; players: RoomPlayer[]; targetPlayerIndex?: number;
      searchStrategy?: RoomSearchStrategy; alternateId?: string }>(
      "/inputs",
      "GET",
      undefined,
      signal,
      { searchStrategy, alternateId },
    );
  }
}
