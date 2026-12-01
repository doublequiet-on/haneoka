// L3 — GEB
// Input: Persistent local Box, release data, seat conditions and authenticated room state.
// Output: Invitation, same-room rounds, search sampling and target seat, submitted seat status, host search, per-seat results, activity grade evidence, and resumable primary and alternate searches.
// Pos: [Map](../L2-2.md); GEKISO section of the team builder.
// Effects/Dependencies: Explicit submission shares calculation input. Saving a recommendation uses the local submission account or a confirmed destination for an older room.
import { LitElement, html, nothing, type PropertyValues } from "lit";
import { keyed } from "lit/directives/keyed.js";
import { live } from "lit/directives/live.js";
import { saveFormation, saveFormationCopyButton, teamFormation } from "./results";
import { LazyImages } from "../ui/lazy-images";
import { gameToolAccountName } from "../game-tool-account-picker";
import { modal } from "../ui/modal";
import { accordion } from "../ui/accordion";
import { choiceField, sectionHeading } from "./catalog";
import { boostControl } from "./boost-control";
import { rankTargetControl, scoreRankName } from "./score-goal";
import { songList } from "./build-tab";
import type { SongRef } from "../../lib/team-builder/engine/api";
import { icon } from "../ui/icon";
import { iconButton } from "../ui/controls";
import { tileMedia } from "../ui/tile";
import { navigationDocumentUrl } from "../../lib/document-url";
import { songMissions } from "../../lib/catalog-filters";
import { isReleasedContent } from "../../lib/content-release";
import { snackbar } from "../../lib/snackbar";
import { RequestScope } from "../../lib/request-scope";
import { gameToolAccounts, legacyGameToolAccounts } from "../../lib/game-tool-account-store";
import { availableOnServer, type Formation } from "../../lib/team-builder/song-comparison";
import { engineInputs, type BoxView } from "../../lib/team-builder/sync/box-view";
import { assertRoomRelease, exportRoomPlayer, type EventRoomDraft, type RoomCombinationCount, type RoomGradeRequirement, type RoomGradeSample, type RoomPlayer, type RoomResult, type RoomReward, type RoomSettings } from "../../lib/team-builder/cooperative-room";
import type { TeamBuilder } from "../team-builder";
import { RoomConnection, RoomRequestError, lastRoomId, roomIdValid, roomCheckpoint, roomSearchStamp,
  type RoomRunProgress, type RoomSearchKind, type RoomView } from "./room-connection";
import { toolLayout } from "./tool-layout";

import { separator } from "../../lib/natural-text";
const belowGrade = (sample: RoomGradeSample, requirement: RoomGradeRequirement) =>
  sample.hits * 100 < sample.total * requirement.minimumRatePercent;
type SeatStatus = "waiting" | "checking" | "pending" | "ready";
type SeatDraft = { difficulty: number | null; just: number; great: number; missEvery: number; team: string; boost?: number };
type RoomGoal = Pick<RoomSettings, "objective" | "targetSeatId" | "gradeRequirement">;
const eventObjectives = ["eventPoints", "eventBadges"] as const;
const roomRanks = [2, 3, 4, 5, 6, 7];
const roomRankName = (rank: number) => rank === 2 ? "D" : scoreRankName(rank);
const defaultRoomSampling = { seed: 0, count: 8, skillOrders: "uniform" } as const;
type NextRoundDraft = { song: SongRef; sampleCount: number; goal: RoomGoal; goalRevision: number; expanded: boolean };
type RoomTeamSave = { view: RoomView; owner: string; formation: Formation; song: SongRef };
type SubmittedInventory = Pick<RoomPlayer, "members" | "snaps" | "player">;
const inventorySignature = ({ members, snaps, player }: SubmittedInventory) => JSON.stringify({
  members: [...members].sort((a, b) => a.cardId - b.cardId),
  snaps: [...snaps].sort((a, b) => a.cardId - b.cardId),
  player,
}, (_, value: unknown) => value && typeof value === "object" && !Array.isArray(value)
  ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b)))
  : value);
const freshDraft = (h: TeamBuilder): SeatDraft => {
  const live = h.buildDrafts.live;
  return {
    difficulty: null,
    just: live.just,
    great: live.playMode === "ap" ? 0 : live.great,
    missEvery: live.playMode === "ap" ? 0 : live.missEvery,
    team: "",
  };
};
const draftKey = (id: string) => "haneoka.gekiso-room.conditions." + id;
const submittedBoxKey = (id: string) => "haneoka.gekiso-room.submitted-box." + id;

class OnlineRoom extends LitElement {
  private readonly images = new LazyImages();
  static properties = {
    builder: { attribute: false },
    eventDraft: { attribute: false },
    box: { attribute: false },
    route: {},
    server: {},
    compactConditions: { attribute: false },
    locale: { attribute: false },
  };
  declare builder: TeamBuilder;
  declare eventDraft?: EventRoomDraft;
  declare box: BoxView;
  declare route: string;
  declare server: string;
  declare compactConditions: boolean;
  declare locale: TeamBuilder["locale"];
  private readonly room = new RoomConnection(() => {
    const view = this.room.view;
    const run = view?.run;
    if (view && view.round !== this.round) {
      this.round = view.round;
      this.nextRoundDraft = undefined;
      this.seatEditor = undefined;
      this.cardDetails.clear();
      this.otherTeamsOpen.clear();
      this.verificationRewardsOpen.clear();
      this.searchProgressOpen.clear();
      this.confirmSave = undefined;
    }
    if (this.search) {
      const checkpoint = roomCheckpoint(run, this.search.kind);
      const alternateId = this.search.kind === "alternate" ? run?.alternate?.source?.id : undefined;
      if (run?.id !== this.search.id || run.revision !== this.search.revision ||
        alternateId !== this.search.alternateId || !checkpoint || checkpoint.complete ||
        checkpoint.searchControl?.epoch !== this.search.epoch)
        this.search.controller.abort();
    }
    if (this.checking) {
      const checkpoint = roomCheckpoint(run, this.checking.kind);
      if (checkpoint?.searchControl?.state !== "paused" || checkpoint.currentCheck?.id !== this.checking.id ||
        checkpoint.currentCheck.verification) this.checking.controller.abort();
    }
    this.requestUpdate();
  });
  private round?: number;
  private nextRoundDraft?: NextRoundDraft;
  private draft!: SeatDraft;
  private submitted?: { version: number; input: string; difficulty: number; boost?: number; inventory: SubmittedInventory };
  private seatEditor?: "closed" | "before-results" | "after-results";
  private loadingSubmission = false;
  private songId = 0;
  private objective: "meanScore" | "ssRate" = "meanScore";
  private eventGoal?: RoomGoal;
  private sampleCount: number = defaultRoomSampling.count;
  private seed: number = defaultRoomSampling.seed;
  private busy = false;
  private copied = false;
  private showInvite = false;
  private samplingOpen = false;
  private playOpen = false;
  private cardDetails = new Set<string>();
  private otherTeamsOpen = new Set<RoomSearchKind>();
  private verificationRewardsOpen = new Set<RoomSearchKind>();
  private searchProgressOpen = new Set<RoomSearchKind>();
  private confirmLeave = false;
  private confirmSave?: { save: RoomTeamSave; accountName: string };
  private workspace?: HTMLElement;
  private search?: {
    kind: RoomSearchKind; id: string; revision: number; epoch?: number; alternateId?: string;
    controller: AbortController; pause: () => void;
  };
  private checking?: { kind: RoomSearchKind; id: string; controller: AbortController };
  private songs?: { owner: TeamBuilder["publicData"]; catalog: TeamBuilder["catalog"]; charts: SongRef[] };

  createRenderRoot() {
    return this;
  }
  disconnectedCallback() {
    super.disconnectedCallback();
    this.images.disconnect();
    this.search?.controller.abort();
    this.loadingSubmission = false;
    this.room.close();
  }
  connectedCallback() {
    super.connectedCallback();
    this.requestUpdate("route");
  }
  protected updated() {
    this.images.observe(this);
    this.refreshSubmission();
    const workspace = this.querySelector<HTMLElement>(".tb-tool") ?? undefined;
    if (workspace !== this.workspace) {
      this.workspace = workspace;
      this.builder.requestUpdate();
    }
  }
  protected willUpdate(changes: PropertyValues) {
    if (!this.builder) return;
    if (changes.has("eventDraft")) this.eventGoal = undefined;
    if (changes.has("route") || changes.has("server")) {
      if (this.room.id === this.route && this.room.id && !changes.has("server")) return;
      this.search?.controller.abort();
      this.search = undefined;
      this.busy = false;
      this.round = undefined;
      this.nextRoundDraft = undefined;
      this.copied = false;
      this.showInvite = false;
      this.playOpen = false;
      this.seatEditor = undefined;
      this.cardDetails.clear();
      this.otherTeamsOpen.clear();
      this.verificationRewardsOpen.clear();
      this.searchProgressOpen.clear();
      this.confirmLeave = false;
      this.confirmSave = undefined;
      this.submitted = undefined;
      this.loadingSubmission = false;
      this.draft = freshDraft(this.builder);
      this.room.open(this.route || "", this.server);
      if (this.route && this.room.hasSeat) {
        const saved = localStorage.getItem(draftKey(this.route));
        if (saved) {
          try {
            Object.assign(this.draft, JSON.parse(saved));
          } catch {
            /* use Box defaults */
          }
        }
      }
    }
    this.draft ??= freshDraft(this.builder);
  }
  private url(id: string) {
    const url = navigationDocumentUrl();
    url.search = "";
    url.hash = "";
    url.searchParams.set("tab", "room");
    url.searchParams.set("server", this.server);
    if (id) url.searchParams.set("room", id);
    return url;
  }
  private navigate(id: string) {
    const target = this.url(id);
    const account = navigationDocumentUrl().searchParams.get("gameAccount");
    if (account) target.searchParams.set("gameAccount", account);
    history.replaceState(history.state, "", target);
    this.route = id;
    this.requestUpdate();
  }
  private t(key: string, fallback: string, params?: Record<string, number | string>) {
    return this.builder.t("onlineRoom." + key, fallback, params);
  }
  private async action(fn: (signal: AbortSignal) => Promise<void>) {
    if (this.busy) return;
    const signal = this.room.signal;
    this.busy = true;
    this.requestUpdate();
    try {
      await fn(signal);
    } catch (e) {
      if (!signal.aborted) {
        const error =
          e instanceof RoomRequestError
            ? this.failure(e.code)
            : e instanceof Error &&
                [
                  "room-unowned-constraint",
                  "room-release-mismatch",
                  "room-search-stalled",
                  "invalid-room-checkpoint",
                ].includes(e.message)
              ? this.failure(e.message)
              : e instanceof TypeError && /fetch|network/i.test(e.message)
                ? this.t("retry", "Connection interrupted. Try again when you are online.")
                : String(e instanceof Error ? e.message : e);
        snackbar(error, { error: true });
        void this.room.sync();
      }
    } finally {
      if (!signal.aborted) {
        this.busy = false;
        this.requestUpdate();
      }
    }
  }
  private failure(code: string) {
    const known: Record<string, [string, string]> = {
      "room-unowned-constraint": [
        "missingCards",
        "A required card, leader, binding or saved team references a card you do not own.",
      ],
      "room-release-mismatch": [
        "releaseMismatch",
        "Your card data and the room use different releases. Open the room with matching game data.",
      ],
      "room-search-stalled": [
        "stalled",
        "The calculation stopped before the next checkpoint. Continue the search to try again.",
      ],
      "invalid-room-checkpoint": ["checkpointError", "The saved search progress could not be restored."],
      invalid_link: ["invalidLink", "This invitation link is invalid."],
      room_missing: ["gone", "This room has closed or expired."],
      room_expired: ["gone", "This room has closed or expired."],
      invalid_seat: ["seatLost", "Your saved seat is no longer available."],
      room_full: ["full", "All five seats are taken."],
      reconnecting: ["retrying", "Reconnecting…"],
      stale_run: ["changed", "Room inputs changed. Check the current room and continue."],
      stale_seat: ["changed", "Room inputs changed. Check the current room and continue."],
      alternate_unavailable: ["alternateUnavailable", "An alternative is unavailable for this result"],
      reward_target_required: ["rewardTargetMissing", "Choose a reward recipient"],
      host_required: ["hostRequired", "Only the host can change room settings."],
      seats_not_ready: ["needPlayers", "At least two players must join and everyone must submit their cards."],
    };
    const pair = known[code];
    return pair ? this.t(...pair) : this.t("serviceError", "Room request failed ({code}).", { code });
  }
  private roomCharts() {
    const h = this.builder;
    const data = h.publicData!;
    if (this.songs?.owner !== data || this.songs.catalog !== h.catalog) {
      const charts = Object.keys(data.songs).map(Number).flatMap((songId) => {
        if (!availableOnServer(data, "songs", songId) || !h.catalog!.songVisible(songId)) return [];
        const diffs = this.difficulties(songId);
        const difficulty = diffs.includes(4) ? 4 : diffs.at(-1);
        return difficulty === undefined ? [] : [{ songId, difficulty }];
      });
      this.songs = { owner: data, catalog: h.catalog, charts };
    }
    return this.songs.charts;
  }

  private eventCharts() {
    return this.roomCharts().filter(chart => {
      const missions = songMissions(this.builder.catalog!.song(chart.songId));
      return missions.length === 3 && missions.every(Boolean);
    });
  }

  private lobbyCharts() {
    if (!this.eventDraft) return this.roomCharts();
    const charts = this.eventCharts();
    const selected = this.eventDraft.songs;
    const bySong = new Map(charts.map(chart => [chart.songId, chart]));
    const choices = new Map<number, SongRef>();
    for (const chart of selected) {
      const available = bySong.get(chart.songId);
      if (available && !choices.has(chart.songId))
        choices.set(chart.songId, this.difficulties(chart.songId).includes(chart.difficulty) ? chart : available);
    }
    return choices.size ? [...choices.values()] : charts;
  }
  private selectedSong(charts: SongRef[]) {
    if (this.eventDraft) {
      return charts.find(chart => chart.songId === this.songId) ?? (charts.length === 1 ? charts[0] : undefined);
    }
    const previous = this.songId || this.builder.buildDrafts.live.songs[0]?.songId;
    return charts.find((chart) => chart.songId === previous) ?? charts[0];
  }

  private objectiveLabel(objective: RoomSettings["objective"], targetSeatId?: number | null) {
    switch (objective) {
      case "eventPoints": return this.t("targetPoints", "Total event PT");
      case "eventBadges": return this.t("targetBadges", "Total event badges");
      case "ssRate": return this.t("targetSS", "Secure SS");
      case "meanScore": return this.t("mean", "Mean room score");
      case "seatMeanScore": return this.t("targetSeat", "Prioritize seat {id}", { id: targetSeatId! });
    }
  }
  private eventName(id: number) {
    return this.builder.catalog!.events().find(event => event.id === id)?.name ?? `#${id}`;
  }

  private difficulties(id: number) {
    return this.builder
      .catalog!.difficultyRows(id)
      .filter((row) => isReleasedContent(row))
      .map((row) => Number(row.difficulty));
  }
  private skillRoleMissions(songId: number) {
    const missions = songMissions(this.builder.catalog!.song(songId));
    return ["Combo", "Luck", "JustCount"].flatMap((type, index) => missions.includes(type) ? [index + 1] : []);
  }
  private seatDifficulty(view: RoomView) {
    const { song } = view.settings;
    const seat = this.ownSeat(view);
    const selected = this.draft.difficulty ?? (seat.ready ? seat.difficulty : null);
    return selected != null && this.difficulties(song.songId).includes(selected) ? selected : song.difficulty;
  }
  private async create() {
    const data = this.builder.publicData!;
    const song = this.selectedSong(this.lobbyCharts());
    if (!song) return;
    const id = crypto.randomUUID();
    if (data.identity.server !== "jp" && data.identity.server !== "intl") return;
    const settings: RoomSettings = {
      server: data.identity.server,
      releaseId: data.identity.releaseId,
      ...(data.identity.sourceId ? { sourceId: data.identity.sourceId } : {}),
      song,
      objective: this.eventGoal?.objective ?? this.eventDraft?.objective ?? this.objective,
      ...(this.eventDraft ? { event: this.eventDraft.event, gradeRequirement: this.eventGoal?.gradeRequirement } : {}),
      sampling: { ...defaultRoomSampling, seed: this.seed, count: this.sampleCount },
    };
    this.navigate(id);
    await this.updateComplete;
    if (this.route === id && this.isConnected) await this.action(async () => {
      await this.room.enter(settings);
      this.builder.eventRoomDraft = undefined;
      this.eventDraft = undefined;
    });
  }
  private editDraft(patch: Partial<SeatDraft>) {
    this.seatEditor ??= this.room.view?.run ? "after-results" : "before-results";
    this.draft = { ...this.draft, ...patch };
    localStorage.setItem(draftKey(this.room.id), JSON.stringify(this.draft));
    this.requestUpdate();
  }

  private seatPlayer(view: RoomView): RoomPlayer {
    const h = this.builder;
    const { song, event } = view.settings;
    const draft = this.draft;
    const difficulty = this.seatDifficulty(view);
    const count = this.eligibleCharacters();
    if (count < 5) throw new Error(h.t("eligibleCharacters", "{count}/5 eligible characters", { count }));
    assertRoomRelease(h.publicData!, view.settings);
    const options = {
      ...h.buildDrafts.live,
      goal: "gekiso" as const,
      scope: "box" as const,
      songs: [{ ...song, difficulty }],
    };
    const goal = h.goal(options);
    if (!goal) throw new Error(this.t("noInput", "Check the song and your card settings."));
    const saved = this.box.teams.find((team) => team.id === draft.team);
    const lockedTeam = saved
      ? {
          members: saved.members.map((id) => "m" + id),
          snaps: saved.snaps.map((id) => (id === null ? null : "s" + id)),
          leader: "m" + (saved.leader ?? saved.members[0]),
        }
      : undefined;
    const constraints = h.constraintsFor(goal, options, this.box);
    if (constraints.skillRoleMissions) constraints.skillRoleMissions = this.skillRoleMissions(song.songId);
    return exportRoomPlayer(this.box, {
      difficulty,
      ...(event && draft.boost !== undefined ? { boost: draft.boost } : {}),
      accuracy: { just: draft.just / 100, great: draft.great / 100, missEvery: draft.missEvery },
      constraints,
      unknownPolicy: options.unknownPolicy,
      ...(lockedTeam ? { lockedTeam } : {}),
    });
  }

  private ownSeat(view: RoomView) {
    return view.seats.find((row) => row.id === view.seatId)!;
  }

  private rememberSubmission(version: number, player: RoomPlayer) {
    const { boost, ...input } = player;
    this.submitted = {
      version, input: JSON.stringify(input), difficulty: player.difficulty, boost,
      inventory: { members: player.members, snaps: player.snaps, player: player.player },
    };
  }

  private refreshSubmission() {
    const view = this.room.view;
    if (!view || this.loadingSubmission || this.room.failure) return;
    const { ready, version } = this.ownSeat(view);
    if (!ready || this.submitted?.version === version) return;
    const signal = this.room.signal;
    this.loadingSubmission = true;
    void this.room.submission(signal).then((submission) => {
      const current = this.room.view;
      if (!signal.aborted && current && submission.player &&
          this.ownSeat(current).version === submission.version) {
        this.rememberSubmission(submission.version, submission.player);
        this.requestUpdate();
      }
    }).catch(() => {
      // The next successful room poll retries reading the submission.
    }).finally(() => {
      if (!signal.aborted) this.loadingSubmission = false;
    });
  }

  private seatStatus(view: RoomView): SeatStatus {
    const seat = this.ownSeat(view);
    if (!seat.ready) return "waiting";
    if (this.submitted?.version !== seat.version) return "checking";
    try {
      const { boost, ...input } = this.seatPlayer(view);
      const matchesBoost = boost === this.submitted.boost
        || (boost === undefined && this.submitted.boost === view.settings.event?.boost);
      return matchesBoost && JSON.stringify(input) === this.submitted.input ? "ready" : "pending";
    } catch {
      return "pending";
    }
  }

  private seatStatusLabel(status: SeatStatus) {
    switch (status) {
      case "ready": return this.t("ready", "Cards submitted");
      case "checking": return this.t("checkingSubmission", "Checking submission…");
      case "pending": return this.t("pendingSubmission", "Needs resubmission");
      case "waiting": return this.t("waiting", "Waiting for cards");
    }
  }

  private async submit(view: RoomView) {
    await this.action(async (signal) => {
      const draft = this.draft;
      const owner = this.builder.checkpointOwner;
      const player = this.seatPlayer(view);
      const response = await this.room.mutate("/seat", "PUT", {
        round: view.round, version: this.ownSeat(view).version, player,
      }, signal);
      if (!signal.aborted) {
        const key = draftKey(response.roomId);
        if (this.draft === draft && draft.difficulty !== null && draft.difficulty !== player.difficulty) {
          this.draft = { ...draft, difficulty: player.difficulty };
          localStorage.setItem(key, JSON.stringify(this.draft));
        } else if (localStorage.getItem(key) === null) {
          localStorage.setItem(key, JSON.stringify(draft));
        }
        const { version } = this.ownSeat(response);
        localStorage.setItem(submittedBoxKey(response.roomId), version + ":" + owner);
        this.rememberSubmission(version, player);
        this.seatEditor = undefined;
        this.requestUpdate();
      }
    });
  }
  private alternateStartSource(view: RoomView) {
    const requirement = view.settings.gradeRequirement;
    const run = view.run;
    if (!requirement || !run?.result?.teams) return;
    if (run.complete) {
      const verification = run.result.gradeEvidence?.verification;
      if (verification && belowGrade(verification, requirement)) return {};
      return;
    }
    const { searchControl, currentCheck } = run;
    if (searchControl?.state === "paused" && currentCheck?.work === run.work &&
      currentCheck.verification && belowGrade(currentCheck.verification, requirement) && this.hasCheckableTeam(view, run)) {
      return { sourceWork: run.work, sourceEpoch: searchControl.epoch, sourceCheckId: currentCheck.id };
    }
  }

  private canFindAlternate(view: RoomView) {
    return !!(view.run?.alternate || this.alternateStartSource(view));
  }

  private hasCheckableTeam(view: RoomView, checkpoint?: RoomRunProgress | null) {
    const result = checkpoint?.result;
    return !!(view.settings.gradeRequirement && !checkpoint?.complete && result?.teams && result.gradeEvidence?.search &&
      result.phase !== "verification" && result.phase !== "complete");
  }

  private async run(view: RoomView, kind: RoomSearchKind = "primary") {
    const alternate = kind === "alternate", original = view.run;
    const source = alternate && !original?.alternate ? this.alternateStartSource(view) : undefined;
    if (alternate ? !original || (!original.alternate && !source)
      : this.seatStatus(view) !== "ready" || view.settings.targetSeatId === null) return;
    await this.action(async (scope) => {
      let active = view;
      if (source && original) {
        active = await this.room.mutate("/alternate-start", "POST", {
          revision: view.revision, runId: original.id, searchStrategy: original.searchStrategy, ...source,
        }, scope);
      } else if (!original) {
        active = await this.room.mutate("/start", "POST", {
          revision: view.revision, runId: crypto.randomUUID(), searchStrategy: view.newRunSearchStrategy,
        }, scope);
      }
      if (alternate) {
        if (source && active.run?.alternate?.searchControl?.state === "paused") return;
        await this.room.withAlternateCalculation(active, scope, current => this.calculateRoom(current, kind, scope));
      } else {
        await this.calculateRoom(active, kind, scope);
      }
    });
  }

  private async calculateRoom(active: RoomView, kind: RoomSearchKind, scope: AbortSignal) {
    if (active.run && roomCheckpoint(active.run, kind)?.searchControl?.state === "paused") {
      active = await this.room.mutate("/resume-search", "POST", roomSearchStamp(active.run, kind), scope);
    }
    const alternate = kind === "alternate";
    const run = active.run;
    const checkpoint = roomCheckpoint(run, kind);
    if (scope.aborted || !run || !checkpoint || checkpoint.complete) return;
    const { work } = checkpoint;
    const { id, revision, searchStrategy } = run,
      controller = new AbortController(),
      { signal } = controller;
    const calculation = new RequestScope();
    const workerSignal = calculation.begin(signal);
    let pauseRequested = false;
    const pause = () => {
      pauseRequested = true;
      calculation.cancel();
    };
    const stamp = roomSearchStamp(run, kind);
    this.search = { kind, id, revision, epoch: stamp.searchEpoch, alternateId: stamp.alternateId, controller, pause };
    this.requestUpdate();
    const stop = () => controller.abort();
    scope.addEventListener("abort", stop, { once: true });
    const progress = this.room.progressWriter(run, signal, () => calculation.cancel(), alternate);
    try {
      try {
        const excluded = alternate
          ? run.alternate?.source?.teams ?? (run.complete ? run.result?.teams : undefined)
          : undefined;
        if (alternate && !excluded) throw new RoomRequestError("stale_run", "Changed room");
        const { players, runId, revision: inputRevision, targetPlayerIndex, searchStrategy: inputStrategy, alternateId } =
          await this.room.inputs(workerSignal, searchStrategy, stamp.alternateId);
        if (runId !== id || inputRevision !== revision || inputStrategy !== searchStrategy || alternateId !== stamp.alternateId)
          throw new RoomRequestError("stale_run", "Changed room");
        const { runRoomSearch } = await import("../../lib/team-builder/cooperative-room");
        for await (const step of runRoomSearch(this.builder.publicData!, active.settings, players, work,
          workerSignal, targetPlayerIndex, excluded ?? undefined, searchStrategy)) {
          if (workerSignal.aborted) break;
          progress.offer(step);
        }
      } catch (e) {
        if (!workerSignal.aborted) throw e;
      }
      await progress.flush();
      const current = this.room.view;
      const accepted = roomCheckpoint(current?.run, kind);
      if (pauseRequested && !signal.aborted && current?.run?.id === id && current.run.revision === revision && accepted &&
        this.hasCheckableTeam(current, accepted)) {
        await this.room.mutate("/pause-search", "POST", { ...stamp, work: accepted.work }, scope);
      }
    } finally {
      scope.removeEventListener("abort", stop);
      controller.abort();
      calculation.cancel();
      if (this.search?.controller === controller) this.search = undefined;
      if (!scope.aborted) void this.room.sync();
    }
  }

  private async checkCurrent(view: RoomView, kind: RoomSearchKind) {
    const run = view.run;
    const checkpoint = roomCheckpoint(run, kind);
    if (!run || !view.host || checkpoint?.searchControl?.state !== "paused" || !this.hasCheckableTeam(view, checkpoint)) return;
    const stamp = { ...roomSearchStamp(run, kind), work: checkpoint.work };
    const verify = async (scope: AbortSignal) => {
      const active = await this.room.mutate("/check-current", "POST", stamp, scope);
      const accepted = roomCheckpoint(active.run, kind);
      const check = accepted?.currentCheck;
      const shown = roomCheckpoint(this.room.view?.run, kind);
      if (scope.aborted || !check || check.verification || !accepted?.result?.teams ||
        shown?.searchControl?.state !== "paused" || shown.searchControl.epoch !== stamp.searchEpoch ||
        shown.currentCheck?.id !== check.id || shown.currentCheck.verification) return;
      const controller = new AbortController();
      const { signal } = controller;
      const stop = () => controller.abort();
      scope.addEventListener("abort", stop, { once: true });
      this.checking = { kind, id: check.id, controller };
      this.requestUpdate();
      try {
        const { players, runId, revision, targetPlayerIndex, searchStrategy, alternateId } =
          await this.room.inputs(signal, stamp.searchStrategy, stamp.alternateId);
        if (runId !== stamp.runId || revision !== stamp.revision || searchStrategy !== stamp.searchStrategy ||
          alternateId !== stamp.alternateId)
          throw new RoomRequestError("stale_run", "Changed room");
        const { verifyRoomTeams } = await import("../../lib/team-builder/cooperative-room");
        const verification = await verifyRoomTeams(this.builder.publicData!, active.settings, players, accepted.result.teams, signal, targetPlayerIndex);
        await this.room.mutate("/check-current-result", "PUT", { ...stamp, checkId: check.id, verification }, signal);
      } catch (error) {
        if (!signal.aborted) throw error;
      } finally {
        scope.removeEventListener("abort", stop);
        if (this.checking?.controller === controller) this.checking = undefined;
        if (!scope.aborted) void this.room.sync();
      }
    };
    await this.action(async (scope) => {
      if (kind === "primary") return verify(scope);
      await this.room.withAlternateCalculation(view, scope, async (current) => {
        const alternate = current.run?.alternate;
        const check = alternate?.currentCheck;
        if (alternate?.work === stamp.work && !(check?.work === stamp.work && check.verification)) await verify(scope);
      });
    });
  }
  private async leave() {
    await this.action(async (signal) => {
      await this.room.request("/leave", "POST", {}, signal);
      if (!signal.aborted) this.clearRoom();
    });
  }
  private leaveDialog(view: RoomView) {
    if (!this.confirmLeave) return nothing;
    const dismiss = () => {
      this.confirmLeave = false;
      this.requestUpdate();
    };
    const title = view.host ? this.t("close", "Close room") : this.t("leave", "Leave room");
    return html`
      <dialog class="dialog" aria-labelledby="tb-room-leave-title" ${modal(dismiss)}>
        <header class="dialog__header"><h2 id="tb-room-leave-title">${title}</h2></header>
        <div class="dialog__body"><p>
          ${view.host
            ? this.t("confirmClose", "Close the room for everyone?")
            : this.t("confirmLeave", "Leave this seat and remove your submitted cards?")}
        </p></div>
        <footer class="dialog__actions">
          <button class="button button--text" type="button" @click=${dismiss} autofocus>
            ${this.builder.common("common.actions.cancel", "Cancel")}
          </button>
          <button class="button" type="button" data-room-action="confirm-leave" @click=${() => {
            dismiss();
            void this.leave();
          }}>${title}</button>
        </footer>
      </dialog>
    `;
  }
  private clearRoom() {
    localStorage.removeItem(draftKey(this.room.id));
    localStorage.removeItem(submittedBoxKey(this.room.id));
    this.room.forget();
    this.navigate("");
  }

  private button(action: string, label: string, click: () => unknown, disabled = false, primary = false) {
    return html`
      <button
        type="button"
        class=${primary ? "button button--filled" : "button button--outlined"}
        data-room-action=${action}
        ?disabled=${disabled}
        @click=${click}
      >
        ${label}
      </button>
    `;
  }
  private number(name: string, label: string, value: number, min: number, max: number, onChange: (n: number) => void) {
    return html`
      <label class="field-stack">
        <span class="tb-field__label">${label}</span>
        <span class="field">
          <input
            type="number"
            name=${name}
            value=${String(value)}
            required
            min=${min}
            max=${max}
            step="1"
            @input=${(e: Event) => {
              const input = e.currentTarget as HTMLInputElement;
              if (input.validity.valid) onChange(input.valueAsNumber);
            }}
          />
        </span>
      </label>
    `;
  }
  private samplesField(name: string, count: number, onChange: (count: number) => void) {
    return this.number(name, this.t("samples", "Samples"), count, 1, 4096, onChange);
  }
  private form(action: () => unknown) {
    return (event: Event) => {
      event.preventDefault();
      void action();
    };
  }
  private songField(charts: SongRef[], song: SongRef | undefined, event: boolean, change: (song?: SongRef) => void, id = "tb-room-song-picker") {
    return html`<div class="tb-free-inputs tb-room-roster">
      ${songList(this.builder, song ? [song] : [], ([selected]) => change(selected), true,
        event ? charts.map(chart => chart.songId) : undefined, id, charts, {
          context: "gekiso-room-song",
          compact: true,
          compactShowDifficulty: false,
          songRules: null,
        })}
    </div>`;
  }

  private goalField(view: RoomView, goal: RoomGoal | undefined, select: (goal: RoomGoal) => void) {
    const goals: RoomGoal[] = [
      { objective: "meanScore" },
      { objective: "ssRate" },
      ...view.seats.map(({ id }) => ({ objective: "seatMeanScore" as const, targetSeatId: id })),
    ];
    const key = (goal: RoomGoal) => goal.targetSeatId === undefined ? goal.objective : `seat-${goal.targetSeatId}`;
    return keyed(goal !== undefined, choiceField({
      type: "select",
      label: this.t("objective", "Optimize for"),
      value: goal ? key(goal) : "",
      options: goals.map(goal => ({
        value: key(goal),
        label: this.objectiveLabel(goal.objective, goal.targetSeatId),
        disabled: this.busy || !!this.room.failure,
      })),
      onSelect: value => {
        const selected = goals.find(goal => key(goal) === value);
        if (selected) select(selected);
      },
    }));
  }

  private rewardTargetLabel(seat: number | null | undefined) {
    return seat === null ? this.t("rewardTargetMissing", "Choose a reward recipient")
      : seat === undefined ? this.t("rewardTotal", "Room total") : this.t("seat", "Seat {id}", { id: seat });
  }

  private eventGoalFields(goal: RoomGoal, select: (goal: RoomGoal) => void, seats?: RoomView["seats"], commit = false) {
    const disabled = this.busy || !!this.room.failure;
    const update = (patch: Partial<RoomGoal>) => select({ ...goal, ...patch });
    const requirement = goal.gradeRequirement;
    const scope = goal.targetSeatId === null ? "missing" : String(goal.targetSeatId ?? "room");
    const changeRate = (event: Event) => {
      const field = event.currentTarget as HTMLInputElement;
      const value = Number(field.value);
      if (field.value.trim() === "" || !Number.isInteger(value) || value < 0 || value > 100) {
        if (commit) field.value = String(requirement!.minimumRatePercent);
        return;
      }
      if (value !== requirement!.minimumRatePercent)
        update({ gradeRequirement: { ...requirement!, minimumRatePercent: value } });
    };
    return html`
      <div class="stack" data-room-event-goal>
        ${choiceField({
          type: "select",
          label: this.t("objective", "Optimize for"),
          value: goal.objective,
          options: eventObjectives.map(value => ({
            value, label: value === "eventPoints" ? this.t("rewardPoints", "Event PT") : this.t("rewardBadges", "Event badges"),
            disabled,
          })),
          onSelect: objective => update({ objective }),
        })}
        ${seats ? choiceField({
          type: "select",
          label: this.t("rewardTarget", "Reward recipient"),
          value: scope,
          options: [
            ...(scope === "missing" ? [{ value: "missing", label: this.rewardTargetLabel(null), disabled: true }] : []),
            { value: "room", label: this.rewardTargetLabel(undefined), disabled },
            ...seats.map(({ id }) => ({ value: String(id), label: this.rewardTargetLabel(id), disabled })),
          ],
          onSelect: value => {
            if (value !== "missing") update({ targetSeatId: value === "room" ? undefined : Number(value) });
          },
        }) : nothing}
        ${rankTargetControl(this.builder, requirement?.minimumRank ?? null, this.builder.t("skillRoles.unlimited", "Any"),
          rank => update({ gradeRequirement: rank === null ? undefined : {
            minimumRank: rank, minimumRatePercent: requirement?.minimumRatePercent ?? 90,
          } }), this.t("roomGradeTarget", "Room grade target"), { ranks: roomRanks, disabled })}
        ${requirement ? html`
          <md-outlined-text-field type="number" name="room-grade-rate" label=${this.t("gradeMinimumRate", "Minimum hit rate")}
            suffix-text="%" min="0" max="100" step="1" required ?disabled=${disabled}
            .value=${live(String(requirement.minimumRatePercent))}
            @input=${commit ? nothing : changeRate} @change=${commit ? changeRate : nothing}
          ></md-outlined-text-field>
        ` : nothing}
      </div>`;
  }

  private async changeRoomSettings(view: RoomView, goal: RoomGoal, next?: Pick<NextRoundDraft, "song" | "sampleCount">) {
    await this.action(async (signal) => {
      const song = next?.song ?? view.settings.song;
      const settings: RoomSettings = {
        ...view.settings, song, objective: goal.objective, targetSeatId: goal.targetSeatId,
        gradeRequirement: goal.gradeRequirement,
      };
      if (next) settings.sampling = { ...(view.settings.sampling ?? defaultRoomSampling), count: next.sampleCount };
      await this.room.mutate(next ? "/next-round" : "/settings", "POST", {
        revision: view.revision, settings, availableDifficulties: this.difficulties(song.songId),
        availableSkillRoleMissions: this.skillRoleMissions(song.songId),
      }, signal);
    });
  }

  private nextRoundForm(view: RoomView) {
    const { song, objective, targetSeatId, event, gradeRequirement, sampling } = view.settings;
    const draft = this.nextRoundDraft ?? {
      song, sampleCount: sampling?.count ?? defaultRoomSampling.count,
      goal: { objective, targetSeatId, gradeRequirement }, goalRevision: view.revision, expanded: false,
    };
    const charts = (event ? this.eventCharts() : this.roomCharts())
      .map(chart => chart.songId === song.songId ? song : chart);
    const goal = draft.goal.targetSeatId == null || draft.goalRevision === view.revision ? draft.goal
      : event ? { ...draft.goal, targetSeatId: null } : undefined;
    const edit = (patch: Partial<NextRoundDraft>) => {
      this.nextRoundDraft = { ...(this.nextRoundDraft ?? draft), ...patch };
      this.requestUpdate();
    };
    const disabling = this.busy || !!this.room.failure || !goal || goal.targetSeatId === null;
    return accordion({
      id: "tb-room-next-round",
      label: this.t("nextRoundSettings", "Next-round settings"),
      expanded: draft.expanded,
      onExpandedChange: expanded => edit({ expanded }),
      content: html`<form class="stack" @submit=${this.form(() => {
        if (goal) return this.changeRoomSettings(view, goal, draft);
      })}>
        ${this.songField(charts, draft.song, !!event,
          selected => {
            if (selected && this.room.id === view.roomId && this.room.view?.round === view.round)
              edit({ song: selected });
          }, "tb-room-next-song-picker")}
        ${event && goal
          ? this.eventGoalFields(goal, goal => edit({ goal, goalRevision: view.revision }), view.seats)
          : this.goalField(view, goal, goal => edit({ goal, goalRevision: view.revision }))}
        ${this.samplesField("room-next-samples", draft.sampleCount, sampleCount => edit({ sampleCount }))}
        <button class="button button--filled button--full tb-run__button"
          data-room-action="next-round" type="submit" ?disabled=${disabling}
        >${this.t("openNextRound", "Open next round")}</button>
      </form>`,
    });
  }

  private lobby() {
    if (this.room.id)
      return html`
        <section class="surface stack tb-room-lobby">
          <h2 class="detail-section-title detail-section-title--h2">${this.t("invitation", "Room invitation")}</h2>
          ${this.room.failure ? html`<p role="status">${this.failure(this.room.failure)}</p>` : nothing}
          <div class="cluster">
            ${!this.room.failure && !this.room.hasSeat ? this.button("join", this.t("join", "Join room"), () => this.action(() => this.room.enter()), this.busy, true) : nothing}
            ${
              this.room.hasSeat && !this.room.failure
                ? html`
                    <p role="status">${this.t("connecting", "Connecting to your seat…")}</p>
                  `
                : nothing
            }
            ${this.button("back", this.t("lobby", "Return to lobby"), () => {
              if (["room_missing", "room_expired", "invalid_seat", "room_full"].includes(this.room.failure))
                this.clearRoom();
              else this.navigate("");
            })}
          </div>
        </section>
      `;
    const charts = this.lobbyCharts();
    const song = this.selectedSong(charts);
    const farming = this.eventDraft;
    const last = lastRoomId(this.server);
    const goal = this.t("objective", "Optimize for");
    return html`
      <form class="surface stack tb-room-lobby" @submit=${this.form(() => this.create())}>
        ${sectionHeading({ icon: "groups", label: this.t("title", "Co-op room") })}
        ${farming ? html`<div class="stack stack--tight" data-room-event>
          <strong>${this.eventName(farming.event.eventId)}</strong>
        </div>` : nothing}
        ${this.songField(charts, song, !!farming, selected => {
          this.songId = selected?.songId ?? 0;
          this.requestUpdate();
        })}
        ${farming && charts.length === 0 ? html`<span role="status">${this.t("noEventSongs", "No GEKISO songs in this selection")}</span>` : nothing}
        ${farming ? this.eventGoalFields(this.eventGoal ?? { objective: farming.objective }, goal => {
          this.eventGoal = goal;
          this.requestUpdate();
        }) : choiceField<"meanScore" | "ssRate">({
          type: "buttons",
          label: goal,
          value: this.objective,
          options: [
            { value: "meanScore", label: this.objectiveLabel("meanScore") },
            { value: "ssRate", label: this.objectiveLabel("ssRate") },
          ],
          onSelect: (value) => {
            this.objective = value;
            this.requestUpdate();
          },
        })}
        ${accordion({
          id: "tb-room-sampling",
          label: this.t("advanced", "Advanced settings"),
          expanded: this.samplingOpen,
          onExpandedChange: (open) => { this.samplingOpen = open; this.requestUpdate(); },
          content: html`
            <fieldset class="tb-room-fields" ?disabled=${!this.samplingOpen}>
              ${this.samplesField("room-samples", this.sampleCount, (n) => {
                this.sampleCount = n;
              })}
              ${this.number("room-seed", this.t("seed", "Random seed"), this.seed, 0, 4294967295, (n) => {
                this.seed = n;
              })}
            </fieldset>
          `,
        })}
        <button class="button button--filled tb-run__button" data-room-action="create" type="submit"
          ?disabled=${!song || this.busy}
        >${this.t("create", "Create room")}</button>
        ${farming ? this.button("back-event", this.t("backEvent", "Back to farming recommendations"), () => this.builder.setTab("pt"))
          : last && roomIdValid(last) ? this.button("resume", this.t("resume", "Return to my room"), () => this.navigate(last)) : nothing}
      </form>
    `;
  }
  private eligibleCharacters() {
    const h = this.builder;
    return h.characterCount(
      [...this.box.members.values()].filter((card) => card.use && availableOnServer(h.publicData!, "members", card.cardId)),
    );
  }

  private seatForm(view: RoomView, status: SeatStatus) {
    const { song, event } = view.settings;
    const h = this.builder;
    const seat = this.ownSeat(view);
    const diffs = this.difficulties(song.songId);
    const difficulty = this.seatDifficulty(view);
    const members = [...this.box.members.values()].filter((card) => card.use).length;
    const snaps = [...this.box.snaps.values()].filter((card) => card.use).length;
    const count = this.eligibleCharacters();
    const selectedTeam = this.box.teams.find(team => team.id === this.draft.team);
    const automatic = this.t("all", "Auto-build from my cards");
    const locked = (name: string) => this.t("lockedTeamChoice", "{team} (locked)", { team: name });
    const chart = (id: number) => h.catalog!.difficultyLabel(song.songId, id);
    const previous = this.submitted?.version === seat.version ? this.submitted.difficulty : undefined;
    const editor = html`
      <div class="stack">
        <div id="tb-room-difficulty">${choiceField({
          type: "select", label: this.t("difficulty", "My difficulty"), value: String(difficulty),
          options: diffs.map(id => ({ value: String(id), label: chart(id) })),
          onSelect: value => this.editDraft({ difficulty: Number(value) }),
        })}</div>
        ${event ? boostControl(h, this.draft.boost ?? event.boost, boost => this.editDraft({ boost })) : nothing}
        <div class="tb-free-inputs tb-room-roster">
          <button class="tb-condition-summary__open" data-room-action="cards" type="button" @click=${() => h.setTab("box")}>
            ${icon("style", 20)}
            <span class="tb-condition-summary__text">
              <strong>${h.t("tabBox", "My cards")}</strong>
              <span>${count < 5
                ? h.t("eligibleCharacters", "{count}/5 eligible characters", { count })
                : this.t("owned", "{members} available member cards, {snaps} snapshots", { members, snaps })}</span>
            </span>
            ${icon("chevron_right", 20)}
          </button>
        </div>
        <div id="tb-room-team-source">${choiceField({
          type: "select", label: this.t("formation", "Team selection"), value: selectedTeam?.id ?? "",
          options: [
            { value: "", label: automatic },
            ...this.box.teams.map(team => ({ value: team.id, label: locked(team.name || team.id) })),
          ],
          onSelect: team => this.editDraft({ team }),
        })}</div>
        ${accordion({
          id: "tb-room-play",
          label: this.t("playSettings", "Play settings"),
          expanded: this.playOpen,
          onExpandedChange: (open) => { this.playOpen = open; this.requestUpdate(); },
          content: html`
            <fieldset class="tb-room-fields" ?disabled=${!this.playOpen}>
              ${this.number("seat-just", this.t("just", "JUST on eligible notes (%)"), this.draft.just, 0, 100, (n) => {
                this.editDraft({ just: n });
              })}
              ${this.number("seat-great", this.t("great", "GREAT (%)"), this.draft.great, 0, 100, (n) => {
                this.editDraft({ great: n });
              })}
              ${this.number("seat-miss", this.t("miss", "MISS every N notes (0 = off)"), this.draft.missEvery, 0, 1000000, (n) => {
                this.editDraft({ missEvery: n });
              })}
            </fieldset>
          `,
        })}
        <button class="button button--filled tb-run__button"
          data-room-action="submit" type="submit"
          ?disabled=${this.busy || !!this.room.failure || status === "ready" || status === "checking" || !diffs.length || count < 5}
        >${seat.ready ? this.t("update", "Resubmit") : this.t("submit", "Submit my cards")}</button>
      </div>`;
    const label = this.t("mySeat", "My seat, {id}", { id: view.seatId });
    const expanded = this.seatEditor ? this.seatEditor !== "closed" : status === "pending";
    const state = html`<span role="status" data-room-seat-status=${status} class=${status === "ready" ? "tb-room-ready" : status === "pending" ? "tb-room-pending" : "muted"}>${this.seatStatusLabel(status)}</span>`;
    return html`
      <form class="surface stack tb-room-seat-form" @submit=${this.form(() => this.submit(view))}>
        ${seat.ready ? accordion({
          id: "tb-room-seat-settings",
          label: html`<span class="row row--between row--wrap"><span>${label}</span><small>${state}</small></span>`,
          headingLevel: 2,
          supportingText: html`${chart(difficulty)}${separator()}${selectedTeam ? locked(selectedTeam.name || selectedTeam.id) : automatic}${event
            ? html`${separator()}${this.t("boostAmount", "{n} LIVE BOOST", { n: this.draft.boost ?? event.boost })}` : nothing}${previous !== undefined && (expanded || previous !== difficulty)
            ? html`<br>${this.t("submittedDifficulty", "Last submitted: {difficulty}", { difficulty: chart(previous) })}` : nothing}`,
          expanded,
          onExpandedChange: open => {
            this.seatEditor = open ? (view.run ? "after-results" : "before-results") : "closed";
            this.requestUpdate();
          },
          content: editor,
        }) : html`<div class="row row--between row--wrap">${sectionHeading({ icon: "person", label })}${state}</div>${editor}`}
      </form>
    `;
  }

  private saveRecommendation(view: RoomView, team: NonNullable<RoomResult["teams"]>[number]) {
    const { difficulty, version } = this.ownSeat(view);
    const { builder } = this;
    const stored = localStorage.getItem(submittedBoxKey(view.roomId));
    const prefix = version + ":";
    const owner = builder.checkpointOwner;
    if (view.settings.server !== builder.server || stored?.startsWith(prefix) && stored !== prefix + owner) {
      this.saveAccountMismatch();
      return;
    }
    const leader = team.members.indexOf(team.leader);
    if (leader < 0 || difficulty == null) {
      snackbar(builder.t("saveRejected", "That value cannot be saved."), { error: true });
      return;
    }
    const save = {
      view, owner, formation: { members: team.members, snaps: team.snaps, leader },
      song: { songId: view.settings.song.songId, difficulty },
    };
    if (stored === prefix + owner || this.matchesSingleLegacyBox(version)) {
      this.writeRecommendation(save);
      return;
    }
    this.confirmSave = { save, accountName: gameToolAccountName(builder.gameAccount!, this.locale) };
    this.requestUpdate();
  }

  private matchesSingleLegacyBox(version: number) {
    const { gameAccount, persistentView } = this.builder;
    if (!gameAccount || !persistentView || this.submitted?.version !== version) return false;
    const accounts = [...gameToolAccounts("team"), ...legacyGameToolAccounts("team", gameAccount)];
    if (accounts.some(account => account.server === gameAccount.server && account.id !== gameAccount.id)) return false;
    const box = { ...engineInputs(persistentView, true), player: persistentView.player };
    return inventorySignature(box) === inventorySignature(this.submitted.inventory);
  }

  private saveAccountMismatch() {
    snackbar(this.builder.common("catalog.gachaHistory.cloudAccountMismatch", "Select the matching game account."), { error: true });
  }

  private writeRecommendation({ view, owner, formation, song }: RoomTeamSave) {
    const { builder } = this;
    const current = this.room.view;
    const { version } = this.ownSeat(view);
    if (current?.roomId !== view.roomId || current.run?.id !== view.run?.id || this.ownSeat(current).version !== version) {
      snackbar(this.failure("stale_run"), { error: true });
      return;
    }
    const key = submittedBoxKey(view.roomId);
    const prefix = version + ":";
    const stored = localStorage.getItem(key);
    if (builder.checkpointOwner !== owner || stored?.startsWith(prefix) && stored !== prefix + owner) {
      this.saveAccountMismatch();
      return;
    }
    localStorage.setItem(key, prefix + owner);
    saveFormation(builder, formation, song);
  }

  private saveDialog() {
    const confirmation = this.confirmSave;
    if (!confirmation) return nothing;
    const dismiss = () => {
      this.confirmSave = undefined;
      this.requestUpdate();
    };
    const title = this.t("saveDestination", "Save this team to {account}?", { account: confirmation.accountName });
    return html`
      <dialog class="dialog" aria-labelledby="tb-room-save-title" ${modal(dismiss)}>
        <header class="dialog__header"><h2 id="tb-room-save-title">${title}</h2></header>
        <footer class="dialog__actions">
          <button class="button button--text" type="button" @click=${dismiss} autofocus>
            ${this.builder.common("common.actions.cancel", "Cancel")}
          </button>
          ${saveFormationCopyButton(this.builder, () => {
            dismiss();
            this.writeRecommendation(confirmation.save);
          })}
        </footer>
      </dialog>
    `;
  }

  private resultTeam(team: NonNullable<RoomResult["teams"]>[number], seatId: number, score: string,
    alternate: boolean, save?: () => void) {
    const catalog = this.builder.catalog!;
    const details = "tb-room-" + (alternate ? "alternate-" : "") + "team-" + seatId;
    return html`
      <section class="stack stack--tight" data-room-team=${alternate ? nothing : seatId}
        data-room-alternate-team=${alternate ? seatId : nothing}>
        <div class="row row--between row--wrap">
          ${save
            ? html`<h2 class="detail-section-title detail-section-title--h2">${this.t("myTeam", "My team")}</h2>`
            : html`<h3 class="detail-section-title">${this.t("seat", "Seat {id}", { id: seatId })}</h3>`}
          <span class="tb-room-score">${this.t("meanSeat", "Personal mean score")} <strong>${score}</strong></span>
        </div>
        ${teamFormation(this.builder, team.members.map((member, i) => ({
          member,
          snap: team.snaps[i] ?? null,
          memberGrowth: null,
          snapGrowth: null,
        })),
          team.members.indexOf(team.leader), false)}
        <div class="row row--between row--wrap">
          <span class="muted">${this.t("leader", "Leader")}${separator()}${catalog.cardName("members", team.leader)}</span>
          ${save ? saveFormationCopyButton(this.builder, save) : nothing}
        </div>
        ${accordion({
          id: details,
          label: this.t("cardList", "Cards by slot"),
          expanded: this.cardDetails.has(details),
          onExpandedChange: (open) => {
            if (open) this.cardDetails.add(details);
            else this.cardDetails.delete(details);
            this.requestUpdate();
          },
          content: html`
            <ul class="stack stack--tight tb-room-card-list">
              ${team.members.map((member, slot) => {
                const snap = team.snaps[slot];
                return html`<li>${catalog.cardName("members", member)} (#${member})
                  ${snap != null ? html`${separator()}${catalog.cardName("snaps", snap)} (#${snap})` : nothing}
                </li>`;
              })}
            </ul>
          `,
        })}
      </section>
    `;
  }

  private readyStatus(view: RoomView, ready: boolean) {
    if (view.seats.length < 2) return this.t("waitJoin", "Waiting for a player to join");
    if (!ready) return this.t("waitSubmit", "Waiting for card submissions");
    return this.t("waitHost", "Waiting for the host to calculate");
  }

  private gradeLabel({ minimumRank, minimumRatePercent }: RoomGradeRequirement) {
    const rate = new Intl.NumberFormat(this.locale, { style: "percent" }).format(minimumRatePercent / 100);
    return this.t("gradeAtLeast", "Reach {rank} in at least {rate} of plays", { rank: roomRankName(minimumRank), rate });
  }

  private alternateAction(view: RoomView) {
    if (!view.host || !this.canFindAlternate(view) || view.run?.alternate?.complete) return nothing;
    const searching = this.search?.kind === "alternate";
    const started = !!view.run?.alternate;
    return this.button(searching ? "pause-alternate" : started ? "continue-alternate" : "find-alternate",
      searching ? this.t("pause", "Pause search")
        : started ? this.t("continue", "Continue search") : this.t("findAlternate", "Find an alternative"),
      () => searching ? this.search?.pause() : this.run(view, "alternate"),
      !searching && (this.busy || !!this.room.failure));
  }

  private resultProgress(view: RoomView, run: RoomRunProgress, kind: RoomSearchKind) {
    const { result, work, complete } = run;
    const phase = result?.phase ?? "inventory";
    const generating = phase === "inventory" || phase === "bounds";
    const phaseLabel = complete || phase === "verification" ? this.t("complete", "Search complete")
      : phase === "inventory" ? this.t("phaseInventory", "Preparing each player’s teams")
      : phase === "bounds" ? this.t("phaseBounds", "Checking possible room scores")
      : this.t("phaseSearch", "Comparing room combinations");
    const format = new Intl.NumberFormat(this.locale).format;
    const count = (value: RoomCombinationCount) => format(typeof value === "string" ? BigInt(value) : value);
    const evaluated = result?.evaluated;
    const total = result?.totalCombinations;
    const evaluatedDisplay = evaluated === undefined ? null
      : total == null ? count(evaluated) : `${count(evaluated)} / ${count(total)}`;
    const pruned = result?.pruned;
    const verification = result?.verificationSamples;
    const evaluatedLabel = this.t("evaluatedCombinations", "Evaluated combinations");
    const summary = generating || evaluatedDisplay === null
      ? this.t("workDone", "{count} work units saved", { count: format(work) })
      : `${evaluatedLabel} ${evaluatedDisplay}`;
    return accordion({
      id: kind === "primary" ? "tb-room-progress" : "tb-room-alternate-progress",
      label: this.t("searchProgress", "Search progress"),
      supportingText: html`${phaseLabel}${separator()}${summary}`,
      expanded: this.searchProgressOpen.has(kind),
      onExpandedChange: open => {
        if (open) this.searchProgressOpen.add(kind);
        else this.searchProgressOpen.delete(kind);
        this.requestUpdate();
      },
      content: html`
        <dl class="spec-list spec-list--numeric">
          ${generating || evaluatedDisplay === null ? html`
            <dt>${this.t("progressWorkUnits", "Completed work units")}</dt>
            <dd data-room-progress="work">${format(work)}</dd>` : nothing}
          ${evaluatedDisplay !== null ? html`
            <dt>${evaluatedLabel}</dt>
            <dd data-room-progress="evaluated">${evaluatedDisplay}</dd>` : nothing}
          ${pruned !== undefined ? html`
            <dt>${this.t("prunedCombinations", "Pruned combinations")}</dt>
            <dd data-room-progress="pruned">${count(pruned)}</dd>` : nothing}
          ${result?.candidateCounts?.map((n, index) => {
            const { id } = view.seats[index]!;
            return html`
              <dt>${this.t("seatCandidates", "Seat {id} candidate teams", { id })}</dt>
              <dd data-room-progress="candidates" data-room-progress-seat=${id}>${format(n)}</dd>`;
          })}
          ${verification ? html`
            <dt>${this.t("verificationProgress", "Independent verification plays")}</dt>
            <dd data-room-progress="verification">${format(verification.completed)} / ${format(verification.total)}</dd>` : nothing}
        </dl>`,
    });
  }

  private result(view: RoomView, status: SeatStatus, kind: RoomSearchKind = "primary") {
    const alternate = kind === "alternate";
    const run = roomCheckpoint(view.run, kind);
    if (!run) return nothing;
    const prefix = alternate ? "tb-room-alternate-" : "tb-room-";
    const result = run.result;
    const format = new Intl.NumberFormat(this.locale, { maximumFractionDigits: 2 }).format;
    const ownIndex = view.seats.findIndex((seat) => seat.id === view.seatId);
    const myTeam = result?.teams?.[ownIndex];
    const meanScore = result?.meanTotal ?? null;
    const targetSeat = view.settings.targetSeatId;
    const targetIndex = targetSeat == null ? -1 : view.seats.findIndex(({ id }) => id === targetSeat);
    const targetTeam = result?.teams?.[targetIndex];
    const manual = run.currentCheck;
    const rewards = manual?.searchRewards ?? result?.teams?.map(team => team.reward);
    const total = (rows?: (RoomReward | undefined)[]) => {
      const present = rows?.filter(reward => reward !== undefined);
      return present?.length ? present.reduce((sum, reward) => ({
        points: sum.points + reward.points,
        badges: sum.badges + reward.badges,
        cp: sum.cp + reward.cp,
        boost: sum.boost + reward.boost,
      }), { points: 0, badges: 0, cp: 0, boost: 0 }) : null;
    };
    const roomReward = total(rewards);
    const badgesFirst = view.settings.objective === "eventBadges";
    const rewardRow = ({ points, badges, cp, boost }: NonNullable<typeof roomReward>, seat?: number) => {
      const pt = html`${format(points)} PT`;
      const badgeAmount = this.t("badgesAmount", "{n} badges", { n: format(badges) });
      const label = seat === undefined ? this.t("rewardTotal", "Room total")
        : seat === view.seatId ? this.t("mySeat", "My seat, {id}", { id: seat }) : this.t("seat", "Seat {id}", { id: seat });
      const isTarget = seat !== undefined && seat === targetSeat;
      return html`<dl class="tb-room-reward-row" data-reward-seat=${seat ?? nothing}
        ?data-own-seat=${seat === view.seatId} ?data-room-reward-total=${seat === undefined} ?data-room-reward-target=${isTarget}>
        <dt>${isTarget ? this.t("rewardTargetSeat", "Reward target · Seat {id}", { id: seat }) : label}</dt>
        <dd class="tb-room-reward-primary" data-reward=${badgesFirst ? "badges" : "points"}>${badgesFirst ? badgeAmount : pt}</dd>
        <dd class="tb-room-reward-secondary" data-reward=${badgesFirst ? "points" : "badges"}>${badgesFirst ? pt : badgeAmount}</dd>
        <dd class="tb-room-reward-detail muted">
          ${cp > 0 ? html`<span data-reward="cp">${this.t("cpEarned", "{n} CP earned", { n: format(cp) })}</span>${separator()}` : nothing}
          <span data-reward="boost">${this.t("boostAmount", "{n} LIVE BOOST", { n: format(boost) })}</span>
        </dd>
      </dl>`;
    };
    const rewardRows = (rows: (RoomReward | undefined)[], roomTotal: NonNullable<typeof roomReward>) => {
      const recipient = rows[targetIndex];
      const own = rows[ownIndex];
      return html`<div class="stack stack--tight">
        ${targetSeat != null && recipient ? rewardRow(recipient, targetSeat) : nothing}
        ${own && view.seatId !== targetSeat ? rewardRow(own, view.seatId) : nothing}
        ${rewardRow(roomTotal)}
      </div>`;
    };
    const ss = view.settings.objective === "ssRate";
    const grade = view.settings.gradeRequirement;
    const searchGrade = manual?.search ?? result?.gradeEvidence?.search;
    const automatic = result?.gradeEvidence?.verification;
    const verification = automatic ?? manual?.verification;
    const checking = !automatic && result?.verificationSamples;
    const verificationTotal = total(verification?.rewards);
    const verifiedTarget = verification?.rewards?.[targetIndex] ?? verificationTotal;
    const gradeOutcome = (sample: RoomGradeSample, requirement: RoomGradeRequirement) => belowGrade(sample, requirement)
      ? this.t("gradeCheckFailed", "Independent check below target")
      : this.t("gradeCheckPassed", "Independent check passed");
    const manualStatus = grade && manual && (manual.verification
      ? gradeOutcome(manual.verification, grade)
      : this.checking?.kind === kind ? this.t("gradeChecking", "Verifying selected teams")
        : this.t("currentCheckPending", "Verification pending"));
    const canCheck = view.host && run.searchControl?.state === "paused" &&
      !(manual?.verification && manual.work === run.work);
    const gradeStatus = grade && (
      automatic
        ? gradeOutcome(automatic, grade)
        : result?.phase === "verification" ? this.t("gradeChecking", "Verifying selected teams")
        : !searchGrade ? alternate
          ? run.complete ? this.t("alternateNone", "No different qualifying team") : this.t("alternateNoneYet", "No different qualifying team yet")
          : run.complete ? this.t("gradeNoneFound", "No qualifying teams in search samples") : this.t("gradeNoneYet", "No qualifying teams yet")
        : null
    );
    const statusLabel = gradeStatus || (run.complete ? this.t("complete", "Search complete")
      : this.search?.kind === kind ? this.t("calculating", "Calculating…") : this.t("partial", "Search incomplete"));
    const heading = alternate ? this.t("alternateFormation", "Alternative")
      : this.canFindAlternate(view) ? this.t("primaryFormation", "First choice")
      : roomReward ? this.t("eventRewards", "Expected rewards per live") : this.t("results", "Room results");
    const gradeCount = (sample?: RoomGradeSample | null, total?: number) =>
      sample ? `${format(sample.hits)} / ${format(sample.total)}` : total ? `— / ${format(total)}` : "—";
    return html`
      <section class="surface stack" ?data-room-result=${!alternate} ?data-room-alternate=${alternate}
        ?data-room-metrics=${!!myTeam} data-room-target-seat=${targetSeat ?? nothing}>
        <div class="stack stack--tight" ?data-room-rewards=${!!roomReward}>
          <div class="row row--between row--wrap">
            ${sectionHeading({ icon: "emoji_events", label: heading })}
            <span class="muted" role="status" data-room-result-status>${statusLabel}</span>
            ${status === "pending" ? html`<span class="tb-room-pending" role="status">${this.t("previousSubmission", "Previous submission")}</span>` : nothing}
          </div>
          ${roomReward ? html`
            ${verificationTotal ? html`<span class="tb-field__label">${this.t("searchRewards", "Search rewards")}</span>` : nothing}
            ${rewardRows(rewards!, roomReward)}
          ` : myTeam && result && meanScore !== null ? html`
            <div class="tb-metric">
              <span class="tb-metric__label">${ss ? this.t("ssHits", "SS hits")
                : targetSeat != null ? this.t("targetSeatScore", "Seat {id} mean score", { id: targetSeat })
                : this.t("mean", "Mean room score")}</span>
              <strong class="tb-metric__value tabular" data-room-metric=${ss ? "ss-hits" : targetTeam ? "target-seat-mean" : "mean"}>${ss
                ? result.ssHits === null ? this.t("noThreshold", "Unavailable") : `${format(result.ssHits)} / ${format(result.sampleCount)}`
                : format(targetTeam?.meanScore ?? meanScore)}</strong>
            </div>` : !grade && run.complete ? html`<p>${this.t("none", "No legal room formation was found.")}</p>` : nothing}
          ${grade ? html`
            <dl class="spec-list spec-list--numeric">
              <dt>${this.t("gradeSearchSamples", "Search samples reaching {rank}", { rank: roomRankName(grade.minimumRank) })}</dt>
              <dd data-room-metric="grade-search">${gradeCount(searchGrade, result?.sampleCount || view.settings.sampling?.count)}</dd>
              ${checking ? html`
                <dt>${this.t("verificationProgress", "Independent verification plays")}</dt>
                <dd data-room-metric="grade-verification-progress">${format(checking.completed)} / ${format(checking.total)}</dd>
              ` : html`
                <dt>${this.t("gradeCheckSamples", "Independent samples reaching {rank}", { rank: roomRankName(grade.minimumRank) })}</dt>
                <dd class=${manualStatus ? "cluster" : nothing}>
                  <span data-room-metric="grade-verification">${gradeCount(verification)}</span>
                  ${manualStatus ? html`<span class="muted" role="status" data-room-current-check-status>${manualStatus}</span>` : nothing}
                </dd>
              `}
            </dl>` : nothing}
        </div>
        ${verifiedTarget && verificationTotal ? accordion({
          id: prefix + "verification-rewards",
          label: this.t("verificationRewards", "Independent verification rewards"),
          supportingText: badgesFirst ? this.t("badgesAmount", "{n} badges", { n: format(verifiedTarget.badges) }) : `${format(verifiedTarget.points)} PT`,
          expanded: this.verificationRewardsOpen.has(kind),
          onExpandedChange: open => {
            if (open) this.verificationRewardsOpen.add(kind);
            else this.verificationRewardsOpen.delete(kind);
            this.requestUpdate();
          },
          content: rewardRows(verification!.rewards!, verificationTotal),
        }) : nothing}
        ${(alternate || !view.run?.alternate) ? this.alternateAction(view) : nothing}
        ${canCheck ? this.button("check-current", this.t("checkCurrent", "Verify current teams"),
          () => this.checkCurrent(view, kind), this.busy || !!this.room.failure) : nothing}
        ${myTeam ? this.resultTeam(myTeam, view.seatId, format(myTeam.meanScore), alternate,
          () => this.saveRecommendation(view, myTeam)) : nothing}
        ${myTeam && result && meanScore !== null && (ss || view.settings.event || targetTeam) ? html`
          <dl class="spec-list spec-list--numeric">
            ${ss ? html`
              <dt>${this.t("threshold", "Room SS threshold")}</dt>
              <dd data-room-metric="ss-threshold">${result.ssThreshold === null
                ? this.t("noThreshold", "Unavailable") : format(result.ssThreshold)}</dd>` : nothing}
            ${view.settings.event && !grade ? html`
              <dt>${this.t("samples", "Samples")}</dt>
              <dd>${format(result.sampleCount)}</dd>` : nothing}
            <dt>${this.t("mean", "Mean room score")}</dt>
            <dd data-room-metric="mean">${format(meanScore)}</dd>
          </dl>` : nothing}
        ${this.resultProgress(view, run, kind)}
        ${myTeam && result?.teams && result.teams.length > 1 ? accordion({
          id: prefix + "other-teams",
          label: this.t("otherTeams", "Other seats"),
          expanded: this.otherTeamsOpen.has(kind),
          onExpandedChange: open => {
            if (open) this.otherTeamsOpen.add(kind);
            else this.otherTeamsOpen.delete(kind);
            this.requestUpdate();
          },
          content: html`<div class="stack">
            ${roomReward ? html`<div class="stack stack--tight">
              ${result.teams.map((team, index) => index === ownIndex || view.seats[index]!.id === targetSeat || !team.reward
                ? nothing : rewardRow(team.reward, view.seats[index]!.id))}
            </div>` : nothing}
            ${result.teams.map((team, index) => index === ownIndex
              ? nothing : this.resultTeam(team, view.seats[index]!.id, format(team.meanScore), alternate))}
          </div>`,
        }) : nothing}
      </section>
    `;
  }
  private async copyInvite(href: string) {
    const signal = this.room.signal;
    try {
      await navigator.clipboard.writeText(href);
      if (!signal.aborted) this.copied = true;
    } catch {
      if (signal.aborted) return;
      this.showInvite = true;
      this.requestUpdate();
      await this.updateComplete;
      if (!signal.aborted) this.querySelector<HTMLInputElement>('[name="room-invite"]')?.focus();
    }
    if (!signal.aborted) this.requestUpdate();
  }

  private roomSong(settings: RoomSettings) {
    const catalog = this.builder.catalog!;
    const { songId, difficulty } = settings.song;
    return html`
      <div class="list-item list-item--two-line tb-song tb-room-song">
        <span class="list-item__leading tb-song__art">
          ${tileMedia({ ...catalog.songOptions(songId, difficulty), marks: [] })}
        </span>
        <span class="list-item__body">
          <strong class="list-item__headline" lang=${catalog.songTitleLanguage(songId)}>${catalog.songTitle(songId)}</strong>
          <span class="list-item__supporting">
            ${settings.event && settings.targetSeatId !== undefined
              ? html`${settings.objective === "eventBadges" ? this.t("rewardBadges", "Event badges") : this.t("rewardPoints", "Event PT")}${separator()}${this.rewardTargetLabel(settings.targetSeatId)}`
              : this.objectiveLabel(settings.objective, settings.targetSeatId)}
          </span>
          ${settings.gradeRequirement ? html`<span class="list-item__supporting" data-room-grade>${this.gradeLabel(settings.gradeRequirement)}</span>` : nothing}
          ${settings.event ? html`<span class="list-item__supporting" data-room-event>${this.eventName(settings.event.eventId)}</span>` : nothing}
        </span>
      </div>
    `;
  }

  private roomHeader(view: RoomView) {
    const href = this.url(view.roomId).href;
    const inviting = view.host && view.seats.length < 2 && !view.run;
    const inviteLabel = this.copied ? this.t("copied", "Copied") : this.t("copy", "Copy invitation");
    return html`
      <header class="tb-room-header" data-room-header ?data-invite-first=${inviting}>
        ${this.roomSong(view.settings)}
        <div class="cluster tb-room-header-actions">
          <span class="tb-room-connection muted" role="status" data-room-connection-status ?data-reconnecting=${!!this.room.failure}>
            <span aria-hidden=${String(!!this.room.failure)}>${this.t("connected", "Connected")}</span>
            <span aria-hidden=${String(!this.room.failure)}>${this.t("retrying", "Reconnecting…")}</span>
          </span>
          ${this.builder.compactConditions && !inviting ? html`<span data-room-action="copy">
            ${iconButton({ icon: "content_copy", content: this.copied ? icon("check") : undefined, label: inviteLabel, onClick: () => this.copyInvite(href) })}
          </span>` : this.button("copy", inviteLabel, () => this.copyInvite(href), false, inviting)}
        </div>
        ${this.showInvite ? html`
          <label class="field-stack">
            <span class="tb-field__label">${this.t("invite", "Invitation link")}</span>
            <span class="field"><input name="room-invite" type="url" readonly .value=${href}
              @focus=${(e: Event) => (e.currentTarget as HTMLInputElement).select()} /></span>
          </label>
        ` : nothing}
      </header>`;
  }

  private roomOverview(view: RoomView, status: SeatStatus) {
    const { seats } = view;
    const seatState = (seat: RoomView["seats"][number]) => seat.id === view.seatId ? status : seat.ready ? "ready" : "waiting";
    const readyCount = seats.filter(seat => seatState(seat) === "ready").length;
    const ready = seats.length >= 2 && readyCount === seats.length;
    return html`
      <section class="surface stack" data-room-overview>
        <div class="row row--between row--wrap">
          ${sectionHeading({ icon: "groups", label: this.t("roster", "Room seats") })}
          <span class="muted" data-room-counts>
            ${this.t("joinedPlayers", "{count} joined", { count: seats.length })}${separator()}
            ${ready ? this.t("allReady", "Everyone is ready") : this.t("readyCount", "{ready}/{count} ready", { ready: readyCount, count: seats.length })}
          </span>
        </div>
        <ul class="list tb-room-seats">
          ${seats.map((seat) => html`
            <li class="row row--between row--wrap" data-room-seat=${seat.id}>
              <span>${this.t("seat", "Seat {id}", { id: seat.id })}
                ${seat.id === 1 ? html`${separator()}${this.t("host", "Host")}` : nothing}
                ${seat.id === view.seatId ? html`${separator()}${this.t("you", "You")}` : nothing}
                ${seat.ready && seat.difficulty != null ? html`${separator()}${this.builder.catalog!.difficultyLabel(view.settings.song.songId, seat.difficulty)}` : nothing}
              </span>
              <span class=${seatState(seat) === "ready" ? "tb-room-ready" : seatState(seat) === "pending" ? "tb-room-pending" : "muted"}>
                ${this.seatStatusLabel(seatState(seat))}
              </span>
            </li>
          `)}
        </ul>
        ${view.host && !view.run ? html`<div id="tb-room-goal">
          ${view.settings.event
            ? this.eventGoalFields(view.settings, goal => this.changeRoomSettings(view, goal), view.seats, true)
            : this.goalField(view, view.settings, goal => this.changeRoomSettings(view, goal))}
        </div>` : nothing}
        ${this.searchAction(view, ready)}
        ${view.host && view.run ? this.nextRoundForm(view) : nothing}
        ${view.run || (ready && view.host) ? nothing : html`<span class="muted" role="status">${this.readyStatus(view, ready)}</span>`}
        <div class="cluster">
          ${this.button("leave", view.host ? this.t("close", "Close room") : this.t("leave", "Leave room"), () => {
            this.confirmLeave = true;
            this.requestUpdate();
          }, this.busy)}
        </div>
      </section>
    `;
  }
  private searchAction(view: RoomView, ready: boolean) {
    if (!view.host || view.run?.complete) return nothing;
    const searching = this.search?.kind === "primary";
    const label = searching ? this.t("pause", "Pause search")
      : view.run?.alternate?.source ? this.t("continueFirstCloseAlternate", "Continue first search, end alternative")
        : view.run ? this.t("continue", "Continue search") : this.t("start", "Start calculation");
    return html`
      <button
        class=${`button ${searching ? "button--tonal" : "button--filled"} button--full tb-run__button`}
        type="button"
        data-room-action=${searching ? "pause" : view.run ? "continue" : "start"}
        ?disabled=${!searching && (this.busy || !ready || !!this.room.failure || view.settings.targetSeatId === null)}
        @click=${() => {
          if (searching) this.search?.pause();
          else void this.run(view);
        }}
      >
        ${label}
      </button>
    `;
  }
  private active(view: RoomView) {
    const status = this.seatStatus(view);
    const overview = this.roomOverview(view, status);
    const running = !!view.run;
    const order = running && this.seatEditor !== "before-results" ? "after-results" : "before-results";
    const seat = this.seatForm(view, status);
    return html`
      <div class="tb-room-active">
        ${this.roomHeader(view)}
        ${toolLayout(this.builder, html`${seat}${running ? overview : nothing}`, nothing,
          view.run?.alternate ? html`<div class="stack">${this.result(view, status)}${this.result(view, status, "alternate")}</div>`
            : running ? this.result(view, status) : overview,
          { inlineConditions: order, validate: false })}
      </div>
    `;
  }
  protected render() {
    if (!this.builder?.publicData || !this.box || !this.draft) return nothing;
    if (this.builder.publicData.identity.server !== "jp" && this.builder.publicData.identity.server !== "intl")
      return html`
        <p class="surface">
          ${this.t("unsupportedServer", "Choose the Japanese or international server to use co-op rooms.")}
        </p>
      `;
    const view = this.room.view;
    return view ? html`${this.active(view)}${this.leaveDialog(view)}${this.saveDialog()}` : this.lobby();
  }
}
if (!customElements.get("gekiso-online-room")) customElements.define("gekiso-online-room", OnlineRoom);
